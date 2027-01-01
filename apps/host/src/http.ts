/**
 * 本地回环 HTTP 边界（规划 §2 WebUI 边界）：
 * - 只绑 127.0.0.1；
 * - 校验 Host 与 Origin：不是本机同源就拒（VSH_E_HOST_ORIGIN_REJECTED），挡掉任意网页跨源调用；
 * - 随机会话令牌：首次访问首页下发 HttpOnly Cookie，同源 bootstrap 接口返回写令牌；
 *   所有写请求要求 X-VSH-Token 与 Cookie 一致（双提交），已登录浏览器不构成隔离边界；
 * - 事件流按 runId + since 续传，刷新页面不会重复提交任务；
 * - 静态资源只映射白名单文件名，不做通用目录服务。
 */
import { SettingsError } from './builtins/services/providers.ts';
import { randomBytes, randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isTerminal } from "@voidsh/contracts";
import type { HttpResponses, StartRunRequest, DecisionRequest, SequencedEvent as Sequenced } from "@voidsh/contracts";
import type { VshRuntime } from "./runtime.ts";

export interface HostHttpConfig {
  host: string;
  port: number;
  webRoot: string;
}

const VIEWS = ["workspace", "sessions", "chat", "approval", "settings"];
const STATIC: Record<string, string> = {
  "/": "index.html",
  "/ui-plugins.js": "ui-plugins.js",
  "/store.js": "store.js",
  ...Object.fromEntries(VIEWS.map(name =>
    [`/views/${name}/index.js`, `views/${name}/index.js`])),
  "/app.js": "app.js",
  "/settings.css": "settings.css",
  "/picker.css": "picker.css",
  "/styles.css": "styles.css",
};

const TOKEN_COOKIE = "vsh_session";
const TOKEN_HEADER = "x-vsh-token";

export class HostHttp {
  private token = randomBytes(24).toString("base64url");

  private readonly runtime: VshRuntime;
  private readonly config: HostHttpConfig;

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(runtime: VshRuntime, config: HostHttpConfig) {
    this.runtime = runtime;
    this.config = config;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const json = (status: number, body: HttpResponses[keyof HttpResponses]) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };

