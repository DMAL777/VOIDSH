import test from 'node:test';
import { createRequire } from 'node:module';
import { VshRuntime } from '../apps/host/src/runtime.ts';
import assert from 'node:assert/strict';
import type { ChatMessage } from '@voidsh/contracts';
import { ModelGateway } from '@voidsh/model-gateway';
import { CompactCoordinator, type AutoCompact } from '../apps/host/src/compact-coordinator.ts';
import type { Checkpoint, Summarize } from '../apps/host/src/builtins/services/compaction.ts';
import { openPi, type PiRun } from '../apps/host/src/adapters/pi-events.ts';

function fixture(generate: Summarize, auto: AutoCompact = { highWatermark: .1, keepRecentTurns: 2 }) {
  const messages: ChatMessage[] = [];
  const stack: Checkpoint[] = [];
  const gateway = new ModelGateway({ resolveCredential: () => undefined });
  gateway.addConnection({id:'m', modelId:'test', baseUrl:'http://127.0.0.1:8080/v1', credentialRef:'VSH_TEST', adapter:'openai-compatible', contextWindow:10000, connectTimeoutMs:4000, streamIdleTimeoutMs:4000});
  const coordinator = new CompactCoordinator({
    gateway, generate, auto, busy: () => false, lookup: id => ({ sessionId:'s', status:id === 'bad' ? 'failed' : 'succeeded' }),
    sessions: {
      history: async () => messages, latestCompact: () => stack.at(-1),
      saveCompact: (_, checkpoint) => { stack.push(checkpoint); }, undoCompact: () => !!stack.pop(),
    },
  });
  const add = (text: string, runId = String(messages.length / 2)) => {
    for (const role of ['user','assistant'] as const) messages.push({id:`${runId}-${role}`,role,runId,createdAt:'now',
      content:[{type:'text',text:role === 'user' ? text : '答'}]});
  };
  const run = (pi?: PiRun, signal = new AbortController().signal) =>
    coordinator.beforeRun(coordinator.snapshot('s', messages), 'next', 'm', 10000, signal, pi);
  return { coordinator, stack, add, run, model:gateway.buildModel('m') };
}

test('自动压缩在裁剪前选择完整成功轮，保留近期原文并继承有效检查点', async () => {
  const inputs: string[] = [];
  const f = fixture(async ({ messages, previous }) => {
    inputs.push(`${previous ?? ''}/${messages.length}/${messages[0]?.text.slice(0,2)}`);
    return `摘要${inputs.length}`;
  });
  f.add('旧文'.repeat(12000)); f.add('不传','bad'); f.add('近期甲');
  await f.run(); assert.equal(inputs.length,0);
  f.add('近期乙');
  const first = await f.run();
  assert.deepEqual(first.history.map(m => m.text), ['近期甲','答','近期乙','答']);
  assert.equal(first.summary,'摘要1'); assert.equal(f.stack[0]?.firstKeptEntryId,'2-user');
  await f.run(); f.add('短'); await f.run(); assert.equal(inputs.length,1);
  f.add('大'.repeat(1200)); f.add('新甲'); f.add('新乙'); await f.run();
  assert.deepEqual(inputs,['/2/旧文','摘要1/8/近期']);
  assert.match(await f.coordinator.manual('s','m',{},undefined,true),/已撤销/);
  assert.equal((await f.run()).summary,'摘要1'); assert.equal(inputs.length,2);
});

test('关闭、水位下、不可压缩的巨大近期轮均不发额外请求', async () => {
  let calls = 0;
  for (const config of [false,{}, { highWatermark:.8 }] as const) {
    const f = fixture(async () => { calls++; return '摘要'; },config);
    f.add(config === false ? '长'.repeat(12000) : '短'); f.add('甲'); f.add('乙'); await f.run();
    f.add('长'.repeat(12000)); await f.run();
  }
  assert.equal(calls,0);
});

test('失败或无收益时回退且不连续重试；不限制手动重试', async () => {
  for (const invalid of [true,false]) {
    let calls = 0;
    const f = fixture(async () => {
      calls++;
      if (calls > 1) return '手动摘要';
      if (invalid) return '长'.repeat(2100);
      throw Error('模拟失败');
    });
    f.add('旧'.repeat(2000)); f.add('甲'); f.add('乙');
    assert.equal((await f.run()).history.length,6);
    await f.run(); f.add('丙'); await f.run();
    assert.equal(calls,1); assert.equal(f.stack.length,0);
    assert.match(await f.coordinator.manual('s','m',{}),/覆盖 2 轮/);
    assert.equal(calls,2);
  }
});

