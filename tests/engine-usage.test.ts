import test from 'node:test';
import assert from 'node:assert/strict';
import { RunRegistry } from '@voidsh/core';
import type { RunBudget, VshEvent } from '@voidsh/contracts';
import { PiEngine, type EnginePorts } from '@voidsh/engine-pi';

// 真实 Pi 循环，仅替换模型流；首轮请求一个工具，第二轮正常停止。
async function run(usages: unknown[], details?: unknown, options: { budget?: RunBudget; misreport?: boolean; allowSteps?: number; tool?: string } = {}) {
  const registry = new RunRegistry();
  const controller = registry.create('r', 's', options.budget).abort;
  const events: VshEvent[] = [];
  const tool = options.tool ?? 'inspect';
  let steps = 0, calls = 0, prepared = 0, executed = 0;
  let returned: unknown, isError: unknown;
  const engine = new PiEngine({
    model: { api: 'openai-completions', provider: 'mock', id: 'mock' } as EnginePorts['model'],
    status() {}, gatewayFailure: () => undefined,
    emit(event) {
      events.push(event);
      registry.publish('r', event);
    },
    beforeStep: () => ++steps <= (options.allowSteps ?? 2) && registry.beforeStep('r'),
    streamFn: (() => {
      const usage = usages[calls++];
      const message = { role: 'assistant', api: 'openai-completions', provider: 'mock', model: 'mock', timestamp: Date.now(), usage,
        stopReason: calls === 1 && !options.misreport ? 'toolUse' : 'stop',
        content: calls === 1 ? [{ type: 'toolCall', name: tool, id: 'one', arguments: {} }] : [{ type: 'text', text: '完成' }] };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', message }; }, result: async () => message };
    }) as unknown as EnginePorts['streamFn'],
    toolDescriptors: () => [{ name: tool, description: '测试', capability: tool, parameters: { type: 'object', properties: {} } }],
    validateRawArgs: () => undefined,
    async beforeToolCall() { prepared++; return undefined; },
    async runTool() { executed++; return { ok: true, content: '完成', details }; },
    async piEvent(event) {
      if (event.type === 'tool_result') { returned = event.details; isError = event.isError; }
      return event;
    },
  });
  const outcome = await engine.run({ runId: 'r', sessionId: 's', prompt: '测试' }, controller.signal);
  registry.finish('r', outcome.status, outcome.reason);
  const terminal = registry.since('r', 0).at(-1)?.event;
  return { outcome, terminal, events, steps, calls, prepared, executed, returned, isError,
    ends: events.filter(event => event.type === 'message_end') };
}

test('每步仅在助手 message_end 报计数，含缓存，不透传供应商数据', async () => {
  const result = await run([{ input: 2, cacheRead: 3, cacheWrite: 4, output: 1, custom: 'private' }, { totalTokens: 5 }]);
  assert.equal(result.outcome.status, 'succeeded');
  assert.equal(result.steps, 2);
  assert.equal(result.executed, 1);
  assert.deepEqual(result.ends.map(e => e.usage), [{ inputTokens: 9, outputTokens: 1, totalTokens: 10 }, { totalTokens: 5 }]);
  assert.ok(!JSON.stringify(result.events).includes('private'));
});

test('用量缺失、全零占位或无效时未知，仍上报步骤', async () => {
  for (const usage of [undefined, { input: 0, output: 0, totalTokens: 0 }, { totalTokens: -1 }, { input: -1, output: 3 }, { totalTokens: Infinity }]) {
    const result = await run([usage, usage]);
    assert.equal(result.outcome.status, 'succeeded');
    assert.equal(result.ends.length, 2);
    assert.ok(result.ends.every(e => !('usage' in e)));
  }
});

test('入账同步触发中断，不申请授权、不执行、不再请求模型', async () => {
  for (const budget of [{ maxTokens: 20 }, { maxTokens: 19 }, { maxSteps: 1 }]) {
    const r = await run([{ totalTokens: 20 }], undefined, { budget, misreport: true });
    assert.deepEqual([r.calls, r.steps, r.prepared, r.executed], [1, 1, 0, 0]);
    assert.equal(r.outcome.reason, 'VSH_E_BUDGET_EXCEEDED');
    assert.deepEqual(r.terminal, { type: 'run_finished', runId: 'r', status: 'failed', reason: 'VSH_E_BUDGET_EXCEEDED', steps: 1, usage: { totalTokens: 20 } });
  }
});

test('步数闸门拒绝时不发起该步请求', async () => {
  for (const allowSteps of [0, 1]) {
    const r = await run([], undefined, { allowSteps });
    assert.equal(r.calls, allowSteps);
    assert.equal(r.outcome.reason, 'VSH_E_BUDGET_EXCEEDED');
  }
});

test('工具 details 深拷贝；不可序列化时舍弃，无 getter 调用，不影响工具成功', async () => {
  const details = { nested: [1, true, null, { a: 'x' }] };
  const copied = await run([], details);
  assert.deepEqual(copied.returned, details);
  assert.notEqual((copied.returned as typeof details).nested, details.nested);
  let accessed = false;
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const bad of [cycle, { n: 1n }, { get value() { accessed = true; throw Error(); } }, { toJSON: () => 'private' }]) {
    const r = await run([], bad);
    assert.equal(r.outcome.status, 'succeeded');
    assert.equal(r.returned, undefined);
    assert.equal(r.isError, false);
  }
  assert.equal(accessed, false);
  const bash = await run([], { stdout: 'private' }, { tool: 'bash' });
  assert.deepEqual(bash.returned, { ok: true, summary: '' });
});