    // 1) Host 必须落在本机回环白名单且端口等于实际配置端口：DNS 重绑定与别的本机地址会得到别的 Host。
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    if (!hostMatchesConfig(hostHeader, this.config)) {
      return json(403, { error: "VSH_E_HOST_ORIGIN_REJECTED", detail: "Host 不是配置的来源" });
    }
    // 2) Origin 存在时必须等于「本次请求 Host」的规范 HTTP 源（GET 静态页除外，浏览器不会带 Origin 加载顶层文档）。
    //    回环别名只用于 Host 白名单：localhost 与 127.0.0.1 是两个不同的浏览器源，
    //    拿 Origin 去跟配置的 host 比会让两种名字互相冒充同源（D1 退修三）。
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const actual = canonicalOriginValue(origin);
      if (actual === undefined || actual !== canonicalHttpOrigin(hostHeader)) {
        return json(403, { error: "VSH_E_HOST_ORIGIN_REJECTED", detail: "Origin 与本次 Host 不同源" });
      }
    }

    if (url.pathname === "/api/bootstrap" && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const pendingSessions = [...new Set(this.runtime.runs.list()
        .filter(run => !run.terminal && this.runtime.pendingAuthorizations(run.runId).length > 0)
        .map(run => run.sessionId))];
      return json(200, { ...this.runtime.resourceSnapshot(), token: this.token,
        ...(pendingSessions.length ? { pendingSessions } : {}),
        defaultCwd: this.runtime.defaultCwd, workspaces: await this.workspaceList(),
        port: Number(url.port || this.config.port), initialSessionId: this.runtime.newSessionId() } satisfies HttpResponses["bootstrap"]);
    }
    if (url.pathname === '/api/settings/providers' || url.pathname === '/api/settings/discover') {
      const discover=url.pathname.endsWith('/discover');
      const read=req.method==='GET' && !discover;
      if (!read && req.method!=='POST') return json(405,{error:'METHOD_NOT_ALLOWED'});
      if (!(read ? this.authorizedRead(req) : this.authorized(req))) return json(401,{error:'VSH_E_HOST_UNAUTHENTICATED'});
      try {
        const form=read ? {} : await readJson(req,true);
        if (!form) return json(400,{error:'INVALID_SETTINGS',detail:'配置无效或超过 256 KiB'});
        return json(200,await this.runtime.modelSettings(read?'list':discover?'discover':'change',form));
      } catch(error) {
        if(error instanceof SettingsError) return json(error.status,{error:'MODEL_SETTINGS',detail:error.message});
        return json(500,{error:'MODEL_SETTINGS',detail:'读取或保存失败，请检查本机存储权限'});
      }
    }
    if (url.pathname === "/api/workspaces" && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const { action, path, title, id } = await readJson(req);
      const registry = this.runtime.workspaceRegistry;
      const invalid = () => json(400, { error: "VSH_E_WORKSPACE_INVALID" });
      if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 128)) return invalid();
      let workspaceId: string | undefined;
      try {
        if (action === "create" && typeof path === "string") {
          workspaceId = (await registry.create(path, title?.trim())).id;
        } else if (action === "rename" && typeof id === "string" && typeof title === "string") {
          const workspace = registry.get(id);
          if (!workspace) return invalid();
          await workspace.setTitle(title.trim());
        } else if (action !== "delete" || typeof id !== "string" || !await registry.delete(id)) return invalid();
      } catch { return invalid(); }
      return json(200, { workspaces: await this.workspaceList(), ...(workspaceId ? { workspaceId } : {}) } satisfies HttpResponses["workspaces"]);
    }
    if (url.pathname === '/api/pi/command' && req.method === 'POST') {
      if (!this.authorized(req)) return json(401, { error: 'VSH_E_HOST_UNAUTHENTICATED' });
      const { session, name, args, connection } = await readJson(req);
      if (typeof session !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(session) || typeof name !== 'string' ||
          typeof args !== 'string' || args.length > 16384) return json(400, { error: 'VSH_E_TOOL_FAILED' });
      try { return json(200, await this.runtime.piCommandResult(session, name, args, typeof connection === 'string' && connection ? connection : undefined)); }
      catch { return json(400, { error: 'VSH_E_TOOL_FAILED' }); }
    }
    if (url.pathname === "/api/profiles/switch" && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const { name } = await readJson(req);
      if (typeof name !== "string") return json(400, { error: "VSH_E_PROFILE_INVALID" });
      try { return json(200, await this.runtime.switchProfile(name)); }
      catch { return json(400, { error: "VSH_E_PROFILE_INVALID" }); }
    }
    if (url.pathname === "/api/resources/reload" && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      return json(200, this.runtime.reloadResources());
    }
    if (url.pathname === "/api/sessions" && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const body = await readJson(req, true);
      if (!body) return json(400, { error: "VSH_E_WORKSPACE_INVALID" });
      const { workspaceId, cwd } = body;
      if (cwd !== undefined || (workspaceId !== undefined && (typeof workspaceId !== "string" || !workspaceId))) {
        return json(400, { error: "VSH_E_WORKSPACE_INVALID" });
      }
      try { return json(201, { session: await this.runtime.createSession(workspaceId) }); }
      catch (error) {
        if (workspaceId === undefined) throw error;
        return json(400, { error: "VSH_E_WORKSPACE_INVALID" });
      }
    }
    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(url.pathname);
    if (snapshot && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const state = await this.runtime.sessionSnapshot(decodeURIComponent(snapshot[1]!));
      return state ? json(200, state) : json(404, { error: "VSH_E_SESSION_NOT_FOUND" });
    }
    if (url.pathname === "/api/session" && req.method === "GET") {
      // 会话初始化只由首页完成：这条只读接口不创建、不轮换令牌，未授权一律拒（M0-D1）。
      // 非 GET 不匹配这条，落到末尾按未知路由处理：既不续期也拿不到清单（D1 退修一）。
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      return this.session(req, res, url, json);
    }
    if (url.pathname === "/api/connections") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      return json(200, { connections: this.runtime.connections() });
    }
    if (url.pathname === "/api/egress") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      return json(200, { egress: this.runtime.egress() });
    }
    if (url.pathname === "/api/runs" && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const body: Partial<StartRunRequest> = await readJson(req);
      if ("workspaceId" in body || "cwd" in body) return json(400, { error: "VSH_E_WORKSPACE_INVALID" });
      // P076：仅 trim 判空；提交、显示与 startRun 一律用原文（tab/末尾空格/空行是代码草稿的一部分）。
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      if (!prompt.trim()) return json(400, { error: "VSH_E_TOOL_FAILED", detail: "缺少 prompt" });
      const session = typeof body.session === "string" ? body.session : "default";
      const connection = typeof body.connection === "string" ? body.connection : undefined;
      try {
        return json(202, { runId: await this.runtime.startRun(prompt, session, connection) });
      } catch (error) {
        // 未注册的连接：不猜测、不回落默认，直接拒（规划 §2 连接白名单）。
        const code = error instanceof Error && "code" in error ? String((error as { code: string }).code) : "VSH_E_GATEWAY_TARGET_NOT_ALLOWED";
        return json(400, { error: code });
      }
    }
    // S03（task-30）：会话清单与单会话消息；只读、沿用既有 token 校验。
    if (url.pathname === "/api/sessions" && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const metadata = await this.runtime.sessions.listSessions();
      const active = this.runtime.runs.list().filter(run => !run.terminal);
      const activity = active.map(run => ({ session: run.sessionId, pending: this.runtime.pendingAuthorizations(run.runId).length > 0 }));
      return json(200, { sessions: metadata.map(s => s.id), metadata, activity, workspaces: await this.workspaceList() });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      const messages = await this.runtime.historyWithStatus(sessionId);
      return json(200, { sessionId, messages });
    }
    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
    if (runMatch && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const runId = decodeURIComponent(runMatch[1]!);
      return json(200, { runId, queue: this.runtime.readQueue(runId), status: this.runtime.status(runId) ?? null, events: this.runtime.since(runId, 0), pending: this.runtime.pendingAuthorizations(runId), reply: await this.runtime.runReply(runId) ?? null });
    }
    const queueMatch = /^\/api\/runs\/([^/]+)\/queue$/.exec(url.pathname);
    if (queueMatch && (req.method === 'GET' || req.method === 'POST')) {
      if (!(req.method === 'GET' ? this.authorizedRead(req) : this.authorized(req))) return json(401, {error:'VSH_E_HOST_UNAUTHENTICATED'});
      const runId = decodeURIComponent(queueMatch[1]!);
      if (req.method === 'POST') {
        const request: Record<string,unknown> = await readJson(req);
        try { this.runtime.changeQueue(runId,request); }
        catch { return json(409,{error:'VSH_E_QUEUE_CONFLICT'}); }
      }
      return json(200,{queue:this.runtime.readQueue(runId)});
    }
    const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      return json(200, { cancelled: this.runtime.cancel(decodeURIComponent(cancelMatch[1]!)) });
    }
    const authPreviewMatch = /^\/api\/authorizations\/([^/]+)\/preview$/.exec(url.pathname);
    if (authPreviewMatch && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      // 预览只随本响应返回（json 助手恒带 no-store）；pending 之外恒为 null；绝不写日志/快照，不改决定语义。
      return json(200, { preview: this.runtime.authorizationPreview(decodeURIComponent(authPreviewMatch[1]!)) });
    }
    const authMatch = /^\/api\/authorizations\/([^/]+)$/.exec(url.pathname);
    if (authMatch && req.method === "POST") {
      if (!this.authorized(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const body: Partial<DecisionRequest> = await readJson(req);
      const decision = body.decision === "approved" ? "approved" : "denied";
      return json(200, { decided: this.runtime.decide(decodeURIComponent(authMatch[1]!), decision) });
    }
    const eventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
    if (eventsMatch && req.method === "GET") {
      if (!this.authorizedRead(req)) return json(401, { error: "VSH_E_HOST_UNAUTHENTICATED" });
      const cursor = readCursor(req, url);
      // 游标不合法不猜：明确拒，让客户端回到「重取叙述」而不是拿到一段错位的补发（D2）。
      if ("error" in cursor) return json(400, { error: "VSH_E_TOOL_FAILED", detail: cursor.error });
      return this.stream(res, decodeURIComponent(eventsMatch[1]!), cursor.value);
    }

    const file = STATIC[url.pathname];
    if (file && req.method === "GET") return this.static(res, file);

    return json(404, { error: "VSH_E_RUN_NOT_FOUND", detail: "未知路由" });
  }

  /** 写操作：双提交校验，Cookie 与请求头必须同时存在且相等。 */
  private authorized(req: IncomingMessage): boolean {
    const fromCookie = this.cookieToken(req);
    const fromHeader = req.headers[TOKEN_HEADER];
    if (!fromCookie || typeof fromHeader !== "string") return false;
    return fromCookie === this.token && fromHeader === this.token;
  }

  /**
   * 只读接口：只校验 Cookie。EventSource 不能带自定义请求头，所以事件流走这一条；
   * 跨源防护仍由 Host/Origin 校验 + SameSite=Strict Cookie 承担，读接口不改变任何状态。
   */
  private authorizedRead(req: IncomingMessage): boolean {
    return this.cookieToken(req) === this.token;
  }

  private cookieToken(req: IncomingMessage): string | undefined {
    return parseCookies(req.headers.cookie ?? "").get(TOKEN_COOKIE);
  }

  private workspaceList() {
    return Promise.all(this.runtime.workspaceRegistry.list().map(async ws => ({
      id: ws.id, title: ws.title, path: ws.path, createdAt: ws.createdAt, updatedAt: ws.updatedAt,
      sessionIds: ws.sessionIds, status: await ws.status(),
    })));
  }

  private session(_req: IncomingMessage, res: ServerResponse, _url: URL, json: (s: number, b: HttpResponses["session"]) => void): void {
    // 只续期同一枚令牌，绝不新建：新建会把已经加载好的页面当场打回 401（D1 缺陷一）。
    res.setHeader("set-cookie", `${TOKEN_COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
    // 不把令牌回显进 JSON：令牌只从受保护的 bootstrap 获取，避免多一条可读出口。
    json(200, { connections: this.runtime.connections() });
  }

  private async static(res: ServerResponse, file: string): Promise<void> {
    const body = await readFile(path.join(this.config.webRoot, file)).catch(error => {
      if (file.startsWith("views/") && error.code === "ENOENT") return null;
      throw error;
    });
    if (!body) { res.writeHead(404, { "cache-control": "no-store" }); res.end(); return; }
    const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
    if (file === "index.html") {
      let html = body.toString("utf8");
      for (const name of VIEWS) {
        try { await access(path.join(this.config.webRoot, "views", name, "index.js")); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          html = html.replace(new RegExp(`<!-- view:${name} -->.*?<!-- /view:${name} -->`, "gs"), "");
        }
      }
      // 静态页面只设置 HttpOnly Cookie，正文不包含令牌。
      // 静态资源（app.js、styles.css）不再设 Cookie，少一处令牌出口（D1 缺陷二）。
      res.setHeader("set-cookie", `${TOKEN_COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
      res.writeHead(200, { "content-type": type, "cache-control": "no-store", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'" });
      res.end(html);
      return;
    }
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  }

  /**
   * 事件流（D2）：按游标补发，再接实时；到终态叙述就收尾。
   * - 未知运行与越界游标当场拒绝，不留一条挂着的空流；
   * - 已经读到终态的游标返回 204，浏览器 EventSource 见此不再重连；
   * - 先挂订阅再补发，两步之间发布的事件进缓冲、按 seq 去重冲刷，既不漏也不重；
   * - 终态（含宿主 dispose 写的中断终态）后结束响应并撤心跳与订阅，
   *   这样 server.close() 不需要强拆客户端连接也能退出。
   */
  private stream(res: ServerResponse, runId: string, cursor: number): void {
    // 事件流方法拿不到 handle() 里的 json 闭包（那个绑的是当次响应），拒绝路径就地写。
    const reject = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (this.runtime.status(runId) === undefined) {
      return reject(404, { error: "VSH_E_RUN_NOT_FOUND", detail: `没有运行 ${runId}` });
    }
    const narration = this.runtime.since(runId, 0);
    const last = narration.length ? narration[narration.length - 1]!.seq : 0;
    if (cursor > last) {
      return reject(400, { error: "VSH_E_TOOL_FAILED", detail: `游标 ${cursor} 超出该运行的叙述末位 ${last}` });
    }
    const status = this.runtime.status(runId)!;
    if (cursor >= last && isTerminal(status)) {
      // 终态已经读完：给 204 而不是空流，避免客户端反复重连（规划 §2 事件流续传）。
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    // 补发可能为空（客户端已读到当前末尾），此时也要让响应头当场到达：EventSource 的打开
    // 与后续实时事件无关，不能等到有数据才确认流已建立。
    res.flushHeaders();
    let closed = false;
    let lastWritten = cursor;
    const heartbeat = setInterval(() => {
      if (!closed) res.write(": ping\n\n");
    }, 15_000);
    let unsubscribe = (): void => {};
    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    };
    const send = (event: Sequenced): void => {
      if (closed || event.seq <= lastWritten) return;
      lastWritten = event.seq;
      res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      // run_finished 是叙述的末尾：写完就收手，心跳与订阅一并释放。
      if (event.event.type === "run_finished") finish();
    };
    const buffered: Sequenced[] = [];
    // 补发未完成时实时事件只能排队：res.write 里同步派发的订阅回调若直接写响应，
    // 会抢在剩下的补发前面，还把游标推后，导致后面的补发条被 send 的 seq 守卫吞掉（D2 补修）。
    let replaying = true;
    // 冲刷自身也要防重入：写队列里的实时事件时又同步派发新事件，交给外层循环继续排空。
    let pumping = false;
    const pump = () => {
      if (pumping) return;
      pumping = true;
      try {
        while (!closed && buffered.length) send(buffered.shift()!);
      } finally {
        pumping = false;
      }
    };
    unsubscribe = this.runtime.subscribe(runId, (event) => {
      buffered.push(event);
      if (!replaying) pump();
    });
    for (const event of narration) send(event);
    replaying = false;
    pump();
    // 补发与冲刷之间运行已收尾（终态事件已在叙述里但被去重跳过，或订阅没接上）：也当场结束。
    if (!closed && isTerminal(this.runtime.status(runId)!)) finish();
    res.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  rotateToken(): string {
    this.token = randomUUID();
    return this.token;
  }
}

// 回环地址互为别名：宿主绑 127.0.0.1 时，用 localhost 加端口打开是常见用法，
// 反过来也一样。别名之外（例如同样可绑的 127.0.0.2）不算同源。
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Host 白名单：名字只接受配置 host 本身以及它与回环地址互为别名（宿主绑 127.0.0.1 时
 * 用 localhost 加端口打开是常见用法），别名之外（例如同样可绑的 127.0.0.2）不算本机；
 * 端口必须写对——省略端口只在标准 HTTP（配置端口 80）下成立（D1 退修二）。
 */
function hostMatchesConfig(authority: string, config: HostHttpConfig): boolean {
  const [name, hostPort] = splitHostPort(authority);
  if (!allowedHostNames(config.host).has(name)) return false;
  if (hostPort === undefined) return config.port === 80;
  return hostPort === String(config.port);
}

function allowedHostNames(host: string): Set<string> {
  const configured = splitHostPort(host.toLowerCase())[0]!;
  const names = new Set<string>([configured]);
  if (LOOPBACK_NAMES.has(configured)) for (const name of LOOPBACK_NAMES) names.add(name);
  return names;
}

/** 把本次 Host 写成规范 HTTP Origin：IPv6 补方括号，端口 80 省略。 */
function canonicalHttpOrigin(authority: string): string {
  const [name, port] = splitHostPort(authority);
  const host = bracketed(name);
  return port === undefined || port === "80" ? `http://${host}` : `http://${host}:${port}`;
}

/**
 * Origin 头必须是规范源：只允许 http，且不带路径、查询、片段与凭据
 * （浏览器发的 Origin 本来就是 scheme://host:port）。任何别的写法按不同源处理（D1 退修三）。
 */
function canonicalOriginValue(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  const host = bracketed(parsed.hostname.toLowerCase());
  return parsed.port === "" || parsed.port === "80" ? `http://${host}` : `http://${host}:${parsed.port}`;
}

function bracketed(name: string): string {
  return name.includes(":") && !name.startsWith("[") ? `[${name}]` : name;
}

/**
 * 续传游标（D2）：?since= 与 Last-Event-ID 同时存在时取**较大**的那个——
 * 浏览器 EventSource 只带 Last-Event-ID，页面自己拼 since，两者不一致时按小的重发
 * 就是已读过的事件重放。任一值非法（负数、小数、非数字、多个 Last-Event-ID、越过叙述末位）
 * 都返回 error，由路由明确拒绝，不做「当作 0」这种猜测。
 */
function readCursor(req: IncomingMessage, url: URL): { value: number } | { error: string } {
  const values: number[] = [];
  const query = url.searchParams.get("since");
  if (query !== null && query !== "") {
    const parsed = Number(query);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return { error: `since 必须是非负整数，收到 ${JSON.stringify(query)}` };
    values.push(parsed);
  }
  const header = req.headers["last-event-id"];
  if (header !== undefined) {
    const items = Array.isArray(header) ? header : [header];
    if (items.length !== 1) return { error: `Last-Event-ID 只能给一个值，收到 ${items.length} 个` };
    const raw = items[0]!.trim();
    const parsed = Number(raw);
    if (raw === "" || !Number.isSafeInteger(parsed) || parsed < 0) return { error: `Last-Event-ID 必须是非负整数，收到 ${JSON.stringify(raw)}` };
    values.push(parsed);
  }
  return { value: values.length ? Math.max(...values) : 0 };
}

function splitHostPort(value: string): [string, string | undefined] {
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  if (bracket) return [bracket[1]!.toLowerCase(), bracket[2]];
  const index = value.lastIndexOf(":");
  if (index > 0 && /^\d+$/.test(value.slice(index + 1))) return [value.slice(0, index).toLowerCase(), value.slice(index + 1)];
  return [value.toLowerCase(), undefined];
}

function parseCookies(header: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return map;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
function readJson(req: IncomingMessage, strict: true): Promise<Record<string, unknown> | null>;
async function readJson(req: IncomingMessage, strict = false): Promise<Record<string, unknown> | null> {
  // P057：流级按 UTF8 解码——不设 encoding 时 chunk 是 Buffer，逐块隐式转字符串会把跨 chunk
  // 边界的多字节字符（如中文）拆坏成替换符；长度守卫保持原样。
  req.setEncoding("utf8");
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 256 * 1024) return strict ? null : {};
  }
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* 会话创建不能把损坏的工作区选择降级为默认目录。 */ }
  return strict ? null : {};
}
