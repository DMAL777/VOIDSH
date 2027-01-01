// M0-D1 会话初始化与回环鉴权（D 范围见 docs/SESSION-HANDOFF.md:54；工单 task-4）。
// 全部走合成回环：假推理节点与宿主 HTTP 都只绑 127.0.0.1 随机端口，用真实 apps/host/src/http.ts
// 收发真实报文；不联网、不开浏览器、不读写用户数据（文件根用临时目录）。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { cpSync, mkdirSync, readFileSync, existsSync, realpathSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { VshRuntime } from "../apps/host/src/runtime.ts";
import { HostHttp } from "../apps/host/src/http.ts";
import { createMockServer } from "../tools/mock-model-server.mjs";

// cordis 只装在 apps/host 下，测试目录解析不到（同 tests/runtime-lifecycle.test.ts:20-22 的办法）。
const rootDir = path.resolve(import.meta.dirname, "..");
const requireFromHost = createRequire(path.join(rootDir, "apps", "host", "package.json"));
const { Context } = requireFromHost("@deepseek-ai/cordis") as { Context: new () => unknown };

interface HttpReply {
  status: number;
  setCookie: string[];
  body: string;
}

interface HttpHost {
  port: number;
  /** 宿主运行时：D2 的 dispose 用例要直接拆宿主，看事件流怎么收尾。 */
  runtime: VshRuntime;
  /** 发一个本机请求；hostHeader 用来伪造 Host，cookie/header 用来控制鉴权材料。 */
  call(
    pathname: string,
    options?: {
      method?: string;
      cookie?: string;
      header?: string;
      origin?: string;
      hostHeader?: string;
      body?: string;
    },
  ): Promise<HttpReply>;
  /** 加载首页，返回浏览器应保存的 Cookie 与初始化接口里的令牌。 */
  loadPage(): Promise<{ cookie: string; token: string }>;
  /** 只调 server.close()，不拆任何客户端连接；返回能否在 ms 内退出。 */
  closeWithin(ms: number): Promise<boolean>;
  stop(): Promise<void>;
}

/**
 * @param configPortOffset 把 HostHttp 配置里的端口挪开，用来固定「Host 头端口必须等于配置端口」这条耦合
 *                         （apps/host/src/http.ts:192-197 是按 config.port 比对的）。
 */
async function startHttpHost(
  options: {
    profiles?: boolean;
    omitApproval?: boolean;
    configPortOffset?: number;
    configPort?: number;
    configHost?: string;
    modelId?: string;
    noKeepAlive?: boolean;
    /** task-8 合成重入：宿主对 /events 首次写出的一瞬间同步派发实时事件（补发途中的重入）。 */
    firstWriteHook?: (runtime: VshRuntime) => void;
  } = {},
): Promise<HttpHost> {
  const server = createMockServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const mockPort = (server.address() as AddressInfo).port;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "voidsh-host-http-"));
  if (options.omitApproval) cpSync(path.join(rootDir, "apps", "web", "public"), path.join(scratch, "public"), {
    recursive: true, filter: src => path.basename(src) !== "approval",
  });
  process.env.VSH_TEST_KEY = "local-mock-key";
  const connection: ModelConnectionSpec = {
    id: "local-mock",
    adapter: "openai-compatible",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    modelId: options.modelId ?? "mock/stream",
    credentialRef: "VSH_TEST_KEY",
    connectTimeoutMs: 4000,
    streamIdleTimeoutMs: 4000,
  };

  const ctx = new Context() as { plugin(fn: (nested: unknown) => void): Promise<unknown>; fiber: { dispose(): Promise<unknown> } };
  let runtime: VshRuntime | undefined;
  await ctx.plugin((nested) => {
    runtime = new VshRuntime(nested as never, {
      connection,
      ...(options.profiles ? { plugins: { initial: "default", catalog: {}, profiles: {
        default: { plugins: [] }, chat: { plugins: [], tools: [] },
      } } } : {}),
      fileRoots: [scratch],
      backupDir: path.join(scratch, ".vsh-backup"),
    });
  });
  if (!runtime) throw new Error("运行时服务未注册");
  const owned = runtime;

  // 先监听拿到真实端口，再按真实端口构造 HostHttp：
  // 否则 isLocalHost 会把每个请求都判成「Host 不是本机地址」（探针里踩过一次）。
  const httpServer = createServer((req, res) => {
    const hook = options.firstWriteHook;
    if (hook && (req.url ?? "").includes("/events")) {
      // 只包 /events：首次 write 就是补发的第一条，此刻同步派发才叫「补发途中重入」。
      const original = res.write.bind(res);
      let fired = false;
      res.write = function (this: ServerResponse, ...args: Parameters<typeof original>) {
        if (!fired) {
          fired = true;
          hook(owned);
        }
        return original(...args);
      } as ServerResponse["write"];
    }
    void handler.handle(req, res);
  });
  var handler: HostHttp;
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  if (options.noKeepAlive) {
    // 关掉空闲 keep-alive：这样「响应自然结束」才能被 server.close() 直接反映，
    // 不靠 closeAllConnections 强拆（D2 要求至少一条这样的证明）。
    httpServer.keepAliveTimeout = 0;
    httpServer.requestTimeout = 0;
  }
  handler = new HostHttp(owned, {
    host: options.configHost ?? "127.0.0.1",
    // 默认按真实监听端口配置；configPort 用来单独验 Host/Origin 的端口语义（监听端口仍随机）。
    port: options.configPort ?? port + (options.configPortOffset ?? 0),
    webRoot: options.omitApproval ? path.join(scratch, "public") : path.join(rootDir, "apps", "web", "public"),
  });

  const call = (
    pathname: string,
    options: {
      method?: string;
      cookie?: string;
      header?: string;
      origin?: string;
      hostHeader?: string;
      body?: string;
    } = {},
  ): Promise<HttpReply> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (options.cookie !== undefined) headers.cookie = options.cookie;
      if (options.header !== undefined) headers["x-vsh-token"] = options.header;
      if (options.origin !== undefined) headers.origin = options.origin;
      if (options.hostHeader !== undefined) headers.host = options.hostHeader;
      const req = httpRequest(
        { host: "127.0.0.1", port, path: pathname, method: options.method ?? "GET", headers },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] ?? [], body }),
          );
        },
      );
      req.on("error", reject);
      if (options.body) req.write(options.body);
      req.end();
    });

  const loadPage = async () => {
    const page = await call("/");
    assert.equal(page.status, 200, `首页应能加载，实际 ${page.status}`);
    const cookie = (page.setCookie[0] ?? "").split(";")[0] ?? "";
    const bootstrap = await call("/api/bootstrap", { cookie });
    const token = JSON.parse(bootstrap.body).token;
    assert.ok(cookie.startsWith("vsh_session="), `首页要下发会话 Cookie，实际 ${JSON.stringify(page.setCookie)}`);
    assert.ok(token, "同源初始化应返回令牌");
    return { cookie, token };
  };

  return {
    port,
    runtime: owned,
    /** 只调 server.close()：期限内回调没跑完就返回 false（说明还有没人收尾的响应吊着监听）。 */
    closeWithin(ms: number) {
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        httpServer.close(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    },
    call,
    loadPage,
    async stop() {
      owned.dispose();
      await ctx.fiber.dispose();
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      (server as unknown as { unref?: () => void }).unref?.();
      await Promise.race([
        new Promise<void>((resolve) => httpServer.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 300)),
      ]);
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

const WRITE_BODY = JSON.stringify({ prompt: "把一句话写进 notes/mock.txt", session: "d1" });

/**
 * 事件流读数：先把响应头拿到手（拿不到就按超时返回，绝不让用例挂死），
 * 再持续记录 id/data，直到服务端结束响应或到达期限。
 */
interface StreamHandle {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  events: { id: number; data: unknown }[];
  headerWaitMs: number;
  firstDataWaitMs: number | undefined;
  headersTimedOut: boolean;
  /** 等响应自然结束；ended=false 表示期限内还在挂着（心跳/未收尾）。 */
  settle(deadlineMs: number): Promise<{ ended: boolean; waitMs: number }>;
  /** 主动拆掉客户端连接：用来验「客户端断开不等于取消运行」。 */
  abort(): void;
}

function openStream(
  h: HttpHost,
  pathname: string,
  options: { cookie?: string | undefined; lastEventId?: string | undefined } = {},
  headerDeadlineMs = 1200,
): Promise<StreamHandle> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const headers: Record<string, string> = {};
    if (options.cookie !== undefined) headers.cookie = options.cookie;
    if (options.lastEventId !== undefined) headers["last-event-id"] = options.lastEventId;
    const req = httpRequest({ host: "127.0.0.1", port: h.port, path: pathname, method: "GET", headers }, (res) => {
      // 服务端可能在我们开始等之前就已经结束响应，所以 end 事件当场就记时间。
      let endedAt: number | undefined;
      res.on("end", () => {
        endedAt = Date.now();
      });
      const handle: StreamHandle = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        events: [],
        headerWaitMs: Date.now() - startedAt,
        firstDataWaitMs: undefined,
        headersTimedOut: false,
        settle(deadlineMs: number) {
          if (endedAt !== undefined) return Promise.resolve({ ended: true, waitMs: endedAt - startedAt });
          return new Promise((settleResolve) => {
            const timer = setTimeout(() => settleResolve({ ended: false, waitMs: Date.now() - startedAt }), deadlineMs);
            res.on("end", () => {
              clearTimeout(timer);
              settleResolve({ ended: true, waitMs: Date.now() - startedAt });
            });
          });
        },
        abort() {
          req.destroy();
        },
      };
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (handle.firstDataWaitMs === undefined) handle.firstDataWaitMs = Date.now() - startedAt;
        buffer += chunk;
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let id: number | undefined;
          let data: string | undefined;
          for (const line of block.split("\n")) {
            if (line.startsWith("id:")) id = Number(line.slice(3).trim());
            else if (line.startsWith("data:")) data = line.slice(5).trim();
          }
          if (data !== undefined) handle.events.push({ id: id ?? -1, data: JSON.parse(data) as unknown });
          index = buffer.indexOf("\n\n");
        }
      });
      res.on("aborted", () => undefined);
      resolve(handle);
    });
    req.on("error", (error) => {
      if ((error as { code?: string }).code === "ECONNRESET") return; // abort() 造成的拆连
      reject(error);
    });
    setTimeout(() =>
      resolve({
        status: 0,
        headers: {},
        events: [],
        headerWaitMs: headerDeadlineMs,
        firstDataWaitMs: undefined,
        headersTimedOut: true,
        settle: async () => ({ ended: false, waitMs: headerDeadlineMs }),
        abort: () => req.destroy(),
      } as StreamHandle),
    headerDeadlineMs);
    req.end();
  });
}

