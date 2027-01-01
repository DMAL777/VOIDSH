import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SQLiteStore} from '../apps/host/src/builtins/services/session-store.ts';
import {historyActions} from '../apps/host/src/history-actions.ts';
import type {VshRuntime} from '../apps/host/src/runtime.ts';
test('分支只复制完成文本，原会话不变；并发与重启无法重复重试',async()=>{
 const path=mkdtempSync(join(tmpdir(),'voidsh-branch-'));
 let db=new SQLiteStore(path),calls=0;
 await db.createSession('a');
 for(const run of ['ok','bad']){
   await db.recordRunStart(run,'a');
   for(const role of (run==='ok'?['user','assistant']:['user']) as ('user'|'assistant')[]) await db.appendMessage('a',{role,id:run+role,createdAt:new Date().toISOString(),runId:run,content:[{type:'text',text:run+role}]});
   await db.recordRunFinish(run,run==='ok'?'succeeded':'failed');
 }
 const rt={get sessions(){return db;},newSessionId:()=> 'b',connections:()=>[{id:'m'}],sessionSnapshot:async()=>({runs:db.readSessionRuns('a').map(r=>({...r,events:[]})),messages:(await db.history('a')).map(m=>({...m,runStatus:db.readRun(m.runId!)?.status}))}),startRun:async()=>{calls++;return 'new';}} as unknown as VshRuntime;
 const before=await db.history('a');
 assert.deepEqual(await historyActions(rt,'a',{action:'branch',messageId:'baduser'}),{destination:'b',draft:'baduser'});
 assert.deepEqual(await db.history('a'),before);assert.equal((await db.history('b')).length,2);
 const body={action:'retry',confirmed:true,runId:'bad',connection:'m'};
 assert.equal(await historyActions(rt,'a',{...body,confirmed:false}),undefined);
 await Promise.all([historyActions(rt,'a',body),historyActions(rt,'a',body)]);assert.equal(calls,1);
 db.close();db=new SQLiteStore(path);
 assert.deepEqual(await historyActions(rt,'a',body),{runId:'new'});assert.equal(calls,1);
 assert.deepEqual(db.branchLinks(),[{id:'b',parent:'a'}]);await db.deleteSession('a');assert.equal((await db.history('b')).length,2);db.close();
});
