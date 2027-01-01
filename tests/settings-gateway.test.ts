import assert from "node:assert/strict";
import http from "node:http";
import test, { type TestContext } from "node:test";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { GatewayError, ModelGateway } from "@voidsh/model-gateway";

async function local(t: TestContext, handler: http.RequestListener): Promise<ModelConnectionSpec> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    id: "settings", adapter: "openai-compatible", baseUrl: `http://127.0.0.1:${address.port}/v1/`,
    credentialRef: "test-ref", modelId: "test-model", connectTimeoutMs: 2000, streamIdleTimeoutMs: 2000,
  };
}

function gateway() {
  return new ModelGateway({ resolveCredential: ref => ref === "test-ref" ? "private-token" : undefined });
}

async function chat(gw: ModelGateway, spec: ModelConnectionSpec) {
  const codes: string[] = [];
  const stream = await gw.streamFnFor(spec.id, code => codes.push(code))(gw.buildModel(spec.id), {
    messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
  } as never, undefined);
  const events = [];
  for await (const event of stream) events.push(event);
  return { codes, events };
}

for (const protocol of ["openai-completions", "openai-responses"] as const) {
  test(`${protocol} 的 Pi 请求经过网关并得到文本`, async t => {
    const responses = protocol === "openai-responses";
    const path = responses ? "/v1/responses" : "/v1/chat/completions";
    const seen: unknown[] = [];
    const spec = await local(t, async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      seen.push([req.method, req.url, req.headers.authorization, body.model, body.stream, !!body.input, !!body.messages]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (responses) {
        const item = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] };
        for (const event of [
          { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item] } },
        ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      } else {
        res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
      res.end();
    });
    const gw = gateway();
    gw.addConnection({ ...spec, protocol });
    const { codes, events } = await chat(gw, spec);
    assert.deepEqual(seen, [["POST", path, "Bearer private-token", spec.modelId, true, responses, !responses]]);
    assert.deepEqual(gw.egress.map(r => [r.path, r.outcome]), [[path, "allowed"]]);
    assert.deepEqual(codes, []);
    assert.ok(events.some(e => e.type === "text_delta" && e.delta === "ok"));
    assert.equal(events.at(-1)?.type, "done");
  });

  test(`${protocol} 本机免鉴权的 Pi 请求、发现、探测均不取密钥且无鉴权头`, async t => {
    const seen: unknown[] = [];
    const spec = await local(t, (req, res) => {
      seen.push([req.url, req.headers.authorization]);
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'alpha' }] }));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(protocol === 'openai-responses'
        ? 'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\n\n'
        : 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    const gw = new ModelGateway({ resolveCredential: () => assert.fail('不应取密钥') });
    const localSpec = { ...spec, protocol, noAuth: true };
    gw.addConnection(localSpec);
    assert.deepEqual(await gw.discoverModels(localSpec), ['alpha']);
    assert.deepEqual(await gw.probe(spec.id), { ok: true });
    const { codes, events } = await chat(gw, spec);
    assert.deepEqual(codes, []);
    assert.equal(events.at(-1)?.type, 'done');
    assert.deepEqual(seen, [['/v1/models', undefined], ['/v1/models', undefined],
      [protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions', undefined]]);
    const outbound = t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
      assert.equal(new Headers(init.headers).has('authorization'), false);
      assert.equal(init.redirect, 'manual');
      return Response.json({ data: [{ id: 'remote' }] });
    });
    for (const baseUrl of ['http://example.com', 'https://127.0.0.1.example.com']) {
      const remote = { ...localSpec, baseUrl, id: baseUrl };
      gw.addConnection(remote);
      assert.deepEqual(await gw.discoverModels(remote), ['remote']);
      assert.deepEqual(await gw.probe(remote.id), { ok: true });
    }
    assert.equal(outbound.mock.callCount(), 4);
  });

  test(`${protocol} 和模型发现拒绝重定向、环境代理`, async t => {
    const hits: string[] = [];
    const spec = await local(t, (req, res) => {
      hits.push(req.url!);
      res.writeHead(307, { location: "/other" }).end("sensitive-body");
    });
    const gw = gateway();
    gw.addConnection({ ...spec, protocol });
    assert.deepEqual((await chat(gw, spec)).codes, ["VSH_E_GATEWAY_REDIRECT_REFUSED"]);
    await assert.rejects(gw.discoverModels(spec), { code: "VSH_E_GATEWAY_REDIRECT_REFUSED" });
    const options = (http.globalAgent as unknown as { options: { proxyEnv?: unknown } }).options;
    const previous = Object.getOwnPropertyDescriptor(options, "proxyEnv");
    try {
      options.proxyEnv = {};
      assert.deepEqual((await chat(gw, spec)).codes, ["VSH_E_GATEWAY_TARGET_NOT_ALLOWED"]);
      await assert.rejects(gw.discoverModels(spec), { code: "VSH_E_GATEWAY_TARGET_NOT_ALLOWED" });
    } finally {
      if (previous) Object.defineProperty(options, "proxyEnv", previous);
      else delete options.proxyEnv;
    }
    assert.deepEqual(hits, [protocol === "openai-responses" ? "/v1/responses" : "/v1/chat/completions", "/v1/models"]);
    assert.deepEqual(gw.egress.map(r => r.outcome), ["redirect-refused", "redirect-refused", "proxy-blocked", "proxy-blocked"]);
  });
}

