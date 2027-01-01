import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { SequencedEvent } from '@voidsh/contracts';
import { ProfileManager, type PluginAPI, type PluginConfig } from '../apps/host/src/plugins.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis') as {
  Context: new () => ConstructorParameters<typeof ProfileManager>[0];
};
const input = { runId: 'r', sessionId: 's', prompt: 'hello' };
const end = { runId: 'r', sessionId: 's', status: 'succeeded' } as const;
const entry: SequencedEvent = { seq: 1, at: 'now', event: { type: 'authorization_required', runId: 'r', request: {
  id: 'a', runId: 'r', callId: 'c', capability: 'file.read', operation: 'read', normalizedTarget: 'target',
  argsDigest: 'original', issuedAt: 'now', expiresAt: 'later',
} } };

async function setup(t: test.TestContext, config: PluginConfig) {
  const ctx = new Context();
  const manager = new ProfileManager(ctx, config, false, () => {});
  t.after(async () => { await manager.dispose(); await ctx.fiber.dispose(); });
  await manager.switch(config.initial);
  return manager;
}

test('未授信插件即使关闭策略也不能注册运行钩子或注入上下文', async t => {
  let api!: PluginAPI;
  await setup(t, { initial: 'a', profiles: { a: { plugins: ['guest'] } }, catalog: { guest(p) { api = p; } } });
  const fn = () => 'blocked';
  for (const register of [api.onEvent, api.beforeRun, api.afterRun, api.contextProvider]) {
    assert.throws(() => register(fn), /trusted plugin required/);
  }
  assert.throws(() => api.memorySlot('memo', fn), /trusted plugin required/);
});

test('运行观察者只读副本、失败隔离、同步上下文及手动注销', async t => {
  let api!: PluginAPI;
  const seen: string[] = [];
  const manager = await setup(t, { initial: 'a', profiles: { a: { plugins: ['x'] } }, trustedPlugins: ['x'], catalog: {
    x(p) {
      api = p;
      p.beforeRun(value => { Object.assign(value, { prompt: 'corrupt' }); });
      p.beforeRun(value => seen.push(value.prompt));
      p.contextProvider(() => { throw Error('fail'); });
      p.contextProvider(() => 'context');
      p.onEvent(value => {
        if (value.event.type === 'authorization_required') Object.assign(value.event.request, { argsDigest: 'corrupt' });
      });
      p.onEvent(async () => { throw Error('async fail'); });
      p.onEvent(value => { if (value.event.type === 'authorization_required') seen.push(value.event.request.argsDigest); });
      p.afterRun(() => { throw Error('fail'); });
      p.afterRun(value => seen.push(value.status));
    },
  } });
  const undo = api.memorySlot('memo', value => `memo:${value.prompt}`);
  assert.throws(() => api.memorySlot('memo', () => ''), /duplicate/);
  assert.throws(() => api.memorySlot('bad\nname', () => ''), /invalid/);
  const lease = manager.acquire();
  assert.equal(lease.beforeRun(input), '[context:x]\ncontext\n\n[memory:x:memo]\nmemo:hello');
  lease.onEvent(entry);
  lease.afterRun(end);
  assert.deepEqual(seen, ['hello', 'original', 'succeeded']);
  assert.equal(entry.event.type === 'authorization_required' && entry.event.request.argsDigest, 'original');
  assert.equal(Object.isFrozen(entry.event), false);
  assert.equal(input.prompt, 'hello');
  undo(); undo();
  assert.equal(lease.beforeRun(input), '[context:x]\ncontext');
  lease.release();
});

test('运行租约锁定代际，候选回滚、旧代卸载、关闭和重复释放', async t => {
  const calls: string[] = [];
  let old!: PluginAPI;
  const manager = await setup(t, { initial: 'a', profiles: { a: { plugins: ['x'] }, b: { plugins: ['y'] }, bad: { plugins: ['z'] } },
    trustedPlugins: ['x', 'y', 'z'], catalog: {
      x(p) { old = p; p.onEvent(() => calls.push('x')); p.onDispose(() => { calls.push('dispose x'); }); },
      y(p) { p.onEvent(() => calls.push('y')); },
      z(p) { p.onEvent(() => calls.push('z')); p.onDispose(() => { calls.push('dispose z'); }); throw Error('rollback'); },
    } });
  const a = manager.acquire();
  await assert.rejects(manager.switch('bad'), /rollback/);
  assert.equal(manager.info().profile, 'a');
  await manager.switch('b');
  assert.throws(() => old.onEvent(() => {}), /inactive/);
  const b = manager.acquire();
  a.onEvent(entry); b.onEvent(entry);
  assert.deepEqual(calls, ['dispose z', 'x', 'y']);
  a.release(); a.release(); a.onEvent(entry);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.generation.hooks.events.size, 0);
  await manager.dispose();
  b.onEvent(entry); b.release();
  assert.deepEqual(calls, ['dispose z', 'x', 'y', 'dispose x']);
});

test('按 UTF-8 字节限制提示、单项、总量与事件，不截断码点', async t => {
  let prompt = '';
  let count = 0;
  const large = '汉'.repeat(30000);
  const manager = await setup(t, { initial: 'a', profiles: { a: { plugins: ['x'] } }, trustedPlugins: ['x'], catalog: {
    x(p) {
      p.beforeRun(value => { prompt = value.prompt; });
      p.onEvent(() => count++);
      for (let i = 0; i < 8; i++) p.contextProvider(() => large);
    },
  } });
  const lease = manager.acquire();
  const context = lease.beforeRun({ ...input, prompt: large });
  assert.equal(prompt, '汉'.repeat(Math.floor(16384 / 3)));
  assert.ok(Buffer.byteLength(context) <= 16384 && Buffer.byteLength(context) > 16000);
  assert.ok(!context.includes('�'));
  assert.ok(context.startsWith('[context:x]\n' + '汉'.repeat(Math.floor(4096 / 3)) + '\n'));
  lease.onEvent({ ...entry, event: { type: 'text_delta', runId: 'r', messageId: 'm', delta: large } });
  lease.onEvent(entry);
  assert.equal(count, 1);
  lease.release();
});
