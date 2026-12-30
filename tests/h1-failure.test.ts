// H1：只观察网关单次调用。内存传输替身记录全部尝试，不创建套接字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelGateway } from '../apps/model-gateway/src/index.ts';

const origin = 'http://127.0.0.1:38401/v1';
const target = origin + '/chat/completions';
const other = 'http://127.0.0.1:38402/v1/chat/completions';
const cases = [
  ['正常', 200, 'allowed', ''],
  ['断线', 0, 'unreachable', 'VSH_E_GATEWAY_UNAVAILABLE'],
  ['鉴权拒绝', 403, 'refused', 'VSH_E_GATEWAY_UNAUTHORIZED'],
  ['重定向', 307, 'redirect-refused', 'VSH_E_GATEWAY_REDIRECT_REFUSED'],
  ['未批准端口', -1, 'refused', 'VSH_E_GATEWAY_TARGET_NOT_ALLOWED'],
] as const;
for (const [name, status, outcome, code] of cases) {
  test(`H1 网关单次调用：${name}，无额外目标或重试`, async (t) => {
    const gateway = new ModelGateway({ resolveCredential: () => 'synthetic' });
    const conn = gateway.addConnection({ id: 'h1', adapter: 'openai-compatible', baseUrl: origin,
      modelId: 'mock', credentialRef: 'H1_MOCK', connectTimeoutMs: 500, streamIdleTimeoutMs: 500 });
    const attempts: [string, RequestInit['redirect']][] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
      attempts.push([String(url), init.redirect]);
      if (status === 0) throw new TypeError('synthetic disconnect');
      return new Response('local', { status: status < 0 ? 200 : status, headers: { location: other } });
    });
    const failures: string[] = [];
    const send = gateway.controlledFetch(conn, new AbortController().signal, c => failures.push(c));
    const result = send(status < 0 ? other : target, { method: 'POST' });
    if (code) await assert.rejects(result, { code });
    else assert.equal(await (await result).text(), 'local');
    assert.deepEqual(attempts, status < 0 ? [] : [[target, 'manual']], '出口次数、目标或重定向策略偏离');
    assert.deepEqual(failures, code ? [code] : []);
    assert.deepEqual(gateway.egress.map(r => r.outcome), [outcome]);
  });
}