test("发现模型只读取临时端点，过滤、去重、限量，不替换同名连接", async t => {
  const seen: unknown[] = [];
  const spec = await local(t, (req, res) => {
    seen.push([req.method, req.url, req.headers.authorization]);
    const ids = [" A ", "A", " ", 4, "x".repeat(257), "x".repeat(256), ...Array.from({ length: 5001 }, (_, i) => String(i))];
    res.end(JSON.stringify({ data: [null, {}, ...ids.map(id => ({ id }))] }));
  });
  const gw = gateway();
  const saved = gw.addConnection({ ...spec, baseUrl: `${spec.baseUrl}old` });
  const ids = await gw.discoverModels(spec);
  assert.equal(ids.length, 5000);
  assert.deepEqual(ids.slice(0, 3), ["A", "x".repeat(256), "0"]);
  assert.equal(ids.at(-1), "4997");
  assert.deepEqual(seen, [["GET", "/v1/models", "Bearer private-token"]]);
  assert.equal(gw.connection(spec.id), saved);
  assert.equal(gw.buildModel(spec.id).api, "openai-completions");
  gw.removeConnection(spec.id);
  assert.deepEqual(gw.listConnections(), []);
  assert.throws(() => gw.connection(spec.id), GatewayError);
});

test("模型发现拒绝不安全目标、缺失凭据、错误响应和超限流，超时覆盖响应头与正文", async t => {
  const hits: string[] = [];
  const spec = await local(t, (req, res) => {
    hits.push(req.url!);
    switch (req.url) {
      case "/auth/models": return res.writeHead(401).end("sensitive-body");
      case "/failed/models": return res.writeHead(500).end("sensitive-body");
      case "/large/models":
        res.write(" ".repeat(2 * 1024 * 1024));
        return res.write('{"data":[]}'); // 不结束，须在超限时立即拒绝。
      case "/slow/models": return;
      case "/stall/models": return res.write(" ");
      default: return res.end("sensitive-body");
    }
  });
  const gw = gateway();
  const check = (patch: Partial<ModelConnectionSpec>, code: string) => assert.rejects(gw.discoverModels({ ...spec, ...patch }), error => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.code, code);
    assert.doesNotMatch(String(error) + JSON.stringify(error), /sensitive-body|private-token|test-ref/);
    return true;
  });
  await check({ baseUrl: "http://private-token@localhost" }, "VSH_E_GATEWAY_TARGET_NOT_ALLOWED");
  await check({ baseUrl: "private-token" }, "VSH_E_GATEWAY_TARGET_NOT_ALLOWED");
  await check({ credentialRef: "missing" }, "VSH_E_GATEWAY_UNAUTHORIZED");
  assert.deepEqual(hits, []);
  const url = (path: string) => new URL(`/${path}`, spec.baseUrl).href;
  await check({ baseUrl: url("auth") }, "VSH_E_GATEWAY_UNAUTHORIZED");
  for (const path of ["failed", "invalid", "large"]) await check({ baseUrl: url(path) }, "VSH_E_GATEWAY_UNAVAILABLE");
  await check({ baseUrl: url("slow"), connectTimeoutMs: 80 }, "VSH_E_GATEWAY_TIMEOUT");
  await check({ baseUrl: url("stall"), streamIdleTimeoutMs: 80 }, "VSH_E_GATEWAY_TIMEOUT");
  assert.deepEqual(gw.listConnections(), []);
  assert.doesNotMatch(JSON.stringify(gw.egress), /sensitive-body|private-token|test-ref/);
});
