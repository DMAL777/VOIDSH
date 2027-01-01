import test from 'node:test';
import { createServer } from 'node:http';
import { HostHttp } from '../apps/host/src/http.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { VshRuntime } from '../apps/host/src/runtime.ts';
import { openPi, type PiExtension } from '../apps/host/src/adapters/pi-events.ts';
import { PiRequests } from '../apps/host/src/adapters/pi-requests.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
async function host(ext: PiExtension, storeDir?: string) {
  const scratch = mkdtempSync(path.join(os.tmpdir(),'voidsh-dialog-'));
  const root = new Context();
  let runtime!: VshRuntime;
  await root.plugin((nested: ConstructorParameters<typeof VshRuntime>[0]) => {
    runtime = new VshRuntime(nested, {
      connection: { id:'mock', adapter:'openai-compatible', baseUrl:'http://127.0.0.1:1/v1', modelId:'mock/stream', credentialRef:'VSH_TEST_KEY', connectTimeoutMs:4000, streamIdleTimeoutMs:4000 },
      fileRoots:[scratch], backupDir:path.join(scratch,'.backup'),
      ...(storeDir ? { storeDir } : {}), piExtensions: [ext],
      services: { engine: ports => ({ abort() {}, async run() {
        await ports.piEvent?.({ type:'agent_start' });
        return { status:'succeeded', text:'done' };
      } }) },
    });
  });
  await runtime.ready;
  return { runtime, async stop() { runtime.dispose(); await root.fiber.dispose(); rmSync(scratch,{recursive:true,force:true}); } };
}
async function pending(runtime: VshRuntime) {
  for (let i = 0; i < 200; i++) {
    const item = runtime.piRequests('demo')[0];
    if (item) return item;
    await delay(5);
  }
  throw Error('未收到 Pi 请求');
}

test('Pi HTTP 同时等待空闲命令、查询待决和回答，校验令牌与过期请求', async t => {
  const { runtime, stop } = await host(pi => pi.registerCommand('ask', {handler:(_,ctx) => ctx.ui.input('输入')}));
  let handler: HostHttp;
  const server = createServer((req,res) => void handler.handle(req,res));
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { server.closeAllConnections(); server.close(); await stop(); });
  const port = (server.address() as {port:number}).port;
  handler = new HostHttp(runtime,{ host:'127.0.0.1', port, webRoot:path.resolve('apps/web/public') });
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base+'/');
  const cookie = home.headers.get('set-cookie')!.split(';')[0]!;
  await home.text();
  const {token} = await (await fetch(base+'/api/bootstrap',{headers:{cookie}})).json() as {token:string};
  const headers = {cookie,'x-vsh-token':token,'content-type':'application/json'};
  const url = base+'/api/sessions/demo/pi/requests';
  assert.equal((await fetch(url)).status,401);
  const command = fetch(base+'/api/pi/command',{ method:'POST',headers,body:JSON.stringify({session:'demo',name:'ask',args:''}) });
  const item = await pending(runtime);
  assert.deepEqual(await (await fetch(url,{headers:{cookie}})).json(), {requests:[item]});
  const answer = (value:unknown, authorized=true) => fetch(`${url}/${item.id}`,{
    method:'POST',headers:authorized ? headers : {cookie},body:JSON.stringify({value}),
  });
  assert.equal((await answer('x',false)).status,401);
  assert.equal((await answer(true)).status,400);
  assert.equal((await answer('答复')).status,200);
  assert.deepEqual(await (await command).json(), {text:'答复'});
  assert.equal((await answer('重复')).status,409);
});

test('Pi 空闲命令四类真实对话、校验、会话隔离和取消', async () => {
  const { runtime, stop } = await host(pi => pi.registerCommand('dialog', { async handler(_, ctx) {
    assert.ok(ctx.hasUI && ctx.isIdle());
    const input = await ctx.ui.input('输入', '提示');
    const editor = await ctx.ui.editor('编辑', input);
    const selection = await ctx.ui.select('选择', ['甲','乙']);
    const confirmed = await ctx.ui.confirm('确认', '提交');
    return JSON.stringify({input,editor,selection,confirmed});
  } }));
  try {
    const result = runtime.piCommand('demo','dialog','');
    const input = await pending(runtime);
    assert.equal(input.placeholder, '提示');
    assert.equal(input.runId, undefined);
    assert.deepEqual(runtime.piRequests('other'), []);
    assert.equal(runtime.answerPiRequest('other', input.id, 'x'), false);
    assert.throws(() => runtime.answerPiRequest('demo', input.id, true));
    assert.equal(runtime.answerPiRequest('demo', input.id, '草稿'), true);
    assert.equal(runtime.answerPiRequest('demo', input.id, 'x'), false);
    const editor = await pending(runtime);
    assert.equal(editor.prefill, '草稿');
    runtime.answerPiRequest('demo', editor.id, '多\n行');
    const choice = await pending(runtime);
    assert.deepEqual(choice.options, ['甲','乙']);
    choice.options?.push('丙');
    assert.throws(() => runtime.answerPiRequest('demo', choice.id, '丙'));
    runtime.answerPiRequest('demo', choice.id, '乙');
    const confirm = await pending(runtime);
    assert.equal(confirm.message, '提交');
    assert.throws(() => runtime.answerPiRequest('demo', confirm.id, 'true'));
    runtime.answerPiRequest('demo', confirm.id, null);
    assert.deepEqual(JSON.parse(await result), {input:'草稿', editor:'多\n行', selection:'乙', confirmed:false});
    assert.deepEqual(runtime.piRequests('demo'), []);
    assert.deepEqual(await runtime.history('demo'), []);
  } finally { await stop(); }
});

