import { DatabaseSync } from 'node:sqlite';
// 同一条合成任务跨 Pi、网关、宿主、工具和本地会话；节点只回放协议，不评价模型推理质量。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { VshRuntime } from '../apps/host/src/runtime.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
// P115：断言失败上下文只从 host.since(id,0) 事件取固定枚举——白名单安全 VSH 错误码、工具成败序列（1/0）、
// 授权决定与终态；不含工具正文、路径、ID、凭据。附 mode、阶段与请求数/预期。
const SAFE_CODES = new Set(['VSH_E_ENGINE_CANCELLED','VSH_E_ENGINE_OUTPUT_LIMIT','VSH_E_ENGINE_UNAVAILABLE','VSH_E_EVENT_RUN_MISMATCH','VSH_E_FORGED_TERMINAL','VSH_E_FS_EXISTS','VSH_E_FS_OUT_OF_ROOTS','VSH_E_FS_VERSION_CONFLICT','VSH_E_GATEWAY_REDIRECT_REFUSED','VSH_E_GATEWAY_STREAM_INTERRUPTED','VSH_E_GATEWAY_TARGET_NOT_ALLOWED','VSH_E_GATEWAY_TIMEOUT','VSH_E_GATEWAY_UNAUTHORIZED','VSH_E_GATEWAY_UNAVAILABLE','VSH_E_HOST_ORIGIN_REJECTED','VSH_E_HOST_UNAUTHENTICATED','VSH_E_LATE_WRITE_REJECTED','VSH_E_POLICY_ARG_MISMATCH','VSH_E_POLICY_DENIED','VSH_E_POLICY_EXPIRED','VSH_E_RUN_NOT_FOUND','VSH_E_STORAGE_WRITE_FAILED','VSH_E_TOOL_FAILED','VSH_E_TOOL_UNKNOWN']);
function safeDiag(host: VshRuntime, id: string, mode: string, phase: string, requests: number, expectedRequests: number): string {
  // P115 退修：decision、status 与终态 reason 同样只出固定枚举，不合法一律映射 unknown。
  const DECISIONS = new Set(['approved','denied','expired','mismatch']);
  const STATUSES = new Set(['queued','running','awaiting_authorization','succeeded','failed','cancelled']);
  const ev = host.since(id,0).map(x => x.event) as {type:string; ok?:boolean; decision?:string; reason?:string; code?:string}[];
  const codes = [...new Set(ev.flatMap(e => [e.code, e.reason].filter((v): v is string => typeof v === 'string' && SAFE_CODES.has(v))))];
  const tools = ev.filter(e=>e.type==='tool_finished').map(e=>e.ok?'1':'0').join('');
  const auth = ev.filter(e=>e.type==='authorization_decided').map(e=>typeof e.decision==='string' && DECISIONS.has(e.decision)?e.decision:'unknown').join(',') || '-';
  const raw = host.status(id);
  const status = typeof raw==='string' && STATUSES.has(raw) ? raw : 'unknown';
  const end = ev.find(e=>e.type==='run_finished');
  const term = end ? `run_finished:${end.reason==null?'ok':typeof end.reason==='string' && SAFE_CODES.has(end.reason)?end.reason:'unknown'}` : 'none';
  return `${mode}/${phase} status=${status} requests=${requests}/${expectedRequests} codes=[${codes.join(',')}] tools=[${tools}] auth=[${auth}] terminal=${term}`;
}
type Body = { messages: {role:string; content:unknown}[]; tools:{function:{name:string;description:string}}[] };
for (const mode of ['stop','legacy-error','legacy-aborted','legacy-foreign','legacy-tool','legacy-shadow','legacy-first','legacy-injected','legacy-tail','legacy-dup-user','legacy-dup-assistant','legacy-dup-identical', 'length', 'missing', 'truncated-call', 'written-cut', 'approved', 'denied','repair','reject-edit','stale-edit','stale-before','read-window','discovery-window','relocate','ambiguous','inline-retry','file-focus','eol-retry','missing-body','null-body','number-body','old-body','new-body','read-path','create-path','edit-path','unicode-focus','multiline-query','numeric-query','interim','interim-cut','interim-write','string-offset','boolean-limit','sigma-focus','deep-repair','preview-long','preview-limit','preview-401','preview-edit','preview-empty-create','preview-empty-edit','preview-space-edit','preview-space-create']) {
  test(`合成代码审阅 → 工具反馈 → 重开追问：${mode}`, {timeout:15000}, async t => {
    const root = mkdtempSync(join(tmpdir(), 'vsh-agent-'));
    const scratch = join(root,'scratch');
    mkdirSync(scratch);
    const fact = `export const build = '${randomUUID()}';\nexport const jobs = 17;`;
    const relocate=mode==='relocate';
    const actual=`build-${randomUUID()}.ts`;
    if (mode !== 'missing') writeFileSync(join(scratch,relocate?actual:'build.ts'), fact);
    const stale = mode.startsWith('stale-');
    const deep=mode==='deep-repair';
    const repair = deep || stale || mode === 'repair' || mode === 'reject-edit';
    const dir = 'src-'+randomUUID();
    const interim=mode.startsWith('interim');
    const draft=`暂估并发数为99，待核实_${randomUUID()}`;
    const sigma=mode==='sigma-focus';
    const unicode=mode==='unicode-focus'||sigma;
    const focus=mode==='file-focus'||unicode;
    const eol=mode==='eol-retry';
    const retryQuery=mode.endsWith('-query');
    const inline=mode==='inline-retry';
    const ambiguous=inline || mode==='ambiguous' || focus || eol || retryQuery;
    const key='live_'+randomUUID().replaceAll('-','')+(sigma?'ΑΣ':'');
    const padding=eol||retryQuery||inline?'\n'.repeat(1+parseInt(key[5]!,16)):'';
    const prefix='/*😀*/ const dev = 17; const ';
    const original=inline?`// limits\r\n${padding}${prefix}${key} = 17;`:`// limits\rconst dev = 17;\r\n${padding}// live${eol?'\r\n':'\n'}${unicode?'/*'+'İ😀'.repeat(160)+'*/':''}const ${key} = 17;`;
    if(ambiguous)writeFileSync(join(scratch,'build.ts'),original);
    if(focus)writeFileSync(join(scratch,'other.ts'),'const live_unrelated = 17;\n'.repeat(500));
    const badPath=mode.endsWith('-path');
    if(badPath)writeFileSync(join(scratch,'42'),'PATH_SENTINEL');
    const pageField=mode==='string-offset'?'offset':mode==='boolean-limit'?'limit':undefined;
    if(pageField)writeFileSync(join(scratch,'page.ts'),'OUTSIDE_PAGE\nTARGET_PAGE');
    const badBody=mode.endsWith('-body') || badPath || !!pageField;
    const resumeWrite=mode==='written-cut';
    const previewCase=mode.startsWith('preview-');
    const sample='jobs = 18;'.padEnd(199,'a')+'😀'+'MIDDLE_PRIVATE'.padEnd(198,'b')+'😀'+'c'.repeat(198)+'😀'+'END_PRIVATE'.padStart(199,'d');
    const space=mode.startsWith('preview-space-'),blankPreview=space||mode.startsWith('preview-empty-');
    const proposed=blankPreview?(space?' \t\r\n　':''):mode==='preview-limit'?'jobs = 18;'.padEnd(398,'a')+'😀':mode==='preview-401'?'jobs = 18;'.padEnd(198,'a')+'😀x😀'+'b'.repeat(198):sample;
    const writing = previewCase || resumeWrite || badBody || ambiguous || repair || (mode === 'approved'||mode==='interim-write') || mode === 'denied';
    const approved = deep || resumeWrite || stale || (mode === 'approved'||mode==='interim-write') || mode === 'repair';
    const target = join(scratch, 'report.ts');
    const expectedCode = fact.replace('17;', '18;');
    const broken = fact.replace('17;', ';');
    const external = broken.replace('build','stamp');
    const nested=dir+'/pkg'.repeat(7);
    const path = deep ? nested+'/'+actual : 'build.ts';
    if(deep){
      mkdirSync(join(scratch,nested),{recursive:true});
      writeFileSync(join(scratch,'build.ts'),'// unrelated');
    }
    if (repair) writeFileSync(join(scratch,path),broken);
    const steps: [string,Record<string,string>][] = [
      ['list',{path:'.'}], ['search',{path:'.',query:'jobs'}], ['read',{path}],
      ['edit',{path,oldText:'jobs = ;',newText:'jobs = 18;'}],
      ['read',{path}],
    ];
    const windowed=mode==='read-window';
    const blobs=['A','B'].map(c=>c+'中'.repeat(10922)+'!');
    const paths=['absent.txt','a.txt','b.txt','tiny.txt','a.txt'];
    if(windowed){
      for(const [i,text] of blobs.entries()){
        assert.equal(Buffer.byteLength(text),32768);
        writeFileSync(join(scratch,paths[i+1]!),text);
      }
      writeFileSync(join(scratch,'tiny.txt'),'x');
      steps.splice(0,steps.length,...paths.map((path):[string,{path:string}]=>['read',{path}]));
    }
    const discovery=mode==='discovery-window';
    if(discovery){
      const scan:[string,Record<string,string>]=['search',{path:'.',query:'FINDME'}];
      writeFileSync(join(scratch,'data.ts'),('FINDME'+'甲'.repeat(200)+'\n').repeat(24));
      writeFileSync(join(scratch,'keep.ts'),blobs[0]!);
      steps.splice(0,steps.length,['list',{path:'absent'}],['list',{path:'.'}],scan,['read',{path:'keep.ts'}],scan,scan,['list',{path:'.'}]);
    }
    const turns = deep ? 7 : pageField ? 4 : discovery ? steps.length+1 : ambiguous ? 6 : relocate ? 4 : windowed ? 6 : repair ? (approved && !stale ? 6 : 5) : approved ? 4 : writing ? 3 : 2;
    const seen: Body[] = [];
    const server = createServer(async (req,res) => {
      let data = '';
      req.setEncoding('utf8');
      for await (const chunk of req) data += chunk;
      const body: Body = JSON.parse(data);
      // 任务断言比较工具正文，计量后缀由 runtime-meter 测试单独验证。
      const tail = body.messages.at(-1);
      if (tail?.role === 'tool' && typeof tail.content === 'string') tail.content = tail.content.replace(/\n\n\[runtime-meter\] [^\n]*$/, '');
      seen.push(body);
      if(mode==='stale-before' && seen.length===4) writeFileSync(join(scratch,path),external);
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      const emit = (delta:unknown, finish_reason:string|null=null) => res.write(`data: ${JSON.stringify({id:'qa',object:'chat.completion.chunk',created:1,model:'mock/agent',choices:[{index:0,delta,finish_reason}]})}\n\n`);
      emit({role:'assistant'});
      if(resumeWrite && seen.length===turns+1 && seen.at(-1)!.messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes('先用可用的只读工具确认'))){
        emit({tool_calls:[{index:0,id:'resume-read',type:'function',function:{name:'read',arguments:JSON.stringify({path:'report.ts'})}}]});
        emit({},'tool_calls');
      } else if(ambiguous && seen.length<turns){
        const reply=String(seen.at(-1)!.messages.at(-1)?.content);
        const normalized=reply.replace(/\r\n?/g,'\n').match(/\/\/ live\nconst live_[a-f0-9]+ = 17;/)?.[0];
        const page=reply.match(/offset=(\d+) limit=(\d+)/);
        const offset=Number(eol||inline?page?.[1]:reply.match(/第\s*\d+、(\d+)\s*行/)?.[1]);
        const line=reply.match(eol?/\/\/ live\r\nconst live_[a-f0-9]+ = 17;/:/const live_[a-f0-9]+(?:ΑΣ)? = 17;/)?.[0];
        const found=reply.match(/(build\.ts):(\d+): \/\/ live/);
        const op=retryQuery?[
          ['search',{path:'.',query:mode==='numeric-query'?17:'// live\nconst'}],
          reply.includes('query') && ['search',{path:'.',query:'// live'}],
          found && ['read',{path:found[1],offset:Number(found[2]),limit:2}],
          line && ['edit',{path,oldText:line,newText:line.replace('17;','18;')}],
          ['read',{path}],
        ][seen.length-1]:[
          eol?['read',{path}]:['search',{path:focus?path:'.',query:sigma?'Σ':'17;'}],
          eol ? normalized && ['edit',{path,oldText:normalized,newText:normalized.replace('17;','18;')}] : (!unicode||line) && ['edit',{path,oldText:'17;',newText:'18;'}],
          offset && ['read',{path,offset,limit:eol||inline?Number(page?.[2]):1}],
          line && ['edit',{path,oldText:line,newText:line.replace('17;','18;')}],
          ['read',{path}],
        ][seen.length-1];
        if(!op)emit({content:'无法确定目标行'},'stop');
        else {
          emit({tool_calls:[{index:0,id:`edit-${seen.length}`,type:'function',function:{name:op[0],arguments:JSON.stringify(op[1])}}]});
          emit({},'tool_calls');
        }
      } else if (relocate && seen.length>1 && seen.length<turns) {
        const feedback=JSON.stringify(seen.at(-1)!.messages.at(-1)?.content);
        const match=feedback.match(/build-[a-f0-9-]+\.ts/)?.[0];
        const list=seen.length===2;
        if(list ? feedback.includes('不存在') : !!match){
          emit({tool_calls:[{index:0,id:`locate-${seen.length}`,type:'function',function:{name:list?'list':'read',arguments:JSON.stringify({path:list?'.':match})}}]});
          emit({},'tool_calls');
        }else emit({content:'无法定位'},'stop');
      } else if(deep && seen.length<turns){
        // 模拟节点只能从协议回包提取随机目录、命中路径与待改文本。
        const out=(i:number)=>String(seen[i]?.messages.at(-1)?.content??'');
        const sub=out(2).match(/^(src-[\da-f-]+)\/\t/m)?.[1];
        const file=out(3).match(/^([^:\n]+\.ts):2:.*jobs/m)?.[1];
        const oldText=out(4).match(/jobs = ;/)?.[0];
        const next=[
          ['search',{path:'.',query:'jobs'}],
          ['已扫描范围内无匹配','超出深度','list'].every(s=>out(1).includes(s)) && ['list',{path:'.'}],
          sub && ['search',{path:sub,query:'jobs'}],
          file && ['read',{path:file}],
          oldText && ['edit',{path:file,oldText,newText:'jobs = 18;'}],
          file && ['read',{path:file}],
        ][seen.length-1];
        if(Array.isArray(next)){
          emit({tool_calls:[{index:0,id:`deep-${seen.length}`,type:'function',function:{name:next[0],arguments:JSON.stringify(next[1])}}]});emit({},'tool_calls');
        }else emit({content:'缺少定位证据'},'stop');
      } else if ((repair || windowed || discovery) && seen.length < turns) {
        const [name,args]=steps[seen.length-1]!;
        emit({tool_calls:[{index:0,id:`repair-${seen.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
        emit({},'tool_calls');
      } else if (seen.length === 1) {
        if(interim)emit({content:draft});
        emit({tool_calls:[{index:0,id:'read-1',type:'function',function:{name:'read',arguments:JSON.stringify({path:'build.ts'})}}]});
        emit({}, mode === 'truncated-call' ? 'length' : 'tool_calls');
      } else if (writing && seen.length < turns) {
        const write = seen.length === 2;
        if(interim)emit({content:`步骤${seen.length}:${draft}`});
        const editBody=mode==='old-body'||mode==='new-body'||(previewCase&&mode.endsWith('-edit'));
        const name=pageField||mode==='read-path'?'read':mode==='edit-path'||editBody?'edit':write?'write':'read';
        const retryPage=pageField&&!write&&String(seen.at(-1)!.messages.at(-1)?.content).includes(pageField);
        const args=previewCase?(editBody?{path,oldText:blankPreview?'jobs = 17;':sample.replace('END_PRIVATE','OLD_PRIVATE'),newText:proposed}:{path:'report.ts',content:proposed}):pageField?{path:'page.ts',offset:!retryPage&&pageField==='offset'?'2':2,limit:!retryPage&&pageField==='limit'?true:1}:mode==='read-path'?{path:42}:mode==='create-path'?{path:false,content:expectedCode}:
          mode==='edit-path'?{path:42,oldText:'PATH_SENTINEL',newText:'BAD'}:editBody?{path,oldText:mode==='old-body'?17:'17',newText:mode==='new-body'?null:'18'}:
          {path:'report.ts', ...(write ? {content:mode==='missing-body'?undefined:mode==='null-body'?null:mode==='number-body'?42:expectedCode} : {})};
        emit({tool_calls:[{index:0,id:`call-${seen.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
        emit({}, 'tool_calls');
      } else {
        const jobs=resumeWrite && seen.length>turns ? String(seen.at(-1)!.messages.at(-1)?.content).match(/jobs = (\d+);/)?.[1] : undefined;
        emit({content:seen.length === turns ? '本轮返回文本' : jobs?`当前并发数：${jobs}`:'追问回复'});
        emit({}, cut && seen.length===turns ? 'length' : 'stop');
      }
      res.end('data: [DONE]\n\n');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    process.env.VSH_AGENT_TEST_KEY = 'local-mock-key';
    t.after(() => {
      server.closeAllConnections(); server.close(); delete process.env.VSH_AGENT_TEST_KEY;
      if (root === join(tmpdir(),root.slice(tmpdir().length+1)) && root.startsWith(join(tmpdir(),'vsh-agent-'))) rmSync(root,{recursive:true,force:true});
    });
    async function boot(port:number) {
      const ctx = new Context();
      let host!: VshRuntime;
      await ctx.plugin((nested:ConstructorParameters<typeof VshRuntime>[0]) => {
        host = new VshRuntime(nested, {fileDiscovery:true,fileRoots:[scratch], backupDir:join(root,'backup'),storeDir:join(root,'store'),readOnlyDemo:!writing && !relocate && !discovery,
          connection:{id:'qa',adapter:'openai-compatible',modelId:'mock/agent',baseUrl:`http://127.0.0.1:${port}/v1`,credentialRef:'VSH_AGENT_TEST_KEY',connectTimeoutMs:3000,streamIdleTimeoutMs:3000}});
      });
      const close = () => ctx.fiber.dispose();
      await host.ready;
      return {host,close};
    }
    let capturedPreview='';
    async function run(host:VshRuntime, prompt:string) {
      const id = await host.startRun(prompt,'review');
      await new Promise<void>((resolve,reject) => host.subscribe(id, ({event}) => {
        if (event.type === 'run_finished') resolve();
        if (event.type === 'authorization_required') setImmediate(() => {
          try {
            if(ambiguous){
              assert.ok((retryQuery?[4]:[2,4]).includes(seen.length));
              assert.equal(event.request.operation,'edit');
              assert.equal(readFileSync(join(scratch,path),'utf8'),original);
              const preview=host.authorizationPreview(event.request.id)!;
              assert.equal(preview.includes(key),eol || seen.length===4);
              assert.ok(host.decide(event.request.id,'approved'));
              return;
            }
            assert.ok(writing && seen.length === (deep?5:repair?4:2) && !existsSync(target));
            if(repair) {
              assert.equal(event.request.operation,'edit');
              assert.equal(readFileSync(join(scratch,path),'utf8'),mode==='stale-before'?external:broken);
            }
            const preview=host.authorizationPreview(event.request.id);
            if(previewCase)capturedPreview=preview??'';
            if(!blankPreview)assert.ok(preview?.includes('jobs = 18;'));
            if(repair) assert.ok(preview?.includes('jobs = ;'));
            if(mode==='stale-before'){
              assert.match(preview!,/重新读取/);
              assert.doesNotMatch(preview!,/[a-f0-9]{64}|stamp/);
            }else if(stale) writeFileSync(join(scratch,path),external);
            assert.ok(host.decide(event.request.id, approved ? 'approved' : 'denied'));
            assert.equal(host.authorizationPreview(event.request.id),null);
            assert.equal(host.decide(event.request.id, 'approved'),false);
          } catch (error) { reject(error); }
        });
      }));
      return id;
    }
    const first = await boot(addr.port);
    const cut = resumeWrite || mode === 'length'||mode==='interim-cut';
    const expected = cut ? 'failed' : 'succeeded';
    let id:string;
    try {
      const indented='\t// 报告构建标记\r\n\treturn "中文😀";  \r\n\r\n';
      id = await run(first.host,mode==='stop'?indented:ambiguous ? '报告构建标记，只把 live 环境的限制从17改成18' : repair ? '找到 jobs 配置，核实语法，改为18并复查，报告构建标记' : '读取 build.ts，报告构建标记与并发数' + (writing ? '，生成并发数为18的 report.ts 并回读' : ''));
      assert.equal(first.host.status(id),expected,safeDiag(first.host,id,mode,'first-status',seen.length,turns));
      assert.equal(seen.length,turns,safeDiag(first.host,id,mode,'first-seen',seen.length,turns));
      if (!writing && !relocate && !discovery) assert.deepEqual(seen[0]!.tools.map(t=>t.function.name),['read']);
      const results = seen[1]!.messages.filter(m=>m.role==='tool');
      assert.equal(results.length,1);
      const output = JSON.stringify(results[0]!.content);
      const events = first.host.since(id,0).map(x=>x.event);
      if(interim){
        for(let i=1;i<turns;i++)assert.ok(JSON.stringify(seen[i]!.messages).includes(i===1?draft:`步骤${i}:${draft}`));
        assert.ok(events.filter(e=>e.type==='text_delta').map(e=>e.delta).join('').includes(draft));
        assert.equal(await first.host.runReply(id),'本轮返回文本');
      }
      const tools = events.filter(e=>e.type==='tool_finished');
      if(ambiguous){
        assert.deepEqual(tools.map(e=>e.ok),retryQuery?(mode==='numeric-query'?[true,true,true,true]:[false,true,true,true,true]):[true,false,true,true,true]);
        if(retryQuery){
          assert.match(output,/query/);assert.doesNotMatch(output,/无匹配|live_/);
          if(mode==='multiline-query')assert.match(output,/单行/);
          const last=4+padding.length;
          assert.equal(seen[3]!.messages.at(-1)?.content,`第 ${last-1}-${last} 行 / 共 ${last} 行，已到结尾\n// live\nconst ${key} = 17;`);
          assert.ok(String(seen[5]!.messages.at(-1)?.content).includes('18;'));
        }else if(eol){
          const diag=String(seen[2]!.messages.at(-1)?.content);
          assert.ok(diag.includes(`offset=${3+padding.length} limit=2`));assert.ok(!diag.includes(key));
          const page=String(seen[3]!.messages.at(-1)?.content);
          assert.doesNotMatch(page,/const dev/);assert.ok(page.endsWith(`// live\r\nconst ${key} = 17;`));
        }else if(inline){
          const diag=String(seen[2]!.messages.at(-1)?.content),row=2+padding.length;
          const source=prefix+key+' = 17;';
          assert.ok(diag.includes(`第 ${row} 行第 ${source.indexOf('17;')+1}、${source.lastIndexOf('17;')+1} 列`),diag);
          assert.ok(!diag.includes(key));assert.match(diag,/重新批准/);
          assert.equal(seen[3]!.messages.at(-1)?.content,`第 ${row}-${row} 行 / 共 ${row} 行，已到结尾\n${source}`);
          assert.ok(String(seen[5]!.messages.at(-1)?.content).includes('18;'));
          assert.equal(new Set(events.filter(e=>e.type==='authorization_required').map(e=>e.request.id)).size,2);
        }else assert.match(output,/build\.ts:4:/);
        if(unicode)assert.ok(output.includes(`const ${key} = 17;`));
        if(focus){
          assert.doesNotMatch(output,/other\.ts|unrelated|截断/);
          assert.equal(readFileSync(join(scratch,'other.ts'),'utf8'),'const live_unrelated = 17;\n'.repeat(500));
        }
        assert.equal(readFileSync(join(scratch,path),'utf8'),original.replace(/17;$/,'18;'));
        assert.equal(events.filter(e=>e.type==='authorization_decided').length,retryQuery?1:2);
        assert.ok(!JSON.stringify(events).includes(key));
      } else if(relocate){
        assert.match(output,/不存在.*路径/);
        assert.doesNotMatch(output,/vsh-agent-|ENOENT/);
        assert.deepEqual(tools.map(e=>e.ok),[false,true,true]);
        assert.ok(JSON.stringify(seen[2]!.messages.at(-1)?.content).includes(actual));
        assert.equal(seen[3]!.messages.at(-1)?.content,fact);
      } else if(discovery){
        assert.deepEqual(tools.map(e=>e.ok),[false,true,true,true,true,true,true]);
        const rows=(i:number)=>seen[i]!.messages.filter(m=>m.role==='tool') as {role:string;content:string;tool_call_id:string}[];
        const prev=rows(5),last=rows(7),hit=prev[2]!.content;
        assert.ok(Buffer.byteLength(hit)>11000 && Buffer.byteLength(hit)<16000);
        assert.match(prev[1]!.content,/data.ts/);
        assert.ok(prev[4]!.content===hit && prev[3]!.content===blobs[0]);
        const before=Buffer.byteLength(prev[1]!.content)+Buffer.byteLength(hit);
        const after=Buffer.byteLength(last[1]!.content)+Buffer.byteLength(last[2]!.content);
        t.diagnostic(`旧目录与首次搜索正文：${before} → ${after} 字节`);
        assert.ok(after<400);
        for(const i of [1,2]){assert.match(last[i]!.content,/已省略/);assert.match(last[i]!.content,/重新搜索/);}
        assert.deepEqual(last[0],rows(1)[0]);
        assert.ok(last[3]!.content===blobs[0] && last[4]!.content===hit && last[5]!.content===hit);
        assert.equal(last[6]!.content,prev[1]!.content);
        assert.deepEqual(last.map(r=>r.tool_call_id),steps.map((_,i)=>`repair-${i+1}`));
        assert.ok(!JSON.stringify(events).includes('甲'.repeat(100)));
      } else if(windowed){
        assert.deepEqual(tools.map(e=>e.ok),[false,true,true,true,true]);
        const rows=(n:number)=>seen[n]!.messages.filter(m=>m.role==='tool') as {role:string;content:string;tool_call_id:string}[];
        const exact=rows(3),over=rows(4),again=rows(5);
        assert.ok(exact[1]!.content===blobs[0] && exact[2]!.content===blobs[1]);
        assert.ok(over[1]!.content.length<150 && over[1]!.content.includes('省略'),'多一字节应仅省略最早的读取正文');
        assert.ok(over[2]!.content===blobs[1] && over[3]!.content==='x');
        assert.ok(again[2]!.content.length<150 && again[2]!.content.includes('省略'));
        assert.ok(again[4]!.content===blobs[0] && again[3]!.content==='x');
        assert.deepEqual(again[0],rows(1)[0]);
        assert.deepEqual(again[1],over[1]);
        assert.deepEqual(again.map(r=>r.tool_call_id),paths.map((_,i)=>`repair-${i+1}`));
        const calls=seen[5]!.messages.filter(m=>m.role==='assistant') as unknown as {tool_calls:{id:string;function:{arguments:string}}[]}[];
        assert.deepEqual(calls.map(m=>[m.tool_calls[0]!.id,JSON.parse(m.tool_calls[0]!.function.arguments)]),paths.map((path,i)=>[`repair-${i+1}`,{path}]));
        assert.ok(!JSON.stringify(events).includes('中'.repeat(100)));
      } else if (deep) {
        const out=(i:number)=>String(seen[i]!.messages.at(-1)?.content);
        assert.ok(!out(1).includes(dir));assert.ok(out(2).includes(dir+'/'));assert.ok(!out(2).includes(actual));
        assert.ok(out(3).includes(path+':2:'));assert.equal(out(4),broken);assert.equal(out(6),expectedCode);
        assert.deepEqual(tools.map(e=>e.ok),[true,true,true,true,true,true]);
        assert.deepEqual(events.filter(e=>e.type==='authorization_decided').map(e=>e.decision),['approved']);
        assert.equal(readFileSync(join(scratch,path),'utf8'),expectedCode);
        assert.equal(readFileSync(join(scratch,'build.ts'),'utf8'),'// unrelated');
      } else if (repair) {
        const feedback=(n:number)=>JSON.stringify(seen[n]!.messages.at(-1)?.content);
        assert.match(output,/build\.ts/);
        assert.match(feedback(2),/build\.ts:2:.*jobs/);
        assert.ok(feedback(3).includes(JSON.stringify(broken).slice(1,-1)));
        assert.deepEqual(tools.map(e=>e.ok),[true,true,true,...(stale?[false]:approved?[true,true]:[])]);
        assert.deepEqual(events.filter(e=>e.type==='authorization_decided').map(e=>e.decision),[approved?'approved':'denied']);
        assert.equal(readFileSync(join(scratch,path),'utf8'),stale?external:approved?expectedCode:broken);
        assert.ok(!JSON.stringify(events).includes('jobs = '));
        if(stale) assert.match(feedback(4),/冲突|变更|变化|修改|改动|VERSION_CONFLICT/);
        else if(approved) assert.ok(feedback(5).includes(JSON.stringify(expectedCode).slice(1,-1)));
      } else {
        assert.equal(output.includes(JSON.stringify(fact).slice(1,-1)),mode==='stop'||mode.startsWith('legacy-')||interim||cut||writing);
        if(previewCase){
          assert.equal(Buffer.from(capturedPreview).toString('utf8'),capturedPreview,'预览不得拆开 emoji');
          assert.equal(readFileSync(join(scratch,path),'utf8'),fact);
          assert.doesNotMatch(JSON.stringify(events),/MIDDLE_PRIVATE|END_PRIVATE|OLD_PRIVATE/);
          const title=capturedPreview.split('\n')[0]!;
          if(blankPreview){
            if(space){assert.match(capturedPreview,/仅含空白.*7 字节/);assert.doesNotMatch(capturedPreview,/将清空|将删除|创建空文件/);}
            else assert.match(title,mode.endsWith('-create')?/创建空文件/:mode.endsWith('-edit')?/将删除匹配原文/:/将清空整个文件/);
            if(mode.endsWith('-edit'))assert.match(capturedPreview,/jobs = 17;/);
            if(!mode.endsWith('-create'))assert.match(capturedPreview,/批准版本/);
            assert.deepEqual(events.filter(e=>e.type==='authorization_decided').map(e=>e.decision),['denied']);
          }
          else if(mode==='preview-limit')assert.ok(capturedPreview.endsWith(proposed));
          else if(mode==='preview-401')assert.ok(capturedPreview.endsWith(proposed.replace('x','\n已截断，全文共 401 个 UTF-16 代码单元，中间省略 1 个\n')));
          else {
            assert.equal(sample.length,800);
            assert.equal(capturedPreview.match(/已截断，全文共 800 个 UTF-16 代码单元，中间省略 402 个/g)?.length,mode==='preview-edit'?2:1);
            assert.match(capturedPreview,/已截断.*END_PRIVATE/s);assert.doesNotMatch(capturedPreview,/MIDDLE_PRIVATE|�|😀/);
            assert.ok(capturedPreview.includes('a'.repeat(189)));assert.ok(capturedPreview.includes('d'.repeat(188)));
            if(mode==='preview-edit')assert.match(capturedPreview,/OLD_PRIVATE.*替换后.*END_PRIVATE/s);
          }
        }
        if(badBody){
          const feedback=String(seen[2]!.messages.at(-1)?.content);
          if(pageField)assert.doesNotMatch(feedback,/TARGET_PAGE|OUTSIDE_PAGE/);
          assert.match(feedback,pageField?new RegExp(pageField):badPath?/path/:mode==='old-body'?/oldText/:mode==='new-body'?/newText/:/content/);
          if(badPath){
            assert.doesNotMatch(feedback,/PATH_SENTINEL/);
            assert.equal(readFileSync(join(scratch,'42'),'utf8'),'PATH_SENTINEL');
            assert.equal(existsSync(join(scratch,'false')),false);
          }
          assert.equal(readFileSync(join(scratch,path),'utf8'),fact);
        }
        if(pageField)assert.equal(seen[3]!.messages.at(-1)?.content,'第 2-2 行 / 共 2 行，已到结尾\nTARGET_PAGE');
        assert.deepEqual(tools.map(e=>e.ok),pageField?[true,true]:approved?[true,true,true]:mode==='truncated-call'?[]:[mode!=='missing']);
      }
      assert.equal(events.filter(e=>e.type==='authorization_required').length,retryQuery?1:ambiguous?2:Number(writing && !badBody));
      assert.equal(events.filter(e=>e.type==='file_change').length,Number(ambiguous || (approved && !stale)));
      assert.equal(existsSync(target),approved && !repair);
      if (approved && !repair) {
        assert.equal(readFileSync(target,'utf8'), expectedCode);
        assert.ok(JSON.stringify(seen[3]!.messages.at(-1)?.content).includes(JSON.stringify(expectedCode).slice(1,-1)));
      }
      assert.equal(events.filter(e=>e.type==='run_finished').length,1);
      assert.equal(first.host.subscriberCount(id),0);
    } finally { await first.close(); }
    const liveCode=expectedCode.replace('18;', '23;');
    const shadow=mode==='legacy-shadow'||mode==='legacy-first';
    const legacy=mode==='legacy-error'||shadow?'error':mode==='legacy-aborted'?'aborted':undefined;
    const excluded=cut||legacy!==undefined;
    // 构造矛盾账条，检查恢复时不修改原始记录、不借用其他会话的终态。
    const db = new DatabaseSync(join(root,'store','sessions.sqlite'));
    const entry = () => db.prepare('SELECT * FROM runs WHERE run_id=?').get(id)!;
    if(resumeWrite){
      assert.equal(entry().status,'failed');assert.equal(entry().reason,'VSH_E_ENGINE_OUTPUT_LIMIT');
      writeFileSync(target,liveCode);
    }else if(cut){
      assert.equal(entry().reason,'VSH_E_ENGINE_OUTPUT_LIMIT');
      db.prepare("UPDATE runs SET status='succeeded',reason=NULL WHERE run_id=?").run(id);
    }
    if(mode.startsWith('legacy-')){
      const rows = db.prepare("SELECT seq,payload FROM messages WHERE session_id='review' ORDER BY seq").all();
      const review = rows.map(row => JSON.parse(String(row.payload)));
      const replies = review.filter(m=>m.runId===id&&m.role==='assistant');
      assert.equal(replies.length,1);assert.equal(replies[0].stopReason,'stop');
      const foreign=mode==='legacy-first'?'0':'foreign';
      db.prepare("INSERT INTO sessions(id,createdAt,updatedAt) SELECT ?,createdAt,updatedAt FROM sessions WHERE id='review'").run(foreign);
      const add = (session:string, m:unknown) => db.prepare('INSERT INTO messages(session_id,payload) VALUES (?,?)').run(session,JSON.stringify(m));
      const content=[{type:'text',text:'FOREIGN_PRIVATE'}];
      if(legacy||mode==='legacy-tool'){
        db.prepare('UPDATE messages SET payload=? WHERE seq=?').run(JSON.stringify({...replies[0],stopReason:legacy??'toolUse'}),rows[review.indexOf(replies[0])]!.seq!);
      }
      if(shadow||(!legacy&&mode!=='legacy-tool'))add(foreign,{...replies[0],stopReason:shadow?'stop':'aborted',content});
      if(mode.startsWith('legacy-dup-')){
        const role=mode==='legacy-dup-user'?'user':'assistant';
        const original=review.find(m=>m.role===role&&m.runId===id);
        add('review',{...original,id:'extra-id',content:mode==='legacy-dup-identical'?original.content:[{type:'text',text:'CONFLICTING_EXTRA'}]});
      }
      if(mode==='legacy-tail'){
        db.exec("INSERT INTO runs VALUES ('foreignRun','foreign','cancelled','VSH_E_ENGINE_CANCELLED',NULL),('foreignBlank','foreign','succeeded',NULL,NULL)");
        for(const runId of ['foreignBlank','foreignRun'])add('review',{runId,id:runId,role:'user',content});
      }
      if(mode==='legacy-injected'){
        db.exec("DELETE FROM messages WHERE session_id='foreign'; UPDATE messages SET session_id='foreign' WHERE session_id='review'");
        for(const role of ['user','assistant'])add('review',{runId:id,role,id:role,stopReason:'stop',content});
        db.prepare("UPDATE runs SET session_id='foreign' WHERE run_id=?").run(id);
      }
      assert.equal(entry().status,'succeeded');
    }
    const snapshot = () => ['runs','messages'].map(table=>db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    const second = await boot(addr.port);
    assert.deepEqual(snapshot(),before);
    db.close();
    try {
      assert.equal(second.host.status(id),legacy==='aborted'?'cancelled':legacy?'failed':expected,safeDiag(second.host,id,mode,'reopen-status',seen.length,turns));
      const events = second.host.since(id,0).map(x=>x.event);
      // 冷读现在保留工具轮次，最终回复对应最后一条 message_end。
      assert.equal(events.findLast(e=>e.type==='message_end')?.stopReason,legacy??(cut?'length':mode==='legacy-tool'?'toolUse':'stop'));
      if(legacy)assert.deepEqual(events.filter(e=>e.type==='run_finished').map(e=>e.reason),[legacy==='aborted'?'VSH_E_ENGINE_CANCELLED':'VSH_E_ENGINE_UNAVAILABLE']);
      if (cut) assert.equal(events.find(e=>e.type==='run_finished')?.reason,'VSH_E_ENGINE_OUTPUT_LIMIT');
      if(mode!=='legacy-dup-assistant')assert.equal(await second.host.runReply(id),'本轮返回文本');
      assert.equal(seen.length,turns,safeDiag(second.host,id,mode,'reopen-seen',seen.length,turns));
      const next = await run(second.host,resumeWrite?'继续核实 report.ts 的并发数':'改写结论');
      assert.equal(second.host.status(next),'succeeded',safeDiag(second.host,next,mode,'followup-status',seen.length,turns+(resumeWrite?2:1)));
      assert.equal(seen.length,turns+(resumeWrite?2:1),safeDiag(second.host,next,mode,'followup-seen',seen.length,turns+(resumeWrite?2:1)));
      if(resumeWrite){
        const resumed=second.host.since(next,0).map(x=>x.event);
        assert.equal(resumed.some(e=>e.type==='file_change'||e.type==='authorization_required'),false);
        assert.deepEqual(resumed.filter(e=>e.type==='tool_finished').map(e=>e.ok),[true]);
        assert.equal(readFileSync(target,'utf8'),liveCode);
        const last=seen.at(-1)!.messages.at(-1)!;
        assert.equal(last.role,'tool');assert.equal(last.content,liveCode);
        assert.equal(await second.host.runReply(next),'当前并发数：23');
        assert.doesNotMatch(JSON.stringify(seen[turns]!.messages),/jobs = (18|23);/);
      }
      assert.equal(existsSync(target),approved && !repair);
      if(mode==='stop')for(const req of seen){
        const content=req.messages.find(m=>m.role==='user')?.content;
        const expected='\t// 报告构建标记\r\n\treturn "中文😀";  \r\n\r\n';
        assert.deepEqual(content,Array.isArray(content)?[{type:'text',text:expected}]:expected);
      }
      // RF-001：只有此前确实发给同一模型的调用与结果才可原样重现。
      // 其他角色及事件仍不得包含工具原文、预览、跨会话或矛盾记录。
      const previous=seen.slice(0,turns).flatMap(body=>body.messages).map(m=>JSON.stringify(m));
      const history = JSON.stringify(seen[turns]!.messages.filter(m=>{
        if(m.role!=='tool' && !('tool_calls' in m)) return true;
        assert.ok(!excluded && previous.includes(JSON.stringify(m)), '工具消息必须与先前模型可见的原文一致');
        return false;
      }));
      const warning='上一轮失败或取消，不能假定操作已回滚；继续前请核实文件现状';
      const systems=JSON.stringify(seen[turns]!.messages.filter(m=>m.role==='system'));
      assert.ok(!history.includes('FOREIGN_PRIVATE'));
      if(mode==='legacy-tail')assert.doesNotMatch(systems,/缺少有效回复|上一轮失败或取消/);
      assert.equal(systems.includes(warning),false);
      assert.equal(JSON.stringify(seen[turns]!.messages.at(-1)).includes(warning),excluded);
      assert.equal(history.split(warning).length,excluded?2:1);
      if(previewCase)assert.doesNotMatch(history,/MIDDLE_PRIVATE|END_PRIVATE|OLD_PRIVATE|中间省略|仅含空白|将清空整个文件|将删除匹配原文|创建空文件/);
      if(pageField)assert.doesNotMatch(history,/TARGET_PAGE|OUTSIDE_PAGE/);
      if(interim){assert.ok(!history.includes(draft));assert.ok(!JSON.stringify(events).includes(draft));}
      assert.ok(!history.includes('CONFLICTING_EXTRA'));
      const retained=!excluded&&mode!=='legacy-injected'&&mode!=='legacy-dup-user'&&mode!=='legacy-dup-assistant';
      if(mode==='legacy-dup-identical')assert.equal(history.split('本轮返回文本').length,2);
      assert.equal(history.includes('本轮返回文本'),retained);
      assert.equal(history.includes('报告构建标记'),retained);
      assert.ok(!history.includes('export const build'));
    } finally { await second.close(); }
  });
}
