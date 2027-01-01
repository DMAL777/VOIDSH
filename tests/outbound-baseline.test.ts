import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { API_PATHS } from '@voidsh/contracts';

const root = resolve(import.meta.dirname, '..');
const { consoleEnv } = await import(new URL('../scripts/console-env.mjs', import.meta.url).href);

if (process.argv[2] === '--exercise-host') {
  await exerciseHost();
} else registerTests();

// 在独立进程内启动真实宿主，保留回环 HTTP；模型请求在 fetch 边界截获，不解析外部域名。
async function exerciseHost() {
  assert.ok(process.argv[3]);
  assert.equal(process.env.VSH_WORKSPACE_ROOT, process.argv[3]);
  assert.equal(process.env.VSH_STORE_DIR, undefined);
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  process.env.VSH_PORT = String(address.port);
  await new Promise<void>(done => probe.close(() => done()));
  // 覆盖绕过 fetch 的 HTTP(S) 和直接 TCP 连接，即使调用方吞掉异常也会记录。
  const unexpected: string[] = [];
  Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
    apply(connect, socket, args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (options?.host !== '127.0.0.1' || Number(options.port) !== address.port) {
        unexpected.push(String(options?.host ?? options));
        throw Error('检测到额外外发');
      }
      return Reflect.apply(connect, socket, args);
    },
  });
  const localFetch = globalThis.fetch;
  const requests: { url: string; body: string }[] = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: String(init?.body) });
    const first = requests.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'missing.txt' }) } }] } : { role: 'assistant', content: '完成' };
    const chunk = { id: 'sample', object: 'chat.completion.chunk', model: 'sample',
      choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };
  await import('../apps/host/src/main.ts');
  const base = `http://127.0.0.1:${process.env.VSH_PORT}`;
  const page = await localFetch(base);
  const cookie = page.headers.get('set-cookie')!.split(';')[0]!;
  const { token } = await (await localFetch(base + '/api/bootstrap', { headers: { cookie } })).json() as { token: string };
  async function post(path: string, data: object) {
    const res = await localFetch(base + path, { method: 'POST', headers: { cookie, 'x-vsh-token': token,
      origin: base, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!res.ok) throw Error(await res.text());
    return await res.json() as Record<string, string>;
  }
  const { selected } = await post('/api/settings/providers', { action: 'save', revision: 0, name: '用户端点',
    baseUrl: 'https://model.example.invalid/v1', apiKey: crypto.randomUUID(), protocol: 'openai-completions',
    models: ['sample'], enabled: ['sample'] });
  const { runId } = await post('/api/runs', { prompt: '读取文件', connection: selected });
  const events = await (await localFetch(`${base}/api/runs/${runId}/events?since=0`, { headers: { cookie } })).text();
  if (!events.includes('succeeded')) throw Error(events.slice(-800));
  assert.deepEqual(unexpected, []);
  console.log('OUTBOUND ' + JSON.stringify(requests));
  process.emit('SIGTERM');
}

function registerTests() {
  test('桌面中转脚本导入控制台后必须显示菜单，并能输入 0 退出', async () => {
    const entry = new URL('../scripts/console.mjs', import.meta.url).href;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(entry)}`], {
      cwd: tmpdir(), env: {...consoleEnv(process.env,true), VSH_PORT:'0'}, timeout:10000,
    });
    let output = '', answered = false;
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (!answered && output.includes('请选择 >')) {
        answered = true;
        child.stdin.end('0\n');
      }
    });
    const [code] = await once(child,'close');
    assert.equal(code,0);
    assert.ok(answered && output.includes('启动 VoidSH'), '未显示控制台菜单就退出');
  });

  test('控制台正常启动保留用户配置，隔离自测不继承 VSH_*', () => {
    const source = { PATH: 'path', VSH_PORT: '9090', VSH_WORKSPACE_ROOT: 'workspace', VSH_RUNTIME_METER: '0',
      VSH_STORE_DIR: 'store', VSH_BASH: '0', vsh_test_fixtures: '1' };
    assert.deepEqual(consoleEnv(source, true), { PATH: 'path' });
    assert.deepEqual(consoleEnv(source), source);
  });

  for (const disabled of [false, true]) {
    test(disabled ? 'VSH_RUNTIME_METER=0 关闭反馈，模型照常调用' : '默认仅向设置中心选定的云端点反馈上轮用量', t => {
      const workspace = mkdtempSync(join(tmpdir(), 'voidsh-outbound-'));
      t.after(() => rmSync(workspace, { recursive: true, force: true }));
      const env = consoleEnv(process.env, true);
      env.VSH_WORKSPACE_ROOT = workspace;
      if (disabled) env.VSH_RUNTIME_METER = '0';
      const child = spawnSync(process.execPath, [import.meta.filename, '--exercise-host', workspace], {
        cwd: root, env: consoleEnv(env), encoding: 'utf8', timeout: 20000,
      });
      assert.equal(child.status, 0, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`);
      const requests = JSON.parse(/^OUTBOUND (.+)$/m.exec(child.stdout)![1]!) as { url: string; body: string }[];
      assert.deepEqual(requests.map(r => r.url), Array(2).fill('https://model.example.invalid/v1/chat/completions'));
      assert.doesNotMatch(requests[0]!.body, /runtime-meter/);
      if (disabled) assert.doesNotMatch(requests[1]!.body, /runtime-meter/);
      else assert.match(JSON.parse(requests[1]!.body).messages.at(-1).content, /\[runtime-meter\].*合计42 tokens/);
    });
  }

  test('前端资源不引用外站，网络请求只走宿主 API', () => {
    const dir = join(root, 'apps/web/public');
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(?:html|css|m?js|svg)$/i.test(file)) continue;
      const text = readFileSync(join(dir, file), 'utf8')
        .replace(/placeholder="[^"]*http:\/\/127\.0\.0\.1:8080\/v1"/, '')
        .replace('function api(path, options = {})', '');
      assert.doesNotMatch(text, /(?:https?|wss?):\/\/|["'`(=]\s*\/\/[^"'`\s]|\b(?:sendBeacon|WebSocket|XMLHttpRequest)\b/i, file);
      if (file !== 'client.js') {
        assert.doesNotMatch(text, /\b(?:fetch|EventSource)\s*\(|\b(?:api|raw)\s*\((?!routes\.)/, file);
      } else {
        assert.doesNotMatch(text, /\bfetch\s*\((?!path,)|\bEventSource\s*\((?!routes\.events\()/);
        const client=runInNewContext(readFileSync(join(dir,file),'utf8')+'\ncreateHostClient(()=>"test")',{});
        assert.throws(()=>client.raw('https://unconfigured.invalid/'),/仅支持宿主/);
        assert.deepEqual(Object.keys(client.routes).sort(),Object.keys(API_PATHS).sort());
        for (const [key,path] of Object.entries(API_PATHS)) {
          const route=client.routes[key];
          const url=typeof route==='function' ? route('a/b','x?y') : route;
          assert.equal(url,path.replace(':id','a%2Fb').replace(':request','x%3Fy'));
          assert.ok(url.startsWith('/api/'));
        }
      }
    }
  });
}
