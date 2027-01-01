import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { VshRuntime, type RuntimeConfig } from '../apps/host/src/runtime.ts';
import { bashTool, findBash } from '../apps/host/src/builtins/services/bash.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
async function setup(t: test.TestContext, config: Partial<RuntimeConfig> = {}, port = 1) {
  const root = mkdtempSync(path.join(tmpdir(), 'voidsh-cancel-'));
  const ctx = new Context();
  let runtime!: VshRuntime;
  t.after(async () => {
    runtime?.dispose();
    await ctx.fiber.dispose();
    rmSync(root, {recursive:true, force:true});
  });
  await ctx.plugin((nested: ConstructorParameters<typeof VshRuntime>[0]) => {
    runtime = new VshRuntime(nested, {
      fileRoots:[root], backupDir:path.join(root,'.backup'),
      connection:{id:'local', adapter:'openai-compatible', baseUrl:`http://127.0.0.1:${port}/v1`, modelId:'mock/stream',
        noAuth:true, credentialRef:'VSH_TEST_KEY', connectTimeoutMs:5000, streamIdleTimeoutMs:5000}, ...config,
    });
  });
  await runtime.ready;
  return { runtime, root };
}
async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, '等待资源状态超时');
    await delay(10);
  }
}

test('取消后模型流实际断开，终态无需等待清理', {timeout:12000}, async t => {
  let started = false, closed = false;
  const server = createServer((req,res) => {
    req.resume();
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.write(': waiting\n\n');
    started = true;
    res.on('close', () => { closed = true; });
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const {runtime:r} = await setup(t, {}, addr.port);
  const id = await r.startRun('model');
  await until(() => started);
  assert.ok(r.cancel(id));
  assert.equal(r.status(id),'cancelled');
  assert.equal(r.cancel(id),false);
  assert.deepEqual(await r.cancelCleanup(id),{confirmed:true, fileChanges:0, bash:false});
  await until(() => closed);
});

test('引擎迟迟未退出时终态立即可见，清理回执不虚报成功', {timeout:7000}, async t => {
  let release!: () => void, started = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const {runtime:r} = await setup(t, {services:{engine:() => ({abort(){}, async run() {
    started = true;
    await gate;
    return {status:'succeeded', text:'late'};
  }})}});
  const id = await r.startRun('stalled');
  await until(() => started);
  try {
    assert.ok(r.cancel(id));
    assert.equal(r.status(id),'cancelled');
    assert.equal((await r.cancelCleanup(id)).confirmed,false);
  } finally { release(); }
  await delay(0);
  assert.equal(r.status(id),'cancelled');
});

test('已提交写入计入取消回执，待审写入拒绝且不可再次批准', async t => {
  const {runtime:r,root} = await setup(t, {services:{engine:ports => ({abort(){},async run({runId},signal) {
    for (const name of ['first','second']) {
      const args = {path:name, content:'saved'};
      if (!await ports.beforeToolCall(runId,name,'write',args,signal)) await ports.runTool(runId,name,'write',args,signal);
    }
    return {status:'succeeded', text:'done'};
  }})}});
  const id = await r.startRun('write');
  const pending = () => r.pendingAuthorizations(id)[0];
  await until(() => !!pending());
  assert.ok(r.decide(pending()!.id,'approved'));
  await until(() => !!pending());
  const second = pending()!.id;
  assert.ok(r.cancel(id));
  assert.equal(r.status(id),'cancelled');
  assert.equal(pending(),undefined);
  assert.equal(r.decide(second,'approved'),false);
  assert.deepEqual(await r.cancelCleanup(id),{confirmed:true, fileChanges:1, bash:false});
  assert.equal(readFileSync(path.join(root,'first'),'utf8'),'saved');
  assert.equal(existsSync(path.join(root,'second')),false);
});

test('前台 sleep 超时必须确认清理，不能靠强制断开管道返回', {skip:!findBash()}, async () => {
  const result = await bashTool(findBash()!,process.cwd(),[]).execute({command:'sleep 10',timeout_ms:400},
    {runId:'timeout',callId:'sleep',signal:new AbortController().signal});
  assert.match(result.content,/执行超时/);
  assert.equal((result.details as {cleanupConfirmed:boolean}).cleanupConfirmed,true);
});

test('取消 Bash 等到真实后台子进程退出才确认', {skip:!findBash(),timeout:15000}, async t => {
  const {runtime:r,root} = await setup(t,{bash:true,services:{engine:ports => ({abort(){},async run({runId},signal) {
    const args = {command:`node -e 'require("fs").writeFileSync("pid",String(process.pid));setTimeout(()=>{},10000)' &`};
    if (!await ports.beforeToolCall(runId,'bash','bash',args,signal)) await ports.runTool(runId,'bash','bash',args,signal);
    return {status:'succeeded',text:'done'};
  }})}});
  const id = await r.startRun('bash');
  await until(() => !!r.pendingAuthorizations(id).length);
  assert.ok(r.decide(r.pendingAuthorizations(id)[0]!.id,'approved'));
  const file = path.join(root,'pid');
  await until(() => existsSync(file) && Number(readFileSync(file,'utf8')) > 0);
  const pid = Number(readFileSync(file,'utf8'));
  process.kill(pid,0);
  assert.ok(r.cancel(id));
  assert.equal(r.status(id),'cancelled');
  assert.deepEqual(await r.cancelCleanup(id),{confirmed:true, fileChanges:0, bash:true});
  assert.throws(() => process.kill(pid,0),{code:'ESRCH'});
});
