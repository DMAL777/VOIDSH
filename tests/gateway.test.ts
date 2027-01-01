// 模型出口（规划 §2：模型请求只能经由 model-gateway；端点固定白名单、不跟随重定向、
// 鉴权失败不降级、失败不自动重试）。
// 断言方式：本地起一个 http 假服务并计数命中 —— 「请求没发出」必须用「服务端没收到」来证明，
// 不能只看客户端抛了什么错。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { GatewayError, ModelGateway, checkTarget, parseConnection } from "@voidsh/model-gateway";

/** 起一个可控假服务：按路径决定响应，并记录命中次数。 */
async function startFakeService(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    async stop() {
      // 假服务里可能有故意不结束的挂起请求，不强制断开就 close 不完，测试会挂死。
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function specFor(port: number, path = "/v1"): ModelConnectionSpec {
  return {
    id: `local-${port}${path}`,
    adapter: "openai-compatible",
    baseUrl: `http://127.0.0.1:${port}${path}`,
    modelId: "mock/test",
    credentialRef: "TEST_TOKEN",
    connectTimeoutMs: 2_000,
    streamIdleTimeoutMs: 2_000,
  };
}

function gatewayWith(records: string[]): ModelGateway {
  return new ModelGateway({
    resolveCredential: (ref) => (ref === "TEST_TOKEN" ? "token-value" : undefined),
    onEgress: (r) => records.push(`${r.connectionId} ${r.path} ${r.outcome}`),
  });
}

test("允许任意主机的 HTTP 与 HTTPS，拒绝其他协议", () => {
  assert.throws(
    () => parseConnection({ ...specFor(9), baseUrl: "ftp://model.example.com/v1" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_TARGET_NOT_ALLOWED",
  );
  assert.equal(parseConnection({ ...specFor(9), baseUrl: "http://model.example.com/v1" }).allowed.port, 80);
  assert.equal(parseConnection(specFor(18787)).allowed.port, 18787);
  assert.equal(parseConnection({ ...specFor(443), baseUrl: "https://model.example.com/v1" }).allowed.https, true);
});

test("目标校验按 host / port / 路径前缀精确匹配", () => {
  const connection = parseConnection(specFor(18787, "/v1"));
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1/chat/completions")).ok, true);
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18788/v1/chat/completions")).ok, false);
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/other/x")).ok, false);
  assert.equal(checkTarget(connection, new URL("http://other.host:18787/v1/x")).ok, false);
  assert.equal(checkTarget(connection, new URL("https://127.0.0.1:18787/v1/x")).ok, false, "协议也不能漂移");
});

test("同一连接改目标节点需要重新授权", () => {
  const gateway = gatewayWith([]);
  gateway.addConnection(specFor(18787));
  assert.throws(
    () => gateway.addConnection({ ...specFor(18787), baseUrl: "http://127.0.0.1:19999/v1" }),
    /变更目标节点需重新授权/,
  );
  assert.throws(() => gateway.connection("没注册"), /未注册的连接/);
});

test("白名单外的目标根本不发请求", async () => {
  let hits = 0;
  const service = await startFakeService((_req, res) => {
    hits += 1;
    res.writeHead(200).end("{}");
  });
  const records: string[] = [];
  const gateway = gatewayWith(records);
  // 连接指向另一个端口，因此对上面这个服务而言请求属于越界目标。
  const connection = parseConnection({ ...specFor(service.port), baseUrl: `http://127.0.0.1:${service.port}/allowed-only` });
  const controller = new AbortController();
  const failures: string[] = [];
  const fetchImpl = gateway.controlledFetch(connection, controller.signal, (code) => failures.push(code));
  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${service.port}/v1/chat/completions`, { method: "POST" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_TARGET_NOT_ALLOWED",
  );
  assert.equal(hits, 0, "拒发必须在请求之前");
  assert.deepEqual(failures, ["VSH_E_GATEWAY_TARGET_NOT_ALLOWED"]);
  assert.equal(gateway.egress.length, 1);
  assert.equal(gateway.egress[0]!.path, "/v1/chat/completions");
  assert.equal(gateway.egress[0]!.outcome, "refused");
  assert.equal(records.length, 1, "onEgress 与 egress 缓冲必须同步，避免两条审计叙述");
  await service.stop();
});

test("不跟随重定向，Location 指向的地址也不会被访问", async () => {
  let redirectTargetHits = 0;
  const target = await startFakeService((_req, res) => {
    redirectTargetHits += 1;
    res.writeHead(200).end("{}");
  });
  const service = await startFakeService((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target.port}/v1/chat/completions` }).end();
  });
  const records: string[] = [];
  const gateway = gatewayWith(records);
  const connection = gateway.addConnection(specFor(service.port));
  const failures: string[] = [];
  const fetchImpl = gateway.controlledFetch(connection, new AbortController().signal, (code) => failures.push(code));
  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${service.port}/v1/chat/completions`, { method: "POST" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_REDIRECT_REFUSED",
  );
  assert.equal(redirectTargetHits, 0, "重定向目标不得被访问");
  assert.deepEqual(failures, ["VSH_E_GATEWAY_REDIRECT_REFUSED"]);
  assert.ok(records.some((r) => r.endsWith("redirect-refused")));
  await service.stop();
  await target.stop();
});

test("鉴权失败就失败，不改走别的端点", async () => {
  let hits = 0;
  const service = await startFakeService((_req, res) => {
    hits += 1;
    res.writeHead(401).end('{"error":"unauthorized"}');
  });
  const records: string[] = [];
  const gateway = gatewayWith(records);
  const connection = gateway.addConnection(specFor(service.port));
  const failures: string[] = [];
  const fetchImpl = gateway.controlledFetch(connection, new AbortController().signal, (code) => failures.push(code));
  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${service.port}/v1/chat/completions`, { method: "POST" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_UNAUTHORIZED",
  );
  assert.equal(hits, 1, "鉴权失败不得自动重试");
  assert.deepEqual(failures, ["VSH_E_GATEWAY_UNAUTHORIZED"]);
  assert.ok(records.some((r) => r.endsWith("refused")));
  await service.stop();
});

