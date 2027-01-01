import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { PiEngine } from '@voidsh/engine-pi';
import { ModelGateway } from '@voidsh/model-gateway';
import { ContextWorkspace } from '../apps/host/src/builtins/services/context-workspace.ts';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';

for (const code of [200,400,503]) test(`工作上下文：真实 Pi 经网关 ${code}，仅替换旧轮并按版本确认`,async t=>{
  const store=new SQLiteStore();t.after(()=>store.close());await store.createSession('s');
  let rollback=false;
  const work=new ContextWorkspace(store,'s',()=>{rollback=true;},assert.fail);
  const tool=work.tool();
  const history=[{role:'user' as const,text:'旧内容'.repeat(100)},{role:'assistant' as const,text:'已处理'},
    {role:'user' as const,text:'最近需求'},{role:'assistant' as const,text:'保留此轮'}];
  work.begin(history,['one','two']);
  const bodies:string[]=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const data of req)raw+=data;bodies.push(raw);
    if(bodies.length>1 && code!==200){res.writeHead(code,{'content-type':'application/json'});res.end('{"error":{"message":"invalid"}}');return;}
    const call={index:0,id:'call1',type:'function',function:{name:tool.name,arguments:JSON.stringify({summary:'保留目标',keep:1})}};
    const delta=bodies.length===1?{role:'assistant',tool_calls:[call]}:{role:'assistant',content:'完成'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'m',object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:bodies.length===1?'tool_calls':'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
  const addr=server.address();assert.ok(addr && typeof addr!=='string');
  const gw=new ModelGateway({resolveCredential:()=>undefined});
  gw.addConnection({id:'c',adapter:'openai-compatible',modelId:'local',noAuth:true,credentialRef:'none',baseUrl:`http://127.0.0.1:${addr.port}/v1/`,connectTimeoutMs:2000,streamIdleTimeoutMs:2000});
  const engine=new PiEngine({model:gw.buildModel('c'),streamFn:gw.streamFnFor('c',undefined,s=>{if(s>=400)work.response(s);}),
    status(){},emit(e){if(e.type==='message_end' && ['stop','toolUse'].includes(e.stopReason))work.response(200);},gatewayFailure:()=>undefined,beforeStep:()=>bodies.length<2,
    transformContext:async m=>work.project(m),toolDescriptors:()=>[tool],validateRawArgs:()=>undefined,beforeToolCall:async()=>undefined,
    runTool:async(runId,callId,_,args,signal)=>tool.execute(args,{runId,callId,signal}),
  });
  await engine.run({runId:'r',sessionId:'s',history,prompt:'当前要求',systemPrompt:'不可改动'},new AbortController().signal);
  assert.ok(bodies[1]);assert.match(bodies[0]!,/旧内容/);assert.ok(!bodies[1].includes("旧内容"));
  for(const text of ['不可改动','当前要求','最近需求','保留此轮','以下为历史摘要','保留目标'])assert.ok(bodies[1].includes(text));
  assert.equal(rollback,code===400);assert.equal(!!store.latestCompact('s'),code!==400);assert.equal(!!store.pendingCompact('s'),code===503);
});
