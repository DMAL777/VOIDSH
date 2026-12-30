// 独立运行：node tests/s01-accept.mjs auth|history|isolation|interrupt|restart|recovery|write
// write 变异只在独立副本中用 S01_MUTATE=1；history/restart 是 S02/S03 的红测。
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire,registerHooks} from 'node:module';
const mode=process.argv[2], marker=randomUUID(), answer=randomUUID();
const seen=[], root=mkdtempSync(join(tmpdir(),'void-s01-'));
const mock=createServer(async(req,res)=>{
  let body=''; for await(const b of req) body+=b;
  const q=JSON.parse(body);
  seen.push({messages:q.messages,placeholder:req.headers.authorization==='Bearer local-mock-key'});
  if(mode==='readonly'){
    assert.deepEqual(q.tools.map(t=>t.function.name),['file.read']);
    if(!q.messages.some(m=>m.role==='tool')){
      const write=q.messages.some(m=>JSON.stringify(m.content).includes('DENY_WRITE'));
      const call={index:0,id:'s04',type:'function',function:{name:write?'file.write.new':'file.read',arguments:JSON.stringify(write?{path:'forbidden.txt',content:'denied'}:{path:'../outside.txt'})}};
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      for(const [delta,finish_reason] of [[{role:'assistant',tool_calls:[call]},null],[{},'tool_calls']])res.write(`data: ${JSON.stringify({id:'chatcmpl-test',created:1700000000,model:q.model,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`);
      res.end('data: [DONE]\n\n');return;
    }
  }
  if(mode==='recovery' && seen.length===3){
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const call={index:0,id:'s03pending',type:'function',function:{name:'file.write.new',arguments:JSON.stringify({path:'s03.txt',content:'never-write-qa'})}};
    for(const [delta,finish_reason] of [[{role:'assistant',tool_calls:[call]},null],[{},'tool_calls']])res.write(`data: ${JSON.stringify({id:'chatcmpl-a',created:1700000000,model:q.model,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`);
    res.end('data: [DONE]\n\n');return;
  }
  if(mode==='interrupt' && seen.length===1){res.writeHead(401);res.end('{}');return;}
  if(mode==='interrupt' && seen.length===2){req.socket.destroy();return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  if(mode==='interrupt' && seen.length===3){
    res.write(`data: ${JSON.stringify({id:'partial',created:1700000000,model:q.model,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'PARTIAL'},finish_reason:null}]})}\n\n`);return;
  }
  for(const [delta,finish_reason] of [[{role:'assistant',content:answer},null],[{},'stop']])
    res.write(`data: ${JSON.stringify({id:'chatcmpl-test',created:1700000000,model:q.model,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`);
  res.end('data: [DONE]\n\n');
});
mock.listen(0,'127.0.0.1'); await once(mock,'listening');
const mockPort=mock.address().port, baseUrl=`http://127.0.0.1:${mockPort}/v1`;
const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
const port=reserve.address().port;await new Promise(r=>reserve.close(r));
const url=`http://127.0.0.1:${port}`;
const custom={VSH_MODEL_BASE_URL:baseUrl,VSH_MODEL_ID:'audit-model',VSH_CONNECTION_ID:'audit',VSH_MOCK_SCENARIOS:'0'};
const valid={...custom,VSH_MODEL_KEY:'synthetic'};
async function host(settings,check){
  const args=['apps/host/src/main.ts'];
  if(mode==='recovery' && process.env.S01_MUTATE==='1'){
    const hook=`import {registerHooks} from 'node:module';registerHooks({load(url,c,next){const r=next(url,c);if(!url.endsWith('/apps/host/src/runtime.ts'))return r;let n=0;const source=String(r.source).replaceAll('this.sessions.append(session,',()=>{n++;return 'void(session,'});if(n!==2)throw Error('mutation mismatch');console.log('history mutation hits',n);return {...r,source}}})`;
    args.unshift('--import','data:text/javascript,'+encodeURIComponent(hook));
  }
  const child=spawn(process.execPath,args,{env:{SystemRoot:process.env.SystemRoot,VSH_PORT:String(port),VSH_MOCK_PORT:String(mockPort),VSH_WORKSPACE_ROOT:root,...settings},stdio:['ignore','pipe','pipe']});
  let logs=''; for(const s of [child.stdout,child.stderr])s.on('data',b=>logs+=b);
  const closed=once(child,'close');
  try {
    for(let i=0;i<150&&!logs.includes(url)&&child.exitCode===null;i++)await delay(40);
    assert.ok(logs.includes(url),'宿主未就绪');
    const page=await fetch(url);assert.equal(page.status,200);
    const cookie=page.headers.get('set-cookie').split(';')[0];await page.text();
    async function api(path,body){
      const r=await fetch(url+'/api/runs'+path,{method:body?'POST':'GET',headers:{cookie,'x-vsh-token':cookie.split('=')[1],'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
      assert.equal(r.status<300,true);return r.json();
    }
    async function run(prompt,session='web'){
      const {runId}=await api('',{session,prompt});
      for(let i=0;i<100;i++){const row=await api('/'+runId);if(['succeeded','failed','cancelled'].includes(row.status))return row;await delay(30)}
      assert.fail('未终止');
    }
    return await check(run,api,(path,body)=>api('/..'+path,body));
  }finally{if(child.exitCode===null)child.kill();await closed;}
}
try{
  if(mode==='readonly'){
    const fs=await import('node:fs');fs.writeFileSync(join(root,'outside.txt'),marker);
    await host({...valid,VSH_DEMO_READONLY:'1'},async run=>{
      for(const q of ['DENY_READ','DENY_WRITE']){
        const row=await run(q,q);assert.deepEqual(row.pending,[]);
        assert.ok(!JSON.stringify(row).includes(marker));
        console.log(q,row.status,row.events.filter(x=>x.event.type==='tool_finished').map(x=>x.event.ok));
      }
    });
    assert.equal(seen.length,4);
    for(const i of [1,3]){const result=seen[i].messages.find(m=>m.role==='tool');assert.ok(result);assert.match(JSON.stringify(result.content),i===1?/路径不在允许根内/:/file\.write\.new not found/);assert.ok(!JSON.stringify(result).includes(marker))}
    assert.deepEqual(fs.readdirSync(join(root,'scratch')),[]);
  }else if(mode==='auth'){
    for(const settings of [custom,{...custom,VSH_MODEL_KEY:'   '},{...custom,VSH_MOCK_SCENARIOS:'1'},{}]){
      const row=await host(settings,run=>run(marker));
      console.log('拒绝检查',row.status,seen.length,seen[0]?.placeholder);
      assert.equal(seen.length,0,'缺凭据仍发出模型请求');assert.equal(row.status,'failed');
      assert.match(JSON.stringify(row),/UNAUTHORIZED|鉴权|凭据/);
    }
    for(const settings of [valid,{VSH_MOCK_SCENARIOS:'1'}])assert.equal((await host(settings,run=>run(marker))).status,'succeeded');
    assert.deepEqual(seen.map(x=>x.placeholder),[false,true]);
  }else if(mode==='history'){
    await host(valid,async run=>{for(const q of [marker,'我说的标记是什么？'])assert.equal((await run(q)).status,'succeeded')});
    assert.equal(seen.length,2);const messages=seen[1].messages.filter(x=>x.role!=='system');
    console.log('第二轮角色',messages.map(x=>x.role));
    assert.ok(messages[0]?.role==='user'&&JSON.stringify(messages[0].content).includes(marker),'缺首轮用户历史');
    assert.ok(messages[1]?.role==='assistant'&&JSON.stringify(messages[1].content).includes(answer),'缺首轮助手历史');
    assert.equal(messages[2]?.role,'user');
  }else if(mode==='interrupt'){
    await host(valid,async(run,api)=>{
      for(const q of ['bad-key','disconnect']){
        const row=await run(q);assert.equal(row.status,'failed');
        assert.equal(row.events.filter(x=>x.event.type==='run_finished').length,1);
      }
      const {runId}=await api('',{session:'web',prompt:'cancel'});
      for(let i=0;i<100;i++){
        const row=await api('/'+runId);
        if(JSON.stringify(row.events).includes('PARTIAL'))break;
        await delay(20);
      }
      assert.match(JSON.stringify((await api('/'+runId)).events),/PARTIAL/);
      assert.equal((await api('/'+runId+'/cancel',{})).cancelled,true);
      const next=await run(marker);assert.equal(next.status,'succeeded');
      const old=await api('/'+runId);assert.equal(old.status,'cancelled');
      assert.equal(old.events.filter(x=>x.event.type==='run_finished').length,1);
      assert.equal(seen.length,4);assert.deepEqual(seen.map(x=>x.messages.filter(m=>m.role!=='system').map(m=>m.role)),[['user'],['user'],['user'],['user']]);
      assert.ok(!/bad-key|disconnect|PARTIAL|cancel/.test(JSON.stringify(seen[3].messages.filter(m=>m.role!=='system'))));
    });
  }else if(mode==='isolation'){
    const other=randomUUID(), follow=randomUUID();
    await host(valid,async run=>{
      for(const [q,s] of [[marker,'web'],[other,'other'],[follow,'web']])assert.equal((await run(q,s)).status,'succeeded');
    });
    assert.equal(seen.length,3);
    const turns=seen.map(x=>x.messages.filter(m=>m.role!=='system'));
    assert.deepEqual(turns.map(ms=>ms.map(m=>m.role)),[['user'],['user'],['user','assistant','user']]);
    assert.ok(!JSON.stringify(seen[1]).includes(marker)&&!JSON.stringify(seen[2]).includes(other));
    for(const [i,v] of [marker,answer,follow].entries())assert.ok(JSON.stringify(turns[2][i].content).includes(v));
  }else if(mode==='recovery'){
    const second=randomUUID(),third=randomUUID();let pendingId,approval;
    await host(valid,async(run,api)=>{
      for(const prompt of [marker,second])assert.equal((await run(prompt)).status,'succeeded');
      pendingId=(await api('',{session:'web',prompt:'pending-qa'})).runId;
      for(let i=0;i<100;i++){approval=(await api('/'+pendingId)).pending[0]?.id;if(approval)break;await delay(20)}
      assert.ok(approval,'没有到达待授权点');
    });
    await host(valid,async(run,api,other)=>{
      assert.equal((await fetch(url+'/api/sessions')).status,401);
      const list=await other('/sessions');assert.ok(list.sessions.includes('web'),'重启后历史缺失：会话列表无 web');
      const {messages}=await other('/sessions/web');
      assert.deepEqual(messages.slice(0,4).map(m=>m.content[0].text),[marker,answer,second,answer],'重启后历史缺失');
      const old=await api('/'+pendingId);assert.ok(['failed','interrupted'].includes(old.status));assert.deepEqual(old.pending,[]);
      assert.equal((await other('/authorizations/'+approval,{decision:'approved'})).decided,false);
      assert.equal(seen.length,3,'启动时重放');assert.equal((await run(third)).status,'succeeded');
      const turns=seen[3].messages.filter(m=>m.role!=='system');assert.equal(turns.length,5);
      for(const [i,v] of [marker,answer,second,answer,third].entries())assert.ok(JSON.stringify(turns[i].content).includes(v),'模型历史缺失');
    });
    const fs=await import('node:fs');assert.ok(!fs.existsSync(join(root,'scratch','s03.txt')));
    for(const n of fs.readdirSync(root,{recursive:true})){const p=join(root,n);if(fs.statSync(p).isFile())assert.doesNotMatch(fs.readFileSync(p,'utf8'),/never-write-qa|synthetic|Bearer /)}
  }else if(mode==='restart'){
    const first=await host(valid,run=>run(marker));assert.equal(first.status,'succeeded');assert.ok(first.runId);
    const old=await host(valid,(_,api)=>api('/'+first.runId));console.log('重启旧任务',old.status,old.events.length);
    assert.equal(old.status,'succeeded','进程重启后旧任务缺失');assert.ok(JSON.stringify(old.events).includes(answer),'旧回复丢失');
  }else if(mode==='write'){
    let hits=0;
    if(process.env.S01_MUTATE==='1')registerHooks({load(url,ctx,next){const r=next(url,ctx);if(!url.endsWith('/apps/host/src/runtime.ts'))return r;
      const source=String(r.source).replaceAll('this.sessions.append(session,',()=>{hits++;return 'void(session,'});return {...r,source}}});
    const {VshRuntime}=await import('../apps/host/src/runtime.ts');
    if(process.env.S01_MUTATE==='1'){assert.equal(hits,2);console.log('禁用宿主历史写入',hits)}
    const {Context}=createRequire(new URL('../apps/host/package.json',import.meta.url))('@deepseek-ai/cordis');
    const ctx=new Context();process.env.S01_LOCAL='synthetic';let rt;
    try{
      await ctx.plugin(c=>{rt=new VshRuntime(c,{fileRoots:[root],backupDir:join(root,'backup'),connection:{id:'a',baseUrl,adapter:'openai-compatible',modelId:'audit-model',credentialRef:'S01_LOCAL',connectTimeoutMs:2000,streamIdleTimeoutMs:2000}})});
      const id=rt.startRun(marker,'web');for(let i=0;i<100&&rt.status(id)!=='succeeded';i++)await delay(30);
      assert.equal(rt.status(id),'succeeded');const rows=rt.history('web');
      assert.equal(rows.length,2,'宿主会话历史缺失');assert.deepEqual(rows.map(m=>[m.runId,m.role,m.content[0].text]),[[id,'user',marker],[id,'assistant',answer]]);
    }finally{await ctx.fiber.dispose()}
  }else assert.fail('未知测试');
  console.log(mode,'PASS');
}finally{mock.closeAllConnections();mock.close()}