/** 把运行跑到终态：走 HTTP 轮询，不碰进程内部。 */
async function waitRunTerminal(h: HttpHost, cookie: string, runId: string, limitMs = 8000): Promise<string> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const reply = await h.call(`/api/runs/${runId}`, { cookie });
    const status = /"status":"([^"]+)"/.exec(reply.body)?.[1];
    if (status === "succeeded" || status === "failed" || status === "cancelled") return status;
    if (Date.now() > deadline) return status ?? "unknown";
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

/** 等到叙述开始推进（至少一条事件），避免拿 0 游标当基准。 */
async function waitRunProgress(h: HttpHost, cookie: string, runId: string, limitMs = 5000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if ((await lastSeqOf(h, cookie, runId)) >= 1) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

/** 叙述里最后一条事件的 seq：续传与 204 用例都要拿它当游标基准。 */
async function lastSeqOf(h: HttpHost, cookie: string, runId: string): Promise<number> {
  const reply = await h.call(`/api/runs/${runId}`, { cookie });
  const seqs = [...reply.body.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
  return seqs.length ? Math.max(...seqs) : 0;
}

test("首页是唯一初始化入口：下发一次会话 Cookie 但不注入页面令牌", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.call("/");
    assert.equal(page.status, 200);
    assert.equal(page.setCookie.length, 1, "首页下发一枚会话 Cookie");
    assert.match(page.setCookie[0]!, /SameSite=Strict/);
    assert.match(page.setCookie[0]!, /HttpOnly/);
    assert.doesNotMatch(page.body, /vsh-token|__VSH_/);
    // 首页带 CSP，页面不能加载本机以外的资源（apps/host/src/http.ts:153）。
    assert.match(page.body, /<meta name="viewport"/);
  } finally {
    await h.stop();
  }
});

// D1 缺陷一：无 Cookie 的 GET /api/session 既返回连接清单，又把服务端令牌换掉，
// 于是已经加载的页面（Cookie 与初始化令牌都来自上一次首页）当场失效。
test("未授权的 GET /api/session：401、不下发 Cookie、不泄露连接清单", async () => {
  const h = await startHttpHost();
  try {
    const anon = await h.call("/api/session");
    assert.equal(
      anon.status,
      401,
      `/api/session 是受保护的只读接口，未授权要拒；实际 ${anon.status} ${anon.body.slice(0, 80)}`,
    );
    assert.equal(anon.setCookie.length, 0, "未授权的一律不下发令牌 Cookie");
    assert.ok(!anon.body.includes("connections"), `未授权响应里不得带连接清单：${anon.body.slice(0, 120)}`);
  } finally {
    await h.stop();
  }
});

