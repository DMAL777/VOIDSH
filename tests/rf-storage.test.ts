import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';
import { buildHistory } from '../apps/host/src/history.ts';
import { expandHistory, closeTranscript, visibleMessage } from '../packages/engine-pi/src/index.ts';
import { checkpointFor,digest,historyTokens } from '../apps/host/src/builtins/services/compaction.ts';

const model='same';
const user={role:'user',content:'原始任务',timestamp:1};
const tool={role:'assistant',api:'anthropic-messages',provider:'test',model:'demo',stopReason:'toolUse',content:[{type:'thinking',thinking:'只在本端点',thinkingSignature:'signature'},{type:'toolCall',id:'a',name:'read',arguments:{path:'demo'}}]};
const result={role:'toolResult',toolCallId:'a',toolName:'read',isError:false,content:[{type:'text',text:'模型可见的工具结果'}],details:{raw:'不可保存的原始输出'}};
const rows=closeTranscript([user,tool,result].map(m=>visibleMessage(m)!),true,[]).map((m,index)=>({index,json:JSON.stringify(m)}));
const seal={model,count:rows.length,status:'cancelled' as const};
async function setup(t:test.TestContext){
  const dir=mkdtempSync(join(tmpdir(),'voidsh-rf-store-'));
  const path=join(dir,'sessions.sqlite');
  const db=new SQLiteStore(dir);
  t.after(async()=>{await db.close();rmSync(dir,{recursive:true,force:true});});
  await db.createSession('s');
  await db.recordRunStart('r','s');
  await db.appendMessage('s',{role:'user',runId:'r',id:'q',content:[{type:'text',text:user.content}],createdAt:new Date().toISOString()});
  const history=async()=>buildHistory(await db.history('s'),'s','new',()=>({sessionId:'s',status:'cancelled'}),[],db.readTranscript.bind(db)).history;
  return {dir,path,db,history};
}

test('RF T11/T12 同端点保真，异端点不传签名与工具正文，摘要和撤销按组保留',async t=>{
  const {db,history}=await setup(t);
  await db.recordRunFinish('r','cancelled');
  db.writeTranscript('r',rows,seal);
  const pair=await history();
  assert.equal(pair.length,2);
  assert.doesNotMatch(JSON.stringify(expandHistory(pair,'other')),/signature|只在本端点|工具结果/);
  const native=JSON.stringify(expandHistory(pair,model));
  assert.match(native,/signature.*模型可见的工具结果/);
  assert.doesNotMatch(native,/不可保存/);
  assert.ok(historyTokens(pair)>historyTokens(pair.map(m=>({...m}))));
  const cp={count:2,sourceCount:2,summary:'已核实',digest:digest(pair),id:'x',timestamp:new Date().toISOString(),firstKeptEntryId:'',tokensBefore:100};
  db.saveCompact('s',cp);
  assert.equal(checkpointFor(pair,db.latestCompact('s'))?.count,2);
  assert.equal(checkpointFor(pair,{...cp,count:1}),undefined);
  db.undoCompact('s');
  assert.equal(db.latestCompact('s'),undefined);
  assert.equal(JSON.stringify(expandHistory(await history(),model)),native);
});

test('RF T16/T17 旧表升级与旧版读取、跨会话隔离和删除级联',async t=>{
  const {db,dir,path}=await setup(t);
  await db.recordRunFinish('r','cancelled');
  await db.close();
  const legacy=new DatabaseSync(path);
  legacy.exec('DROP TABLE run_transcript');
  legacy.close();
  const upgraded=new SQLiteStore(dir);
  const inspect=new DatabaseSync(path,{readOnly:true});
  try {
    assert.equal(upgraded.readTranscript('s','r'),undefined);
    upgraded.writeTranscript('r',rows,seal);
    assert.ok(upgraded.readTranscript('s','r'));
    assert.equal(upgraded.readTranscript('other','r'),undefined);
    for(const table of ['messages','runs','run_events','tool_traces','approvals']) assert.doesNotMatch(JSON.stringify(inspect.prepare(`SELECT * FROM ${table}`).all()),/工具结果|signature/);
    assert.equal(inspect.prepare('SELECT status FROM runs').get()?.status,'cancelled');
    await upgraded.deleteSession('s');
    assert.equal(inspect.prepare('SELECT count(*) n FROM run_transcript').get()?.n,0);
  } finally { inspect.close(); await upgraded.close(); }
});

test('RF T18 写入失败回滚，未封口、缺行和进程中断记录不得进入请求',async t=>{
  const {db,history,path,dir}=await setup(t);
  db.writeTranscript('r',rows.slice(0,1));
  assert.throws(()=>db.writeTranscript('r',[rows[1]!,{index:2,json:'{'}],seal));
  const inspect=new DatabaseSync(path,{readOnly:true});
  try {assert.equal(inspect.prepare('SELECT count(*) n FROM run_transcript').get()?.n,1);} finally {inspect.close();}
  assert.deepEqual(await history(),[]);
  await db.recordRunStart('gap','s');
  await db.recordRunFinish('gap','cancelled');
  db.writeTranscript('gap',rows.slice(1),seal);
  assert.equal(db.readTranscript('s','gap'),undefined);
  assert.throws(()=>db.writeTranscript('gap',rows,seal));
  await db.close();
  const reboot=new SQLiteStore(dir);
  try {reboot.recoverInterrupted();assert.equal(reboot.readRun('r')?.status,'failed');assert.equal(reboot.readTranscript('s','r'),undefined);} finally {await reboot.close();}
});
