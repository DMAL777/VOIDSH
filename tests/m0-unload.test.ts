import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import type { SequencedEvent } from '@voidsh/contracts';
import { VshRuntime } from '../apps/host/src/runtime.ts';
import { createMockServer } from '../tools/mock-model-server.mjs';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
test('M0-005：仅卸载拥有运行时的插件即撤销待决，旧引用不可重新启动', { timeout: 10000 }, async () => {
  const { mkdtempSync, realpathSync, rmdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'vsh-unload-'));
  const server = createMockServer();
  const root = new Context();
  let rootReleased = 0;
  root.effect(() => () => { rootReleased++; });
  const previous = process.env.VSH_UNLOAD_MOCK;
  process.env.VSH_UNLOAD_MOCK = 'synthetic';
  let child: any;
  let runtime!: VshRuntime;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    await root.plugin((ctx: any) => {
      child = ctx;
      runtime = new VshRuntime(ctx, { fileRoots: [scratch], backupDir: join(scratch, 'backup'), connection: {
        id: 'unload', adapter: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'mock/tool', credentialRef: 'VSH_UNLOAD_MOCK', connectTimeoutMs: 2500, streamIdleTimeoutMs: 2500,
      } });
    });
    const events: SequencedEvent[] = [];
    const id = await runtime.startRun('合成卸载测试');
    runtime.subscribe(id, e => events.push(e));
    const end = Date.now() + 4000;
    while (!runtime.pendingAuthorizations(id).length && Date.now() < end) await delay(5);
    const [request] = runtime.pendingAuthorizations(id);
    assert.ok(request, `未到达授权点：${runtime.status(id)}`);
    assert.equal(runtime.authorizationAbortHooks(), 1);
    assert.equal(runtime.subscriberCount(id), 1);
    const close = test.mock.method(runtime.runs, 'markUnfinishedInterrupted');
    await child.fiber.dispose();
    const snapshot = { pending: runtime.pendingAuthorizations(id).length, hooks: runtime.authorizationAbortHooks(),
      subscribers: runtime.subscriberCount(), status: runtime.status(id), rootReleased };
    const late = runtime.decide(request.id, 'approved');
    assert.deepEqual({ ...snapshot, late }, { pending: 0, hooks: 0, subscribers: 0, status: 'failed', rootReleased: 0, late: false });
    const decisions = events.filter(e => e.event.type === 'authorization_decided');
    const terminal = events.filter(e => e.event.type === 'run_finished');
    assert.equal(decisions.length, 1);
    assert.equal(terminal.length, 1);
    assert.ok(decisions[0]!.seq < terminal[0]!.seq);
    const decision = decisions[0]!.event;
    assert.ok(decision.type === 'authorization_decided');
    assert.equal(decision.requestId, request.id);
    assert.equal(decision.decision, 'denied');
    assert.ok(!events.some(e => e.event.type === 'tool_finished'));
    const count = runtime.runs.list().length;
    await assert.rejects(runtime.startRun('失效引用'), { code: 'VSH_E_ENGINE_UNAVAILABLE' });
    assert.equal(runtime.runs.list().length, count);
    runtime.dispose();
    assert.equal(close.mock.callCount(), 1, '重复关闭不得二次收口');
    close.mock.restore();
  } finally {
    runtime?.dispose();
    await root.fiber.dispose();
    server.closeAllConnections();
    server.close();
    if (previous === undefined) delete process.env.VSH_UNLOAD_MOCK;
    else process.env.VSH_UNLOAD_MOCK = previous;
    assert.equal(dirname(scratch), parent);
    assert.equal(realpathSync(scratch), scratch);
    rmdirSync(scratch); // 仅删除本次创建的空目录
  }
  assert.equal(rootReleased, 1);
});

test('M0-005：两棵独立上下文隔离，配置拒绝后可重装', { timeout: 15000 }, async () => {
  const { mkdtempSync, realpathSync, rmdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'vsh-pair-'));
  const server = createMockServer();
  const a = new Context(), b = new Context();
  const previous = process.env.VSH_PAIR_KEY;
  process.env.VSH_PAIR_KEY = 'synthetic';
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    async function mount(root: any, baseUrl = endpoint) {
      let owner: any, runtime!: VshRuntime;
      await root.plugin((ctx: any) => {
        owner = ctx.fiber;
        runtime = new VshRuntime(ctx, { fileRoots: [scratch], backupDir: join(scratch, 'backup'), connection: {
          id: 'pair', adapter: 'openai-compatible', baseUrl, modelId: 'mock/tool', credentialRef: 'VSH_PAIR_KEY',
          connectTimeoutMs: 2500, streamIdleTimeoutMs: 2500,
        } });
      });
      return { owner, runtime };
    }
    async function pending(rt: VshRuntime) {
      const id = await rt.startRun('并行待决');
      const end = Date.now() + 3500;
      while (!rt.pendingAuthorizations(id).length && Date.now() < end) await delay(5);
      const req = rt.pendingAuthorizations(id)[0];
      assert.ok(req, '实例应到达待决点');
      return { id, request: req.id };
    }
    const left = await mount(a), right = await mount(b);
    const [x, y] = await Promise.all([pending(left.runtime), pending(right.runtime)]);
    await left.owner.dispose();
    assert.equal(left.runtime.decide(x.request, 'approved'), false);
    assert.equal(right.runtime.pendingAuthorizations(y.id)[0]?.id, y.request, '另一实例待决不受影响');
    assert.equal(right.runtime.authorizationAbortHooks(), 1);
    await assert.rejects(mount(a, endpoint + '?invalid=1'), { code: 'VSH_E_GATEWAY_TARGET_NOT_ALLOWED' });
    const replacement = await mount(a);
    assert.notEqual(replacement.runtime, left.runtime);
    const z = await pending(replacement.runtime);
    assert.equal(right.runtime.cancel(y.id), true);
    assert.equal(right.runtime.status(y.id), 'cancelled');
    assert.equal(replacement.runtime.pendingAuthorizations(z.id)[0]?.id, z.request);
    await replacement.owner.dispose();
    assert.equal(replacement.runtime.decide(z.request, 'approved'), false);
  } finally {
    await Promise.all([a.fiber.dispose(), b.fiber.dispose()]);
    server.closeAllConnections(); server.close();
    if (previous === undefined) delete process.env.VSH_PAIR_KEY;
    else process.env.VSH_PAIR_KEY = previous;
    assert.equal(dirname(scratch), parent);
    assert.equal(realpathSync(scratch), scratch);
    rmdirSync(scratch);
  }
});
