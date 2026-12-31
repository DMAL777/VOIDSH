import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { RunRegistry } from '@voidsh/core';
import { createBuiltinRegistry } from '../apps/host/src/builtins/services/index.ts';
import { attachPolicy } from '../apps/host/src/builtins/policy.ts';

const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
for (const parent of [true, false]) test(`内置作用域由${parent ? '父 Fiber' : '显式卸载'}释放后旧句柄失效`, async () => {
  const ctx = new Context();
  const registry = createBuiltinRegistry({}, ctx);
  const policy = attachPolicy(new RunRegistry(), undefined, ctx)!;
  const factory = registry.get('workspace');
  const action = { runId: 'one', callId: 'two', operation: 'file.read', capability: 'file.read' as const, normalizedTarget: 'x', external: false };
  assert.equal(policy.interceptor.check(action, {}).kind, 'allow');
  if (parent) await ctx.fiber.dispose();
  else await Promise.all([registry.dispose(), policy.dispose()]);
  assert.throws(() => registry.get('engine'), /inactive builtin/);
  assert.throws(() => factory({ protectedDirs: [] }), /inactive builtin/);
  assert.equal(policy.interceptor.check(action, {}).kind, 'deny');
  await Promise.all([registry.dispose(), policy.dispose(), ctx.fiber.dispose()]);
});
