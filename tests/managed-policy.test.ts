import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createBuiltinPolicy} from '@voidsh/policy';
import {PolicyController, builtinPolicyPlugin} from '../apps/host/src/builtins/policy-plugin.ts';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const {Context}=createRequire(new URL('../apps/host/package.json',import.meta.url))('@deepseek-ai/cordis') as {Context:new()=>ConstructorParameters<typeof PolicyController>[0]};
const write={sessionId:'s',runId:'r',callId:'a',capability:'file.write',normalizedTarget:'local',operation:'write',external:false};
const ask={version:0,enabled:true,mode:'ask'} as const;
const auto={...ask,mode:'yolo',confirmYolo:true} as const;
for(const fault of ['load','reload','evaluate','malformed','unloaded'] as const)test(`已配置策略 ${fault} 绝不降级放行`,async t=>{
  const ctx=new Context();t.after(async()=>{await ctx.fiber.dispose();});
  let unload=async()=>{};
  const p=new PolicyController(ctx,':memory:',(scope,mode)=>{
    unload=async()=>{await scope.fiber.dispose();};
    if(fault==='load'||fault==='reload'&&mode==='read-only')throw Error('private');
    if(fault==='evaluate')return ()=>{throw Error('private');};
    if(fault==='malformed')return ()=>({decision:'allow',reason:''});
    return builtinPolicyPlugin(scope,mode);
  });
  await p.start();
  if(fault!=='load')await p.configure(auto);
  if(fault==='unloaded')await unload();
  if(fault==='reload')await assert.rejects(p.configure({...ask,mode:'read-only',version:1}));
  assert.equal(p.evaluate(write).decision,'deny');
  assert.equal(p.status().effective,'deny');assert.equal(p.status().fault,fault==='malformed'?'evaluate':fault);
  assert(!JSON.stringify(p.status()).includes('private'));
  if(fault==='reload')assert.equal((await p.configure({...ask,version:1})).effective,'ask');
});
test('无插件与只读、询问、自动；自动批准不冒充用户，防漂移、防重放、可撤回',async t=>{
  const ctx=new Context();t.after(async()=>{await ctx.fiber.dispose();});
  const p=new PolicyController(ctx,':memory:');await p.start();
  assert.equal(p.evaluate(write).decision,'ask');
  await assert.rejects(p.configure({...ask,enabled:false}));
  await assert.rejects(p.configure({...ask,mode:'yolo'}));
  await p.configure({...auto,enabled:false});
  assert.equal(p.status().enabled,false);assert.equal(p.evaluate(write).decision,'allow');
  await assert.rejects(p.configure(auto));
  await p.configure({...ask,mode:'read-only',version:1});
  for(const capability of ['plugin.invoke','bash','file.write','pi.approval'])assert.equal(p.evaluate({...write,capability}).decision,'deny');
  assert.equal(p.evaluate({...write,capability:'file.read'}).decision,'allow');
  const events:unknown[]=[];
  const g=createBuiltinPolicy({get:()=>({sessionId:'s'}),since:()=>[],publish:(_,e)=>events.push(e)});
  g.approval.bindProvider(p.evaluate);
  await p.configure({...auto,version:2});
  for(const callId of ['a','b','c']){
    assert(g.interceptor.needsPreparation({...write,callId}));
    assert.equal(g.interceptor.request({...write,callId},{x:1}),null);
  }
  assert.equal(g.interceptor.check(write,{x:1}).kind,'allow');
  assert.equal(g.interceptor.check(write,{x:1}).kind,'deny');
  assert.equal(g.interceptor.check({...write,callId:'b'},{x:2}).kind,'deny');
  await p.configure({...ask,version:3});
  assert.equal(g.interceptor.check({...write,callId:'c'},{x:1}).kind,'deny');
  assert.equal(events.length,0);g.interceptor.releaseRun('r');
});
test('损坏的持久配置拒绝执行，不能被解释为主动关闭',async t=>{
  const ctx=new Context();t.after(async()=>{await ctx.fiber.dispose();});
  const dir=mkdtempSync(join(tmpdir(),'vsh-policy-'));
  const db=new DatabaseSync(join(dir,'policy.sqlite'));
  db.exec("CREATE TABLE policy_settings(id,enabled,mode,version);INSERT INTO policy_settings VALUES(1,0,'invalid',2)");db.close();
  const p=new PolicyController(ctx,dir);await p.start();assert.equal(p.status().fault,'storage');assert.equal(p.evaluate(write).decision,'deny');
});

test('旧 YOLO 策略热改失败，重启后保持拒绝，显式恢复询问才清除故障',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vsh-fault-'));
  const ctx=new Context();t.after(async()=>{await ctx.fiber.dispose();});
  const first=new PolicyController(ctx,dir,(scope,mode)=>{
    if(mode==='read-only')throw Error('failed');
    return builtinPolicyPlugin(scope,mode);
  });
  await first.start();await first.configure(auto);
  await assert.rejects(first.configure({...ask,mode:'read-only',version:1}));
  await first.dispose();
  const second=new PolicyController(ctx,dir);await second.start();
  assert.equal(second.status().fault,'reload');assert.equal(second.evaluate(write).decision,'deny');
  await second.configure({...ask,version:1});await second.dispose();
  const third=new PolicyController(ctx,dir);await third.start();
  assert.equal(third.status().effective,'ask');assert.equal(third.evaluate(write).decision,'ask');
});
