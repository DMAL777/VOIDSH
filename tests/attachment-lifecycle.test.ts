import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ATTACHMENT_LIMITS, UPLOAD_LIMITS, type Upload } from '@voidsh/contracts';
import { UploadStore } from '../apps/host/src/builtins/services/uploads.ts';
import { HostHttp } from '../apps/host/src/http.ts';
import { VshRuntime } from '../apps/host/src/runtime.ts';

async function fixture(t:TestContext) {
  const dir=await mkdtemp(path.join(tmpdir(),'vsh-att-test-'));
  const root=path.join(dir,'attachments');
  await mkdir(root);
  t.after(async()=>{
    assert.equal(path.dirname(dir),path.resolve(tmpdir()));
    assert.ok(path.basename(dir).startsWith('vsh-att-test-'));
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  return {dir,root};
}
async function* chunks(...parts:Buffer[]) { yield* parts; }
const png=Buffer.from('89504e470d0a1a0a','hex');

test('分块单件与图片超限均清理，重启计入现有原件，并发共享剩余容量',async t=>{
  const {dir,root}=await fixture(t);
  const store=new UploadStore(dir);
  await assert.rejects(store.save(chunks(Buffer.from('x'),Buffer.alloc(UPLOAD_LIMITS.maxBytes)),'x','a'),{status:413});
  await assert.rejects(store.save(chunks(png.subarray(0,4),png.subarray(4),Buffer.alloc(UPLOAD_LIMITS.maxImageBytes)),'x.bin','a'),{status:413});
  assert.deepEqual(await readdir(root),[]);
  const existing=path.join(root,randomUUID());
  await writeFile(existing,'');
  await truncate(existing,UPLOAD_LIMITS.maxTotalBytes-1);
  const restarted=new UploadStore(dir);
  const save=()=>restarted.save(chunks(Buffer.from('a')),'a','s');
  const results=await Promise.allSettled([save(),save()]);
  const success=results.find(r=>r.status==='fulfilled');
  assert.ok(success);
  assert.equal(results.find(r=>r.status==='rejected')?.reason.status,413);
  await restarted.remove(success.value.id,'s',new Set());
  assert.equal((await save()).bytes,1);
});

test('旧版超限图片不载入内存，保留 raw 分页；损坏元数据不触发误删',async t=>{
  const {dir,root}=await fixture(t);
  const store=new UploadStore(dir);
  const item=await store.save(chunks(png),'legacy.png','a');
  const file=path.join(root,item.id);
  const oversized={...item,bytes:UPLOAD_LIMITS.maxImageBytes+1};
  await truncate(file,oversized.bytes);
  await writeFile(file+'.json',JSON.stringify({session:'a',item:oversized}));
  await assert.rejects(store.image(item),{status:413});
  const tool=store.tool([oversized],'a',new Map());
  const ctx={callId:'read',runId:'r',signal:new AbortController().signal};
  assert.equal((await tool.execute({id:item.id},ctx)).ok,false);
  const raw=await tool.execute({id:item.id,mode:'raw',length:png.length},ctx);
  assert.equal(JSON.parse(raw.content).data,png.toString('base64'));
  await writeFile(file+'.json','{');
  await store.collect('a',new Set());
  assert.ok((await readdir(root)).includes(item.id));
});

test('并发上限在消费请求之前生效，中断释放槽位和原件',async t=>{
  const {dir,root}=await fixture(t);
  const store=new UploadStore(dir);
  let resume!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;});
  async function* slow() { yield Buffer.from('x'); await gate; throw Error('断开'); }
  const waiting=Array.from({length:UPLOAD_LIMITS.maxConcurrent},()=>store.save(slow(),'x','a'));
  assert.equal(store.acquire('a'),undefined);
  try { await assert.rejects(store.save(chunks(),'x','b'),{status:429}); }
  finally { resume(); }
  for (const result of await Promise.allSettled(waiting)) assert.equal(result.status,'rejected');
  assert.deepEqual(await readdir(root),[]);
  assert.equal((await store.save(chunks(),'x','a')).bytes,0);
});

