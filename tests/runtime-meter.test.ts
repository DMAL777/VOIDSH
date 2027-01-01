import assert from 'node:assert/strict';
import http from 'node:http';
import test, { type TestContext } from 'node:test';
import { PiEngine } from '@voidsh/engine-pi';
import { ModelGateway } from '@voidsh/model-gateway';
import type { VshEvent } from '@voidsh/contracts';

async function run(t: TestContext, enabled?: boolean, partial = false) {
  const requests: { role: string; content: string }[][] = [];
  const events: VshEvent[] = [];
  const contexts: unknown[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw).messages);
    const n = requests.length;
    const delta = n === 3 ? { role: 'assistant', content: '完成' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: 'sample', arguments: '{}' } }],
    };
    const chunk = { id: `id_${n}`, object: 'chat.completion.chunk', model: 'local',
      choices: [{ index: 0, delta, finish_reason: n === 3 ? 'stop' : 'tool_calls' }],
      ...(n === 1 ? { usage: { prompt_tokens: 400, completion_tokens: 25, total_tokens: 425, prompt_tokens_details: { cached_tokens: 300 } } }
        : n === 2 && partial ? { usage: { prompt_tokens: 500 } } : {}),
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const gw = new ModelGateway({ resolveCredential: () => undefined });
  gw.addConnection({ id: 'meter', adapter: 'openai-compatible', modelId: 'local', noAuth: true, credentialRef: 'none',
    baseUrl: `http://127.0.0.1:${addr.port}/v1/`, contextWindow: 8192, connectTimeoutMs: 2000, streamIdleTimeoutMs: 2000 });
  const engine = new PiEngine({
    ...(enabled === undefined ? {} : { runtimeMeter: enabled }),
    model: gw.buildModel('meter'), streamFn: gw.streamFnFor('meter'),
    status() {}, emit(event) { events.push(event); }, gatewayFailure: () => undefined,
    beforeStep: () => requests.length < 3,
    transformContext: async messages => { contexts.push(messages); return messages; },
    toolDescriptors: () => [{ name: 'sample', capability: 'sample', description: '测试', parameters: { type: 'object', properties: {} } }],
    validateRawArgs: () => undefined, beforeToolCall: async () => undefined,
    runTool: async () => ({ ok: true, content: `工具原文${requests.length}` }),
  });
  const result = await engine.run({ runId: 'r', sessionId: 's', prompt: '执行', systemPrompt: '稳定前缀' }, new AbortController().signal);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, '完成');
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify([events, contexts]), /runtime-meter/);
  return { requests, events };
}

test('默认从第二次模型请求开始，仅尾部反馈上轮数据；不累积到历史或污染事件用量', async t => {
  const { requests, events } = await run(t);
  const [first, second, third] = requests;
  assert.ok(first && second && third);
  assert.doesNotMatch(JSON.stringify(first), /runtime-meter/);
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(third.slice(0, second.length - 1), second.slice(0, -1));
  const tail = second.at(-1)!;
  assert.equal(tail.role, 'tool');
  assert.match(tail.content, /^工具原文1\n\n\[runtime-meter\]/);
  assert.match(tail.content, /输入400 输出25 合计425 tokens 缓存命中300\/400 \(75.0%\)/);
  assert.match(tail.content, /费用未知.*1轮累计425 tokens.*上下文估计\d+\/配置窗口8192.*T\d\d:\d\d:.*Z 已用[\d.]+秒/);
  assert.equal(third[second.length - 1]?.content, '工具原文1');
  assert.match(third.at(-1)!.content, /^工具原文2\n\n\[runtime-meter\].*合计估计\d+ tokens 缓存命中未知.*费用未知.*2轮累计估计\d+/);
  assert.deepEqual(events.filter(e => e.type === 'message_end').map(e => e.usage), [
    { inputTokens: 400, outputTokens: 25, totalTokens: 425 }, undefined, undefined,
  ]);
});

test('仅上报输入时，Pi 自动生成的非零合计不能当完整用量', async t => {
  const { requests } = await run(t, true, true);
  assert.match(requests[2]!.at(-1)!.content, /输入500 输出未知 合计估计\d+ tokens.*2轮累计估计/);
});

test('runtimeMeter: false 关闭反馈，保留原始工具结果', async t => {
  const { requests } = await run(t, false);
  assert.doesNotMatch(JSON.stringify(requests), /runtime-meter/);
  assert.equal(requests[1]?.at(-1)?.content, '工具原文1');
});