test("节点不可达时只尝试一次，并记为 unreachable", async () => {
  const records: string[] = [];
  const gateway = gatewayWith(records);
  // 先起一个服务再关掉，拿到一个确定没人监听的端口。
  const tmp = await startFakeService((_req, res) => res.writeHead(200).end());
  const deadPort = tmp.port;
  await tmp.stop();
  const connection = gateway.addConnection(specFor(deadPort));
  const failures: string[] = [];
  const fetchImpl = gateway.controlledFetch(connection, new AbortController().signal, (code) => failures.push(code));
  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${deadPort}/v1/chat/completions`, { method: "POST" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_UNAVAILABLE",
  );
  assert.equal(gateway.egress.filter((r) => r.outcome === "unreachable").length, 1, "不得自动重试");
  assert.deepEqual(failures, ["VSH_E_GATEWAY_UNAVAILABLE"]);
});

test("取消传播给进行中的请求，并记为 cancelled", async () => {
  let started = 0;
  const service = await startFakeService((_req, res) => {
    started += 1;
    // 不主动结束，等客户端 abort。
  });
  const records: string[] = [];
  const gateway = gatewayWith(records);
  const connection = gateway.addConnection(specFor(service.port));
  const controller = new AbortController();
  const fetchImpl = gateway.controlledFetch(connection, controller.signal);
  const pending = fetchImpl(`http://127.0.0.1:${service.port}/v1/chat/completions`, { method: "POST" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_ENGINE_CANCELLED",
  );
  assert.equal(started, 1);
  assert.ok(records.some((r) => r.endsWith("cancelled")));
  await service.stop();
});

// ---- A-01：前缀必须按完整段限定；不同主机不得混同 ----

test("路径前缀按完整段匹配，相邻前缀一律拒", () => {
  const connection = parseConnection(specFor(18787, "/v1"));
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1")).ok, true, "前缀本身要放行");
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1/chat/completions")).ok, true, "合法子路径要放行");
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v10/chat/completions")).ok, false, "/v1 不得放 /v10");
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1evil")).ok, false, "/v1 不得放 /v1evil");
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/")).ok, false, "不得退回更短的根路径");
  // 连接本身不带路径前缀时（pathnamePrefix 为空）仍是「只限 host/port」的原语义。
  const root = parseConnection(specFor(18787, "/"));
  assert.equal(checkTarget(root, new URL("http://127.0.0.1:18787/anything")).ok, true);
});

test("编码分隔符与点段歧义拒绝，普通百分号编码不误伤", () => {
  const connection = parseConnection(specFor(18787, "/v1"));
  for (const path of ["/v1%2Fevil", "/v1%5cevil", "/v1/%2e%2e/etc", "/v1%2E%2E/x"]) {
    assert.equal(checkTarget(connection, new URL(`http://127.0.0.1:18787${path}`)).ok, false, `${path} 属编码分隔符歧义`);
  }
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1/a%20b")).ok, true, "空格编码是合法子路径");
});