// 会话续期不得改令牌：页面会反复调 /api/session（Cookie 是 8 小时滑动过期），
// 每次续期若换令牌，正在使用的页面就会在下一次写时 401。
test("带 Cookie 的会话续期：令牌保持不变，续期后仍可写", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const renew = await h.call("/api/session", { cookie: page.cookie });
    assert.equal(renew.status, 200, "已授权的会话接口要可用");
    assert.ok(renew.body.includes('"connections"'), "会话接口返回连接清单");
    const renewed = (renew.setCookie[0] ?? "").split(";")[0];
    assert.ok(renewed, "续期要重新下发同一枚 Cookie，好滑动过期时间");
    assert.equal(
      renewed,
      page.cookie,
      `续期不得换令牌：页面 ${page.cookie.slice(0, 12)}… 续期 ${renewed.slice(0, 12)}…`,
    );
    const write = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: WRITE_BODY,
    });
    assert.equal(write.status, 202, "续期之后原会话必须仍可写");
    const runId = /"runId":"([^"]+)"/.exec(write.body)?.[1];
    if (runId) {
      await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token, body: "{}" });
    }
  } finally {
    await h.stop();
  }
});

// D1 护栏：任何未授权路径都不能把已建立的会话打回 401（主审工单「不影响已有会话」）。
test("未授权探测之后，已有会话仍可读写", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    // 先确认会话本来是好的。
    const okRead = await h.call("/api/connections", { cookie: page.cookie });
    assert.equal(okRead.status, 200, "会话初始化后只读接口应可用");

    // 再来一次未授权的会话请求（模拟 curl、探测、Cookie 被清掉后的自动重试）。
    const anon = await h.call("/api/session");
    assert.ok(anon.status === 401 || anon.status === 200, "只要不改变服务端令牌即可，状态本身由上一条用例约束");

    const stillWrite = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: WRITE_BODY,
    });
    assert.equal(
      stillWrite.status,
      202,
      `未授权探测不得换掉服务端令牌、打断已有会话：实际 ${stillWrite.status} ${stillWrite.body.slice(0, 80)}`,
    );
    const stillRead = await h.call("/api/connections", { cookie: page.cookie });
    assert.equal(stillRead.status, 200, "同一会话的只读接口也要继续可用");
    // 这条用例真的建了一次 run（证明会话可用），收尾要等 cancel 返回，
    // 否则连接在 stop() 之后还在活动，node:test 会把它算成用例外的异步错误。
    const runId = /"runId":"([^"]+)"/.exec(stillWrite.body)?.[1];
    if (runId) {
      await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token, body: "{}" });
    }
  } finally {
    await h.stop();
  }
});

// D1 缺陷二：令牌下发面过宽——非首页静态资源也在设 Cookie。
test('同会话同时提交仅一条入账，另一会话可并行，启动失败不遗留锁', async t => {
  const host = await startHttpHost({modelId:'mock/idle-timeout'});
  t.after(() => host.stop());
  const {cookie,token:header} = await host.loadPage();
  const send = (session:string,connection='local-mock') => host.call('/api/runs',{
    method:'POST',cookie,header,body:JSON.stringify({session,prompt:'一次提交',connection}),
  });
  assert.equal((await send('same','unknown')).status,400);
  const pair = await Promise.all([send('same'),send('same')]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[202,409]);
  assert.equal(JSON.parse(pair.find(r=>r.status===409)!.body).error,'VSH_E_SESSION_BUSY');
  assert.equal((await send('other')).status,202);
  assert.equal((await send('same')).status,409);
  assert.equal((await host.runtime.historyWithStatus('same')).filter(m=>m.role==='user').length,1);
  const runId = JSON.parse(pair.find(r=>r.status===202)!.body).runId;
  assert.equal((await host.call(`/api/runs/${runId}/cancel`,{cookie,header,method:'POST',body:'{}'})).status,200);
  assert.equal((await send('same')).status,202);
});

test("静态资源不下发令牌：/app.js 与 /styles.css 不带 set-cookie", async () => {
  const h = await startHttpHost();
  try {
    for (const asset of ["/ui-plugins.js", "/store.js", "/views/workspace/index.js", "/views/sessions/index.js", "/views/chat/index.js", "/views/approval/index.js", "/app.js", "/styles.css"]) {
      const reply = await h.call(asset);
      assert.equal(reply.status, 200, `${asset} 要能加载`);
      assert.equal(
        reply.setCookie.length,
        0,
        `只有首页负责初始化会话，${asset} 不该下发令牌 Cookie，实际 ${JSON.stringify(reply.setCookie)}`,
      );
    }
  } finally {
    await h.stop();
  }
});

// 反例：错误来源不得触发任何操作（POST 也不能被跨站页面借走）。
test("Host 或 Origin 不是本机同源：403 且不执行操作", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const badHost = await h.call("/api/connections", { cookie: page.cookie, hostHeader: "evil.example" });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /VSH_E_HOST_ORIGIN_REJECTED/);

    const badOrigin = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      origin: "http://evil.example:9",
      body: WRITE_BODY,
    });
    assert.equal(badOrigin.status, 403, "跨站页面的写请求要被 Origin 校验挡住");
    assert.match(badOrigin.body, /VSH_E_HOST_ORIGIN_REJECTED/);
  } finally {
    await h.stop();
  }
});

// 写接口的双提交（Cookie + 同名请求头）与读接口只认 Cookie（EventSource 带不了自定义头）。
test("鉴权材料缺一即 401：写要双提交，读只认 Cookie", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const headerOnlyWrite = await h.call("/api/runs", { method: "POST", header: page.token, body: WRITE_BODY });
    assert.equal(headerOnlyWrite.status, 401, "只带头、没有 Cookie 的写要拒");
    const cookieOnlyWrite = await h.call("/api/runs", { method: "POST", cookie: page.cookie, body: WRITE_BODY });
    assert.equal(cookieOnlyWrite.status, 401, "只有 Cookie、没带头的写要拒");
    const wrongHeader = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: `${page.token}x`,
      body: WRITE_BODY,
    });
    assert.equal(wrongHeader.status, 401, "Cookie 与头不相等（双提交不成立）要拒");

    const cookieRead = await h.call("/api/connections", { cookie: page.cookie });
    assert.equal(cookieRead.status, 200, "同源 EventSource 只能带 Cookie，读接口按 Cookie 放行");
    const headerOnlyRead = await h.call("/api/connections", { header: page.token });
    assert.equal(headerOnlyRead.status, 401, "只带头的读不放行，避免令牌多一条读出口");
  } finally {
    await h.stop();
  }
});

// D1 退修一：/api/session 只允许 GET。非 GET 既不能续期令牌，也不能拿到连接清单。
test("POST /api/session 即便带 Cookie：不续期、不返回连接清单", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const post = await h.call("/api/session", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ decision: "approved" }),
    });
    assert.notEqual(post.status, 200, `POST /api/session 不能按会话接口处理，实际 ${post.status} ${post.body.slice(0, 80)}`);
    assert.equal(post.setCookie.length, 0, "非 GET 不下发令牌 Cookie");
    assert.ok(!post.body.includes("connections"), `非 GET 不返回连接清单：${post.body.slice(0, 120)}`);
    // 令牌也不能被扰动：原会话必须照旧可用。
    const write = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    assert.equal(write.status, 202, "非 GET 的会话请求不得影响已有会话");
    const runId = /"runId":"([^"]+)"/.exec(write.body)?.[1];
    if (runId) await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token, body: "{}" });
  } finally {
    await h.stop();
  }
});

