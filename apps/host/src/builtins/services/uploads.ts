import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink, writeFile, lstat } from 'node:fs/promises';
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
  async save(stream:AsyncIterable<Buffer>, name:string, session:string):Promise<Upload> {
    this.root ??= mkdtempSync(path.join(tmpdir(),'vsh-upload-'));
    await mkdir(this.root,{recursive:true,mode:0o700});
    const dir = await lstat(this.root);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error('附件目录无效');
    const id = randomUUID(), file = this.file(id);
    const handle = await open(file,'wx',0o600);
    let bytes=0, head=Buffer.alloc(0);
    try {
      try {
        for await (const chunk of stream) {
          if (head.length<12) head=Buffer.concat([head,chunk.subarray(0,12-head.length)]);
          await handle.writeFile(chunk);
          bytes+=chunk.length;
        }
      } finally { await handle.close(); }
      const mimeType=imageType(head) ?? 'application/octet-stream';
      const item:Upload={kind:'upload',id,name,bytes,mimeType};
      await writeFile(file+'.json', JSON.stringify({session,item}), {flag:'wx',mode:0o600});
      return item;
    } catch(error) { await unlink(file).catch(()=>{}); throw error; }
  }
  async lookup(id:string, session?:string):Promise<Upload> {
    const file=this.file(id);
    const {session:owner,item}=JSON.parse(await readFile(file+'.json','utf8'));
    const info=await lstat(file);
    if (!info.isFile() || info.size!==item.bytes || item.id!==id || (session!==undefined && owner!==session)) throw Error('附件不可用');
    return item;
  }
  async remove(id:string) {
    const file=this.file(id);
    await unlink(file+'.json');
    await unlink(file);
  }
  async image(item:Upload) {
    return {type:'image' as const,mimeType:item.mimeType as AllowedImageMimeType,data:await readFile(this.file(item.id),'base64')};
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
            const image=await this.image(item);
            ctx.signal.throwIfAborted();
            images.set(ctx.callId,image);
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