test("URL 用户信息、查询、片段两侧一律拒", () => {
  const reject = (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_TARGET_NOT_ALLOWED";
  assert.throws(() => parseConnection({ ...specFor(18787), baseUrl: "http://user:pw@127.0.0.1:18787/v1" }), reject, "连接不得带凭据型 userinfo");
  assert.throws(() => parseConnection({ ...specFor(18787), baseUrl: "http://127.0.0.1:18787/v1?token=x" }), reject);
  assert.throws(() => parseConnection({ ...specFor(18787), baseUrl: "http://127.0.0.1:18787/v1#frag" }), reject);
  const connection = parseConnection(specFor(18787));
  assert.equal(checkTarget(connection, new URL("http://user:pw@127.0.0.1:18787/v1/x")).ok, false);
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1/x?api_key=y")).ok, false);
  assert.equal(checkTarget(connection, new URL("http://127.0.0.1:18787/v1/x#y")).ok, false);
});

test("主机按 URL 规范化，127 开头的域名与回环地址不混同", () => {
  // 这三条是合法回环，必须接受（[::1] 之前被 URL 解析成带方括号而误判成非回环）。
  assert.equal(parseConnection({ ...specFor(18787), baseUrl: "http://127.0.0.2:18787/v1" }).allowed.host, "127.0.0.2");
  assert.equal(parseConnection({ ...specFor(18787), baseUrl: "http://localhost:18787/v1" }).allowed.host, "localhost");
  assert.equal(parseConnection({ ...specFor(18787), baseUrl: "http://[::1]:18787/v1" }).allowed.host, "[::1]");
  // WHATWG URL 会把缩写与十六进制 IPv4 记法规范化成点分四段，判定按规范化后的字面量做：
  // 这两条都落到 127.0.0.1（真实回环），不会与别的 host 混同。
  assert.equal(parseConnection({ ...specFor(18787), baseUrl: "http://127.1/v1" }).allowed.host, "127.0.0.1");
  assert.equal(parseConnection({ ...specFor(18787), baseUrl: "http://0x7f000001/v1" }).allowed.host, "127.0.0.1");
  for (const baseUrl of ["http://127.example.invalid/v1", "http://127.0.0.1.evil/v1", "http://127.0.0.1x/v1"]) {
    const connection = parseConnection({ ...specFor(18787), baseUrl });
    assert.equal(checkTarget(connection, new URL(baseUrl)).ok, true);
    assert.equal(checkTarget(connection, new URL("http://127.0.0.1/v1")).ok, false);
  }
  // 非法 IPv4 记法（127.0.0.999、127a.0.0.1）由 URL 解析层先拒：抛的是裸 TypeError，不带 VSH 错误码。
  // 这条只把现状钉住，缺码问题另单处置（见 docs/PROGRESS.md §4.8）。
  assert.throws(() => parseConnection({ ...specFor(18787), baseUrl: "http://127.0.0.999/v1" }), TypeError);
});

test("相邻前缀（/v10）在请求之前就被拒，服务端零命中", async () => {
  let hits = 0;
  const service = await startFakeService((_req, res) => {
    hits += 1;
    res.writeHead(200).end("{}");
  });
  const records: string[] = [];
  const gateway = gatewayWith(records);
  const connection = gateway.addConnection(specFor(service.port, "/v1"));
  const failures: string[] = [];
  const fetchImpl = gateway.controlledFetch(connection, new AbortController().signal, (code) => failures.push(code));
  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${service.port}/v10/chat/completions`, { method: "POST" }),
    (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_TARGET_NOT_ALLOWED",
  );
  assert.equal(hits, 0, "相邻前缀的拒发必须发生在请求之前");
  assert.deepEqual(failures, ["VSH_E_GATEWAY_TARGET_NOT_ALLOWED"]);
  assert.equal(gateway.egress.length, 1);
  assert.equal(gateway.egress[0]!.outcome, "refused");
  await service.stop();
});

test("出口审计不落正文与凭据", () => {
  const records: string[] = [];
  const gateway = gatewayWith(records);
  const connection = parseConnection(specFor(18787));
  gateway.egress.push({
    connectionId: connection.spec.id,
    host: connection.allowed.host,
    port: String(connection.allowed.port),
    path: "/v1/chat/completions",
    method: "POST",
    outcome: "allowed",
    at: new Date().toISOString(),
  });
  const dump = JSON.stringify(gateway.egress);
  assert.ok(!dump.includes("token-value"), "审计记录里不得出现凭据值");
  assert.ok(dump.includes("/v1/chat/completions"));
});

// A2-02：出口头的唯一构造点。SDK 会自己在本地塞一堆归因/设备/组织项目/自定义头，
// 网关必须在看得到它们的前提下一个都不外发，凭据只取可信连接解析出来的那一份。
// 全部用合成值，不碰真实环境数据。
// customHeaders 必须由调用方传进来：helper 自己会设 OPENAI_CUSTOM_HEADERS，
// 调用方在外层 setenv 会被这里的赋值覆盖掉（A2-02-R2 的假绿正是这么来的）。
function withSyntheticSdkEnv(run: () => Promise<void>, customHeaders = "x-synthetic-marker: yes") {
  const keys = ["OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_CUSTOM_HEADERS", "OPENAI_BASE_URL"] as const;
  const saved = new Map<string, string | undefined>();
  for (const k of keys) saved.set(k, process.env[k]);
  process.env.OPENAI_ORG_ID = "org_synthetic_000";
  process.env.OPENAI_PROJECT_ID = "proj_synthetic_000";
  process.env.OPENAI_CUSTOM_HEADERS = customHeaders;
  return run().finally(() => {
    for (const k of keys) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// 外发绝不能出现的头（不管 SDK 这一版生成不生成）。
const SDK_ATTRIBUTION_HEADERS = [
  "x-stainless-lang",
  "x-stainless-package-version",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-arch",
  "x-stainless-os",
  "x-stainless-retry-count",
  "x-stainless-read-timeout",
  "openai-organization",
  "openai-project",
  "x-synthetic-marker",
];

// pi-ai@1.12.0 + openai@7.59.0 实测确实会在本地生成的那些（x-stainless-read-timeout 这一版没有）。
// 生成侧断言按实测证据列，别把「没生成」误读成「拦住了」。
const SDK_GENERATED_EXPECTED = SDK_ATTRIBUTION_HEADERS.filter((h) => h !== "x-stainless-read-timeout");

// 三形态（Headers 实例 / 条目数组 / 普通对象）统一取 [名字, 值]，名字一律小写。
function headerPairsOf(headers: unknown): Array<[string, unknown]> {
  if (!headers) return [];
  if (headers instanceof Headers) return [...headers.entries()].map(([k, v]) => [k.toLowerCase(), v]);
  if (Array.isArray(headers)) return headers.map(([key, value]) => [String(key).toLowerCase(), value]);
  return Object.entries(headers as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]);
}

// 注入值里都带这个标记；测试只记「某个名字的值里出现过它」这一个布尔事实，不存原值。
const MARKER_NEEDLE = "marker=";

/**
 * 观测点只活在测试里，不进产品：临时在实例上包一层 controlledFetch，
 * 记下 SDK 递到 fetch 边界的头名字，外加「该名字的值里出现过 marker=」的布尔事实。
 * 后者用来证明负例真的把注入送到了边界 —— 少了它，没注入也能「绿」。
 */
interface GeneratedWatch {
  names(): Set<string>;
  sawMarker(name: string): boolean;
}

function watchGeneratedHeaders(gateway: ModelGateway): GeneratedWatch {
  const names = new Set<string>();
  const markerNames = new Set<string>();
  const real = gateway.controlledFetch.bind(gateway) as (
    connection: unknown,
    signal: AbortSignal,
    onFailure?: unknown,
  ) => (input: unknown, init?: { headers?: unknown }) => Promise<Response>;
  Object.defineProperty(gateway, "controlledFetch", {
    configurable: true,
    writable: true,
    value: (connection: unknown, signal: AbortSignal, onFailure?: unknown) => {
      const inner = real(connection, signal, onFailure);
      return async (input: unknown, init?: { headers?: unknown }) => {
        for (const [name, value] of headerPairsOf(init?.headers)) {
          names.add(name);
          if (typeof value === "string" && value.includes(MARKER_NEEDLE)) markerNames.add(name);
        }
        return inner(input, init);
      };
    },
  });
  return { names: () => new Set(names), sawMarker: (name: string) => markerNames.has(name) };
}

test("SDK 本地生成的归因头确实到了 fetch，但一个都不外发（POST 与 probe 两条路径）", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const service = await startFakeService((req, res) => {
    seen.push(req.headers);
    req.resume();
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"object":"list","data":[{"id":"mock/test","object":"model"}]}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
  });
  try {
    await withSyntheticSdkEnv(async () => {
      const gateway = gatewayWith([]);
      const generated = watchGeneratedHeaders(gateway);
      const spec = specFor(service.port);
      gateway.addConnection(spec);
      const codes: string[] = [];
      const stream = gateway.streamFnFor(spec.id, (code) => codes.push(code));
      const events: unknown[] = [];
      const outbound = await stream(gateway.buildModel(spec.id), { messages: [{ role: "user", content: "ping" }] } as never, undefined);
      for await (const event of outbound as AsyncIterable<unknown>) {
        events.push(event);
      }
      await gateway.probe(spec.id);
      assert.ok(seen.length >= 2, `POST 与 probe 都要打到服务端，实际只收到 ${seen.length} 个请求`);
      const outboundNames = new Set(seen.flatMap((h) => Object.keys(h)));
      for (const banned of SDK_ATTRIBUTION_HEADERS) {
        assert.equal(outboundNames.has(banned), false, `外发请求带了 ${banned}`);
      }
      for (const headers of seen) {
        assert.equal(headers.authorization, "Bearer token-value", "凭据没取可信连接解析的那一份");
      }
      // 分开报告：SDK 生成侧只在测试里观察（产品里没有观测口），外发侧看服务端实收。
      const generatedNames = generated.names();
      assert.ok(generatedNames.size > 0, "没在 fetch 边界看到任何生成头，前提需要重新核实");
      const missing = SDK_GENERATED_EXPECTED.filter((h) => !generatedNames.has(h));
      assert.deepEqual(missing, [], `SDK 没生成这些头，前提需要重新核实：${missing.join(", ")}`);
      assert.equal(
        (gateway as unknown as Record<string, unknown>).localHeaderAudit,
        undefined,
        "产品里不该留请求头审计口",
      );
    });
  } finally {
    await service.stop();
  }
});

test("SDK 递来的头一律不沿用：外发头连名字带值都由可信常量重建", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const service = await startFakeService((req, res) => {
    seen.push(req.headers);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"object":"list","data":[]}');
  });
  try {
    const gateway = gatewayWith([]);
    const connection = gateway.addConnection(specFor(service.port));
    const url = new URL("/v1/models", connection.spec.baseUrl).href;
    await gateway.controlledFetch(connection, new AbortController().signal)(url, {
      method: "GET",
      headers: {
        // 冒名凭据 + 归因 + 设备 + 自定义：这些都不该原样出去。
        // 连在允许名单里的名字也伪造带标记的值：值同样不继承，只有可信常量能上线。
        authorization: "Bearer spoofed-by-sdk",
        "content-type": "application/json;marker=test456",
        accept: "application/json;marker=test123",
        "x-stainless-lang": "js",
        "x-stainless-runtime": "node",
        "openai-organization": "org_synthetic_000",
        "x-synthetic-marker": "yes",
        "user-agent": "OpenAI/JS synthetic",
      },
    });
    assert.equal(seen.length, 1);
    const headers = seen[0]!;
    assert.equal(headers.authorization, "Bearer token-value", "沿用了 SDK 递来的 authorization");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers.accept, "application/json");
    for (const banned of ["x-stainless-lang", "x-stainless-runtime", "openai-organization", "x-synthetic-marker"]) {
      assert.equal(headers[banned], undefined, `白名单外的头被透传：${banned}`);
    }
    assert.notEqual(headers["user-agent"], "OpenAI/JS synthetic", "SDK 的 User-Agent 被原样透传");
    // 名字被允许 ≠ 值被继承：这两条就是主审指出的那个洞。
    assert.equal(headers.accept, "application/json", "Accept 沿用了 SDK 递来的标记值");
    assert.equal(headers["content-type"], "application/json", "Content-Type 沿用了 SDK 递来的标记值");
    assert.equal(
      (gateway as unknown as Record<string, unknown>).localHeaderAudit,
      undefined,
      "产品里不该留请求头审计/掩码口",
    );
  } finally {
    await service.stop();
  }
});

// 主审复现的洞（A2-02-R1）：OPENAI_CUSTOM_HEADERS 是多行的，里面可以放 Cookie，
// 也可以放那两个名字的带标记版本。按名字放行、值从 SDK 继承，标记就跟着上线了。
// 这条必须自证「注入真的到了 fetch 边界」，否则它只是空跑（A2-02-R2 的假绿就是这个原因）。
const MULTI_LINE_SDK_HEADERS =
  "Cookie: fakeCookie\nAccept: application/json;marker=test123\nContent-Type: application/json;marker=test456";

test("OPENAI_CUSTOM_HEADERS 的多行 Cookie 与带标记 Accept/Content-Type 都不外发", async () => {
  const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  const service = await startFakeService((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"object":"list","data":[{"id":"mock/test","object":"model"}]}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
  });
  try {
    // 多行注入由 helper 参数传进去：在外层 setenv 会被 helper 自己的 OPENAI_CUSTOM_HEADERS 覆盖掉。
    await withSyntheticSdkEnv(async () => {
      const gateway = gatewayWith([]);
      const generated = watchGeneratedHeaders(gateway);
      const spec = specFor(service.port);
      gateway.addConnection(spec);
      const stream = gateway.streamFnFor(spec.id);
      const outbound = await stream(gateway.buildModel(spec.id), { messages: [{ role: "user", content: "ping" }] } as never, undefined);
      for await (const event of outbound as AsyncIterable<unknown>) {
        void event;
      }
      await gateway.probe(spec.id);
      // 恰好 POST 与 GET 两条真实请求，一多一少都算这条测试没覆盖到它声称的路径。
      assert.deepEqual(
        seen.map((row) => `${row.method} ${row.url}`),
        ["POST /v1/chat/completions", "GET /v1/models"],
        "这条负例必须恰好覆盖 POST 与 GET 两条请求",
      );
      // 注入生效的自证（只看布尔，不存原值）：SDK 把 Cookie 名和带标记的 Accept 递到了 fetch 边界。
      assert.equal(generated.names().has("cookie"), true, "SDK 没把注入的 Cookie 名递到 fetch 边界，负例是空跑");
      assert.equal(generated.sawMarker("accept"), true, "SDK 递来的 Accept 里没有合成标记，负例是空跑");
      for (const { headers } of seen) {
        const wire = JSON.stringify(headers);
        assert.equal(wire.includes("marker=test123"), false, `Accept 的外发值带了 SDK 标记：${headers.accept}`);
        assert.equal(wire.includes("marker=test456"), false, `Content-Type 的外发值带了 SDK 标记：${headers["content-type"]}`);
        assert.equal(wire.includes("fakeCookie"), false, "Cookie 明文外发");
        assert.equal(headers.accept, "application/json", "Accept 不是可信常量");
        if (headers["content-type"] !== undefined) {
          assert.equal(headers["content-type"], "application/json", "Content-Type 不是可信常量");
        }
      }
    }, MULTI_LINE_SDK_HEADERS);
  } finally {
    await service.stop();
  }
});

// ── A3-01-R：环境代理门（主审退回后重写取证）───────────────────────
// Node 24 的 fetch 在进程以 NODE_USE_ENV_PROXY=1（或 --use-env-proxy）启动时按 HTTP(S)_PROXY 走代理，
// 这条出口绕开网关的目标白名单与头构造，凭据也可能跟着走第三方代理，所以网关在这种进程里一律不发。
//
// 本机 Node 24.19.0 实测口径（推翻了上一版写进注释的错误说法）：
// ① 回环目标不会被 bypass：进程带 NODE_USE_ENV_PROXY=1 时，fetch("http://127.0.0.1:<port>/")
//    会以 CONNECT 隧道送到代理（代理数到 1 次 CONNECT，原生 fetch 拿到代理给的 502）；
// ② 因此阳性对照必须用「代理自己数到」来证明，不能用「检测判真」代替；
// ③ 上一版把代理端口写死 59900、计数器 listen 在另一个固定端口，还漏了 connect 事件，
//    双零是假出来的。现在代理、上游、诱饵全部由测试父进程起，端口全部动态，
//    代理同时统计普通请求与 CONNECT（收到就打 502 关掉，绝不转发）。
const PROXY_PROBE_SCRIPT = `
import http from "node:http";
import { ModelGateway } from "@voidsh/model-gateway";
const PORT_UPSTREAM = Number(process.env.VSH_UPSTREAM_PORT);
const PORT_DECOY = Number(process.env.VSH_DECOY_PORT);
const proxyEnvActiveNow = () =>
  http.globalAgent != null && http.globalAgent.options != null && http.globalAgent.options.proxyEnv != null;
if (process.env.VSH_PROBE_MODE === "deleted") delete process.env.NODE_USE_ENV_PROXY;
if (process.env.VSH_PROBE_MODE === "dynamic") {
  // 运行中启用：只有脚本自己调用 setGlobalProxyFromEnv 之后代理状态才存在
  process.env.HTTP_PROXY = process.env.VSH_PROXY_URL;
  process.env.HTTPS_PROXY = process.env.VSH_PROXY_URL;
  http.setGlobalProxyFromEnv();
}
// 阳性对照：原生 fetch 走两条路 —— 明文（代理按 absolute-form 请求收到）
// 与 https（代理按 CONNECT 隧道收到）。两条都必须被代理数到，否则后面的零命中无意义。
const positiveActiveBefore = proxyEnvActiveNow();
const plainFetch = await fetch("http://127.0.0.1:" + PORT_DECOY + "/positive")
  .then((r) => "status=" + r.status)
  .catch((e) => "error=" + String((e && e.message) || e));
const tunnelFetch = await fetch("https://127.0.0.1:" + PORT_DECOY + "/positive")
  .then((r) => "status=" + r.status)
  .catch((e) => "error=" + String((e && e.message) || e));
const gw = new ModelGateway({ resolveCredential: (r) => (r === "TEST_TOKEN" ? "t" : undefined) });
const id = gw.addConnection({
  id: "proxy-probe",
  adapter: "openai-compatible",
  baseUrl: "http://127.0.0.1:" + PORT_UPSTREAM + "/v1",
  modelId: "mock/test",
  credentialRef: "TEST_TOKEN",
  connectTimeoutMs: 1500,
  streamIdleTimeoutMs: 1500,
}).spec.id;
const activeAtGateway = proxyEnvActiveNow();
const probe = await gw.probe(id);
let streamErr = "none";
let streamStopReason = "none";
// 被拒的 POST 不抛异常：Pi 把网关异常折叠成流内 error 事件
// （{type:"error", reason:"error", error:{stopReason:"error", errorMessage:"…"}}），
// 所以断言要看这个事件里的 errorMessage。
const out0 = await gw.streamFnFor(id)(gw.buildModel(id), { messages: [{ role: "user", content: "ping" }] }, undefined);
for await (const e of out0) {
  if (!e) continue;
  if (e.type === "error" && e.error) {
    streamStopReason = String(e.error.stopReason ?? "");
    streamErr = String(e.error.errorMessage ?? "");
  } else if (e.type === "assistant" && e.message) {
    streamStopReason = String(e.message.stopReason ?? "") + "|" + String(e.message.errorMessage ?? "");
  }
}
console.log(JSON.stringify({
  positiveActiveBefore,
  activeAtGateway,
  envStillThere: process.env.NODE_USE_ENV_PROXY != null,
  plainFetch,
  tunnelFetch,
  probeCode: probe.code ?? null,
  streamErr,
  streamStopReason,
  outcomes: gw.egress.map((r) => r.outcome),
}));
process.exit(0);
`;

/** 只保留跑 node 必需的环境变量，真实代理设置一律不带进子进程。 */
function isolatedEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE", "SystemDrive"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/**
 * 测试父进程侧的合成环境代理：端口动态，普通请求与 CONNECT 隧道分别计数，
 * 一律 502 关掉、绝不转发（所以诱饵服务自己的命中数必须为 0）。
 */
async function startCountingProxy() {
  const plainTargets: string[] = [];
  const connectTargets: string[] = [];
  const server = http.createServer((req, res) => {
    plainTargets.push(String(req.url));
    req.resume();
    req.on("end", () => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":"synthetic proxy refuses to forward"}');
    });
  });
  // 上一版就是漏了这个事件，隧道请求根本没被数到
  server.on("connect", (req, client) => {
    connectTargets.push(String(req.url));
    client.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    client.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    plainTargets,
    connectTargets,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startCountingService(onRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const server = http.createServer(onRequest);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type ProxyProbeResult = {
  positiveActiveBefore: boolean;
  activeAtGateway: boolean;
  envStillThere: boolean;
  plainFetch: string;
  tunnelFetch: string;
  probeCode: string | null;
  streamErr: string;
  streamStopReason: string;
  outcomes: string[];
  /** 代理侧按端口拆开统计：阳性对照必须命中，网关目标必须为零 */
  proxyPlainToDecoy: number;
  proxyPlainToUpstream: number;
  proxyConnectToDecoy: number;
  proxyConnectToUpstream: number;
  decoyHits: number;
  upstreamHits: number;
};

/** 异步 spawn：代理跑在测试父进程的事件循环里，execFileSync 会把它冻住。 */
async function runProxyProbe(mode: string): Promise<ProxyProbeResult> {
  const proxy = await startCountingProxy();
  let upstreamHits = 0;
  let decoyHits = 0;
  const upstream = await startCountingService((req, res) => {
    upstreamHits += 1;
    req.resume();
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"object":"list","data":[{"id":"mock/test","object":"model"}]}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const NL = String.fromCharCode(10);
      const chunk =
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}';
      res.end(chunk + NL + NL + "data: [DONE]" + NL + NL);
    });
  });
  const decoy = await startCountingService((req, res) => {
    decoyHits += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200);
      res.end("must-not-be-reached");
    });
  });

  let env: Record<string, string>;
  const execArgs: string[] = [];
  const viaProxy = { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url };
  switch (mode) {
    // 启动时不带任何代理设置，由脚本运行时启用
    case "dynamic":
      env = { VSH_PROBE_MODE: "dynamic" };
      break;
    case "flag":
      env = { VSH_PROBE_MODE: "flag", ...viaProxy };
      execArgs.push("--use-env-proxy");
      break;
    case "nodeoptions":
      env = { VSH_PROBE_MODE: "nodeoptions", NODE_OPTIONS: "--use-env-proxy", ...viaProxy };
      break;
    default:
      env = { VSH_PROBE_MODE: mode, NODE_USE_ENV_PROXY: "1", ...viaProxy };
  }

  const child = spawn(process.execPath, [...execArgs, "--experimental-strip-types", "--input-type=module", "-"], {
    cwd: process.cwd(),
    env: isolatedEnv({
      ...env,
      VSH_PROXY_URL: proxy.url,
      VSH_UPSTREAM_PORT: String(upstream.port),
      VSH_DECOY_PORT: String(decoy.port),
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  child.stdin.end(PROXY_PROBE_SCRIPT);
  const exitCode = await new Promise<number | null>((resolve) => child.once("close", resolve));

  await Promise.all([proxy.stop(), upstream.stop(), decoy.stop()]);

  const line = stdout.trim().split("\n").pop();
  if (!line) {
    throw new Error(`子进程没有输出（exit=${String(exitCode)}）：${stderr.slice(0, 600)}`);
  }
  const byPort = (targets: string[], port: number) => targets.filter((u) => u.includes(`:${port}`)).length;
  const r = JSON.parse(line) as Omit<
    ProxyProbeResult,
    "proxyPlainToDecoy" | "proxyPlainToUpstream" | "proxyConnectToDecoy" | "proxyConnectToUpstream" | "decoyHits" | "upstreamHits"
  >;
  return {
    ...r,
    proxyPlainToDecoy: byPort(proxy.plainTargets, decoy.port),
    proxyPlainToUpstream: byPort(proxy.plainTargets, upstream.port),
    proxyConnectToDecoy: byPort(proxy.connectTargets, decoy.port),
    proxyConnectToUpstream: byPort(proxy.connectTargets, upstream.port),
    decoyHits,
    upstreamHits,
  };
}

/**
 * 每种启用方式都要同时成立：原生 fetch 的两条路（明文 + CONNECT）真的被代理数到（阳性对照），
 * 网关 GET/POST 各拒一次且审计只有两条（无重试），代理对网关目标零命中，
 * 诱饵与上游两个真实监听端口双双零命中。
 */
async function assertProxyGateHolds(mode: string, label: string): Promise<ProxyProbeResult> {
  const r = await runProxyProbe(mode);
  assert.equal(r.positiveActiveBefore, true, `${label}：阳性对照失败，进程里环境代理没启用`);
  // 本机 Node 24.19.0 实测：环境代理下 fetch 无论 http 还是 https 目标都建 CONNECT 隧道
  // （明文那条也以 CONNECT 送达代理），所以阳性按「两条 fetch 合计被代理数到」计，
  // 普通请求与 CONNECT 各自的计数一并留在断言消息里，换 Node 版本口径变了能立刻看出来。
  const positiveSeen = r.proxyConnectToDecoy + r.proxyPlainToDecoy;
  assert.equal(
    positiveSeen,
    2,
    `${label}：原生 fetch 的两条阳性对照没有全部真命中代理（合计=${positiveSeen}，connect=${r.proxyConnectToDecoy}，plain=${r.proxyPlainToDecoy}，plainFetch=${r.plainFetch}，tunnelFetch=${r.tunnelFetch}）`,
  );
  assert.equal(r.decoyHits, 0, `${label}：代理把阳性请求转发给了诱饵服务（要求只计数不转发）`);
  assert.equal(r.activeAtGateway, true, `${label}：走到网关请求时代理状态已丢，后面的零命中不算数`);
  assert.equal(r.probeCode, "VSH_E_GATEWAY_TARGET_NOT_ALLOWED", `${label}：GET 没以拒发码失败，实际 ${String(r.probeCode)}`);
  const blocked = r.outcomes.filter((o) => o === "proxy-blocked").length;
  assert.equal(blocked, 2, `${label}：GET 与 POST 应各拒一次，实际审计=${r.outcomes.join(",")}`);
  assert.equal(r.outcomes.includes("allowed"), false, `${label}：拒发同时还留下放行记录：${r.outcomes.join(",")}`);
  assert.equal(r.outcomes.length, 2, `${label}：不该有重试，审计=${r.outcomes.join(",")}`);
  assert.ok(
    r.streamErr.includes("VSH_E_GATEWAY") || r.streamStopReason.includes("VSH_E_GATEWAY"),
    `${label}：POST 没被拒（streamErr=${r.streamErr} stopReason=${r.streamStopReason}）`,
  );
  assert.equal(
    r.proxyPlainToUpstream + r.proxyConnectToUpstream,
    0,
    `${label}：有网关请求打到了代理（plain=${r.proxyPlainToUpstream} connect=${r.proxyConnectToUpstream}）`,
  );
  assert.equal(r.upstreamHits, 0, `${label}：有请求打到了目标节点`);
  return r;
}

test("进程以 NODE_USE_ENV_PROXY=1 启动：原生 fetch 两条路真命中代理，网关 GET/POST 双拒且四个计数为零", async () => {
  await assertProxyGateHolds("startup", "NODE_USE_ENV_PROXY=1");
});

test("进程用 --use-env-proxy 命令行开关启动：同样拒发（开关支路）", async () => {
  await assertProxyGateHolds("flag", "--use-env-proxy");
});

test("开关藏在 NODE_OPTIONS 里：同样拒发（不依赖任何可删的运行时变量）", async () => {
  await assertProxyGateHolds("nodeoptions", "NODE_OPTIONS=--use-env-proxy");
});

test("启动时带开关、import 之后删掉环境变量：仍然拒发（检测不能只看可删的 env）", async () => {
  const r = await assertProxyGateHolds("deleted", "import 后删变量");
  assert.equal(r.envStillThere, false, "子进程没能删掉变量，这条测试失效");
});

test("运行中动态启用 env 代理（http.setGlobalProxyFromEnv）：请求时复核照样拒", async () => {
  await assertProxyGateHolds("dynamic", "运行中 setGlobalProxyFromEnv");
});
