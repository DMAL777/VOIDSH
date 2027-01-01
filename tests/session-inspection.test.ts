import {test} from 'node:test';
import assert from 'node:assert/strict';
import {contextReport,SessionDiagnostics} from '../apps/host/src/session-inspection.ts';
import type {VshRuntime} from '../apps/host/src/runtime.ts';

test('历史估算不把失败轮当成当前上下文，窗口取所选模型',async()=>{
 const rt={historyWithStatus:async()=>['user','assistant'].map((role,i)=>({role,id:String(i),runId:'x',runStatus:'failed',content:[{type:'text',text:'敏感信息'}]})),sessions:{},connections:()=>[{id:'test',providerId:'p',modelId:'m'}],modelSettings:async()=>({providers:[{id:'p',metadata:{m:{contextWindow:12345}}}]})} as unknown as VshRuntime;
 assert.deepEqual(await contextReport(rt,'a','test'),{tokens:0,window:12345,source:'configured',canUndo:false});
 assert.equal((await contextReport(rt,'a','unknown')).window,null);
});
test('插件诊断按会话隔离，限制条数，清理后消失',()=>{
 const log=new SessionDiagnostics(); for(let i=0;i<50;i++)log.pluginFailure('a');
 assert.equal(log.report('a',[]).entries.length,20);assert.equal(log.report('b',[]).entries.length,0);
 log.clear('a');assert.equal(log.report('a',[]).entries.length,0);
});
