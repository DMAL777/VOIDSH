import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { adaptDshPlugin } from '../apps/host/src/adapters/index.ts';
import { createBuiltinRegistry } from '../apps/host/src/builtins/services/index.ts';
import { ProfileManager, type PluginAPI } from '../apps/host/src/plugins.ts';

type HostContext = ConstructorParameters<typeof ProfileManager>[0];
const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis') as {
  Context: { new (): HostContext; is(value: unknown): boolean };
};

test('Cordis 内置工厂支持声明注入、依赖卸载和重挂，不复活旧句柄', async t => {
  const root = new Context();
  t.after(async () => { await root.fiber.dispose(); });
  const seen: string[] = [];
  const consumer = await root.inject(['voidsh:workspace', 'voidsh:engine'], ctx => {
    seen.push('load');
    assert.equal(typeof ctx['voidsh:engine'], 'function');
    ctx.effect(() => async () => { await Promise.resolve(); seen.push('unload'); });
  });
  assert.deepEqual(seen, []);
  const first = createBuiltinRegistry({}, root);
  const stale = first.get('workspace');
  await new Promise(resolve => setImmediate(resolve));
  await consumer.await();
  assert.equal(root.get('voidsh:workspace'), stale);
  assert.deepEqual(seen, ['load']);
  assert.throws(() => createBuiltinRegistry({}, root), /has been registered/);
  await first.dispose();
  assert.equal(root.get('voidsh:workspace'), undefined);
  assert.deepEqual(seen, ['load', 'unload']);
  const second = createBuiltinRegistry({}, root);
  await new Promise(resolve => setImmediate(resolve));
  await consumer.await();
  assert.throws(() => stale({ protectedDirs: [] }), /inactive builtin/);
  assert.equal(root.get('voidsh:workspace'), second.get('workspace'));
  await second.dispose();
  assert.deepEqual(seen, ['load', 'unload', 'load', 'unload']);
});

test('Profile 仅向授信插件注入声明的工厂，依赖退场时撤销注册', async t => {
  const root = new Context();
  const registry = createBuiltinRegistry({}, root);
  let disposed = 0;
  const plugin = Object.assign((api: PluginAPI) => {
    assert.equal(api.ctx['voidsh:workspace'], registry.get('workspace'));
    api.beforeRun(() => {});
    return () => { disposed++; };
  }, { inject: ['voidsh:workspace'] as const });
  const manager = new ProfileManager(root, { initial: 'a', trustedPlugins: ['trusted'],
    catalog: { trusted: plugin, guest: plugin }, profiles: { a: { plugins: ['trusted'] }, b: { plugins: ['guest'] } },
  }, true, () => {});
  t.after(async () => { await manager.dispose(); await root.fiber.dispose(); });
  await manager.switch('a');
  await assert.rejects(manager.switch('b'), /trusted plugin required/);
  const lease = manager.acquire();
  assert.equal(lease.generation.hooks.before.size, 1);
  await registry.dispose();
  assert.equal(lease.generation.hooks.before.size, 0);
  assert.equal(disposed, 1);
  lease.release();
  await assert.rejects(manager.switch('a'), /missing plugin dependency/);
});

const definition = {
  name: 'safe', description: '示例', parameters: { type: 'object' },
  async execute() { return 'ok'; },
  output: { schema: {}, render: () => [{ type: 'text', text: 'ok' }] },
};

test('DSH 多服务只注入已声明且显式批准的映射，缺省拒绝并隔离同名宿主服务', async t => {
  const root = new Context();
  root.provide('formatter', { format: () => 'host' });
  let applied = 0;
  const formatter = { format: () => 'approved' };
  const module = {
    inject: ['tools', 'formatter'],
    apply(ctx: HostContext) {
      applied++;
      assert.equal(Reflect.get(ctx, 'formatter').format(), 'approved');
      assert.equal(ctx.get('extra'), undefined);
      ctx.get('tools').register(definition);
    },
  };
  const catalog = {
    approved: adaptDshPlugin(module, ['safe'], { formatter, extra: {}, tools: {} }),
    missing: adaptDshPlugin(module, ['safe']),
    leaked: adaptDshPlugin(module, ['safe'], { formatter: root }),
  };
  const manager = new ProfileManager(root, { initial: 'approved', catalog, profiles: {
    approved: { plugins: ['approved'] }, missing: { plugins: ['missing'] }, leaked: { plugins: ['leaked'] },
  } }, true, () => {});
  t.after(async () => { await manager.dispose(); await root.fiber.dispose(); });
  await manager.switch('approved');
  await assert.rejects(manager.switch('missing'), /unsupported service/);
  await assert.rejects(manager.switch('leaked'), /unsupported service/);
  assert.equal(applied, 1);
  const lease = manager.acquire();
  assert.equal(lease.generation.tools.snapshot().get('safe')?.capability, 'plugin.invoke');
  lease.release();
});

test('DSH 独立容器支持 Config、子依赖单独卸载、失败回滚及返回清理器', async t => {
  const root = new Context();
  root.provide('secret', 'host');
  let disposeChild!: () => Promise<void>;
  const cleaned: string[] = [];
  const dsh = adaptDshPlugin({
    inject: { tools: null },
    Config: { '~standard': { vendor: 'test', version: 1, validate: () => ({ value: { checked: true } }) } },
    async apply(ctx, config) {
      assert.ok(Context.is(ctx));
      assert.equal(ctx.get('secret'), undefined);
      assert.equal(config.checked, true);
      const child = await ctx.inject(['tools'], nested => {
        nested.get('tools').register(definition);
        return () => { cleaned.push('child'); };
      });
      disposeChild = async () => { await child.dispose(); };
      return () => { cleaned.push('module'); };
    },
  }, ['safe']);
  const bad = adaptDshPlugin({ inject: ['tools'], async apply(ctx) {
    ctx.effect(() => () => { cleaned.push('rollback'); });
    ctx.tools.register(definition);
    throw new Error('failed candidate');
  } }, ['safe']);
  const unknown = adaptDshPlugin({ inject: { secret: {} }, apply() { assert.fail(); } }, []);
  const manager = new ProfileManager(root, { initial: 'a', catalog: { dsh, bad, unknown }, profiles: {
    a: { plugins: ['dsh'] }, b: { plugins: [] }, bad: { plugins: ['bad'] }, unknown: { plugins: ['unknown'] },
  } }, true, () => {});
  t.after(async () => { await manager.dispose(); await root.fiber.dispose(); });
  await manager.switch('a');
  const lease = manager.acquire();
  const tools = () => lease.generation.tools.snapshot();
  assert.equal(tools().get('safe')?.capability, 'plugin.invoke');
  await assert.rejects(manager.switch('bad'), /failed candidate/);
  await assert.rejects(manager.switch('unknown'), /unsupported service/);
  assert.equal(tools().size, 1);
  await disposeChild();
  assert.equal(tools().size, 0);
  await manager.switch('b');
  assert.deepEqual(cleaned, ['rollback', 'child']);
  lease.release();
  await lease.generation.closing;
  assert.deepEqual(cleaned, ['rollback', 'child', 'module']);
});
