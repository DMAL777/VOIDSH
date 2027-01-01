// 使用本地已安装的 Pi 官方扩展原文件，模型端口用固定断言代替。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { VshRuntime } from '../../apps/host/src/runtime.ts';
const { Context } = createRequire(new URL('../../apps/host/package.json', import.meta.url))('@deepseek-ai/cordis');
const extensions = await Promise.all(['hello','input-transform','session-name'].map(async name =>
  (await import(`./node_modules/@earendil-works/pi-coding-agent/examples/extensions/${name}.ts`)).default));
const root = mkdtempSync(path.join(tmpdir(), 'vsh-official-'));
const ctx = new Context();
let host, calls = 0;
try {
  await ctx.plugin(nested => {
    host = new VshRuntime(nested, {
      connection: { id: 'mock', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:12345/v1', modelId: 'mock/tool', credentialRef: 'VSH_PI_TEST', connectTimeoutMs: 4000, streamIdleTimeoutMs: 4000 },
      fileRoots: [root], backupDir: root + '-backup', piExtensions: extensions,
      services: { engine: ports => ({ abort() {}, async run({runId, prompt}, signal) {
        calls++;
        assert.match(prompt,/1-2 sentences: VoidSH/);
        const args = { name: 'VoidSH' };
        assert.equal(await ports.beforeToolCall(runId, 'foo', 'hello', args, signal), undefined);
        const value = await ports.runTool(runId, 'foo', 'hello', args, signal);
        assert.equal(value.content, 'Hello, VoidSH!');
        assert.deepEqual(value.details, { greeted: 'VoidSH' });
        return { status:'succeeded', text:value.content };
      } }) },
    });
  });
  await host.ready;
  assert.ok(host.resourceSnapshot().tools.includes('hello'));
  await host.piCommand('demo', 'session-name', 'VoidSH');
  assert.match(await host.piCommand('demo', 'session-name', ''), /Session: VoidSH/);
  for (const prompt of ['ping','?quick VoidSH']) {
    const id = await host.startRun(prompt, 'demo');
    const until = Date.now()+5000;
    while (!['failed','cancelled','succeeded'].includes(host.status(id))) {
      assert.ok(Date.now() < until);
      for (const req of host.pendingAuthorizations(id)) {
        assert.equal(req.operation, 'hello'); assert.ok(host.decide(req.id, 'approved'));
      }
      await delay(5);
    }
    assert.equal(host.status(id),'succeeded');
    assert.equal(calls, prompt === 'ping' ? 0 : 1);
  }
  console.log('Pi 官方 hello、input-transform、session-name 验证通过');
} finally { host?.dispose(); await ctx.fiber.dispose(); }
