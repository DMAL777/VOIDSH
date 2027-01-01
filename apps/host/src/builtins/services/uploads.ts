import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink, readdir, lstat } from 'node:fs/promises';
import { UPLOAD_LIMITS } from '@voidsh/contracts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AuthorizationRequest, AllowedImageMimeType, Upload } from '@voidsh/contracts';
import type { RegisteredTool } from '@voidsh/core';
import { sheetPreview } from './sheet-preview.ts';

const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function imageType(b: Buffer): AllowedImageMimeType | undefined {
  if (b.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (b.subarray(0,3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a/.test(b.toString('latin1',0,6))) return 'image/gif';
  if (b.toString('latin1',0,4)==='RIFF' && b.toString('latin1',8,12)==='WEBP') return 'image/webp';
}

export class UploadLimitError extends Error {
  readonly status: number;
  constructor(message:string, status=413) { super(message); this.status=status; }
}

// 仅宿主产生文件名。浏览器和模型均不能传入磁盘路径。
export class UploadStore {
  private root?: string;
  private temporary: boolean;
  constructor(dir?: string) {
    this.temporary = !dir || dir === ':memory:';
    if (!this.temporary) this.root = path.resolve(dir!, 'attachments');
  }
  dispose() {
    if (this.temporary && this.root && path.dirname(this.root) === path.resolve(tmpdir()) && path.basename(this.root).startsWith('vsh-upload-')) {
      rmSync(this.root, { recursive:true, force:true, maxRetries:2 });
    }
  }
  private file(id:string) {
    if (!this.root || !idPattern.test(id)) throw Error('附件编号无效');
    return path.join(this.root,id);
  }
  private active=0;
  private used=0;
  private ready:Promise<void>|undefined;
  private sessions=new Map<string,Set<string>>();

  // 启动直到用户消息入库锁定所选附件，删除会话直到回收完成独占会话。
  acquire(session:string, key='exclusive') {
    const locks=this.sessions.get(session) ?? new Set<string>();
    if (locks.has(key) || locks.has('exclusive') || (key==='exclusive' && locks.size)) return;
    locks.add(key);
    this.sessions.set(session,locks);
    return () => {
      locks.delete(key);
      if (!locks.size) this.sessions.delete(session);
    };
  }
  private async checkRoot() {
    const dir=await lstat(this.root!);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error('附件目录无效');
  }
  private async inventory() {
    await this.checkRoot();
    let bytes=0;
    for (const id of await readdir(this.root!)) {
      if (!idPattern.test(id)) continue;
      const stat=await lstat(this.file(id));
      if (stat.isFile()) bytes+=stat.size;
    }
    this.used=bytes;
  }
  private initialize() {
    return this.ready ??= this.inventory().catch(error=>{ this.ready=undefined; throw error; });
  }
  async save(stream:AsyncIterable<Buffer>, name:string, session:string):Promise<Upload> {
    if (this.active>=UPLOAD_LIMITS.maxConcurrent) throw new UploadLimitError('并发上传已满，请稍后重试',429);
    const release=this.acquire(session,randomUUID());
    if (!release) throw new UploadLimitError('会话忙，请稍后重试',409);
    this.active++;
    try { return await this.write(stream,name,session); }
    finally { this.active--; release(); }
  }
  private async write(stream:AsyncIterable<Buffer>, name:string, session:string):Promise<Upload> {
    this.root ??= mkdtempSync(path.join(tmpdir(),'vsh-upload-'));
    await mkdir(this.root,{recursive:true,mode:0o700});
    await this.checkRoot();
    await this.initialize();
    const id = randomUUID(), file = this.file(id);
    const handle = await open(file,'wx',0o600);
    let bytes=0, head=Buffer.alloc(0);
    try {
      try {
        for await (const chunk of stream) {
          if (head.length<12) head=Buffer.concat([head,chunk.subarray(0,12-head.length)]);
          const size=bytes+chunk.length;
          if (size>UPLOAD_LIMITS.maxBytes) throw new UploadLimitError('单个附件最多 64 MiB');
          if (size>UPLOAD_LIMITS.maxImageBytes && imageType(head)) throw new UploadLimitError('图片最多 32 MiB');
          // 每块先同步预占再异步落盘，不能依赖 Content-Length。
          if (this.used+chunk.length>UPLOAD_LIMITS.maxTotalBytes) throw new UploadLimitError('附件存储总量超过 512 MiB');
          this.used+=chunk.length;
          bytes=size;
          await handle.writeFile(chunk);
        }
      } finally { await handle.close(); }
      const mimeType=imageType(head) ?? 'application/octet-stream';
      const item:Upload={kind:'upload',id,name,bytes,mimeType};
      const meta=await open(file+'.json','wx',0o600);
      try {
        try { await meta.writeFile(JSON.stringify({session,item})); }
        finally { await meta.close(); }
      } catch(error) { await unlink(file+'.json').catch(()=>{}); throw error; }
      return item;
    } catch(error) {
      await unlink(file).then(()=>{ this.used-=bytes; },()=>{});
      throw error;
    }
  }
  async lookup(id:string, session?:string):Promise<Upload> {
    const file=this.file(id);
    await this.checkRoot();
    const meta=await lstat(file+'.json');
    if (!meta.isFile() || meta.nlink!==1 || meta.size>65536) throw Error('附件元数据无效');
    const {session:owner,item}=JSON.parse(await readFile(file+'.json','utf8'));
    const info=await lstat(file);
    if (!info.isFile() || info.nlink!==1 || info.size!==item.bytes || item.id!==id || item.kind!=='upload' ||
        typeof item.name!=='string' || !['application/octet-stream','image/png','image/jpeg','image/webp','image/gif'].includes(item.mimeType) ||
        (session!==undefined && owner!==session)) throw Error('附件不可用');
    return item;
  }
  async remove(id:string, session:string, referenced:ReadonlySet<string>) {
    if (referenced.has(id)) throw new UploadLimitError('已发送的附件不能移除',409);
    const item=await this.lookup(id,session);
    await this.initialize();
    const file=this.file(id);
    await unlink(file);
    this.used-=item.bytes;
    await unlink(file+'.json');
  }
  async collect(session:string, referenced:ReadonlySet<string>) {
    if (!this.root) return;
    await this.checkRoot();
    for (const id of await readdir(this.root)) {
      if (!idPattern.test(id) || referenced.has(id)) continue;
      // 所属会话不符、元数据损坏或文件被替换均保留，不根据文件名猜测归属。
      await this.remove(id,session,referenced).catch(()=>{});
    }
  }
  async image(item:Upload) {
    const stored=await this.lookup(item.id);
    if (!stored.mimeType.startsWith('image/') || stored.bytes>UPLOAD_LIMITS.maxImageBytes) throw new UploadLimitError('图片不可用或超过 32 MiB');
    return {type:'image' as const,mimeType:stored.mimeType as AllowedImageMimeType,data:await readFile(this.file(item.id),'base64')};
  }
  async openImage(id:string) {
    const item=await this.lookup(id);
    if (!item.mimeType.startsWith('image/')) throw Error('不是图片');
    return {item,handle:await open(this.file(id),'r')};
  }
  // 原始字节通道不依赖扩展名、MIME、字符编码或解析器。各页可独立解码。
  async raw(item:Upload, start=1, length=12000) {
    const handle=await open(this.file(item.id),'r');
    try {
      const buf=Buffer.alloc(Math.min(length, Math.max(0,item.bytes-(start-1))));
      let count=0;
      while (count<buf.length) {
        const {bytesRead}=await handle.read(buf,count,buf.length-count,start-1+count);
        if (!bytesRead) throw Error('文件长度已改变');
        count+=bytesRead;
      }
      return JSON.stringify({name:item.name,encoding:'base64',bytes:item.bytes,start,length:count,
        next:start-1+count<item.bytes?start+count:null,data:buf.toString('base64')});
    } finally { await handle.close(); }
  }
  async page(item:Upload, start=1, sheet=0) {
    const file=this.file(item.id);
    if (/\.(xlsx|xls|ods)$/i.test(item.name)) return sheetPreview(file,item.name,start,sheet);
    const handle=await open(file,'r');
    try {
      const buf=Buffer.alloc(16004);
      const offset=start-1;
      const {bytesRead}=await handle.read(buf,0,16000,offset);
      if (!bytesRead) return '已到文件末尾';
      const decoder=new TextDecoder('utf-8',{fatal:true});
      let text=decoder.decode(buf.subarray(0,bytesRead),{stream:offset+bytesRead<item.bytes});
      if (text.includes('\0')) throw Error('二进制文件');
      if (offset+bytesRead<item.bytes) {
        const next=offset+Buffer.byteLength(text)+(text.charCodeAt(0)!==0xfeff && buf.subarray(0,3).toString('hex')==='efbbbf'?3:0)+1;
        text+=`\n[未完，下一页 start=${next}]`;
      }
      return text;
    } finally { await handle.close(); }
  }
  tool(files:Upload[], session:string, images:Map<string,Awaited<ReturnType<UploadStore['image']>>>):RegisteredTool<AuthorizationRequest> {
    let imageBytes=0;
    function resolve(id:unknown) {
      const exact=files.find(f=>f.id===id);
      if (exact) return exact;
      const matches=files.filter(f=>f.name===id);
      return matches.length===1 ? matches[0] : undefined;
    }
    return {
      name:'attachment_read',capability:'file.read',description:'读取本会话任意格式附件，id 为编号或唯一文件名。auto 默认返回视觉图片、表格（sheet 从 0 起，start 为行号，从 1 起）或 UTF-8 文本（start 为字节，从 1 起），无法解析时返回原始字节。raw 对任何文件直接返回 Base64 JSON：start 为起始字节（从 1 起），length 每页最多 12000 字节，next 为下一页 start，null 表示结束。逐页解码 data 后按顺序拼接，可交其他工具处理。',
      parameters:{type:'object',required:['id'],additionalProperties:false,properties:{id:{type:'string'},mode:{type:'string',enum:['auto','raw']},length:{type:'integer',minimum:1,maximum:12000},start:{type:'integer',minimum:1},sheet:{type:'integer',minimum:0}}},
      validate:({id,mode='auto',length=12000,start=1,sheet=0})=>{
        if (!resolve(id)) return '请使用本会话的附件编号或唯一文件名';
        if (mode!=='auto' && mode!=='raw') return 'mode 应为 auto 或 raw';
        if (!Number.isSafeInteger(length) || Number(length)<1 || Number(length)>12000 || !Number.isSafeInteger(start) || Number(start)<1 || !Number.isSafeInteger(sheet) || Number(sheet)<0) return '分页参数无效';
        return undefined;
      },
      preview:(_,args)=>`读取会话附件 ${args.id}`,
      execute:async({id,start=1,sheet=0,mode='auto',length=12000},ctx)=>{
        const ref=resolve(id);
        if (ref) try {
          const item=await this.lookup(ref.id,session);
          if (mode==='raw') return {ok:true,content:await this.raw(item,Number(start),Number(length))};
          if (item.mimeType.startsWith('image/')) {
            if (imageBytes+item.bytes>UPLOAD_LIMITS.maxImageBytes) return {ok:false,content:'本轮图片读取已超出 32 MiB，请使用 raw 分页读取'};
            imageBytes+=item.bytes;
            try {
              const image=await this.image(item);
              ctx.signal.throwIfAborted();
              images.set(ctx.callId,image);
            } catch(error) { imageBytes-=item.bytes; throw error; }
            return {ok:true,content:'图片附件：'+item.name+'（原图以视觉内容提供）'};
          }
          try { return {ok:true,content:await this.page(item,Number(start),Number(sheet))}; }
          catch {
            ctx.signal.throwIfAborted();
            // 解析器不支持或编码不匹配时，仍保留无损读取能力。表格行号不等同于字节偏移。
            const offset=/\.(xlsx|xls|ods)$/i.test(item.name) ? 1 : Number(start);
            return {ok:true,content:await this.raw(item,offset,Number(length))};
          }
        } catch { /* 不暴露路径 */ }
        return {ok:false,content:'附件不可读取，请检查格式、工作表和起始位置'};
      },
    };
  }
}
