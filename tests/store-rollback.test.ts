import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {LocalStore} from '../apps/host/src/session-store.ts';

for(const stage of ['new','append','start','finish','replace','finishAbsent'] as const)test(`存储提交失败不得随下次写入复活：${stage}`,t=>{
  const dir=mkdtempSync(join(tmpdir(),'void-rollback-'));
  t.after(()=>{assert.equal(dirname(dir),tmpdir());assert.ok(basename(dir).startsWith('void-rollback-'));rmSync(dir,{recursive:true,force:true});});
  const store=new LocalStore(dir),sid='__proto__',id='constructor';
  const message=(text:string):Parameters<LocalStore['append']>[1]=>({id:text,role:'user',runId:id,content:[{type:'text',text}],createdAt:'2026-12-31T00:00:00Z'});
  if(stage!=='new')store.append(sid,message('before'));
  if(stage!=='start'&&stage!=='finishAbsent')store.recordRunStart(id,sid);
  if(stage==='replace')store.recordRunFinish(id,'succeeded',undefined,'prior');
  const snap=(s:LocalStore)=>JSON.stringify([s.ids(),s.history(sid),s.journal()]);
  const before=snap(store),live=stage==='append'?store.ensure(sid):undefined;
  const sessions=stage==='new'||stage==='append';
  const locks=Array.from({length:4},(_,i)=>join(dir,`${sessions?'sessions':'runs'}.json.${process.pid}.${i}.tmp`));
  for(const lock of locks)writeFileSync(lock,'occupied',{flag:'wx'});
  assert.throws(()=>sessions?store.append(sid,message('uncommitted')):(stage==='finish'||stage==='finishAbsent')?store.recordRunFinish(id,'succeeded',undefined,'uncommitted'):store.recordRunStart(id,'uncommitted'),{code:'EEXIST'});
  const after=snap(store);assert.equal(snap(new LocalStore(dir)),before);
  if(live)assert.strictEqual(store.ensure(sid),live);
  for(const lock of locks){assert.equal(dirname(lock),dir);assert.equal(readFileSync(lock,'utf8'),'occupied');rmSync(lock);}
  store.append('other',message('later'));store.recordRunStart('other','other');
  const reopened=new LocalStore(dir);
  assert.equal(reopened.history('other').length,1);assert.equal(reopened.runEntry('other')?.status,'running');
  assert.equal(reopened.ids().includes(sid),stage!=='new');
  assert.deepEqual(reopened.history(sid),stage==='new'?[]:[message('before')]);
  const original=JSON.parse(before)[2];
  assert.deepEqual(reopened.runEntry(id),Object.hasOwn(original,id)?original[id]:undefined);
  assert.equal(after,before);if(live)assert.deepEqual(live,[message('before')]);
});
