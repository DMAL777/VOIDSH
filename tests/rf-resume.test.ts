import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { findBash } from '../apps/host/src/builtins/services/bash.ts';
import { VshRuntime } from '../apps/host/src/runtime.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
const draft = '已输出的半段文字 RF001';
const steer = '纠偏 RF015 先核实第二项';
const prompt = '开始核对 RF001';
const resume = '请继续 RF001';
const files = Array.from({length:10},(_,i)=>`真实结果 RF-${i+1}-END`);
type Message = {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
type Step = `read-${number}` | 'bash' | 'cut' | 'silent' | 'write' | 'stream' | 'done';

async function until(done: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!done()) {
    assert.ok(Date.now() < deadline, '等待运行事件超时');
    await delay(10);
  }
}

// 只有供应商是替身。运行时、Pi 工具循环、审批和磁盘数据库均使用真实实现。
async function setup(t: test.TestContext, ...steps: Step[]) {
  const root = mkdtempSync(join(tmpdir(), 'voidsh-rf-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  files.forEach((text, i) => writeFileSync(join(workspace, `read-${i+1}.txt`), text));
  const requests: Message[][] = [];
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const step = steps[requests.length];
    bodies.push(body);
    requests.push(JSON.parse(body).messages);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (delta: unknown, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({choices:[{index:0, delta, finish_reason}]})}\n\n`);
    };
    emit({ role: 'assistant' });
    if (step === 'silent') return;
    if (step === 'stream' || step==='cut') {
      emit({ content: '已输出的' });
      emit({ content: '半段文字 RF001' });
      return; // 不发结束帧，让测试在接收完整增量后主动取消。
    }
    if (step && step !== 'done') {
      const name = step === 'bash' ? 'bash' : step === 'write' ? 'write' : 'read';
      const args = name === 'bash' ? {command:'echo running > started && sleep 15'} : name === 'write' ? { path: 'pending.txt', content: '未批准写入' } : { path: `${step}.txt` };
      emit({ tool_calls: [{ index: 0, id: step, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      emit({}, 'tool_calls');
    } else {
      emit({ content: '本轮完成' });
      emit({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  let ctx: InstanceType<typeof Context>;
  let r: VshRuntime;
  async function close() {
    r?.dispose();
    await ctx?.fiber.dispose();
  }
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  async function open() {
    ctx = new Context();
    await ctx.plugin((nested: ConstructorParameters<typeof VshRuntime>[0]) => {
      r = new VshRuntime(nested, {
        ...(steps.includes('cut') ? {services:{context:async messages=>messages.map(m=>m.role==='toolResult' ? {...m,content:[{type:'text',text:'已裁剪'}]} : m)}} : {}),
        bash:steps.includes('bash'), fileRoots: [workspace], storeDir: join(root, 'store'), backupDir: join(root, 'backup'),
        connection: { id: 'local', adapter: 'openai-compatible', baseUrl, modelId: 'mock/stream',
          noAuth: true, credentialRef: 'VSH_TEST_KEY', connectTimeoutMs: 5000, streamIdleTimeoutMs: 10000 },
      });
    });
    await r.ready;
    return r;
  }
  async function continued(id: string, restart = false) {
    assert.equal(r.status(id), 'cancelled');
    assert.ok((await r.cancelCleanup(id)).confirmed);
    assert.equal(requests.length, steps.length);
    if (restart) {
      await close();
      assert.ok(existsSync(join(root, 'store', 'sessions.sqlite')));
      await open();
    }
    const next = await r.startRun(resume);
    await until(() => r.status(next) === 'succeeded');
    assert.equal(requests.length, steps.length + 1);
    const before = requests.at(-2)!;
    const after = requests.at(-1)!;
    const wire = JSON.stringify(before);
    assert.ok(bodies.at(-2)!.includes(`"messages":${wire}`));
    // 原始串只比到动态计量后缀前；无计量时去掉数组结束符，允许追加消息。
    const meter = wire.indexOf('\\n\\n[runtime-meter] ');
    if (before.at(-1)?.role === 'tool') assert.ok(meter > 0, '本轮末项应带有实时计量');
    if(steps.at(-1)!=='silent') assert.ok(bodies.at(-1)!.includes(`"messages":${wire.slice(0, meter)}`), '原始消息前缀发生变化');
    assert.doesNotMatch(JSON.stringify(after), /\[runtime-meter\]/, '临时计量不能写入历史');
    return after;
  }
  return { runtime: await open(), requests, continued, workspace, root };
}

async function interrupt(r: VshRuntime) {
  const id = await r.startRun(prompt);
  await until(() => r.since(id, 0).flatMap(({ event }) => event.type === 'text_delta' ? [event.delta] : []).join('') === draft);
  assert.ok(r.cancel(id));
  return id;
}

function once(messages: Message[], text: string) {
  assert.equal(JSON.stringify(messages).split(text).length - 1, 1, `应该恰好出现一次：${text}`);
}

function checkResume(before: Message[], after: Message[]) {
  const systems = (messages: Message[]) => messages.filter(m => m.role === 'system');
  assert.ok(systems(before).length);
  assert.deepEqual(systems(after), systems(before));
  const stable = before.map((m, i) => i === before.length - 1 && m.role === 'tool' && typeof m.content === 'string'
    ? { ...m, content: m.content.replace(/\n\n\[runtime-meter\] [^\n]*$/, '') } : m);
  assert.deepEqual(after.slice(0, before.length), stable, '仅去除当轮计量后缀，保留完整工具正文');
  once(after, prompt);
  once(after, resume);
  assert.equal(after.at(-1)?.role, 'user');
  once(after.slice(-1), resume);
  assert.match(JSON.stringify(after.slice(before.length)), /不能假定.*回滚|未回滚|没有回滚|not (?:been )?rolled back/i);
}

function checkReads(messages: Message[], count: number) {
  const results = messages.filter(m => m.role === 'tool');
  assert.equal(results.length, count);
  results.forEach((result, i) => {
    const id = `read-${i+1}`;
    assert.equal(result.tool_call_id, id);
    const call = messages[messages.indexOf(result)-1];
    assert.equal(call?.role, 'assistant');
    assert.deepEqual(call.tool_calls?.map(c => [c.id, c.function.name, JSON.parse(c.function.arguments)]), [[id, 'read', {path:`${id}.txt`}]]);
    once([result], files[i]!);
    once(messages, files[i]!);
  });
}

test('RF-001 流式中止后同会话请求保留文字和未回滚提醒，system 不变', async t => {
  const { runtime, requests, continued } = await setup(t, 'stream');
  const after = await continued(await interrupt(runtime));
  once(after.filter(m => m.role === 'assistant'), draft);
  checkResume(requests[0]!, after);
});

for (const restart of [false, true]) {
  test(`RF-001 两次真实读取后流式中止，${restart ? '重启后' : '原进程'}续接保留请求前缀和结果`, async t => {
    const { runtime, requests, continued } = await setup(t, 'read-1', 'read-2', 'stream');
    const id = await interrupt(runtime);
    checkReads(requests[2]!, 2);
    const after = await continued(id, restart);
    checkReads(after, 2);
    once(after.filter(m => m.role === 'assistant'), draft);
    checkResume(requests[2]!, after);
  });
}

test('RF-001 等待写入审批时取消，已完成读取保留，未批准写入不执行', async t => {
  const { runtime: r, requests, continued, workspace } = await setup(t, 'read-1', 'write');
  const id = await r.startRun(prompt);
  await until(() => r.pendingAuthorizations(id).length === 1);
  const approval = r.pendingAuthorizations(id)[0]!;
  assert.ok(r.cancel(id));
  assert.equal(r.decide(approval.id, 'approved'), false);
  const after = await continued(id);
  assert.equal(existsSync(join(workspace, 'pending.txt')), false);
  checkReads(after.slice(0, requests[1]!.length), 1);
  const call = after[requests[1]!.length];
  assert.equal(call?.role, 'assistant');
  assert.deepEqual(call.tool_calls?.map(c => [c.id, c.function.name, JSON.parse(c.function.arguments)]),
    [['write', 'write', { path: 'pending.txt', content: '未批准写入' }]]);
  const result = after[requests[1]!.length + 1];
  assert.equal(result?.role, 'tool');
  assert.equal(result.tool_call_id, 'write');
  assert.match(JSON.stringify(result.content), /中止|取消/);
  assert.deepEqual(after.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['read-1', 'write']);
  checkResume(requests[1]!, after);
});

test('RF-001 T15 两步真实工具中 Steer 消费时同步取消，续接只出现一次', async t => {
  const { runtime: r, requests, continued } = await setup(t, 'read-1', 'read-2');
  const id = await r.startRun(prompt);
  let requested = 0;
  let cancelled = false;
  r.subscribe(id, ({ event }) => {
    if (event.type === 'tool_requested' && ++requested === 2) {
      r.changeQueue(id, { session: 'default', action: 'add', mode: 'steer', text: steer });
    }
    if (event.type === 'queue_consumed') cancelled = r.cancel(id);
  });
  await until(() => cancelled || r.status(id) === 'succeeded');
  assert.ok(cancelled);
  const events = r.since(id, 0).map(entry => entry.event);
  assert.deepEqual(events.filter(e => e.type === 'tool_finished').map(e => e.ok), [true, true]);
  assert.deepEqual(events.filter(e => e.type === 'queue_consumed').map(e => [e.mode, e.text]), [['steer', steer]]);
  const after = await continued(id);
  once(after, steer);
  once(after.filter(m => m.role === 'user'), steer);
  checkReads(after, 2);
  assert.ok(after.findIndex(m => JSON.stringify(m).includes(steer)) > after.findIndex(m => m.tool_call_id === 'read-2'));
  checkResume(requests[1]!, after);
});

test('RF T01/T15 首字前停止，不读半提交历史，不伪造助手',async t=>{
  const {runtime:r,requests,continued}=await setup(t,'silent');
  const id=await r.startRun(prompt);
  await until(()=>requests.length===1);
  assert.ok(r.cancel(id));
  await assert.rejects(r.startRun('不得抢跑'),{code:'VSH_E_SESSION_BUSY'});
  const after=await continued(id,true);
  assert.deepEqual(after.filter(m=>m.role!=='system').map(m=>m.role),['user']);
  once(after,prompt);once(after,resume);
  assert.match(JSON.stringify(after),/中止/);
});

test('RF T05 写入完成后停止，保留真实写入和路径，不再次审批执行',async t=>{
  const {runtime:r,workspace,continued}=await setup(t,'write','stream');
  const id=await r.startRun(prompt);
  await until(()=>r.pendingAuthorizations(id).length===1);
  assert.ok(r.decide(r.pendingAuthorizations(id)[0]!.id,'approved'));
  await until(()=>r.since(id,0).some(e=>e.event.type==='text_delta'));
  assert.ok(r.cancel(id));
  const after=await continued(id,true);
  assert.ok(existsSync(join(workspace,'pending.txt')));
  assert.equal(after.filter(m=>m.role==='tool').length,1);
  assert.match(JSON.stringify(after.at(-2)),/pending.txt.*未回滚/);
});

test('RF T07/T10/T13 十轮工具后中止重启，逐字核对请求前缀',async t=>{
  const {runtime,requests,continued}=await setup(t,...files.map((_,i)=>`read-${i+1}` as const),'stream');
  const after=await continued(await interrupt(runtime),true);
  checkReads(after,10);
  checkResume(requests[10]!,after);
});

test('RF T04 Bash 已执行时中止，缺失的结果带对应编号和磁盘核实提示',{skip:!findBash()},async t=>{
  const {runtime:r,workspace,continued}=await setup(t,'bash');
  const id=await r.startRun(prompt);
  await until(()=>r.pendingAuthorizations(id).length===1);
  assert.ok(r.decide(r.pendingAuthorizations(id)[0]!.id,'approved'));
  await until(()=>existsSync(join(workspace,'started')));
  assert.ok(r.cancel(id));
  const after=await continued(id,true);
  const results=after.filter(m=>m.role==='tool');
  assert.deepEqual(results.map(m=>m.tool_call_id),['bash']);
  assert.match(JSON.stringify(results[0]),/磁盘.*中止/);
});

test('RF T17 同一工具实际进入模型的裁剪结果与存储一致',async t=>{
  const {runtime:r,requests}=await setup(t,'read-1','read-2','cut');
  const id=await interrupt(r);
  assert.ok((await r.cancelCleanup(id)).confirmed);
  const stored=r.sessions.readTranscript!('default',id)!;
  const results=stored.messages.filter((m:any)=>m.role==='toolResult') as {content:{text:string}[]}[];
  assert.equal(results.length,2);
  assert.doesNotMatch(JSON.stringify(stored),/runtime-meter|details|headers|真实结果/);
  assert.deepEqual(results.map(m=>m.content[0]?.text),requests[2]!.filter(m=>m.role==='tool').map(m=>String(m.content).split('\n\n[runtime-meter]')[0]));
});