test('压缩前和生成中取消都禁止提交，释放会话锁', async () => {
  let calls = 0;
  const controller = new AbortController();
  const f = fixture(async () => { calls++; controller.abort(); return '取消后的迟到结果'; });
  f.add('旧'.repeat(2000)); f.add('甲'); f.add('乙');
  await assert.rejects(f.run(undefined,AbortSignal.abort()), { name:'AbortError' });
  await assert.rejects(f.run(undefined,controller.signal), { name:'AbortError' });
  assert.equal(calls,1); assert.equal(f.stack.length,0); assert.equal(f.coordinator.size,0);
});

test('Pi 按阈值替换摘要无网关调用，getContextUsage 首先估算再取最新上游值', async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return '不应调用'; });
  const events: unknown[] = [];
  const pi = await openPi([api => {
    api.on('session_before_compact',e => { events.push(e.reason); return {compaction:{summary:'新摘要'}}; });
    api.on('session_compact',(e,ctx) => { events.push(e.reason,ctx.getContextUsage()?.tokens); });
    for (const name of ['session_start','message_end']) api.on(name,(_,ctx) => { events.push(ctx.getContextUsage()); });
  }],[],'s','.',false,{current:f.model,contextTokens:2500});
  try {
    f.add('旧'.repeat(2000)); f.add('甲'); f.add('乙'); await f.run(pi);
    for (const totalTokens of [3000,0,5000]) await pi.report({type:'message_end',message:{role:'assistant',usage:{totalTokens}}});
    const usage = (tokens:number) => ({tokens,contextWindow:10000,percent:tokens / 100});
    assert.deepEqual(events,[usage(2500),'threshold','threshold',events[3],usage(3000),usage(3000),usage(5000)]);
    assert.ok(typeof events[3] === 'number' && events[3] < 100);
    assert.equal(calls,0);
  } finally { await pi.close(); }
});

test('宿主仅在 journal 成功后压缩；新 prompt 只进入主请求，取消期间不启动引擎', { timeout: 6000 }, async () => {
  type Host = ConstructorParameters<typeof VshRuntime>[0];
  const { Context } = createRequire(new URL('../apps/host/package.json',import.meta.url))('@deepseek-ai/cordis') as {Context:new()=>Host};
  const ctx = new Context();
  const seen: string[] = [];
  const summaries: string[] = [];
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  let runtime!: VshRuntime;
  await ctx.plugin(nested => {
    runtime = new VshRuntime(nested, {
      connection:{id:'m', modelId:'test', baseUrl:'http://127.0.0.1:8080/v1', credentialRef:'VSH_TEST', adapter:'openai-compatible', contextWindow:10000, connectTimeoutMs:4000, streamIdleTimeoutMs:4000},
      files:false, fileRoots:[process.cwd()], backupDir:process.cwd() + '/backup', storeDir:':memory:',
      autoCompact:{highWatermark:.1,keepRecentTurns:1},
      services:{
        engine: () => ({ abort() {}, async run(input) {
          seen.push(JSON.stringify([input.prompt, input.history, input.summary]));
          return {status:'succeeded',text:'回答'};
        } }),
        compaction: async ({messages,signal}) => {
          summaries.push(JSON.stringify(messages));
          if (summaries.length === 2) {
            started();
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once:true}));
          }
          return '替代旧轮';
        },
      },
    });
  });
  async function turn(text:string, session:string) {
    const id = await runtime.startRun(text,session);
    while (!runtime.runs.get(id)?.terminal) await new Promise<void>(done => setImmediate(done));
    assert.equal(runtime.status(id),'succeeded');
  }
  try {
    for (const session of ['a','b']) {
      await turn('旧'.repeat(1300),session); await turn('最近',session);
      if (session === 'a') {
        const append = runtime.sessions.appendMessage;
        runtime.sessions.appendMessage = async () => { throw Error('journal failed'); };
        try { await assert.rejects(runtime.startRun('保存失败',session),/journal failed/); }
        finally { runtime.sessions.appendMessage = append; }
        assert.equal(summaries.length,0);
        await turn('新指令',session);
        assert.match(seen[2]!,/替代旧轮/); assert.match(seen[2]!,/最近/); assert.doesNotMatch(seen[2]!,/旧旧/);
        assert.equal(seen[2]!.split('新指令').length,2);
      } else {
        const id = await runtime.startRun('取消我',session);
        await pending;
        assert.equal(runtime.cancel(id),true);
        await new Promise<void>(done => setImmediate(done));
        assert.equal(runtime.sessions.latestCompact?.(session),undefined);
      }
    }
    assert.equal(seen.length,5); assert.equal(summaries.length,2);
    assert.doesNotMatch(summaries.join(''),/最近|新指令|取消我/);
  } finally { runtime.dispose(); await ctx.fiber.dispose(); }
});
