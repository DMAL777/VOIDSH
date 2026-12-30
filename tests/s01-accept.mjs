// 独立运行：node tests/s01-accept.mjs auth|history|restart|write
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
  res.writeHead(200,{'Content-Type':'text/event-stream'});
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
  const child=spawn(process.execPath,['apps/host/src/main.ts'],{env:{SystemRoot:process.env.SystemRoot,VSH_PORT:String(port),VSH_MOCK_PORT:String(mockPort),VSH_WORKSPACE_ROOT:root,...settings},stdio:['ignore','pipe','pipe']});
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
    async function run(prompt){
      const {runId}=await api('',{session:'web',prompt});
      for(let i=0;i<100;i++){const row=await api('/'+runId);if(['succeeded','failed','cancelled'].includes(row.status))return row;await delay(30)}
      assert.fail('未终止');
    }
    return await check(run,api);
  }finally{if(child.exitCode===null)child.kill();await closed;}
}
try{
  if(mode==='auth'){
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