// D1 退修二：Host 省略端口只在标准 HTTP（配置端口 80）下成立。
test("Host 省略端口而配置端口不是 80：403", async () => {
  const h = await startHttpHost();
  try {
    const noPortHost = await h.call("/api/connections", { hostHeader: "127.0.0.1" });
    assert.equal(
      noPortHost.status,
      403,
      `配置端口是 ${h.port}，Host 却不带端口，不能算同源；实际 ${noPortHost.status} ${noPortHost.body.slice(0, 60)}`,
    );
    assert.match(noPortHost.body, /VSH_E_HOST_ORIGIN_REJECTED/);
    const okHost = await h.call("/api/connections", { hostHeader: `127.0.0.1:${h.port}` });
    assert.equal(okHost.status, 401, "端口写对时 Host 校验放行，剩下由 Cookie 把关（这里没带 Cookie 所以 401）");
  } finally {
    await h.stop();
  }
});

test("配置端口为标准 HTTP 的 80：Host 可省略端口", async () => {
  // 监听端口仍是随机的，只有 Host/Origin 校验按 80 比对，所以能在非特权端口上验标准语义。
  const h = await startHttpHost({ configPort: 80 });
  try {
    const bare = await h.call("/", { hostHeader: "127.0.0.1" });
    assert.equal(bare.status, 200, `标准 HTTP 省略端口的 Host 要放行，实际 ${bare.status} ${bare.body.slice(0, 60)}`);
    const wrongPort = await h.call("/", { hostHeader: "127.0.0.1:8080" });
    assert.equal(wrongPort.status, 403, "带端口就必须等于配置端口");
  } finally {
    await h.stop();
  }
});

test("Host 名必须落在配置 host 的回环别名内：127.0.0.2 拒、localhost 放行", async () => {
  const h = await startHttpHost();
  try {
    const other = await h.call("/api/connections", { hostHeader: `127.0.0.2:${h.port}` });
    assert.equal(other.status, 403, `127.0.0.2 不等于配置 host 127.0.0.1，要拒；实际 ${other.status}`);
    const alias = await h.call("/api/connections", { hostHeader: `localhost:${h.port}` });
    assert.equal(
      alias.status,
      401,
      `localhost 是 127.0.0.1 的回环别名，Host 校验要放行、由 Cookie 把关（无 Cookie 故 401）；实际 ${alias.status} ${alias.body.slice(0, 60)}`,
    );
  } finally {
    await h.stop();
  }
});

// 用 localhost 打开页面时，浏览器发的 Origin 是 http://localhost:端口；
// 只按配置的 127.0.0.1 比对会让页面能加载、API 全 403。别名要同等对待。
// D1 退修三：localhost 与 127.0.0.1 是两个不同的浏览器源。Origin 存在时必须等于「本次请求的 Host」
// 的规范 HTTP 源，不能只跟配置里的 host 比，否则两个名字的请求能互相冒充同源。
test("Origin 与本次 Host 同源才放行：Host 和 Origin 都写 localhost", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const sameName = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `localhost:${h.port}`,
      origin: `http://localhost:${h.port}`,
    });
    assert.equal(
      sameName.status,
      200,
      `Host 与 Origin 都是 localhost 时要放行；实际 ${sameName.status} ${sameName.body.slice(0, 60)}`,
    );
    // 默认 Host（127.0.0.1:端口）配 127.0.0.1 的 Origin 同样同源。
    const defaultHostOrigin = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `127.0.0.1:${h.port}`,
      origin: `http://127.0.0.1:${h.port}`,
    });
    assert.equal(defaultHostOrigin.status, 200, "Host 与 Origin 都是 127.0.0.1 时要放行");
    const badPortOrigin = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `localhost:${h.port}`,
      origin: `http://localhost:${h.port + 1}`,
    });
    assert.equal(badPortOrigin.status, 403, "Origin 端口与本次 Host 不一致要拒");
    const badNameOrigin = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `localhost:${h.port}`,
      origin: "http://127.0.0.2:8787",
    });
    assert.equal(badNameOrigin.status, 403, "Origin 名与本次 Host 不一致要拒");
  } finally {
    await h.stop();
  }
});

// 混用方向必须双向挡住，而且不能顺手续期令牌、不能扰动已有会话。
test("Host 与 Origin 混用 localhost 和 127.0.0.1：两个方向都 403 且不影响已有会话", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const hostLocalOriginLoop = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `localhost:${h.port}`,
      origin: `http://127.0.0.1:${h.port}`,
    });
    assert.equal(
      hostLocalOriginLoop.status,
      403,
      `Host 用 localhost、Origin 用 127.0.0.1 是跨源，要 403；实际 ${hostLocalOriginLoop.status} ${hostLocalOriginLoop.body.slice(0, 60)}`,
    );
    assert.match(hostLocalOriginLoop.body, /VSH_E_HOST_ORIGIN_REJECTED/);
    assert.equal(hostLocalOriginLoop.setCookie.length, 0, "跨源请求不得续期令牌");

    const hostLoopOriginLocal = await h.call("/api/connections", {
      cookie: page.cookie,
      hostHeader: `127.0.0.1:${h.port}`,
      origin: `http://localhost:${h.port}`,
    });
    assert.equal(
      hostLoopOriginLocal.status,
      403,
      `反方向（Host 127.0.0.1、Origin localhost）同样要 403；实际 ${hostLoopOriginLocal.status}`,
    );
    assert.equal(hostLoopOriginLocal.setCookie.length, 0, "跨源请求不得续期令牌");

    // 连会话续期接口也不能被跨源请求借用。
    const crossSession = await h.call("/api/session", {
      cookie: page.cookie,
      hostHeader: `localhost:${h.port}`,
      origin: `http://127.0.0.1:${h.port}`,
    });
    assert.equal(crossSession.status, 403, "跨源的 GET /api/session 要拒，不返回清单也不续期");
    assert.equal(crossSession.setCookie.length, 0, "跨源的会话请求不下发 Cookie");
    assert.ok(!crossSession.body.includes("connections"), "跨源的会话请求不给连接清单");

    // 原会话不受影响：令牌仍在、读与写照旧。
    const write = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    assert.equal(write.status, 202, "跨源请求不得扰动服务端令牌");
    const runId = /"runId":"([^"]+)"/.exec(write.body)?.[1];
    if (runId) await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token, body: "{}" });
  } finally {
    await h.stop();
  }
});

