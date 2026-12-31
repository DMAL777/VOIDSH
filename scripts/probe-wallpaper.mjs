// 仅手动运行。参数是已信任的本机 DSH profile 的 node_modules，插件会以当前用户身份执行。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

assert(process.argv[2], '请指定已信任的 profile 的 node_modules 目录');
const root = resolve(process.argv[2]);
const host = createRequire(new URL('../apps/host/package.json', import.meta.url));
const { Context } = await import(pathToFileURL(host.resolve('@deepseek-ai/cordis')));
const dir = mkdtempSync(join(tmpdir(), 'voidsh-we-'));
Object.assign(process.env, {
  DSH_WE_DATA_DIR: dir, DSH_WE_CACHE_DIR: join(dir, 'cache'),
  HOME: dir, USERPROFILE: dir, DSH_HOME: dir,
});
const main = 'dsh-plugin-wallpaper-engine';
const patch = readFileSync(join(root, main, 'cordis.patch.yml'), 'utf8');
const names = [...patch.matchAll(/^\s+name: '(dsh-plugin-wallpaper-engine[\w-]*)'/gm)].map(m => m[1]);
assert.equal(new Set(names).size, 9);
assert.equal(names.length, 9);
const clients = new Map();
const plugins = [];
for (const name of names) {
  const base = join(root, name);
  const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, '1.5.2');
  if (pkg.dsh?.client) {
    const entry = pkg.exports['./client'];
    const source = readFileSync(join(base, entry.default ?? entry), 'utf8');
    // 只执行登记外壳，不模拟 DOM，不调用 factory。vm 不构成安全沙箱。
    runInNewContext(source, { window: { __ModuleLoader__: { load(mod) {
      assert.equal(mod.id, name);
      assert.equal(typeof mod.factory, 'function');
      clients.set(mod.id, mod.factory);
    } } } }, { timeout: 3000 });
  }
  plugins.push(await import(pathToFileURL(join(base, pkg.main))));
}
assert.equal(clients.size, 7);
console.log('客户端入口登记', clients.size);
const ctx = new Context();
const routes = new Map();
const service = await ctx.plugin(c => {
  c.provide('webServer', { register(route) {
    const key = `${route.kind}:${route.path}`;
    assert(!routes.has(key), key);
    routes.set(key, route);
    return () => routes.delete(key);
  } });
});

async function checkSettings() {
  const url = '/wallpaper-engine/settings';
  const route = routes.get(`prefix:${url}`);
  assert(route);
  const server = createServer((req, res) => {
    if (req.url === url && req.method === 'GET') return route.handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise((ok, reject) => server.once('error', reject).listen(0, '127.0.0.1', ok));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      signal: AbortSignal.timeout(3000), redirect: 'error',
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.settings, null);
    assert(body.adapter);
  } finally {
    await new Promise(ok => server.close(ok));
  }
}

try {
  for (let round = 1; round <= 2; round++) {
    const fibers = [];
    try {
      for (const p of plugins) {
        const fiber = await ctx.plugin(p.default ?? p);
        fibers.push(fiber);
        assert.equal(fiber.state, 2);
      }
      assert(ctx.get('wallpaperEngineHost'));
      assert.equal(routes.size, 54);
      await checkSettings();
      console.log('轮次', round, '宿主模块', fibers.length, '路由', routes.size, '设置 GET 200');
    } finally {
      for (const f of fibers.reverse()) await f.dispose();
      assert.equal(routes.size, 0);
      assert(!ctx.get('wallpaperEngineHost'));
      console.log('卸载后路由与跨包服务均已清空');
    }
  }
} finally {
  await service.dispose();
}