test('准备中的 Pi 输入也可按运行编号停止，不留下历史或会话锁', async () => {
  const {runtime,stop}=await host(pi=>pi.on('input',async (_,ctx)=>{
    await ctx.ui.input('准备中');
    return {action:'continue'};
  }));
  try {
    const run=runtime.startRun('hello','demo');
    const request=await pending(runtime);
    await assert.rejects(runtime.startRun('duplicate','demo'),{code:'VSH_E_SESSION_BUSY'});
    assert.ok(runtime.cancel(request.runId!));
    assert.equal(runtime.cancel(request.runId!),false);
    await assert.rejects(run,{code:'VSH_E_ENGINE_CANCELLED'});
    assert.deepEqual(runtime.piRequests('demo'),[]);
    assert.deepEqual(await runtime.history('demo'),[]);
    await runtime.withIdleSession('demo',async()=>{});
  } finally { await stop(); }
});

test('Pi 输入钩子与运行中对话携带运行 ID，运行取消后拒绝迟到回答', async () => {
  const { runtime, stop } = await host(pi => {
    pi.on('input', async (_,ctx) => {
      assert.equal(await ctx.ui.confirm('继续','运行'), true);
      return { action:'continue' };
    });
    pi.on('agent_start', async (_,ctx) => { await ctx.ui.input('运行中'); });
  });
  try {
    const run = runtime.startRun('hello','demo');
    const first = await pending(runtime);
    runtime.answerPiRequest('demo', first.id, true);
    const id = await run;
    assert.equal(first.runId, id);
    const second = await pending(runtime);
    assert.equal(second.runId, id);
    assert.deepEqual(runtime.pendingAuthorizations(id), []);
    assert.ok(runtime.cancel(id));
    assert.deepEqual(runtime.piRequests('demo'), []);
    assert.equal(runtime.answerPiRequest('demo', second.id, '迟到'), false);
  } finally { await stop(); }
});

test('相同的 Allow Once 文本在普通对话与 tool_call 审批中互不授予权限', async () => {
  const requests = new PiRequests();
  const pi = await openPi([api => {
    api.registerCommand('choose', { handler: (_,ctx) => ctx.ui.select('选择',['Allow Once','Deny']) });
    api.on('tool_call', async (_,ctx) => {
      await ctx.ui.select('运行',['Allow Once','Deny']);
      await ctx.ui.confirm('确认','运行');
    });
  }], [{ name:'write',description:'写入',parameters:{type:'object'},capability:'file.write' }],
  'demo','.',false,{requestUI:requests.bind('demo')});
  try {
    const choice = pi.command('choose','');
    const id = requests.list('demo')[0]!.id;
    requests.answer('demo', id, 'Allow Once');
    assert.equal(await choice, 'Allow Once');
    let calls = 0;
    const allowed = await pi.check('call','write',{},async () => {
      assert.deepEqual(requests.list('demo'), []);
      assert.equal(requests.answer('demo',id,true), false);
      return ++calls === 1;
    },new AbortController().signal);
    assert.equal(calls, 2);
    assert.equal(allowed, false);
    assert.equal(pi.consume('call','write',{}),false);
  } finally { await pi.close(); }
});

test('Pi 对话响应单独中断、超时、实例关闭和宿主释放', async () => {
  const requests = new PiRequests();
  const ac = new AbortController();
  const pi = await openPi([api => api.registerCommand('ask', { async handler(mode,ctx) {
    return String(await ctx.ui.input('test', '', mode === 'timeout' ? {timeout:5} : {signal:ac.signal}));
  } })], [], 'demo', '.', false, { requestUI: requests.bind('demo') });
  const timeout = pi.command('ask','timeout');
  await delay(15);
  assert.equal(await timeout, 'undefined');
  const abort = pi.command('ask','abort');
  ac.abort();
  await abort;
  assert.deepEqual(requests.list('demo'), []);
  const closed = pi.command('ask','timeout');
  await pi.close();
  assert.deepEqual(requests.list('demo'), []);
  await closed;
  const { runtime, stop } = await host(api => api.registerCommand('ask', { handler:async (_,ctx) => String(await ctx.ui.confirm('test','')) }));
  const command = runtime.piCommand('demo','ask','');
  await pending(runtime);
  await stop();
  assert.equal(await command,'false');
  assert.deepEqual(runtime.piRequests('demo'), []);
});

test('SQLite 重启保留 Pi 名称、条目及标签，删除标签也持久化，不污染聊天历史', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(),'voidsh-pi-'));
  const ext: PiExtension = pi => pi.registerCommand('meta', { handler(mode,ctx) {
    const manager = ctx.sessionManager;
    if (mode === 'write') {
      pi.setSessionName('自定义');
      pi.appendEntry('note',{value:42});
      pi.setLabel(manager.getLeafId()!, '标记');
    }
    if (mode === 'clear') pi.setLabel(manager.getLeafId()!);
    return JSON.stringify({name:pi.getSessionName(),tree:manager.getTree()});
  } });
  async function check(mode: string) {
    const { runtime, stop } = await host(ext,dir);
    try {
      const result = JSON.parse(await runtime.piCommand('demo','meta',mode));
      assert.deepEqual(await runtime.history('demo'), []);
      assert.deepEqual(JSON.parse(await runtime.piCommand('other','meta','')), {tree:[]});
      return result;
    } finally { await stop(); }
  }
  try {
    const saved = await check('write');
    assert.equal(saved.name,'自定义');
    assert.equal(saved.tree[0].label,'标记');
    assert.deepEqual(saved.tree[0].entry.data,{value:42});
    assert.deepEqual(await check(''),saved);
    delete saved.tree[0].label;
    assert.deepEqual(await check('clear'),saved);
    assert.deepEqual(await check(''),saved);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