// 规范 Origin 不含路径、查询、片段与凭据；带这些片段的值一律按不同源处理。
test("Origin 必须是规范 HTTP 源：带路径、查询、片段、凭据、https 或非 URL 都 403", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const bad = [
      `http://127.0.0.1:${h.port}/api/connections`,
      `http://127.0.0.1:${h.port}?next=1`,
      `http://127.0.0.1:${h.port}#frag`,
      `http://user:pw@127.0.0.1:${h.port}`,
      `https://127.0.0.1:${h.port}`,
      "127.0.0.1",
      "null",
      "",
    ];
    for (const origin of bad) {
      const reply = await h.call("/api/connections", { cookie: page.cookie, origin });
      assert.equal(reply.status, 403, `Origin ${JSON.stringify(origin)} 不是规范同源，要 403；实际 ${reply.status}`);
      assert.equal(reply.setCookie.length, 0, `畸形 Origin ${JSON.stringify(origin)} 不得续期令牌`);
    }
    // 反例的正向对照：规范写法（含 80 的省略端口形态）要放行到 Cookie 层。
    const canonical = await h.call("/api/connections", { cookie: page.cookie, origin: `http://127.0.0.1:${h.port}/` });
    assert.equal(canonical.status, 200, "只有根路径的 Origin 等价于规范源，要放行");
  } finally {
    await h.stop();
  }
});

test("标准 HTTP 的 80：Origin 省略端口与 Host 省略端口互相等价", async () => {
  // 监听端口仍是随机的，只有 Host/Origin 校验按 80 比对，所以能在非特权端口上验这条语义。
  const h = await startHttpHost({ configPort: 80 });
  try {
    const page = await h.call("/", { hostHeader: "127.0.0.1" });
    const cookie = (page.setCookie[0] ?? "").split(";")[0] ?? "";
    assert.ok(cookie.startsWith("vsh_session="), `Host 省略端口的标准 80 访问仍要下发会话 Cookie，实际 ${JSON.stringify(page.setCookie)}`);
    const bare = await h.call("/api/connections", { cookie, hostHeader: "127.0.0.1", origin: "http://127.0.0.1" });
    assert.equal(bare.status, 200, `Host 与 Origin 都按标准 80 省略端口时要同源放行；实际 ${bare.status} ${bare.body.slice(0, 60)}`);
    const explicit = await h.call("/api/connections", { cookie, hostHeader: "127.0.0.1", origin: "http://127.0.0.1:80" });
    assert.equal(explicit.status, 200, "Origin 写出 :80 与省略端口等价");
    const mismatch = await h.call("/api/connections", { cookie, hostHeader: "127.0.0.1", origin: "http://localhost" });
    assert.equal(mismatch.status, 403, "Origin 名与 Host 名不同仍要拒");
  } finally {
    await h.stop();
  }
});

// 固定语义：本机脚本客户端不带 Origin 头，双提交成立时仍应允许（防线是 Host/Origin 校验 + 双提交 + SameSite）。
test("不带 Origin 的本机写：双提交成立仍允许 202", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const reply = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: WRITE_BODY,
    });
    assert.equal(reply.status, 202, `实际 ${reply.status} ${reply.body.slice(0, 80)}`);
    const runId = /"runId":"([^"]+)"/.exec(reply.body)?.[1];
    assert.ok(runId, "要返回新建运行的 id");
    const cancelled = await h.call(`/api/runs/${runId}/cancel`, {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: "{}",
    });
    assert.match(cancelled.body, /"cancelled":(true|false)/);
  } finally {
    await h.stop();
  }
});

// Host 校验按配置端口比对：配置端口与实际监听端口不一致时，整站一律 403（VSH_PORT 配错要能看出来）。
test("配置端口与监听端口不一致：Host 校验挡住每个请求", async () => {
  const h = await startHttpHost({ configPortOffset: 1 });
  try {
    const page = await h.call("/");
    assert.equal(page.status, 403, `端口对不上要拒掉每个请求（含首页），实际 ${page.status}`);
    assert.match(page.body, /VSH_E_HOST_ORIGIN_REJECTED/);
  } finally {
    await h.stop();
  }
});

// ---------- D2：事件流断线补发与资源清理（task-5） ----------

test("续传游标取 since 与 Last-Event-ID 中较大的有效值", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId, "要先跑完一个运行拿到叙述");
    assert.equal(await waitRunTerminal(h, page.cookie, runId), "succeeded", "前置条件：运行正常完成");
    const last = await lastSeqOf(h, page.cookie, runId);
    assert.ok(last >= 3, `叙述至少要有 3 条事件，实际末游标 ${last}`);
    const cursor = last - 2;
    const stream = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie, lastEventId: String(cursor) });
    assert.equal(stream.status, 200, `实际状态 ${stream.status}${stream.headersTimedOut ? "（响应头都没发）" : ""}`);
    const done = await stream.settle(2500);
    assert.ok(done.ended, "补发到终态后响应要自然结束，不能靠心跳吊着");
    const ids = stream.events.map((e) => e.id);
    assert.ok(
      ids.every((id) => id > cursor),
      `游标 ${cursor} 之前的事件不得重发（since=0 与 Last-Event-ID 取较大者）：ids=${JSON.stringify(ids)}`,
    );
    assert.deepEqual(ids, [cursor + 1, cursor + 2], `只该补末两条：${JSON.stringify(ids)}`);
  } finally {
    await h.stop();
  }
});

test("未知运行的事件流：404 明确拒绝，不挂着空流", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const stream = await openStream(h, "/api/runs/no-such-run/events?since=0", { cookie: page.cookie }, 1500);
    assert.equal(stream.status, 404, `未知运行要当场 404；实际 ${stream.status}${stream.headersTimedOut ? "（响应头都没发，流挂着）" : ""}`);
    assert.ok(!String(stream.headers["content-type"] ?? "").includes("event-stream"), "拒绝不能伪装成事件流");
    const done = await stream.settle(800);
    assert.ok(done.ended, "拒绝要当场结束响应");
  } finally {
    await h.stop();
  }
});

test("非法或越界的续传游标：400 明确拒绝", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    assert.equal(await waitRunTerminal(h, page.cookie, runId), "succeeded");
    const last = await lastSeqOf(h, page.cookie, runId);
    const cases: [string, string | undefined, string][] = [
      ["?since=-1", undefined, "负数游标"],
      ["?since=abc", undefined, "非数字游标"],
      ["?since=1.5", undefined, "小数游标"],
      ["", "abc", "非数字 Last-Event-ID"],
      ["", String(last + 5), "越过叙述末位的 Last-Event-ID"],
      [`?since=${last + 9}`, undefined, "越过叙述末位的 since"],
    ];
    for (const [query, lastEventId, label] of cases) {
      const stream = await openStream(h, `/api/runs/${runId}/events${query}`, { cookie: page.cookie, lastEventId }, 1200);
      assert.equal(stream.status, 400, `${label}要 400 拒掉；实际 ${stream.status}${stream.headersTimedOut ? "（响应头都没发，流挂着）" : ""}`);
      const done = await stream.settle(800);
      assert.ok(done.ended, `${label}的拒绝要当场结束响应`);
    }
  } finally {
    await h.stop();
  }
});