test('草稿鉴权、归属、运行启动互斥、混合限额及删除会话后的跨会话引用保护',async t=>{
  let close:(()=>Promise<void>)|undefined;
  t.after(()=>close?.());
  const {dir,root}=await fixture(t);
  const {Context}=createRequire(new URL('../apps/host/package.json',import.meta.url))('@deepseek-ai/cordis');
  const ctx=new Context();
  const workspace=path.join(dir,'workspace');
  await mkdir(workspace);
  let runtime!:VshRuntime;
  await ctx.plugin((nested:unknown)=>{
    runtime=new VshRuntime(nested as never,{storeDir:dir,fileRoots:[workspace],backupDir:path.join(dir,'backup'),connection:{id:'mock',adapter:'openai-compatible',baseUrl:'http://127.0.0.1:1/v1',modelId:'mock',credentialRef:'VSH_ATT_KEY',connectTimeoutMs:4000,streamIdleTimeoutMs:4000}});
  });
  let handler!:HostHttp;
  const server=createServer((req,res)=>void handler.handle(req,res));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  close=async()=>{ server.closeAllConnections(); server.close(); runtime.dispose(); await ctx.fiber.dispose(); };
  const port=(server.address() as {port:number}).port;
  handler=new HostHttp(runtime,{host:'127.0.0.1',port,webRoot:path.resolve('apps/web/public')});
  const base=`http://127.0.0.1:${port}`;
  const home=await fetch(base+'/');
  const cookie=home.headers.get('set-cookie')!.split(';')[0]!;
  const {token}=await (await fetch(base+'/api/bootstrap',{headers:{cookie}})).json() as {token:string};
  const headers={cookie,'x-vsh-token':token};
  for (const id of ['a','b']) await runtime.sessions.createSession(id);
  async function upload(session='a') {
    const response=await fetch(base+'/api/attachments?session='+session+'&name=x',{method:'POST',headers,body:'x'});
    assert.equal(response.status,201);
    return await response.json() as Upload;
  }
  const discard=(item:Upload,session='a',auth=true)=>fetch(`${base}/api/attachments/${item.id}?session=${session}`,{method:'DELETE',headers:auth?headers:{cookie}});
  const drop=()=>fetch(base+'/api/sessions/a',{method:'POST',headers,body:JSON.stringify({action:'delete'})});
  const draft=await upload();
  assert.equal((await discard(draft,'a',false)).status,401);
  assert.equal((await discard(draft,'b')).status,404);
  const release=runtime.uploads.acquire('a',draft.id)!;
  assert.equal((await discard(draft)).status,409);
  assert.equal((await drop()).status,409);
  release();
  await runtime.withIdleSession('a',async()=>{ assert.equal((await drop()).status,409); });
  assert.equal((await discard(draft)).status,200);
  assert.deepEqual(await readdir(root),[]);
  const run=(attachments:unknown[])=>fetch(base+'/api/runs',{method:'POST',headers,body:JSON.stringify({session:'a',attachments})});
  const a=await upload(), shared=await upload(), b=await upload('b'), pending=await upload();
  const inline={kind:'file',name:'x',text:'ok'};
  assert.equal((await run([a,...Array(ATTACHMENT_LIMITS.maxCount).fill(inline)])).status,400);
  const tooLarge=await run([{kind:'image',name:'x',mimeType:'image/png',data:'A'.repeat(8*1024*1024)}]);
  assert.equal(tooLarge.status,400);
  assert.match(await tooLarge.text(),/5 MiB/);
  const picture=await runtime.uploads.save(chunks(png,Buffer.alloc(UPLOAD_LIMITS.maxImageBytes-png.length)),'img','a');
  assert.equal((await run([picture,{kind:'image',name:'x',mimeType:'image/png',data:png.toString('base64')}])).status,413);
  for (const [session,items] of [['a',[a,shared]],['b',[shared]]] as const) {
    await runtime.sessions.appendMessage(session,{id:'m',role:'user',runId:'r',createdAt:new Date().toISOString(),content:items.map(item=>({type:'attachment',uploadId:item.id,bytes:item.bytes,name:item.name,mimeType:item.mimeType}))});
  }
  assert.equal((await discard(a)).status,409);
  assert.equal((await drop()).status,200);
  const remaining=await readdir(root);
  for (const item of [pending,a,picture]) assert.ok(!remaining.includes(item.id) && !remaining.includes(item.id+'.json'));
  for (const item of [shared,b]) assert.deepEqual(await runtime.uploads.lookup(item.id),item);
});
