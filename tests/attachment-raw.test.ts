import test from 'node:test';
import assert from 'node:assert/strict';
import {UploadStore} from '../apps/host/src/builtins/services/uploads.ts';

test('任意附件支持无损字节分页，自动解析失败回落原始数据，禁止跨会话读取',async t=>{
  const store=new UploadStore();
  t.after(()=>store.dispose());
  const ctx={callId:'test',runId:'test',signal:new AbortController().signal};
  for (const name of ['unknown','无后缀.bin','文档.pdf','损坏.xlsx','图.png','文件.md','空文件']) {
    const bytes=name==='空文件'?Buffer.alloc(0):name==='文件.md'?Buffer.from('中文文本'):Buffer.from(Array.from({length:27653},(_,i)=>i%256));
    if(name==='图.png') Buffer.from('89504e470d0a1a0a','hex').copy(bytes);
    const file=await store.save((async function*(){yield bytes;})(),name,'s');
    const tool=store.tool([file],'s',new Map());
    const id=file.id;
    assert.ok(tool.validate!({id,length:12001}));
    assert.equal((await store.tool([file],'other',new Map()).execute({id,mode:'raw'},ctx)).ok,false);
    const chunks:Buffer[]=[];
    let start:number|null=1;
    while(start!==null){
      const args:Record<string,unknown>={id,mode:'raw',start,length:11111};
      assert.equal(tool.validate!(args),undefined);
      const result=await tool.execute(args,ctx);
      assert.ok(result.ok);
      const page=JSON.parse(result.content);
      assert.equal(page.start,start);
      chunks.push(Buffer.from(page.data,'base64'));
      start=page.next;
    }
    assert.deepEqual(Buffer.concat(chunks),bytes);
    if(bytes.length>12000 && name!=='图.png') {
      const auto=await tool.execute({id:name},ctx);
      assert.ok(auto.ok);
      assert.equal(JSON.parse(auto.content).data,bytes.subarray(0,12000).toString('base64'));
    }
  }
});