test("已经读到终态的游标再来订阅：204 空响应，不给重连钩子", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    assert.equal(await waitRunTerminal(h, page.cookie, runId), "succeeded");
    const last = await lastSeqOf(h, page.cookie, runId);
    const stream = await openStream(h, `/api/runs/${runId}/events?since=${last}`, { cookie: page.cookie });
    assert.equal(stream.status, 204, `叙述读完后再订阅要 204，避免 EventSource 反复重连；实际 ${stream.status}`);
    assert.equal(stream.events.length, 0, "204 不带事件体");
    const done = await stream.settle(800);
    assert.ok(done.ended, "204 要当场结束，不能挂心跳");
  } finally {
    await h.stop();
  }
});

test("终态后响应自然结束：不拆任何客户端连接也能 server.close()", async () => {
  const h = await startHttpHost({ noKeepAlive: true });
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    const stream = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie });
    const done = await stream.settle(4000);
    assert.ok(done.ended, "事件流要在终态后自己收尾（释放心跳与订阅）");
    assert.ok(stream.events.length > 0, "客户端确实收到过事件");
    // 客户端连接一概不强拆：close() 能退出就说明服务端没有还挂着的响应或定时器。
    const closedInTime = await h.closeWithin(2000);
    assert.ok(closedInTime, "server.close() 在不调用 closeAllConnections 的情况下必须能退出");
  } finally {
    await h.stop();
  }
});

test("空补发在途要当场冲刷响应头：运行在途、补发为空也要立即 200", async () => {
  // mock/idle-timeout 只发两片就沉默，网关卡在 streamIdleTimeoutMs（脚手架 4000ms）：
  // 取到稳定游标后有一段「运行在途但没有任何新事件」的窗口，正好造出补发为空的情形。
  const h = await startHttpHost({ modelId: "mock/idle-timeout" });
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ prompt: "说半句就沉默", session: "d2-flush" }),
    });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    await waitRunProgress(h, page.cookie, runId, 3000);
    const first = await lastSeqOf(h, page.cookie, runId);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const second = await lastSeqOf(h, page.cookie, runId);
    const snapshot = await h.call(`/api/runs/${runId}`, { cookie: page.cookie });
    const status = /"status":"([^"]+)"/.exec(snapshot.body)?.[1] ?? "unknown";
    assert.ok(first >= 1, `前置条件：叙述要已推进，实际游标 ${first}`);
    assert.equal(first, second, `前置条件：这段要没有新事件（游标得稳定），实际 ${first} 到 ${second}`);
    assert.ok(status !== "succeeded" && status !== "failed" && status !== "cancelled", `前置条件：运行要在途，实际 ${status}`);
    const cursor = Math.max(first, second);
    const stream = await openStream(h, `/api/runs/${runId}/events?since=${cursor}`, { cookie: page.cookie }, 1000);
    assert.equal(
      stream.status,
      200,
      `补发为空但运行在途：响应头要当场冲刷；实际 ${stream.status}${stream.headersTimedOut ? "（等了 1s 连响应头都没到）" : ""}`,
    );
    assert.equal(stream.events.length, 0, "冲刷只发响应头，不塞假事件");
    const done = await stream.settle(9000);
    assert.ok(done.ended, "运行被空闲超时判终态后，事件流要收尾");
    assert.ok(JSON.stringify(stream.events).includes("run_finished"), "终态叙述要发到这个流上");
  } finally {
    await h.stop();
  }
});

test("宿主 dispose：在途运行的事件流收到终态叙述并结束响应", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ prompt: "写一个文件并确认", session: "d2-dispose" }),
    });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    const stream = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie });
    h.runtime.dispose();
    const done = await stream.settle(3000);
    assert.ok(done.ended, "宿主销毁后事件流必须收尾，不能留连接与心跳在进程里");
    const tail = JSON.stringify(stream.events.at(-1)?.data ?? "");
    assert.match(tail, /run_finished/, "要落下终态叙述");
    assert.match(tail, /VSH_E_ENGINE_UNAVAILABLE/, "宿主中断的终态要标引擎不可用");
    const closedInTime = await h.closeWithin(2000);
    assert.ok(closedInTime, "dispose 之后 server.close() 不需要强拆客户端也能退出");
  } finally {
    await h.stop();
  }
});

test("客户端先断开不会取消运行，按 Last-Event-ID 续传无重复无缺口", async () => {
  const h = await startHttpHost();
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_BODY });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId);
    const first = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie });
    // 读到一两条就拆连：拆的是客户端连接，运行不能因此被取消。
    const deadline = Date.now() + 3000;
    while (first.events.length < 2 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    first.abort();
    assert.ok(first.events.length >= 1, "拆连前至少要收到过事件");
    const lastReceived = Math.max(...first.events.map((e) => e.id));
    assert.equal(await waitRunTerminal(h, page.cookie, runId), "succeeded", "客户端断开不得等于取消运行");
    const last = await lastSeqOf(h, page.cookie, runId);
    const second = await openStream(h, `/api/runs/${runId}/events`, { cookie: page.cookie, lastEventId: String(lastReceived) });
    const done = await second.settle(3000);
    assert.ok(done.ended, "续传到终态后要收尾");
    const ids = second.events.map((e) => e.id);
    assert.ok(ids.every((id) => id > lastReceived), `续传不得重发已读过的 ${lastReceived}：${JSON.stringify(ids)}`);
    const expected = Array.from({ length: last - lastReceived }, (_, i) => lastReceived + i + 1);
    assert.deepEqual(ids, expected, "续传要补齐到末位，无缺口");
  } finally {
    await h.stop();
  }
});


/**
 * task-8（D2 补修）：补发途中的同步重入。
 * 夹具把宿主对 /events 的首次 write 当注入点：那一刻补发还没写完，
 * 实时事件若直接写进响应，就会抢在剩下的补发前面，并被游标守卫丢掉。
 */
test("补发途中同步派发的实时事件不得抢跑，也不能吞掉补发", async () => {
  let inject: ((runtime: VshRuntime) => void) | undefined;
  const h = await startHttpHost({ modelId: "mock/tool", firstWriteHook: (runtime) => inject?.(runtime) });
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ prompt: "写一个文件，等确认", session: "d8-normal" }),
    });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId, `要能起一个等授权的任务：${started.body}`);
    let requestId = "";
    let before = 0;
    for (let i = 0; i < 150; i++) {
      const snap = await h.call(`/api/runs/${runId}`, { cookie: page.cookie });
      requestId = /"id":"([^"]+)"/.exec(snap.body)?.[1] ?? "";
      before = await lastSeqOf(h, page.cookie, runId);
      if (requestId && before >= 3) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(requestId, "要有一条待授权请求充当重入源");
    assert.ok(before >= 3, `补发前叙述要 3 条以上才成立，实测末位 ${before}`);
    inject = (runtime) => {
      // 补发第一条正在写出的同一时刻同步派发：这就是主审的合成重入。
      runtime.decide(requestId, "approved");
    };
    const stream = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie });
    const ids = stream.events.map((e) => e.id);
    assert.deepEqual(
      ids,
      ids.map((_, i) => i + 1),
      `补发与实时事件必须按 seq 连续递增且不缺条，实测 ids=${JSON.stringify(ids)}，补发末位 ${before}`,
    );
    const decided = stream.events.filter((e) => JSON.stringify(e.data).includes("authorization_decided"));
    assert.equal(decided.length, 1, "重入派发的事件只能出现一次，不能既抢跑又补发");
    assert.equal(await waitRunTerminal(h, page.cookie, runId), "succeeded", "批准后任务应正常收尾");
  } finally {
    await h.stop();
  }
});

