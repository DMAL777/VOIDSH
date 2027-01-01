// 可选真实包验收。使用已安装的 tsx 启动，参数为可信扩展的入口文件。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { VshRuntime } from '../apps/host/src/runtime.ts';
import { createMockServer } from '../tools/mock-model-server.mjs';
const { Context } = createRequire(new URL('../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
const entry = pathToFileURL(path.resolve(process.argv[2]));
const root = mkdtempSync(path.join(tmpdir(), 'vsh-pi-check-'));
process.chdir(root);
const agent = path.join(root, 'agent');
mkdirSync(agent);
process.env.PI_CODING_AGENT_DIR = process.env.PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR = agent;
process.env.VSH_PI_TEST = 'local-mock-key';
const { default: extension } = await import(entry.href);
const mock = createMockServer();
mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
try {
  for (const [mode, decisions, written] of [['deny', [], false], ['ask', ['denied'], false], ['ask', ['approved', 'denied'], false], ['ask', ['approved', 'approved'], true], ['allow', ['denied'], false]]) {
    const cwd = mkdtempSync(path.join(root, 'work-'));
    mkdirSync(path.join(cwd, 'notes'));
    writeFileSync(path.join(agent, 'pi-permissions.jsonc'), JSON.stringify({ defaultPolicy: { tools: 'ask', bash: 'deny', mcp: 'ask', skills: 'ask', special: 'ask' }, tools: { read: 'allow', write: mode, edit: 'deny' } }));
    const ctx = new Context();
    let host;
    try {
      await ctx.plugin(nested => {
        host = new VshRuntime(nested, { connection: { id: 'mock', adapter: 'openai-compatible', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, modelId: 'mock/tool', credentialRef: 'VSH_PI_TEST', connectTimeoutMs: 4000, streamIdleTimeoutMs: 4000 }, fileRoots: [cwd], backupDir: path.join(root, 'backup'), piExtensions: [extension] });
      });
      await host.ready;
      assert.ok(host.resourceSnapshot().piCommands.some(c => c.name === 'permission-system'));
      assert.match(await host.piCommand('demo', 'permission-system', ''), /TUI/);
      const id = await host.startRun('test', 'demo');
      const seen = [];
      const until = Date.now() + 10000;
      while (!['failed','cancelled','succeeded'].includes(host.status(id))) {
        assert.ok(Date.now() < until, '等待超时');
        for (const req of host.pendingAuthorizations(id)) {
          assert.ok(host.authorizationPreview(req.id));
          seen.push(req.operation);
          assert.ok(host.decide(req.id, decisions[seen.length - 1] ?? 'denied'));
        }
        await delay(10);
      }
      console.log(mode, decisions, host.status(id), seen);
      assert.equal(host.status(id), 'succeeded');
      assert.deepEqual(seen, (mode === 'ask' ? ['pi.write','write'] : ['write']).slice(0, decisions.length));
      const file = path.join(cwd, 'notes/mock.txt');
      assert.equal(existsSync(file), written);
      if (written) assert.match(readFileSync(file, 'utf8'), /模拟节点/);
    } finally { host?.dispose(); await ctx.fiber.dispose(); }
  }
} finally { mock.closeAllConnections(); mock.close(); }
