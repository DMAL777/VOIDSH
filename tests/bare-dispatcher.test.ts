import test from 'node:test';
import assert from 'node:assert/strict';
import { RunRegistry, ToolDispatcher, type ToolInterceptor } from '@voidsh/core';

function fixture(interceptor?: ToolInterceptor<string>) {
  const runs = new RunRegistry();
  runs.create('r', 's');
  const dispatcher = new ToolDispatcher(runs, interceptor);
  const signal = new AbortController().signal;
  const seen: string[] = [];
  const prepared: string[] = [];
  dispatcher.register({
    name: 'example', capability: 'acme.jobs.submit', description: '合成工具，无文件操作', parameters: {},
    beforeIntercept: async ctx => { prepared.push(String(ctx.target)); },
    validate: args => typeof args.target === 'string' ? undefined : '目标无效',
    resolveTarget: args => String(args.target),
    prepareTarget: async target => 'bound:' + target,
    execute: async (args, ctx) => {
      seen.push(String(ctx.target));
      return { ok: true, content: String(args.target) };
    },
  });
  return { runs, dispatcher, signal, seen, prepared };
}

test('裸调度器：绑定目标并执行，不需要任何决策服务，释放后不复用目标', async () => {
  const { runs, dispatcher, signal, seen, prepared } = fixture();
  const args = { target: 'A' };
  assert.equal(await dispatcher.prepareCall('r','c','example',args,signal), null);
  const result = await dispatcher.execute('r','c','example',args,signal);
  assert.equal(result.ok,true);
  assert.deepEqual(prepared, ['bound:A']);
  assert.deepEqual(seen, ['bound:A']);
  assert.deepEqual(runs.since('r',0).map(e => e.event.type), ['tool_requested','tool_finished']);
  dispatcher.releaseRun('r');
  assert.equal((await dispatcher.execute('r','c','example',args,signal)).ok,false);
  assert.deepEqual(seen, ['bound:A']);
});

test('裸调度器：参数无效、已取消、目标漂移均不能执行', async () => {
  const { dispatcher, signal, seen } = fixture();
  const args = { target: 'A' };
  await dispatcher.prepareCall('r','c','example',args,signal);
  assert.equal((await dispatcher.execute('r','c','example',{},signal)).ok,false);
  assert.equal((await dispatcher.execute('r','c','example',args,AbortSignal.abort())).ok,false);
  const changed = await dispatcher.execute('r','c','example',{ target: 'B' },signal);
  assert.equal(changed.errorCode, 'VSH_E_TOOL_FAILED');
  assert.doesNotMatch(changed.content, /路径|文件/);
  assert.deepEqual(seen, []);
});

test('裸调度器：绑定失败采用工具的公开错误，不泄漏原异常', async () => {
  const { runs, dispatcher, signal } = fixture();
  dispatcher.register({
    name: 'remote', capability: 'acme.remote.submit', description: '远程请求', parameters: {},
    resolveTarget: () => 'service',
    prepareTarget: async () => { throw new Error('private'); },
    bindingError: { code: 'VSH_E_GATEWAY_TARGET_NOT_ALLOWED', reason: '服务目标不可用' },
    execute: async () => assert.fail('未绑定不得执行'),
  });
  assert.equal(await dispatcher.prepareCall('r','c','remote',{},signal), null);
  const result = await dispatcher.execute('r','c','remote',{},signal);
  assert.equal(result.errorCode, 'VSH_E_GATEWAY_TARGET_NOT_ALLOWED');
  assert.equal(result.content, '服务目标不可用');
  assert.doesNotMatch(JSON.stringify(runs.since('r',0)), /private/);
});

test('自定义拦截器支持非审批请求，异常不得退化为裸跑', async () => {
  const { dispatcher, signal, seen } = fixture({
    normalizeTarget: s => s,
    needsPreparation: () => false,
    request: action => action.normalizedTarget,
    check() { throw new Error('private'); },
    releaseRun() {},
  });
  const args = { target: 'A' };
  assert.equal(await dispatcher.prepareCall('r','c','example',args,signal), 'bound:A');
  const result = await dispatcher.execute('r','c','example',args,signal);
  assert.equal(result.errorCode,'VSH_E_TOOL_FAILED');
  assert.doesNotMatch(result.content,/private/);
  assert.deepEqual(seen, []);
});