test("补发途中同步进入终态：补发不丢事件、流自然收尾、订阅只清一次", async () => {
  let inject: ((runtime: VshRuntime) => void) | undefined;
  const h = await startHttpHost({ modelId: "mock/tool", firstWriteHook: (runtime) => inject?.(runtime) });
  try {
    const page = await h.loadPage();
    const started = await h.call("/api/runs", {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ prompt: "写一个文件，等确认", session: "d8-terminal" }),
    });
    const runId = /"runId":"([^"]+)"/.exec(started.body)?.[1];
    assert.ok(runId, `要能起一个等授权的任务：${started.body}`);
    let before = 0;
    for (let i = 0; i < 150; i++) {
      before = await lastSeqOf(h, page.cookie, runId);
      if (before >= 3) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(before >= 3, `补发前叙述要 3 条以上才成立，实测末位 ${before}`);
    inject = (runtime) => {
      assert.ok(runtime.cancel(runId), "取消要生效，才能构造补发途中的终态重入");
    };
    const stream = await openStream(h, `/api/runs/${runId}/events?since=0`, { cookie: page.cookie });
    const ids = stream.events.map((e) => e.id);
    assert.deepEqual(ids, ids.map((_, i) => i + 1), `终态重入也不能吞补发，实测 ids=${JSON.stringify(ids)}`);
    const tail = JSON.stringify(stream.events.at(-1)?.data ?? "");
    assert.match(tail, /run_finished/, "流要以终态事件收尾");
    const done = await stream.settle(2500);
    assert.ok(done.ended, "终态重入后响应要自然结束，不能靠心跳吊着");
    assert.equal(h.runtime.subscriberCount(runId), 0, "收尾只能清理一次，不能留订阅或心跳");
  } finally {
    await h.stop();
  }
});


test("1B：静态配置、创建与资源重载遵守同源和双提交边界", async () => {
  const h = await startHttpHost();
  try {
    const { cookie, token } = await h.loadPage();
    assert.equal((await h.call("/api/bootstrap")).status, 401);
    assert.equal((await h.call("/api/bootstrap", { cookie, origin: "https://example.org" })).status, 403);
    const init = JSON.parse((await h.call("/api/bootstrap", { cookie })).body);
    assert.equal(init.port, h.port);
    assert.ok(init.initialSessionId);
    assert.ok(init.tools.length);
    for (const path of ["/api/sessions", "/api/resources/reload"]) {
      assert.equal((await h.call(path, { method: "POST", cookie })).status, 401);
    }
    const write = { method: "POST", cookie, header: token, body: JSON.stringify({ id: "injected", connections: [] }) };
    const reload = JSON.parse((await h.call("/api/resources/reload", write)).body);
    assert.equal(reload.revision, init.revision + 1);
    assert.deepEqual(reload.connections, init.connections);
    assert.deepEqual(reload.tools, init.tools);
    const created = await h.call("/api/sessions", write);
    assert.equal(created.status, 201);
    const { session } = JSON.parse(created.body);
    assert.notEqual(session.id, "injected");
    assert.deepEqual(JSON.parse((await h.call("/api/sessions", { cookie })).body).metadata, [session]);
    assert.equal((await h.call("/api/sessions/missing/snapshot", { cookie })).status, 404);
    assert.deepEqual(JSON.parse((await h.call(`/api/sessions/${session.id}/snapshot`, { cookie })).body),
      { session, messages: [], runs: [], approvals: [], previews: {} });
  } finally { await h.stop(); }
});

test("能力切换：双令牌、预登记名称和服务端过滤", async () => {
  const h = await startHttpHost({ profiles: true });
  try {
    await h.runtime.ready;
    const { cookie, token } = await h.loadPage();
    const route = "/api/profiles/switch";
    const write = { method: "POST", cookie, body: JSON.stringify({ name: "chat", tools: ["file.read"] }) };
    assert.equal((await h.call(route, write)).status, 401);
    assert.equal((await h.call(route, { ...write, header: token, body: '{"name":"__proto__"}' })).status, 400);
    const res = await h.call(route, { ...write, header: token });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body).tools, []);
    assert.equal(JSON.parse((await h.call("/api/bootstrap", { cookie })).body).profile, "chat");
  } finally { await h.stop(); }
});

test("1B：快照隔离会话、携带待审预览，按游标续传至取消后移除预览", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const { cookie } = await h.loadPage();
    const id = await h.runtime.startRun("待审请求", "one");
    await h.runtime.startRun("其他会话", "two");
    const route = "/api/sessions/one/snapshot";
    assert.equal((await h.call(route)).status, 401);
    for (let i = 0; i < 150 && !h.runtime.pendingAuthorizations(id).length; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const state = JSON.parse((await h.call(route, { cookie })).body);
    assert.equal(state.runs.length, 1);
    const [run] = state.runs;
    assert.equal(run.runId, id);
    assert.equal(run.lastSeq, run.events.at(-1).seq);
    assert.equal(state.messages[0].runStatus, run.status);
    const request = run.pending[0].id;
    assert.equal(state.approvals[0].request.id, request);
    assert.equal(state.previews[request], h.runtime.authorizationPreview(request));
    assert.ok(h.runtime.cancel(id));
    const stream = await openStream(h, `/api/runs/${id}/events?since=${run.lastSeq}`, { cookie });
    assert.equal(stream.events[0]!.id, run.lastSeq + 1);
    const final = JSON.parse((await h.call(route, { cookie })).body);
    assert.deepEqual(final.previews, {});
    assert.equal(final.approvals[0].decision, "denied");
    assert.equal(final.runs[0].status, "cancelled");
  } finally { await h.stop(); }
});

