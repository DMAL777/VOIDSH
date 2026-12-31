import test from 'node:test';
import assert from 'node:assert/strict';
import { RunRegistry, ToolDispatcher } from '@voidsh/core';
import { createBuiltinPolicy, type Action } from '@voidsh/policy';

function fixture() {
  const runs = new RunRegistry();
  runs.create('r', 's');
  runs.create('other', 's');
  const policy = createBuiltinPolicy(runs);
  const action: Action = {
    runId: 'r', callId: 'c', operation: 'lookup', capability: 'file.read',
    normalizedTarget: '/item', external: false,
  };
  return { runs, action, ...policy };
}

for (const failure of ['deny', 'throw'] as const) {
  test(`准备阶段首次 ${failure} 锁定本次调用，不申请、不准备、不执行`, async () => {
    const { runs, approval, interceptor, action } = fixture();
    const dispatcher = new ToolDispatcher(runs, interceptor);
    const signal = new AbortController().signal;
    const effects: string[] = [];
    let first = true;
    approval.register(() => {
      if (!first) return;
      first = false;
      if (failure === 'throw') throw new Error('private');
      return 'deny';
    });
    dispatcher.register({
      name: action.operation, capability: action.capability, description: '查询', parameters: {},
      resolveTarget: () => action.normalizedTarget,
      beforeIntercept: async () => { effects.push('prepare'); },
      execute: async () => { effects.push('execute'); return { ok: true, content: '' }; },
    });
    const call = ['r', 'c', action.operation, {}, signal] as const;
    assert.equal(await dispatcher.prepareCall(...call), null);
    assert.equal(dispatcher.prepareRequest('r', 'c', action.operation, {}), null);
    const result = await dispatcher.execute(...call);
    assert.equal(result.errorCode, 'VSH_E_POLICY_DENIED');
    assert.deepEqual(effects, []);
    assert.doesNotMatch(JSON.stringify(runs.since('r', 0)), /private|authorization_required/);
    assert.equal(approval.evaluate({ ...action, callId: 'other' }), 'allow');
    assert.equal(approval.evaluate({ ...action, runId: 'other' }), 'allow');
    dispatcher.releaseRun('other');
    assert.equal(approval.evaluate(action), 'deny');
    dispatcher.releaseRun('r');
    assert.equal(approval.evaluate(action), 'allow');
  });
}

test('申请阶段拒绝后，撤销规则和改变工具都不能绕过本次拒绝', () => {
  const { approval, action, auth } = fixture();
  const remove = approval.register(() => 'deny');
  assert.equal(approval.request({ ...action, capability: 'vendor.queue.push' }, {}), null);
  remove();
  assert.equal(approval.authorize(action, {}).kind, 'deny');
  assert.deepEqual(auth.pendingForRun('r'), []);
});

test('准备阶段要求审批不可放宽，最终检查可以否决已批准请求且不能重试放行', () => {
  const { approval, action, auth, interceptor } = fixture();
  const remove = approval.register(() => 'ask');
  assert.equal(interceptor.needsPreparation(action), true);
  remove();
  const request = approval.request(action, {});
  assert.ok(request);
  assert.ok(auth.decide(request.id, true));
  const stricter = approval.register(() => { throw new Error('private'); });
  assert.equal(approval.authorize(action, {}).kind, 'deny');
  stricter();
  assert.equal(approval.authorize(action, {}).kind, 'deny');
});

test('规则重入求值时，外层结果不能覆盖内层拒绝', () => {
  const { approval, action } = fixture();
  let nested = false;
  approval.register(() => {
    if (nested) return 'deny';
    nested = true;
    approval.evaluate(action);
    return 'ask';
  });
  assert.equal(approval.evaluate(action), 'deny');
});

test('开放能力默认需审批，同一次批准只能执行一次', () => {
  const { approval, action, auth } = fixture();
  const job = { ...action, capability: 'vendor.queue.push' };
  const request = approval.request(job, {});
  assert.ok(request);
  assert.equal(request.capability, job.capability);
  assert.ok(auth.decide(request.id, true));
  assert.equal(approval.authorize(job, {}).kind, 'allow');
  assert.equal(approval.authorize(job, {}).kind, 'deny');
});