test('1E：并发会话按创建目录审批和执行，移除注册不改变 cwd，失效不回退', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const { cookie, token } = await h.loadPage();
    const post = (url: string, body: object) => h.call('/api/' + url, { method: 'POST', cookie, header: token, body: JSON.stringify(body) });
    const bootstrap = async () => JSON.parse((await h.call('/api/bootstrap', { cookie })).body);
    const root = realpathSync.native((await bootstrap()).defaultCwd);
    assert.equal((await h.call('/api/workspaces', { method: 'POST', cookie })).status, 401);
    assert.equal((await post('sessions', { workspaceId: 'missing' })).status, 400);
    const secret = path.join(root, '.ssh');
    mkdirSync(secret);
    assert.equal((await post('workspaces', { action: 'create', path: secret })).status, 400);
    const rows = await Promise.all(['甲','乙'].map(async name => {
      const cwd = path.join(root, name);
      mkdirSync(path.join(cwd, 'notes'), { recursive: true });
      const { workspaceId } = JSON.parse((await post('workspaces', { action: 'create', path: cwd })).body);
      assert.ok(workspaceId);
      const { session } = JSON.parse((await post('sessions', { workspaceId })).body);
      assert.equal(session.cwd, cwd);
      return { cwd, workspaceId, session: session.id };
    }));
    const [a,b] = [rows[0]!,rows[1]!];
    assert.equal((await post('runs', { session: a.session, workspaceId: b.workspaceId, prompt: '改目录' })).status, 400);
    assert.equal((await post('workspaces', { action: 'rename', id: a.workspaceId, title: '项目' })).status, 200);
    assert.ok((await bootstrap()).workspaces.some((w: {title:string}) => w.title === '项目'));
    assert.equal((await post('workspaces', { action: 'delete', id: a.workspaceId })).status, 200);
    await Promise.all(rows.map(async ({cwd, session}, index) => {
      const run = await h.runtime.startRun('写入', session);
      for (let i=0; i<150 && !h.runtime.pendingAuthorizations(run).length; i++) await new Promise(r=>setTimeout(r,20));
      const request = h.runtime.pendingAuthorizations(run)[0]!;
      const dest = path.join(cwd, 'notes', 'mock.txt');
      assert.equal(request.normalizedTarget, dest);
      assert.ok(h.runtime.decide(request.id, index === 0 ? 'approved' : 'denied'));
      const stream = await openStream(h, `/api/runs/${run}/events?since=0`, { cookie });
      assert.ok((await stream.settle(4000)).ended);
      if (!index) assert.match(readFileSync(dest, 'utf8'), /来自模拟节点/);
      else assert.ok(!existsSync(dest));
    }));
    renameSync(b.cwd, b.cwd + '-old');
    assert.equal((await bootstrap()).workspaces[0].status, 'missing-dir');
    assert.equal((await post('sessions', {workspaceId:b.workspaceId})).status, 400);
    assert.equal(JSON.parse((await post('runs', {session:b.session, prompt:'继续'})).body).error, 'VSH_E_WORKSPACE_INVALID');
  } finally { await h.stop(); }
});

test('静态页面在缺失审批视图目录时移除该脚本与专属节点，其他入口仍可用', async () => {
  const h = await startHttpHost({ omitApproval: true });
  try {
    const page = await h.call('/');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.body, /views\/approval|view:approval|id="pendingBadge"/);
    assert.ok(page.body.includes('/views/chat/index.js'));
    assert.equal((await h.call('/views/approval/index.js')).status, 404);
    assert.equal((await h.call('/views/chat/index.js')).status, 200);
  } finally { await h.stop(); }
});

test('追加接口鉴权并保持原审批，工具结束先纠偏再跟进',async()=>{
  const h=await startHttpHost({modelId:'mock/tool'});
  try {
    const {cookie,token}=await h.loadPage();
    const r=h.runtime, session='queue-http', run=await r.startRun('使用工具',session);
    const url=`/api/runs/${run}/queue`;
    const post=(text:string,mode:string)=>h.call(url,{method:'POST',cookie,header:token,body:JSON.stringify({action:'add',session,text,mode})});
    const deadline=Date.now()+6000;
    while (!r.pendingAuthorizations(run).length && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    const request=r.pendingAuthorizations(run)[0]!;
    assert.ok(request);
    assert.equal((await h.call(url)).status,401);
    assert.equal((await h.call(url,{method:'POST',cookie})).status,401);
    assert.equal((await post('追加','followUp')).status,200);
    assert.equal((await post('纠偏','steer')).status,200);
    assert.equal(r.pendingAuthorizations(run)[0]?.id,request.id);
    assert.deepEqual(JSON.parse((await h.call(url,{cookie})).body).queue.map((m:{state:string})=>m.state),['pending','pending']);
    while (!['failed','cancelled','succeeded'].includes(r.status(run)!) && Date.now()<deadline) {
      for(const auth of r.pendingAuthorizations(run)) r.decide(auth.id,'denied');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(r.status(run),'succeeded');
    const additions=(await r.history(session)).filter(m=>m.addition);
    assert.deepEqual(additions.map(m=>m.addition),['steer','followUp']);
    assert.equal(additions[0]?.previousReply,undefined);
    assert.ok(additions[1]?.previousReply);
    assert.equal((await post('迟到','steer')).status,409);
  } finally { await h.stop(); }
});

test('设置中心鉴权、临时发现、启用聊天、更新与删除',async()=>{
  const h=await startHttpHost();
  try {
    const {cookie,token:header}=await h.loadPage();
    const endpoint='/api/settings/providers', discovery='/api/settings/discover';
    const post=(form:object,url=endpoint)=>h.call(url,{method:'POST',cookie,header,body:JSON.stringify(form)});
    const baseUrl=h.runtime.connections()[0]!.baseUrl;
    const form={name:'本地',baseUrl,protocol:'openai-completions',apiKey:crypto.randomUUID(),revision:0,action:'save',models:['mock/stream','mock/tool'],enabled:['mock/stream']};
    assert.equal((await h.call(endpoint)).status,401);
    assert.equal((await h.call(discovery,{method:'POST',cookie})).status,401);
    assert.equal((await post({...form,baseUrl:'ftp://example.invalid/v1'},discovery)).status,400);
    assert.deepEqual(JSON.parse((await post(form,discovery)).body).models,['mock/stream']);
    assert.equal(h.runtime.connections().length,1);
    const saved=await post(form);
    assert.equal(saved.status,200,saved.body);
    assert.ok(!saved.body.includes(form.apiKey));
    const {savedId:id,selected,connections}=JSON.parse(saved.body);
    assert.equal(connections.length,2);
    assert.equal(connections[1].providerName,form.name);
    const run=await h.runtime.startRun('测试','provider',selected);
    const update={...form,id,apiKey:'',name:'改名',revision:1};
    assert.equal((await post(update)).status,409);
    const deadline=Date.now()+5000;
    while(h.runtime.status(run)!=='succeeded' && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(h.runtime.status(run),'succeeded');
    assert.equal(h.runtime.egress().at(-1)?.connectionId,selected);
    assert.equal((await post({...update,baseUrl:baseUrl+'/other'},discovery)).status,400);
    assert.equal((await post({...update,protocol:'openai-responses'})).status,400);
    assert.equal((await post(update,discovery)).status,200);
    assert.equal((await post(update)).status,200);
    assert.equal((await post(update)).status,409);
    const read=await h.call(endpoint,{cookie});
    assert.equal(JSON.parse(read.body).providers[0].name,'改名');
    assert.ok(!read.body.includes(form.apiKey));
    assert.equal((await post({action:'delete',revision:2,id})).status,200);
    assert.equal(h.runtime.connections().length,1);
  } finally {await h.stop();}
});
