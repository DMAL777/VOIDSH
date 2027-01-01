// M0-D3 页面刷新恢复与断流去重（工单 task-6，缺陷登记见 docs/SESSION-HANDOFF.md）。
// 做法：在 Node 内存里执行**真实**的 apps/web/public/app.js（node:vm + 极简 DOM），
// 后端接**真实** apps/host/src/http.ts（合成回环随机端口）与假推理节点。
// 说清楚边界：这不是浏览器验收。DOM 与 EventSource 是内存模拟，只用来固定页面脚本的行为；
// 浏览器里的真实手感（刷新、拔网线重连、关掉页签）另按手动步骤实测，步骤记录在 docs/PROGRESS.md。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import type { AddressInfo } from "node:net";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { VshRuntime } from "../apps/host/src/runtime.ts";
import { HostHttp } from "../apps/host/src/http.ts";
import { createMockServer } from "../tools/mock-model-server.mjs";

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
  runtime: VshRuntime;
  call(
    pathname: string,
    options?: { method?: string; cookie?: string; header?: string; origin?: string; hostHeader?: string; body?: string },
  ): Promise<HttpReply>;
  loadPage(): Promise<{ cookie: string; token: string }>;
  stop(): Promise<void>;
}

async function startHttpHost(options: { modelId?: string; profiles?: boolean; pi?: boolean } = {}): Promise<HttpHost> {
  const server = createMockServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const mockPort = (server.address() as AddressInfo).port;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "voidsh-web-ui-"));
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
      ...(options.pi ? { piExtensions: [pi => { pi.registerCommand('sample-pi', {
        description: '测试命令', handler(args, ctx) { ctx.ui.notify(`Pi ${args}`); ctx.ui.setEditorText('编辑我'); },
      }); }] } : {}),
      ...(options.profiles ? { plugins: { initial: 'default', catalog: {}, profiles: {
        default: { plugins: [] }, chat: { plugins: [], tools: [] },
      } } } : {}),
      fileRoots: [scratch],
      backupDir: path.join(scratch, ".vsh-backup"),
    });
  });
  if (!runtime) throw new Error("运行时服务未注册");
  const owned = runtime;

  const httpServer = createServer((req, res) => void handler.handle(req, res));
  var handler: HostHttp;
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  handler = new HostHttp(owned, { host: "127.0.0.1", port, webRoot: path.join(rootDir, "apps", "web", "public") });

  const call = (
    pathname: string,
    options: { method?: string; cookie?: string; header?: string; origin?: string; hostHeader?: string; body?: string } = {},
  ): Promise<HttpReply> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (options.cookie !== undefined) headers.cookie = options.cookie;
      if (options.header !== undefined) headers["x-vsh-token"] = options.header;
      if (options.origin !== undefined) headers.origin = options.origin;
      if (options.hostHeader !== undefined) headers.host = options.hostHeader;
      const req = httpRequest({ host: "127.0.0.1", port, path: pathname, method: options.method ?? "GET", headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] ?? [], body }));
      });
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
      // 断言失败的用例会跳过收尾关流；这里兜底切断宿主侧还在吐事件的连接，
      // 否则活连接会把测试进程吊住（产品侧的释放由 host-http.test.ts 单独断言）。
      (httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------ 极简 DOM
// 只覆盖 app.js 真正用到的选择器与属性（.hint/.body/.thinking/.who/.args/.result/
// [data-request=…]/button/meta[name=…]），不是通用 DOM 实现。
interface DomEvent {
  key?: string;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  preventDefault(): void;
}

interface Node3 {
  tag: string;
  className: string;
  textContent: string;
  innerHTML: string;
  children: Node3[];
  parent: Node3 | null;
  attrs: Map<string, string>;
  dataset: Record<string, string>;
  listeners: Map<string, ((event: DomEvent) => unknown)[]>;
  classList: { add(name: string): void; contains(name: string): boolean; toggle(name: string, on?: boolean): void };
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  checked: boolean;
  focus(): void;
  click(): void;
  showModal(): void;
  close(): void;
  value: string;
  type: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
  matches(selector: string): boolean;
  querySelector(selector: string): Node3 | undefined;
  querySelectorAll(selector: string): Node3[];
  appendChild(child: Node3): Node3;
  replaceChildren(...children: Node3[]): void;
  append(...children: Node3[]): void;
  prepend(child: Node3): void;
  addEventListener(type: string, handler: (event: DomEvent) => unknown): void;
  removeEventListener(type: string, handler: (event: DomEvent) => unknown): void;
  dispatch(type: string, event?: DomEvent): void;
}

function collectDescendants(parent: Node3, step: string, out: Node3[]): void {
  for (const child of parent.children) {
    if (child.matches(step)) out.push(child);
    collectDescendants(child, step, out);
  }
}

function makeNode(tag: string): Node3 {
  const has = (name: string): boolean => node.className.split(/\s+/).includes(name);
  const node: Node3 = {
    tag,
    className: "",
    textContent: "",
    get innerHTML(): string {
      return "";
    },
    set innerHTML(value: string) {
      // app.js 只用 innerHTML = "" 清空容器
      if (value === "") node.children.length = 0;
    },
    children: [],
    parent: null,
    attrs: new Map(),
    dataset: {},
    listeners: new Map(),
    classList: {
      add(name: string): void {
        if (!has(name)) node.className = `${node.className} ${name}`.trim();
      },
      contains: has,
      toggle(name: string, on?: boolean): void {
        const want = on ?? !has(name);
        if (want) {
          if (!has(name)) node.className = `${node.className} ${name}`.trim();
        } else {
          node.className = node.className.split(/\s+/).filter((c) => c !== name).join(" ");
        }
      },
    },
    hidden: false,
    disabled: false,
    open: false,
    checked: false,
    focus() {},
    click() { if (!node.disabled) node.dispatch('click'); },
    showModal() { node.open = true; },
    close() { node.open = false; },
    value: "",
    type: "",
    getAttribute(name: string): string | null {
      return node.attrs.get(name) ?? null;
    },
    setAttribute(name: string, value: string): void {
      node.attrs.set(name, value);
    },
    remove(): void {
      const parent = node.parent;
      if (parent) parent.children = parent.children.filter((child) => child !== node);
    },
    matches(selector: string): boolean {
      const parts = selector.match(/^[a-zA-Z][\w-]*|^[.#][\w-]+|\[[^\]]+\]/g) ?? [];
      return parts.length > 0 && parts.every((part) => {
        if (part.startsWith(".")) return node.className.split(/\s+/).includes(part.slice(1));
        if (part.startsWith("#")) return node.attrs.get("id") === part.slice(1);
        if (part.startsWith("[")) {
          const inner = part.slice(1, -1);
          const eq = inner.indexOf("=");
          if (eq < 0) return node.attrs.has(inner);
          const name = inner.slice(0, eq);
          const want = inner.slice(eq + 1).replace(/^"|"$/g, "");
          if (name.startsWith("data-")) {
            const key = name.slice(5).replace(/-(\w)/g, (_m, c: string) => c.toUpperCase());
            return node.dataset[key] === want;
          }
          return node.attrs.get(name) === want;
        }
        return node.tag.toLowerCase() === part.toLowerCase();
      });
    },
    querySelector(selector: string): Node3 | undefined {
      let level: Node3[] = [node];
      for (const step of selector.trim().split(/\s+/)) {
        const next: Node3[] = [];
        for (const item of level) collectDescendants(item, step, next);
        if (next.length === 0) return undefined;
        level = next;
      }
      return level[0];
    },
    querySelectorAll(selector: string): Node3[] {
      const steps = selector.trim().split(/\s+/);
      let level: Node3[] = [node];
      for (const step of steps) {
        const next: Node3[] = [];
        for (const item of level) collectDescendants(item, step, next);
        level = next;
      }
      return level;
    },
    appendChild(child: Node3): Node3 {node.append(child);return child;},
    replaceChildren(...children: Node3[]): void {
      for(const old of node.children)old.parent=null;
      node.children.length=0;node.append(...children);
    },
    prepend(child) { child.parent = node; node.children.unshift(child); },
    append(...children: Node3[]): void {
      for (const child of children) child.parent = node;
      node.children.push(...children);
    },
    addEventListener(type: string, handler: (event: DomEvent) => unknown): void {
      const list = node.listeners.get(type) ?? [];
      list.push(handler);
      node.listeners.set(type, list);
    },
    removeEventListener(type, handler) {
      node.listeners.set(type, (node.listeners.get(type) ?? []).filter(fn => fn !== handler));
    },
    dispatch(type: string, event: DomEvent = { preventDefault(): void {} }): void {
      for (const handler of node.listeners.get(type) ?? []) void handler(event);
    },
  };
  return node;
}

interface Doc {
  document: Record<string, unknown>;
  byId: Map<string, Node3>;
}

/** 按 index.html 里真实存在的 id 建 DOM，避免测试自己造一套页面结构。 */
function buildDocument(html: string): Doc {
  const byId = new Map<string, Node3>();
  const root = makeNode("body");
  for (const match of html.matchAll(/<(dialog|form|button|input|h2|h3|textarea|select|div|span|pre|details|section|p)\b[^>]*id="([^"]+)"/g)) {
    const node = makeNode(match[1]!);
    const id = match[2]!;
    node.attrs.set("id", id);
    byId.set(id, node);
    root.append(node);
  }
  const thread = byId.get("thread");
  if (thread) {
    const hint = makeNode("p");
    hint.className = "hint";
    thread.append(hint);
  }
  const audit = makeNode("details");
  audit.className = "audit";
  const summary = makeNode("summary");
  audit.append(summary);
  root.append(audit);

  byId.set('testBody', root);
  const document: Record<string, unknown> = {
    body: root,
    createElement(tag: string): Node3 {
      return makeNode(tag);
    },
    getElementById(id: string): Node3 | undefined {
      return byId.get(id);
    },
    querySelector(selector: string): Node3 | undefined {
      return root.querySelector(selector);
    },
  };
  return { document, byId };
}

// ------------------------------------------------------------------ EventSource 模拟
/**
 * 打宿主真事件流，并故意照搬浏览器的重连语义：链路断了就按**当初那个 URL**（同一个 since）
 * 再连一次。页面如果不按已知游标续传、也不按 seq 去重，就会拿到重放的旧事件——D3 的重复回写
 * 正是这样暴露的。close() 之后不再重连（等同浏览器里 source.close()）。
 */
interface FakeSource {
  closed: boolean;
  openedSince: number[];
  frames: number;
  reconnects: number;
  errors: number;
  // 原生 EventSource 的连接状态（0 连接中 / 1 打开 / 2 已关闭）：
  // readyState=2 表示永久关闭，页面必须立即停止重连，测试里直接赋值模拟。
  readyState?: number;
  close(): void;
  dropConnection(): void;
  onmessage: ((message: { data: string }) => unknown) | null;
  onerror: (() => unknown) | null;
  deliver(payload: unknown): void;
}

function eventSourceFactory(h: HttpHost, cookie: string, sink: FakeSource[]): (url: string) => FakeSource {
  // 必须是非箭头函数：app.js 用 new EventSource(url) 调用。
  return function (url: string): FakeSource {
    const since = Number(new URL(url, "http://127.0.0.1").searchParams.get("since") ?? "0");
    let req: ReturnType<typeof httpRequest>;
    const source: FakeSource = {
      closed: false,
      openedSince: [since],
      frames: 0,
      reconnects: 0,
      errors: 0,
      onmessage: null,
      onerror: null,
      close(): void {
        source.closed = true;
        req.destroy();
      },
      dropConnection(): void {
        req.destroy();
      },
      // 直接把一帧已解析的事件交给页面：等价于浏览器从重放或未及时关闭的旧流里
      // 读到的那条消息，用来构造「迟到/重复」事件而不必依赖宿主真去重放。
      deliver(payload: unknown): void {
        source.onmessage?.({ data: JSON.stringify(payload) });
      },
    };

    const connect = (target: string): void => {
      req = httpRequest(
        { host: "127.0.0.1", port: h.port, path: target, method: "GET", headers: { cookie, accept: "text/event-stream" } },
        (res) => {
          res.setEncoding("utf8");
          let buffer = "";
          res.on("data", (chunk: string) => {
            buffer += chunk;
            let index: number;
            while ((index = buffer.indexOf("\n\n")) >= 0) {
              const frame = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              const data = frame
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim())
                .join("");
              if (!data) continue;
              source.frames += 1;
              source.onmessage?.({ data });
            }
          });
          res.on("end", () => reconnect());
          // 实测 Node 的 req.destroy() 只发 req/res 的 close，不发 error、也不发 res end；
          // 浏览器在这里的等价表现是「流断了而且不是页面关的」，同样要走重连。
          res.on("close", () => reconnect());
        },
      );
      req.on("error", () => reconnect());
      req.on("close", () => reconnect());
      req.end();
    };

    const reconnect = (): void => {
      if (source.closed) return;
      source.errors += 1;
      source.onerror?.();
      source.reconnects += 1;
      // 浏览器 EventSource 重连用的是原 URL：游标不会自己往前走。
      const attempted = source.openedSince[source.openedSince.length - 1] ?? since;
      source.openedSince.push(attempted);
      connect(url);
    };

    connect(url);
    sink.push(source);
    return source;
  };
}

// ------------------------------------------------------------------ 装载页面脚本
interface ViewContext {
  root: Node3;
  listen(node: Node3, event: string, handler: () => void): void;
  cleanup(fn: () => void): void;
  read(): unknown;
  watch(handler: (snapshot: unknown) => void): void;
  actions: { edit(text: string): void; decide(id: string, decision: string): void };
}
interface Page {
  plugins: {
    registerCommand(name: string, spec: { description: string; handler(args: string): string | Promise<string> }): () => void;
    register(plugin: { slot: string; id: string; mount(context: ViewContext): void }): () => void;
    list(): { slot: string; id: string }[];
  };
  byId: Map<string, Node3>;
  sources: FakeSource[];
  posts: { path: string; body: string; status: number; response: string }[];
  attempts: { path: string; body: string }[];
  statusText(): string;
  stateText(): string;
  threadText(): string;
  bodyTexts(): string[];
  authCards(requestId?: string): Node3[];
  fireWindowEvent(type: string): void;
  settle(ms?: number): Promise<void>;
}

type HostReply = { status: number; body: string };

interface PageControls {
  tab?: Map<string,string>;
  confirm?: (message: string) => boolean;
  omit?: string[];
  /** 拦下写请求：只有调用 next() 才真的打到宿主，用来制造「在途」窗口或模拟网络异常。 */
  intercept?(to: string, body: string | undefined, next: () => Promise<HostReply>): Promise<HostReply>;
  /** 让 localStorage.setItem 抛错，模拟存储异常。 */
  storageFail?: "set";
}

async function loadPage(
  h: HttpHost,
  session: { cookie: string; token: string },
  storage: Map<string, string> = new Map(),
  controls: PageControls = {},
): Promise<Page> {
  const publicDir = path.join(rootDir, 'apps', 'web', 'public');
  let html = readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  for (const name of controls.omit ?? []) {
    html = html.replace(new RegExp(`<!-- view:${name} -->.*?<!-- /view:${name} -->`, 'gs'), '');
    assert.ok(!html.includes(`/views/${name}/`));
  }
  const { document, byId } = buildDocument(html);
  const sources: FakeSource[] = [];
  const posts: { path: string; body: string; status: number; response: string }[] = [];
  const attempts: { path: string; body: string }[] = [];
  const windowListeners = new Map<string, (() => void)[]>();
  const local = {
    getItem: (key: string): string | null => storage.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      if (controls.storageFail === "set") throw new Error("storage quota exceeded");
      storage.set(key, value);
    },
    removeItem: (key: string): void => {
      storage.delete(key);
    },
  };
  const fetchImpl = async (
    to: string,
    options: { method?: string; body?: string; headers?: Record<string, string | undefined> } = {},
  ): Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }> => {
    const isWrite = (options.method ?? "GET") !== "GET";
    // exactOptionalPropertyTypes：不能把 undefined 显式塞进可选字段，按需装配。
    const args: { method?: string; cookie?: string; header?: string; body?: string } = {
      method: options.method ?? "GET",
      cookie: session.cookie,
    };
    const token = options.headers?.["x-vsh-token"];
    if (typeof token === "string") args.header = token;
    if (typeof options.body === "string") args.body = options.body;
    if (isWrite) attempts.push({ path: to, body: options.body ?? "" });
    const call = async (): Promise<HostReply> => {
      const reply = await h.call(to, args);
      return { status: reply.status, body: reply.body };
    };
    // 拦截对读写一视同仁：恢复失败/空快照这类回归要能扣住快照 GET。
    const reply = controls.intercept ? await controls.intercept(to, options.body, call) : await call();
    if (to === "/api/bootstrap" && reply.status === 200) {
      reply.body = JSON.stringify({ ...JSON.parse(reply.body), token: session.token });
    }
    if (isWrite) posts.push({ path: to, body: options.body ?? "", status: reply.status, response: reply.body });
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => (reply.body ? JSON.parse(reply.body) : null),
      text: async () => reply.body,
    };
  };
  const window = {
    confirm: controls.confirm ?? (() => true),
    localStorage: local,
    sessionStorage: controls.tab ? {
      getItem: (k:string)=>controls.tab!.get(k) ?? null,
      setItem: (k:string,v:string)=>controls.tab!.set(k,v),
      removeItem: (k:string)=>controls.tab!.delete(k),
    } : local,
    fetch: fetchImpl,
    EventSource: eventSourceFactory(h, session.cookie, sources),
    addEventListener(type: string, handler: () => void): void {
      const list = windowListeners.get(type) ?? [];
      list.push(handler);
      windowListeners.set(type, list);
    },
    removeEventListener(type: string, handler: () => void): void {
      windowListeners.set(type, (windowListeners.get(type) ?? []).filter(fn => fn !== handler));
    },
    setTimeout,
    clearTimeout,
  };
  const sandbox = {
    performance, structuredClone,
    document,
    window,
    fetch: window.fetch,
    EventSource: window.EventSource,
    localStorage: window.localStorage,
    setTimeout,
    clearTimeout,
    URL, URLSearchParams, TextDecoder, File,
    console,
  };
  const script = Array.from(html.matchAll(/<script src="\/([^"]+)"/g),
    match => readFileSync(path.join(publicDir, match[1]!), 'utf8')).join('\n');
  runInNewContext(script, sandbox, { filename: "apps/web/public/app.js" });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const statusNode = byId.get("status") ?? makeNode("div");
  const authList = byId.get("authList") ?? makeNode("div");
  const thread = byId.get("thread") ?? makeNode("div");
  return {
    plugins: (window as typeof window & { VoidSH: Page['plugins'] }).VoidSH,
    byId,
    sources,
    posts,
    attempts,
    statusText: () => statusNode.textContent,
    // 断流提示放哪由页面决定（状态行或连接行），所以断言看两处可见文本
    stateText: () => `${statusNode.textContent}|${(byId.get("conn") ?? makeNode("div")).textContent}`,
    threadText: () => thread.querySelectorAll(".body").map((n) => n.textContent).join("|"),
    bodyTexts: () => thread.querySelectorAll(".body").map((n) => n.textContent).filter((t) => t.length > 0),
    authCards: (requestId?: string) => authList.children.filter((card) => (requestId === undefined ? true : card.dataset.request === requestId)),
    fireWindowEvent(type: string): void {
      for (const handler of windowListeners.get(type) ?? []) handler();
    },
    settle: async (ms = 250) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
}

/** 找出被重复渲染的文本（出现两次及以上的正文）。 */
function duplicated(texts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return [...counts.entries()].filter(([, n]) => n > 1).map(([text]) => text);
}

/** 页面最后一次 POST /api/runs 拿到的 runId（用它区分新旧运行）。 */
function postedRunId(page: Page): string {
  const last = [...page.posts].reverse().find((item) => item.path === "/api/runs");
  assert.ok(last, "页面没有提交过任务");
  const runId = (JSON.parse(last.response || "{}") as { runId?: string }).runId;
  assert.ok(runId, `页面提交任务没有拿到 runId，实际 ${last.status} ${last.response}`);
  return runId;
}

const WRITE_PROMPT = JSON.stringify({ prompt: "把一句话写进 notes/mock.txt", session: "d3" });

async function startAwaitingRun(h: HttpHost, page: { cookie: string; token: string }): Promise<string> {
  const reply = await h.call("/api/runs", { method: "POST", cookie: page.cookie, header: page.token, body: WRITE_PROMPT });
  assert.equal(reply.status, 202, `要能起运行，实际 ${reply.status} ${reply.body}`);
  return (JSON.parse(reply.body) as { runId: string }).runId;
}

async function waitForPending(h: HttpHost, page: { cookie: string }, runId: string, limitMs = 8000): Promise<string> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const snap = JSON.parse((await h.call(`/api/runs/${runId}`, { cookie: page.cookie })).body) as { pending?: { id: string }[] };
    const first = snap.pending?.[0];
    if (first) return first.id;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待授权请求超时");
}

function storedRun(runId: string): Map<string, string> {
  return new Map<string, string>([["vsh.run", JSON.stringify({ runId, lastSeq: 0 })]]);
}

test("刷新恢复：快照里同一授权只渲染一张审批卡", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    const ui = await loadPage(h, page, storedRun(runId));
    const cards = ui.authCards(requestId);
    assert.equal(cards.length, 1, `同一授权只能有一张卡，实际 ${cards.length} 张`);
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test('授权预览：仅已认证的待决定请求可取，卡片可见，运行快照无正文', async()=>{
  const h=await startHttpHost({modelId:'mock/tool'});
  try {
    const page=await h.loadPage();
    const runId=await startAwaitingRun(h,page);
    const id=await waitForPending(h,page,runId);
    const route=`/api/authorizations/${id}/preview`;
    const marker='来自模拟节点的写入';
    assert.equal((await h.call(route,{})).status,401);
    const response=await h.call(route,{cookie:page.cookie});
    assert.equal(response.status,200);
    assert.ok(JSON.parse(response.body).preview.includes(marker));
    assert.ok(!(await h.call(`/api/runs/${runId}`,{cookie:page.cookie})).body.includes(marker));
    const ui=await loadPage(h,page,storedRun(runId));
    await ui.settle(300);
    const card=ui.authCards(id)[0]!;
    const contents=(n:Node3):string=>n.textContent+n.children.map(contents).join('');
    assert.ok(contents(card).includes(marker));
    assert.ok(ui.byId.get('thread')!.querySelectorAll('.args').some(n=>n.textContent.includes(marker)), '聊天中同步显示现有审批正文');
    card.querySelectorAll('button')[1]!.dispatch('click');
    await ui.settle(450);
    assert.ok(!(await h.call(route,{cookie:page.cookie})).body.includes(marker));
    for(const s of ui.sources) s.close();
  } finally {await h.stop();}
});

test("决定之后：卡片按钮禁用并写明结果", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    const ui = await loadPage(h, page, storedRun(runId));
    const card = ui.authCards(requestId)[0]!;
    card.querySelectorAll("button")[0]!.dispatch("click");
    await ui.settle(700);
    for (const button of card.querySelectorAll("button")) {
      assert.equal(button.disabled, true, "决定之后所有按钮都要禁用");
    }
    assert.match(card.querySelector(".verdict")?.textContent ?? "", /已批准|已拒绝/, "卡片要写明决定结果");
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test("决定请求失败：要明确报错并能重试，不能装作已决定", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    // Cookie 有效（读接口过），但初始化接口里的令牌是旧的：写接口双提交必然 401（apps/host/src/http.ts:128-134）
    const ui = await loadPage(h, { cookie: page.cookie, token: "stale-token" }, storedRun(runId));
    const card = ui.authCards(requestId)[0]!;
    card.querySelectorAll("button")[0]!.dispatch("click");
    await ui.settle(700);
    assert.match(
      ui.statusText(),
      /失败|未授权|无权|错误|重试/,
      `决定失败必须明确提示，实际状态「${ui.statusText()}」`,
    );
    const retryable = card.querySelectorAll("button").some((button) => button.disabled === false);
    assert.equal(retryable, true, "决定失败后要能重试，按钮不能永久禁用");
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test("重放与旧流：同一条正文不得回写两遍", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    await waitForPending(h, page, runId);
    // localStorage 里游标存 0：页面会按已确认游标续传，不会把 0 之后的事件全量再来一遍。
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(600);
    assert.ok(ui.bodyTexts().length > 0, "前置条件：已经有渲染出的正文，才能看有没有回写");
    const before = ui.bodyTexts();
    assert.deepEqual(duplicated(before), [], "首轮渲染时正文就不该有重复");
    ui.sources[0]!.dropConnection();
    await ui.settle(900);
    // 夹具必须真的重放过：EventSource 的自动重连沿用当初的 URL，游标不前进。
    assert.ok(
      ui.sources.some((s) => s.reconnects > 0),
      `夹具没有产生真实重放（errors=${ui.sources.map((s) => s.errors).join(",")}），这条测试证明不了重放`,
    );
    assert.deepEqual(
      ui.bodyTexts(),
      before,
      "旧流重放或按旧游标补发时，不得把同一段正文再拼一遍",
    );
    // 再直接投一条「游标已经见过」的重复帧：页面必须按游标丢掉，正文不回写两遍。
    const live = ui.sources[ui.sources.length - 1]!;
    const seen = live.openedSince[live.openedSince.length - 1] ?? 0;
    live.deliver({
      seq: Math.max(1, seen),
      runId,
      status: "awaiting_authorization",
      event: { type: "text_delta", messageId: "duplicate-probe", delta: "重复拼接" },
    });
    await ui.settle(120);
    assert.ok(
      !ui.bodyTexts().some((t) => t.includes("重复拼接")),
      `重复游标的帧被页面又渲染了一遍，实际正文「${ui.bodyTexts().join("|")}」`,
    );
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test("断线要给出可恢复提示，并且不得重新提交任务", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    await waitForPending(h, page, runId);
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(300);
    const postsBefore = ui.posts.filter((p) => p.path === "/api/runs").length;
    ui.sources[0]!.dropConnection();
    await ui.settle(900);
    // 重连成功后页面也不能装作什么都没发生：可见状态要留下中断/已恢复的痕迹
    assert.match(
      ui.stateText(),
      /中断|断开|重连|已恢复|可恢复|可重试/,
      `断线要留下可恢复提示，实际可见状态「${ui.stateText()}」；` +
        `流对象 errors=${ui.sources.map((x) => x.errors).join(",")} reconnects=${ui.sources.map((x) => x.reconnects).join(",")} 流数量=${ui.sources.length}`,
    );
    const postsAfter = ui.posts.filter((p) => p.path === "/api/runs").length;
    assert.equal(postsAfter, postsBefore, "事件流断了不得重新提交任务");
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test("终态原因：刷新恢复后还要能看到取消原因", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const cancel = await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token, body: "{}" });
    assert.equal(cancel.status, 200, `取消要成功，实际 ${cancel.status} ${cancel.body}`);
    const deadline = Date.now() + 6000;
    let status = "";
    while (Date.now() < deadline) {
      status = (JSON.parse((await h.call(`/api/runs/${runId}`, { cookie: page.cookie })).body) as { status?: string }).status ?? "";
      if (status === "cancelled") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(status, "cancelled", "前置条件：运行已取消");
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(500);
    assert.match(ui.statusText(), /已取消（.+）|已取消：.+/, `刷新后要保留终态原因，实际状态「${ui.statusText()}」`);
    for (const s of ui.sources) s.close();
  } finally {
    await h.stop();
  }
});

test("旧运行的迟到事件不得回写当前视图", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    const requestA = await waitForPending(h, page, runA);
    const ui = await loadPage(h, page, storedRun(runA));
    await ui.settle(400);
    // D4 之后任务还在跑时页面不再接受第二份提交，所以先把 runA 收尾，再提交新任务。
    const decide = await h.call(`/api/authorizations/${requestA}`, {
      method: "POST",
      cookie: page.cookie,
      header: page.token,
      body: JSON.stringify({ decision: "approved" }),
    });
    assert.equal(decide.status, 200, `前置条件：批准 runA 要成功，实际 ${decide.status} ${decide.body}`);
    await ui.settle(1500);
    assert.match(ui.statusText(), /完成|失败|已取消/, `前置条件：runA 要从事件流收尾，实际「${ui.statusText()}」`);
    ui.byId.get("input")!.value = "第二个任务";
    ui.byId.get("send")!.dispatch("click");
    await ui.settle(900);
    const runB = postedRunId(ui);
    assert.notEqual(runB, runA, "前置条件：页面已经切到新运行");
    await waitForPending(h, page, runB);
    // 迟到的旧运行帧：seq 比当前游标更高，但属于 runA，只有按 runId 过滤才拦得住。
    const live = ui.sources[ui.sources.length - 1]!;
    const seen = live.openedSince[live.openedSince.length - 1] ?? 0;
    const before = ui.byId.get("thread")!.textContent ?? "";
    live.deliver({ seq: seen + 50, runId: runA, event: { type: "text_delta", messageId: "stale-probe", delta: "上一轮迟到的正文" } });
    live.deliver({ seq: seen + 60, runId: runA, status: "cancelled", event: { type: "run_finished", runId: runA, reason: "VSH_E_ENGINE_CANCELLED" } });
    await ui.settle(300);
    assert.doesNotMatch(ui.byId.get("thread")!.textContent ?? "", /上一轮迟到的正文/, "旧运行的正文不得写进当前视图");
    assert.equal(ui.byId.get("thread")!.textContent, before, "当前视图不得被旧运行的迟到帧改写");
    assert.match(ui.statusText(), /等待授权|运行中/, `旧运行的终态改写了当前视图，实际状态「${ui.statusText()}」`);
    assert.equal((ui.byId.get("stop") ?? makeNode("button")).disabled, false, "当前运行还在跑，停止按钮应保持可用");
    for (const source of ui.sources) source.close();
  } finally {
    await h.stop();
  }
});

test("关闭页面只关闭事件流，不得取消运行", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    await waitForPending(h, page, runId);
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(300);
    assert.ok(ui.sources.length >= 1, "前置条件：页面已打开事件流");
    const postsBefore = ui.posts.length;
    ui.fireWindowEvent("pagehide");
    await ui.settle(200);
    assert.ok(ui.sources.every((s) => s.closed), "关闭页面要把事件流关掉");
    assert.equal(ui.posts.length, postsBefore, "关闭页面不得发出任何写请求（包括取消）");
    const snap = JSON.parse((await h.call(`/api/runs/${runId}`, { cookie: page.cookie })).body) as { status?: string };
    assert.notEqual(snap.status, "cancelled", "关闭页面之后运行不能被取消");
  } finally {
    await h.stop();
  }
});
// ---------------------------------------------------------- M0-D4 页面单次提交与停止归属

function elText(el: Node3): string {
  return el.textContent + el.children.map(elText).join('');
}
function sessionButtons(page: Page): Node3[] {
  const root = page.byId.get('sessions');
  if (!root) return [];
  return root.querySelectorAll('button').filter(b => b.classList.contains('sess-row-main'));
}
function triggerNewSession(page: Page): void {
  const input = page.byId.get('input')!;
  const prev = input.value;
  input.value = '/new';
  input.dispatch('input');
  pressEnter(input);
  if (input.value === '/new') input.value = prev;
}

function pressEnter(input: Node3, extra: { altKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {}): void {
  let prevented = false;
  input.dispatch("keydown", {
    key: "Enter",
    shiftKey: false,
    ...extra,
    preventDefault(): void {
      prevented = true;
    },
  });
  void prevented;
}

/** 收尾关掉页面留下的事件流：等价于关掉标签页，否则宿主侧的连接会把测试进程吊住。 */
function closeStreams(page: Page): void {
  for (const source of page.sources) source.close();
}

function submitAttempts(page: Page): number {
  return page.attempts.filter((a) => a.path === "/api/runs").length;
}

function cancelAttempts(page: Page): { path: string }[] {
  return page.attempts.filter((a) => /\/cancel$/.test(a.path));
}

function userBubbles(page: Page): number {
  return (page.byId.get("thread") ?? makeNode("div")).children.filter((n) => n.className.includes("user")).length;
}

test("提交在途：再次回车或点击不得产生第二个运行", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ui = await loadPage(h, page, new Map(), {
      async intercept(to, _body, next) {
        if (to === "/api/runs") await gate;
        return next();
      },
    });
    const input = ui.byId.get("input")!;
    const send = ui.byId.get("send")!;
    input.value = "第一句";
    send.dispatch("click");
    await ui.settle(60);
    assert.equal(submitAttempts(ui), 1, "前置条件：第一次提交应在途未返回");
    input.value = "第二句";
    send.dispatch("click");
    input.value = "第三句";
    pressEnter(input);
    await ui.settle(60);
    assert.ok(!ui.attempts.some(a => a.path.endsWith('/queue')));
    release();
    await ui.settle(600);
    assert.equal(submitAttempts(ui), 1, "在途与运行中都不得重复提交");
    assert.equal(userBubbles(ui), 1, "被拦下的输入不得进入会话");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

test("提交未返回时按停止：停止意图只对新任务执行一次", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ui = await loadPage(h, page, new Map(), {
      async intercept(to, _body, next) {
        if (to === "/api/runs") await gate;
        return next();
      },
    });
    ui.byId.get("input")!.value = "写一句话";
    ui.byId.get("send")!.dispatch("click");
    await ui.settle(60);
    ui.byId.get("stop")!.dispatch("click"); // 此刻 runId 还没回来
    release();
    await ui.settle(900);
    const cancels = cancelAttempts(ui);
    assert.equal(cancels.length, 1, "停止意图要在任务建立后恰好执行一次");
    const newId = postedRunId(ui);
    assert.ok(cancels[0]!.path.includes(newId), "停止必须针对新建的任务，不得错发别的编号");
    const snap = JSON.parse((await h.call(`/api/runs/${newId}`, { cookie: page.cookie })).body) as { status?: string };
    assert.equal(snap.status, "cancelled", "停止意图要真正落到新任务上");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

test("连按停止只发一次取消，且只针对当前任务", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(400);
    assert.equal((ui.byId.get("stop") ?? makeNode("button")).disabled, false, "前置条件：运行中停止按钮可用");
    ui.byId.get("stop")!.dispatch("click");
    ui.byId.get("stop")!.dispatch("click");
    ui.byId.get("stop")!.dispatch("click");
    await ui.settle(600);
    const cancels = cancelAttempts(ui);
    assert.equal(cancels.length, 1, "连按停止只发一次取消请求");
    assert.ok(cancels[0]!.path.includes(runId), "取消要针对当前任务");
    const snap = JSON.parse((await h.call(`/api/runs/${runId}`, { cookie: page.cookie })).body) as { status?: string };
    assert.equal(snap.status, "cancelled", "当前任务应被停止");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

test("取消响应 cancelled:false：不得当成停止成功，要写明未生效", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(400);
    assert.equal((ui.byId.get("stop") ?? makeNode("button")).disabled, false, "前置条件：运行中停止按钮可用");
    // 合成情形：连接被外力断开且页面没察觉（fake 标记为已关闭，不再重连），期间任务已在宿主侧结束。
    // 于是页面按停止时，宿主只能回 cancelled:false。
    for (const source of ui.sources) source.close();
    const outside = await h.call(`/api/runs/${runId}/cancel`, { method: "POST", cookie: page.cookie, header: page.token });
    assert.equal(outside.status, 200, "前置条件：外部取消已受理");
    await ui.settle(150);
    assert.doesNotMatch(ui.stateText(), /已取消/, "前置条件：页面没收到终态事件，仍以为在跑");
    ui.byId.get("stop")!.dispatch("click");
    await ui.settle(400);
    const cancelPost = [...ui.posts].reverse().find((item) => /\/cancel$/.test(item.path));
    assert.ok(cancelPost, "页面应发出停止请求");
    assert.match(cancelPost.response, /"cancelled":false/, "前置条件：宿主答复这次取消没生效");
    assert.doesNotMatch(ui.stateText(), /正在停止|已停止/, "不得把没生效的取消说成停止成功");
    assert.match(ui.stateText(), /停止未生效/);
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

test("停止刚发出时不得宣称已取消，终态要由事件流确认", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    await ui.settle(400);
    ui.byId.get("stop")!.dispatch("click");
    // 按下去的同一时刻：取消只是一个请求，页面不得已经写下「已取消 / 已停止」。
    assert.doesNotMatch(ui.stateText(), /已取消|已停止/, "取消刚发出就显示已取消，是把请求当成了结果");
    await ui.settle(1500);
    assert.match(ui.stateText(), /已取消/, "收到宿主的终态事件之后才显示已取消");
    assert.ok(ui.posts.some((item) => /\/cancel$/.test(item.path)), "停止要有明确的取消请求");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

for(const status of ['cancelled','failed','succeeded'])test(`重开终态：${status}`,async()=>{
  const h=await startHttpHost({modelId:status==='cancelled'?'mock/tool':status==='failed'?'mock/interrupt':'mock/stream'});
  try{
    const page=await h.loadPage(),session='web-history-state',prompt='检查代码是否已改完';
    const id=await h.runtime.startRun(prompt,session);
    if(status==='cancelled'){
      await waitForPending(h,page,id);
      assert.equal((await h.call(`/api/runs/${id}/cancel`,{method:'POST',cookie:page.cookie,header:page.token,body:'{}'})).status,200);
    }
    const deadline=Date.now()+6000;
    while(h.runtime.status(id)!==status&&Date.now()<deadline)await new Promise(r=>setTimeout(r,30));
    assert.equal(h.runtime.status(id),status);
    const route='/api/sessions/'+session;
    assert.equal((await h.call(route)).status,401);
    const messages=JSON.parse((await h.call(route,{cookie:page.cookie})).body).messages;
    assert.equal(messages[0].content[0].text,prompt);
    const ui=await loadPage(h,page,new Map([['vsh.session',session]]));
    await ui.settle(150);
    const nodes=ui.byId.get('thread')!.children;
    assert.equal(nodes.length,messages.length);
    const text=nodes.map(n=>n.textContent).join('\n');
    assert.ok(text.includes(prompt));
    if(status==='succeeded')assert.doesNotMatch(text,/本轮失败|本轮已取消/);
    else assert.match(text,status==='failed'?/本轮失败.*未纳入后续上下文/:/本轮已取消.*未纳入后续上下文/);
    assert.ok(messages.every((m:{runStatus:string})=>m.runStatus===status));
    assert.ok((await h.runtime.history(session)).every(m=>!('runStatus' in m)),'不得回写会话消息');
    if(status==='failed')assert.ok(text.includes('这句话会被切断。'));
    for(const n of nodes)assert.equal(n.textContent.split('未纳入后续上下文').length,status==='succeeded'?1:2);
    assert.equal(submitAttempts(ui),0);
  }finally{await h.stop();}
});

for(const manual of [false,true])test(`历史缺失回复：${manual?'切换':'恢复'}`,async()=>{
  const h=await startHttpHost();
  try{
    const id='web-empty-reply',msg=(runId:string,role:string,text:string,runStatus='succeeded')=>({runId,role,runStatus,content:[{type:'text',text}]});
    const messages=[msg('a','user','空白轮'),msg('b','user','  代码\n'),msg('a','assistant',' \n　'),msg('c','user','无回复轮'),
      msg('b','assistant','  结果\n'),msg('d','user','失败轮','failed'),msg('e','user','运行中','running'),msg('f','user','已取消','cancelled'),
      {role:'user',content:[{type:'text',text:'旧记录'}]},msg('','user','缺少编号'),msg('g','user','多段回复'),
      {runId:'g',runStatus:'succeeded',role:'assistant',content:[{type:'text',text:'  '},{type:'text',text:'<em>代码</em>'}]}];
    const ui=await loadPage(h,await h.loadPage(),new Map([['vsh.session',manual?'web-other':id]]),{
      async intercept(to,_,next){
        if(to==='/api/sessions')return {status:200,body:JSON.stringify({sessions:[id]})};
        if(to.startsWith('/api/sessions/'))return {status:200,body:JSON.stringify({messages:to.replace(/\/snapshot$/, '').endsWith(id)?messages:[]})};
        return next();
      },
    });
    await ui.settle(100);if(manual){sessionButtons(ui)[0]!.dispatch('click');await ui.settle(100);}
    const rows=ui.byId.get('thread')!.children.map(n=>n.textContent);
    const note='\n（本轮无有效回复，未纳入后续上下文）';
    assert.deepEqual(rows,['我：空白轮'+note,'我：  代码\n','助手： \n　','我：无回复轮'+note,'助手：  结果\n','我：失败轮\n（本轮失败，未纳入后续上下文）','我：运行中','我：已取消\n（本轮已取消，未纳入后续上下文）','我：旧记录','我：缺少编号','我：多段回复','助手：  <em>代码</em>']);
  }finally{await h.stop();}
});

for(const manual of [false,true])test(`历史代码空白：${manual?'手动切换':'启动恢复'}`,async()=>{
  const h=await startHttpHost();
  try{
    const id='web-code-one';
    const code='\tif ready:\n    return "<b>原文</b>"  \n\n';
    const messages=['user','assistant'].map(role=>({role,content:[{type:'text',text:code}],...(role==='assistant'?{stopReason:'length'}:{})}));
    const ui=await loadPage(h,await h.loadPage(),new Map([['vsh.session',manual?'web-code-two':id]]),{
      async intercept(to,_,next){
        if(to==='/api/sessions')return {status:200,body:JSON.stringify({sessions:[id]})};
        if(to.startsWith('/api/sessions/'))return {status:200,body:JSON.stringify({messages:to.replace(/\/snapshot$/, '').endsWith(id)?messages:[]})};
        return next();
      },
    });
    await ui.settle(100);
    if(manual){sessionButtons(ui)[0]!.dispatch('click');await ui.settle(100);}
    const nodes=ui.byId.get('thread')!.children;
    assert.deepEqual(nodes.map(n=>n.textContent),['我：'+code,'助手：'+code+'\n（回复被截断：模型输出达到长度上限）']);
    for(const n of nodes)assert.ok(n.classList.contains('history-message'),'历史代码未绑定保留空白的样式');
    const sheet=await h.call('/styles.css');assert.equal(sheet.status,200);
    const css=sheet.body.replace(/\/\*[\s\S]*?\*\//g,'');
    assert.match(css,/\.history-message\s*\{[^}]*white-space:\s*pre-wrap\b/);
    assert.match(css,/\.history-message\s*\{[^}]*overflow-wrap:\s*anywhere\b/);
  }finally{await h.stop();}
});

for(const action of ['idle','new','submit','switch-back','switch-fail','blank'])test(`迟到历史：${action}`,async()=>{
  const h=await startHttpHost();
  let release!:(r:HostReply)=>void;
  const pending=new Promise<HostReply>(resolve=>{release=resolve});
  const response=(text:string)=>({status:200,body:JSON.stringify({messages:[{role:'user',content:[{type:'text',text}]}]})});
  try{
    let reads=0;
    const id='web-test-old';
    const ui=await loadPage(h,await h.loadPage(),new Map([['vsh.session',id]]),{
      async intercept(to,_,next){
        if(to==='/api/sessions' && _ === undefined)return {status:200,body:JSON.stringify({sessions:[id]})};
        if(to==='/api/sessions/'+id || to==='/api/sessions/'+id+'/snapshot')return ++reads===1?pending:action==='switch-fail'?{status:503,body:'{}'}:response('较新快照');
        if(to==='/api/runs')return {status:503,body:'{}'};
        return next();
      },
    });
    await ui.settle(100);assert.equal(reads,1);
    const thread=ui.byId.get('thread')!;
    if(action==='new')triggerNewSession(ui);
    if(action==='submit'||action==='blank'){ui.byId.get('input')!.value=action==='blank'?'  ':'新任务';ui.byId.get('send')!.dispatch('click');}
    if(action.startsWith('switch-'))sessionButtons(ui)[0]!.dispatch('click');
    await ui.settle(100);
    if(action.startsWith('switch-'))assert.equal(reads,2);
    if(action==='new')assert.match(ui.statusText(),/新会话 web-.+ 已就绪/);
    if(action==='submit')assert.match(ui.statusText(),/发送失败/);
    if(action==='switch-fail')assert.match(ui.statusText(),/读取失败/);
    release(response('过期代码'));await ui.settle(100);
    assert.deepEqual(thread.children.map(n=>n.textContent),['idle','blank','switch-fail'].includes(action)?['我：过期代码']:action==='submit'?['新任务']:action==='new'?[]:['我：较新快照']);
  }finally{release(response('清理'));await h.stop();}
});

test('代码原文：页面和 HTTP 会话保留首行缩进与末尾空行，拒绝纯空白',async()=>{
  const h=await startHttpHost();
  try{
    const page=await h.loadPage();
    const post=(prompt:string)=>h.call('/api/runs',{method:'POST',cookie:page.cookie,header:page.token,body:JSON.stringify({prompt,session:'indent'})});
    const history=async(id:string)=>{
      const r=await h.call('/api/sessions/'+id,{cookie:page.cookie,header:page.token});
      assert.equal(r.status,200);return JSON.parse(r.body).messages[0].content[0].text;
    };
    const code='\tif ready:\n\t    return "中😀"  \n\n';
    const ui=await loadPage(h,page);
    const send=(value:string)=>{ui.byId.get('input')!.value=value;ui.byId.get('send')!.dispatch('click');};
    send(' \t\n');assert.equal(submitAttempts(ui),0);
    send(code);await ui.settle(450);
    assert.equal(submitAttempts(ui),1);
    const sent=JSON.parse(ui.posts.find(p=>p.path==='/api/runs')!.body);
    assert.equal((await post(' \t\n')).status,400);
    const raw=code.replaceAll('\n','\r\n');
    assert.equal((await post(raw)).status,202);
    assert.deepEqual([sent.prompt,await history(sent.session),await history('indent')],[code,code,raw]);
    ui.fireWindowEvent('pagehide');
  }finally{await h.stop();}
});

test('提交草稿：失败原样恢复，不覆盖在途编辑，不落盘或自动重发',async()=>{
  const h=await startHttpHost({modelId:'mock/tool'});
  try{
    const page=await h.loadPage();
    const store=new Map<string,string>();
    const draft='  def work():\n    return "DRAFT_ONLY"\n';
    let attempts=0,accepted='';
    const ui=await loadPage(h,page,store,{
      async intercept(to,_body,next){
        if(to!=='/api/runs')return next();
        attempts++;
        if(attempts===7)return {status:503,body:'{}'};
        if(attempts===8){const result=await next();accepted=JSON.parse(result.body).runId;throw new TypeError('reply lost');}
        if(attempts%2===1)throw new TypeError('failed to fetch');
        return {status:200,body:'{}'};
      },
    });
    const input=ui.byId.get('input')!;
    for(const [i,change] of [null,null,'后续代码','  ','','',null,null].entries()){
      input.value=draft;
      ui.byId.get('send')!.dispatch('click');
      if(change!==null){input.value=change;input.dispatch('input');}
      await ui.settle(100);
      assert.match(ui.statusText(),/发送失败/);
      assert.equal(input.value,change??draft,`第 ${i+1} 次草稿`);
      assert.equal(attempts,i+1);
      assert.match(ui.statusText(),/核实.*是否已运行/);
      assert.doesNotMatch(JSON.stringify([...store]),/DRAFT_ONLY|后续代码/);
    }
    assert.ok(accepted,'最后一次请求已由真实本地宿主接收，仅响应丢失');
    await ui.settle(250);
    assert.equal(submitAttempts(ui),8);
    assert.equal(ui.sources.length,0);
  }finally{await h.stop();}
});

test("提交遇到网络异常：不假成功、不僵死、不自动重发", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const ui = await loadPage(h, page, new Map(), {
      async intercept(to, _body, next) {
        if (to === "/api/runs") throw new TypeError("failed to fetch");
        return next();
      },
    });
    ui.byId.get("input")!.value = "写一句话";
    ui.byId.get("send")!.dispatch("click");
    await ui.settle(400);
    assert.match(ui.stateText(), /发送失败/, "要写明发送失败");
    assert.doesNotMatch(ui.stateText(), /已取消|已完成/, "失败不得假装进入某种终态");
    assert.equal((ui.byId.get("send") ?? makeNode("button")).disabled, false, "失败后要能重新提交，不能僵死");
    assert.equal((ui.byId.get("stop") ?? makeNode("button")).disabled, true, "没有运行就不该留停止按钮");
    assert.equal(submitAttempts(ui), 1, "异常不得自动重发");
    assert.equal(ui.posts.filter((p) => p.path === "/api/runs").length, 0, "没有成功的提交");
  } finally {
    await h.stop();
  }
});

test("存储写入失败：本次运行照常，但要写明恢复记录没存下", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const ui = await loadPage(h, page, new Map(), { storageFail: "set" });
    ui.byId.get("input")!.value = "写一句话";
    ui.byId.get("send")!.dispatch("click");
    await ui.settle(700);
    assert.equal(submitAttempts(ui), 1, "存储失败不得触发重复提交");
    assert.ok(ui.sources.length >= 1, "存储失败也要打开事件流，本次运行照常");
    assert.match(ui.stateText(), /恢复记录/, "要提示恢复记录没存下，不能静默丢弃");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});

test("中文输入法组合中的回车与 Shift+Enter 不得提交", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const ui = await loadPage(h, page);
    const input = ui.byId.get("input")!;
    input.value = "半截输入";
    pressEnter(input, { isComposing: true });
    pressEnter(input, { keyCode: 229 });
    pressEnter(input, { shiftKey: true });
    await ui.settle(300);
    assert.equal(submitAttempts(ui), 0, "选词、确认候选和换行都不该提交");
    pressEnter(input);
    await ui.settle(500);
    assert.equal(submitAttempts(ui), 1, "真正的回车仍要提交");
    closeStreams(ui);
  } finally {
    await h.stop();
  }
});


// ---------------------------------------------------------- M0-D task-9 审批回执：未受理不报批准，定案以宿主事件为准
test("HTTP 200 但 decided:false：不得报批准，要写明未受理并可重试", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    // 宿主契约（apps/host/src/http.ts:111）：决定接口恒 200，{decided:false} 表示这条
    // 决定未受理（请求不存在、已被决定或已过期）。拦下直接回、不打宿主：卡片留在可操作
    // 状态，也不会产生宿主决定事件，页面只能靠应答体判断受理与否。
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        if (to.includes("/api/authorizations/")) return { status: 200, body: JSON.stringify({ decided: false }) };
        return next();
      },
    });
    try {
      const card = ui.authCards(requestId)[0]!;
      card.querySelectorAll("button")[0]!.dispatch("click");
      await ui.settle(700);
      const verdict = card.querySelector(".verdict")?.textContent ?? "";
      assert.doesNotMatch(verdict, /已批准/, `未受理不得显示已批准，实际「${verdict}」`);
      assert.equal(card.classList.contains("settled"), false, "未受理不得把卡片本地定案");
      assert.match(ui.statusText(), /未受理|未确认|以事件流为准/, `要写明未受理，实际「${ui.statusText()}」`);
      assert.equal(
        [...card.querySelectorAll("button")].some((b) => b.disabled === false),
        true,
        "决定未被受理时请求还在等待，应允许重试",
      );
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("迟到的批准成功应答：不得改写宿主事件已定案的卡片", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        if (to.includes("/api/authorizations/")) return await gate;
        return next();
      },
    });
    const card = ui.authCards(requestId)[0]!;
    try {
      card.querySelectorAll("button")[0]!.dispatch("click");
      await ui.settle(120);
      assert.equal(ui.posts.length, 0, "前置条件：决定应答应被闸门扣住");
      // 宿主事件定案：事件流先推来「已拒绝」（例如决定已从别处入账），字段按真实契约
      // （packages/contracts/src/index.ts:108：runId/requestId/decision 都在内层事件里）。
      const live = ui.sources[ui.sources.length - 1]!;
      const seen = live.openedSince[live.openedSince.length - 1] ?? 0;
      live.deliver({ seq: seen + 50, runId, event: { type: "authorization_decided", runId, requestId, decision: "denied" } });
      await ui.settle(150);
      assert.match(card.querySelector(".verdict")?.textContent ?? "", /已拒绝/, "前置条件：宿主事件先把卡片定案为已拒绝");
      release({ status: 200, body: JSON.stringify({ decided: true }) });
      await ui.settle(400);
      assert.match(card.querySelector(".verdict")?.textContent ?? "", /已拒绝/, "迟到的成功应答不得把已定案卡片改写成已批准");
      for (const btn of card.querySelectorAll("button")) {
        assert.equal(btn.disabled, true, "已定案卡片的按钮必须保持禁用");
      }
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("迟到的失败应答：不得改写已定案卡片，也不得重新启用按钮", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        if (to.includes("/api/authorizations/")) return await gate;
        return next();
      },
    });
    const card = ui.authCards(requestId)[0]!;
    try {
      card.querySelectorAll("button")[0]!.dispatch("click");
      await ui.settle(120);
      const live = ui.sources[ui.sources.length - 1]!;
      const seen = live.openedSince[live.openedSince.length - 1] ?? 0;
      live.deliver({ seq: seen + 50, runId, event: { type: "authorization_decided", runId, requestId, decision: "denied" } });
      await ui.settle(150);
      assert.match(card.querySelector(".verdict")?.textContent ?? "", /已拒绝/, "前置条件：宿主事件先把卡片定案为已拒绝");
      const before = ui.statusText();
      release({ status: 500, body: JSON.stringify({ error: "VSH_E_INTERNAL" }) });
      await ui.settle(400);
      assert.match(card.querySelector(".verdict")?.textContent ?? "", /已拒绝/, "迟到的失败应答不得改写已定案卡片");
      for (const btn of card.querySelectorAll("button")) {
        assert.equal(btn.disabled, true, "迟到的失败应答不得重新启用已定案卡片的按钮");
      }
      assert.doesNotMatch(ui.statusText(), /决定提交失败/, `已定案后迟到的失败不得再写状态行，实际「${ui.statusText()}」（此前「${before}」）`);
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("decided:true 先到、宿主事件未到：卡片只表示等待确认，最终结果以事件为准", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    // 宿主受理了决定（decided:true），但 authorization_decided 事件还没推到页面。
    // 受理回执只说明「决定被收下」，最终结果以宿主事件为准，不得就地定案。
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        if (to.includes("/api/authorizations/")) return { status: 200, body: JSON.stringify({ decided: true }) };
        return next();
      },
    });
    try {
      const card = ui.authCards(requestId)[0]!;
      card.querySelectorAll("button")[0]!.dispatch("click");
      await ui.settle(400);
      assert.equal(card.classList.contains("settled"), false, "宿主事件未到时不得就地定案");
      assert.doesNotMatch(card.querySelector(".verdict")?.textContent ?? "", /已批准/, "受理回执不等于最终结果，不得写已批准");
      for (const b of card.querySelectorAll("button")) {
        assert.equal(b.disabled, true, "等待宿主确认期间不得允许重复提交");
      }
      assert.match(ui.statusText(), /等待宿主确认|等待确认|已提交/, `要提示等待确认，实际「${ui.statusText()}」`);
      // 相反决定（denied）的事件到达：以事件定案，卡片显示已拒绝。
      const live = ui.sources[ui.sources.length - 1]!;
      const seen = live.openedSince[live.openedSince.length - 1] ?? 0;
      live.deliver({ seq: seen + 50, runId, event: { type: "authorization_decided", runId, requestId, decision: "denied" } });
      await ui.settle(200);
      assert.match(card.querySelector(".verdict")?.textContent ?? "", /已拒绝/, "相反决定应以宿主事件定案");
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("应答缺 decided 字段：按未受理处理，不得报批准", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const requestId = await waitForPending(h, page, runId);
    // 200 但应答体缺 decided 字段：宿主没有确认受理，绝不能当成批准。
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        if (to.includes("/api/authorizations/")) return { status: 200, body: "{}" };
        return next();
      },
    });
    try {
      const card = ui.authCards(requestId)[0]!;
      card.querySelectorAll("button")[0]!.dispatch("click");
      await ui.settle(400);
      assert.doesNotMatch(card.querySelector(".verdict")?.textContent ?? "", /已批准/, "缺受理字段不得显示已批准");
      assert.equal(card.classList.contains("settled"), false, "缺受理字段不得定案");
      assert.match(ui.statusText(), /未受理|等待宿主确认/, `按未受理提示，实际「${ui.statusText()}」`);
      assert.equal(
        [...card.querySelectorAll("button")].some((b) => b.disabled === false),
        true,
        "按未受理处理，应允许重试",
      );
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test('文件卡片：变更立即显示，回复只识别本地文件，不加载远程资源', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const page = await h.loadPage(), runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    try {
      const live = ui.sources.at(-1)!, thread = ui.byId.get('thread')!;
      let seq = 500;
      const send = (type:string, extra={})=>live.deliver({seq:++seq,at:new Date().toISOString(),event:{type,runId,messageId:'card',...extra}});
      send('file_change',{callId:'f',kind:'created',target:'C:\\out\\报告.md',bytes:10});
      assert.equal(thread.querySelector('.msg-att-file-name')!.textContent,'报告.md');
      send('text_delta',{delta:'[查看](<out/文件 1.txt>) [外部](https://example.com/) [越界](../etc) [代码](javascript:alert)'});
      send('message_end',{stopReason:'stop'});
      assert.deepEqual(thread.querySelectorAll('.msg-att-file-name').map(n=>n.textContent),['报告.md','文件 1.txt']);
    } finally { closeStreams(ui); }
  } finally { await h.stop(); }
});

test("执行体验：消息与调用同名不串块，只读不等待批准，截断提示可恢复", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    try {
      const live = ui.sources.at(-1)!;
      const at = new Date().toISOString();
      live.deliver({seq:501, at, event:{type:"text_delta", runId, messageId:"shared", delta:"部分回答"}});
      live.deliver({seq:502, at, event:{type:"tool_requested", runId, callId:"shared", tool:"file.read", argsSummary:"build.ts"}});
      const result = () => ui.byId.get("thread")!.querySelectorAll(".result").at(-1)?.textContent ?? "";
      assert.match(result(), /准备中|执行中/);
      live.deliver({seq:503, at, event:{type:"tool_finished", runId, callId:"shared", ok:true, summary:"读取成功"}});
      live.deliver({seq:504, at, event:{type:"run_finished", runId, status:"failed", reason:"VSH_E_ENGINE_OUTPUT_LIMIT"}});
      assert.match(ui.threadText(), /部分回答/);
      assert.match(result(), /读取成功/);
      assert.match(ui.statusText(), /失败.*截断.*重试/);
    } finally { closeStreams(ui); }
  } finally { await h.stop(); }
});

test("异任务帧不推进游标：高序号外来帧被过滤后，低序号本任务帧仍可见", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const store = storedRun(runId);
    const ui = await loadPage(h, page, store);
    try {
      const live = ui.sources[ui.sources.length - 1]!;
      // 实测缺陷：别的任务的 seq 999 帧会把续传位置推到 999，之后本任务的低序号帧全被当成重复吞掉。
      live.deliver({ seq: 999, at: "2026-12-30T00:00:00.000Z", event: { type: "text_delta", runId: "run-foreign", messageId: "m-foreign", delta: "STALE-FRAME" } });
      live.deliver({ seq: 500, at: "2026-12-30T00:00:01.000Z", event: { type: "text_delta", runId, messageId: "m-own", delta: "LOW-SEQ-VISIBLE" } });
      await ui.settle(100);
      assert.match(ui.threadText(), /LOW-SEQ-VISIBLE/, "异任务帧不得吞掉后续低序号事件");
      assert.doesNotMatch(ui.threadText(), /STALE-FRAME/, "异任务帧不得渲染");
      const stored = JSON.parse(store.get("vsh.run") ?? "null") as { lastSeq?: number };
      assert.equal(stored?.lastSeq, 500, "异任务帧不得推进本地游标");
    } finally {
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test('实时空正文：正常结束才提示，思考与工具消息不混作最终正文',async()=>{
  const h=await startHttpHost({modelId:'mock/tool'});
  try{
    const page=await h.loadPage(),runId=await startAwaitingRun(h,page),ui=await loadPage(h,page,storedRun(runId));
    try{
      const live=ui.sources.at(-1)!;let seq=500;
      const send=(messageId:string,type:string,extra={})=>live.deliver({seq:seq++,at:'2026-12-30T00:00:00.000Z',event:{type,runId,messageId,...extra}});
      for(const [id,reason,delta] of [['tool','toolUse',' '],['err','error',''],['length','length',''],['ok','stop','  实际结果\n'],['empty','stop',' \t　']]){
        send(id!,'message_start');send(id!,'thinking_delta',{delta:'思考内容'});send(id!,'text_delta',{delta});
        send(id!,'message_end',{stopReason:reason});
        assert.equal(ui.byId.get('thread')!.querySelectorAll('.empty-reply').length,id==='empty'?1:0);
      }
      const thread=ui.byId.get('thread')!,count=thread.children.length,status=ui.statusText();
      send('empty','message_end',{stopReason:'stop'});send('missing','message_end',{stopReason:'stop'});
      assert.equal(thread.children.length,count);assert.equal(ui.statusText(),status);
      assert.equal(thread.querySelectorAll('.empty-reply').length,1);assert.match(ui.threadText(),/实际结果/);assert.doesNotMatch(ui.threadText(),/未收到回复正文/);
      const empty=thread.children.at(-2)!;assert.equal(empty.querySelector('.body')!.textContent,' \t　');
      assert.equal(empty.querySelector('.thinking')!.textContent,'思考内容');
      assert.equal(empty.querySelector('.reasoning')!.tag,'details');
      send('md','message_start');
      send('md','text_delta',{delta:"**净额**\n|项|金额|\n|---|---|\n|A|68|\n```html\n<img src=x>\n```"});
      send('md','message_end',{stopReason:'stop'});
      const md=thread.children.at(-1)!;
      assert.equal(md.querySelector('strong')!.textContent,'净额');
      assert.equal(md.querySelectorAll('td').length,2);
      assert.equal(md.querySelector('.reply-code')!.textContent,'<img src=x>');
      assert.equal(md.querySelectorAll('img').length,0);
      assert.match(thread.querySelector('.empty-reply')!.textContent,/未收到回复正文.*核实工具结果/);
    }finally{for(const s of ui.sources)s.close();}
  }finally{await h.stop();}
});

test("断流预约后终态到达：清掉重连预约、不残留断流提示，紧接提交 B 也不受影响", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    try {
      const live = ui.sources[ui.sources.length - 1]!;
      // 先断流：页面标出断流痕迹并预约 300ms 后重连（夹具同时自发重连原流）。
      live.dropConnection();
      await ui.settle(60);
      // 终态紧接到达（succeeded 是契约里的 RunStatus）：finishRun 必须清掉重连
      // 预约和断流痕迹，不能让它 300ms 后重开、更不能让提示残留在连接行上。
      live.deliver({ seq: 500, at: "2026-12-30T00:00:02.000Z", event: { type: "run_finished", runId, status: "succeeded" } });
      await ui.settle(100);
      assert.match(ui.statusText(), /完成/, "前置条件：终态已定案");
      assert.doesNotMatch(ui.stateText(), /中断|重连/, "终态不得残留断流/重连提示");
      // 紧接提交 B：过了原预约的 300ms 窗口，只允许 B 自己开一条流。
      ui.byId.get("input")!.value = "第二个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(500);
      assert.equal(ui.sources.length, 2, "终态清掉预约后，只有 B 自己开一条流");
      // 旧流的迟到错误：不得触发重连，也不得改写状态行。
      const statusBefore = ui.statusText();
      live.onerror?.();
      await ui.settle(400);
      assert.equal(ui.sources.length, 2, "旧流迟到错误不得重开事件流");
      assert.equal(ui.statusText(), statusBefore, "旧流错误不得改写状态行");
    } finally {
      // 断言失败也会留下页面侧的 pending 重连定时器：先 pagehide 让它不再开新流，再关流。
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("永久关闭：重连到上限后停止，并提示刷新恢复", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    try {
      // 反复真实断流，运行一直活着、没有终态：页面必须按上限停止重连并提示刷新，
      // 不能无限重开。每轮等过 300ms 重连窗口再断下一刀。
      for (let i = 0; i < 12; i += 1) {
        const live = ui.sources[ui.sources.length - 1]!;
        live.dropConnection();
        await ui.settle(350);
      }
      const grown = ui.sources.length;
      await ui.settle(1200);
      assert.equal(ui.sources.length, grown, "重连到上限后必须停止，不得无限重开");
      assert.match(ui.stateText(), /刷新/, "永久关闭要提示刷新恢复");
      // 到限不仅要停手，还要主动关掉最后一条流并释放引用：原生 EventSource
      // 只置标志不 close 的话浏览器侧仍可能自动重连，绕开页面自己的上限。
      assert.equal(ui.sources[ui.sources.length - 1]!.closed, true, "达到上限要主动关闭并释放事件流");
    } finally {
      // 断言失败也会留下页面侧的重连链：先 pagehide 掐断，再关流。
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("同 run 旧流的迟到回调：高 seq 不改游标，迟到错误不重连", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const store = storedRun(runId);
    const ui = await loadPage(h, page, store);
    try {
      const old = ui.sources[ui.sources.length - 1]!;
      // 断流让页面按已确认游标重开一条「同 run 的新流」：旧流对象还活着
      // （夹具会自发重连），它捕获的回调随时可能迟到触发。
      old.dropConnection();
      await ui.settle(500);
      const cur = ui.sources[ui.sources.length - 1]!;
      assert.notEqual(cur, old, "前置条件：页面已经换了新流");
      // 旧流的回调投一帧高 seq：归属是同一个 run，runId 过滤拦不住，
      // 只有「这条流还是不是当前流」的身份检查拦得住。
      old.deliver({ seq: 900, at: "2026-12-30T00:00:03.000Z", event: { type: "text_delta", runId, messageId: "m-stale", delta: "STALE-SAME-RUN" } });
      await ui.settle(100);
      const stored = JSON.parse(store.get("vsh.run") ?? "null") as { lastSeq?: number };
      assert.notEqual(stored?.lastSeq, 900, "旧流的回调不得推进游标");
      assert.doesNotMatch(ui.threadText(), /STALE-SAME-RUN/, "旧流的回调不得写视图");
      // 当前流不受影响：正常帧仍要可见、游标仍要前进，断流痕迹转为「已重连」。
      cur.deliver({ seq: 800, at: "2026-12-30T00:00:04.000Z", event: { type: "text_delta", runId, messageId: "m-cur", delta: "CUR-OK" } });
      await ui.settle(100);
      assert.match(ui.threadText(), /CUR-OK/, "当前流的帧仍要可见");
      const connBefore = ui.stateText();
      assert.doesNotMatch(connBefore, /中断/, "重连后的正常帧应清掉断流提示");
      // 旧流的迟到错误：被身份检查忽略，流数量与连接行都不得变。
      old.onerror?.();
      await ui.settle(400);
      assert.equal(ui.sources.length, 2, "旧流的迟到错误不得重开事件流");
      assert.equal(ui.stateText(), connBefore, "旧流的迟到错误不得改写连接行");
    } finally {
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("readyState 已关闭：立即永久停止、主动关流并提示刷新，不再重连", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runId = await startAwaitingRun(h, page);
    const ui = await loadPage(h, page, storedRun(runId));
    try {
      const live = ui.sources[ui.sources.length - 1]!;
      // 原生 EventSource 进入 readyState=2（CLOSED）就是永久关闭：
      // 再预约重连没有意义，必须立即停、主动关流、提示刷新。
      live.readyState = 2;
      live.onerror?.();
      await ui.settle(600);
      assert.equal(ui.sources.length, 1, "永久关闭不得再开新流");
      assert.equal(live.closed, true, "永久关闭要主动关掉这条流");
      assert.match(ui.stateText(), /刷新/, "永久关闭要提示刷新恢复");
    } finally {
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

// ---------------------------------------------------------- D4-R1 停止绑定本次提交

test("终态后提交在途按停止：不得命中旧任务，意图只对新任务兑现一次", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    let heldReply: HostReply | null = null;
    let firstSubmit = true;
    const cancelHits: string[] = [];
    const ui = await loadPage(h, page, storedRun(runA), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelHits.push(to);
          return next();
        }
        if (to.endsWith("/api/runs") && firstSubmit) {
          firstSubmit = false;
          heldReply = await next();
          return gate;
        }
        return next();
      },
    });
    try {
      // runA 终态：finishRun 之后页面不应再留着「当前任务」的编号。
      const live = ui.sources[ui.sources.length - 1]!;
      live.deliver({ seq: 900, at: "2026-12-30T00:00:02.000Z", event: { type: "run_finished", runId: runA, status: "succeeded" } });
      await ui.settle(150);
      assert.match(ui.statusText(), /完成/, "前置条件：runA 已终态");
      // 第二次提交被闸门扣住：宿主已受理（真实 runId 已返回），页面还没拿到应答。
      ui.byId.get("input")!.value = "第二个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(200);
      assert.ok(heldReply, "前置条件：第二次提交应答已被闸门扣住");
      const held = heldReply as HostReply;
      // 提交在途按停止：runId 已被终态清掉，不得把取消发给旧任务 A。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelHits.length, 0, "提交在途按停止不得命中旧任务");
      // 放行提交应答：停止意图只对新任务兑现一次。
      release(held);
      await ui.settle(800);
      const runB = (JSON.parse(held.body) as { runId?: string }).runId;
      assert.ok(runB && runB !== runA, "前置条件：新任务编号已返回且不同于旧任务");
      assert.equal(cancelHits.length, 1, "停止意图应只对新任务兑现一次");
      assert.ok(cancelHits[0]!.includes(`/api/runs/${runB}/cancel`), `取消必须指向新任务，实际 ${cancelHits[0]}`);
      assert.match(ui.statusText(), /已取消/, "新任务应被停止并由事件流确认终态");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("提交失败（网络错误）不留停止意图：下次提交不得被自动取消", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    let firstSubmit = true;
    const cancelHits: string[] = [];
    const ui = await loadPage(h, page, new Map(), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelHits.push(to);
          return next();
        }
        if (to.endsWith("/api/runs") && firstSubmit) {
          firstSubmit = false;
          return gate;
        }
        return next();
      },
    });
    try {
      ui.byId.get("input")!.value = "第一个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(100);
      // 提交在途按停止：记下意图，等 runId 到手再兑现。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(50);
      // 提交按失败收尾：意图没有任务可兑现，必须随失败一起丢弃。
      release({ status: 500, body: "boom" });
      await ui.settle(150);
      assert.match(ui.statusText(), /发送失败/, "前置条件：提交按失败收尾");
      // 下一次提交成功：不得被上一次的遗留意图自动取消。
      ui.byId.get("input")!.value = "再试一次";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(800);
      assert.equal(cancelHits.length, 0, "上次的停止意图不得自动取消新任务");
      assert.doesNotMatch(ui.statusText(), /正在停止|已取消/, "新任务不应被自动停止");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("提交应答缺 runId 不留停止意图：下次提交不得被自动取消", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    let firstSubmit = true;
    const cancelHits: string[] = [];
    const ui = await loadPage(h, page, new Map(), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelHits.push(to);
          return next();
        }
        if (to.endsWith("/api/runs") && firstSubmit) {
          firstSubmit = false;
          return gate;
        }
        return next();
      },
    });
    try {
      ui.byId.get("input")!.value = "第一个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(100);
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(50);
      // 应答缺 runId：同样按失败收尾，意图必须丢弃。
      release({ status: 200, body: "{}" });
      await ui.settle(150);
      assert.match(ui.statusText(), /发送失败/, "前置条件：提交按失败收尾");
      ui.byId.get("input")!.value = "再试一次";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(800);
      assert.equal(cancelHits.length, 0, "上次的停止意图不得自动取消新任务");
      assert.doesNotMatch(ui.statusText(), /正在停止|已取消/, "新任务不应被自动停止");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("旧任务迟到的取消失败应答不得改写新任务状态；新任务自己的取消应答要生效", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    // 每个取消阶段换一张新闸门：release 始终指向当前在途阶段的解析器。
    let release!: (reply: HostReply) => void;
    const ui = await loadPage(h, page, storedRun(runA), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelPhase += 1;
          return new Promise<HostReply>((resolve) => {
            release = resolve;
          });
        }
        return next();
      },
    });
    let cancelPhase = 0;
    try {
      // A 的取消请求被闸门扣住（在途）。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelPhase, 1, "前置条件：A 的取消请求在途");
      // 终态先到：finishRun 定案并清 runId；随后提交 B。
      const live = ui.sources[ui.sources.length - 1]!;
      live.deliver({ seq: 900, at: "2026-12-30T00:00:02.000Z", event: { type: "run_finished", runId: runA, status: "succeeded" } });
      await ui.settle(150);
      assert.match(ui.statusText(), /完成/, "前置条件：runA 已终态");
      ui.byId.get("input")!.value = "第二个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(800);
      const statusBefore = ui.statusText();
      assert.doesNotMatch(statusBefore, /停止失败|正在停止/, "前置条件：B 的状态未被污染");
      // A 迟到的取消失败应答：属于旧任务，不得碰状态行。
      release({ status: 500, body: "gateway error" });
      await ui.settle(200);
      assert.equal(ui.statusText(), statusBefore, "旧任务迟到的取消失败应答不得改写新任务状态");
      // B 自己的停止：取消请求同样被扣住；放行后页面要如实报「正在停止」。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelPhase, 2, "前置条件：B 的取消请求在途");
      release({ status: 200, body: JSON.stringify({ cancelled: true }) });
      await ui.settle(200);
      assert.match(ui.statusText(), /正在停止/, "新任务自己的取消成功应答要生效");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("旧任务迟到的取消成功应答不得把新任务状态改写成正在停止", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    let release!: (reply: HostReply) => void;
    const ui = await loadPage(h, page, storedRun(runA), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          return new Promise<HostReply>((resolve) => {
            release = resolve;
          });
        }
        return next();
      },
    });
    try {
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      const live = ui.sources[ui.sources.length - 1]!;
      live.deliver({ seq: 900, at: "2026-12-30T00:00:02.000Z", event: { type: "run_finished", runId: runA, status: "succeeded" } });
      await ui.settle(150);
      assert.match(ui.statusText(), /完成/, "前置条件：runA 已终态");
      ui.byId.get("input")!.value = "第二个任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(800);
      const statusBefore = ui.statusText();
      assert.doesNotMatch(statusBefore, /停止失败|正在停止/, "前置条件：B 的状态未被污染");
      // A 迟到的取消成功应答：属于旧任务，不得把 B 的状态改写成「正在停止」。
      release({ status: 200, body: JSON.stringify({ cancelled: true }) });
      await ui.settle(200);
      assert.equal(ui.statusText(), statusBefore, "旧任务迟到的取消成功应答不得改写新任务状态");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

// ---------------------------------------------------------- D4-R1 恢复身份与活动身份分离

test("真终态原样刷新：页面自己写下的存储要能恢复终态与取消原因", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    // 不手造 storedRun：让页面自己跑、自己写存储，再拿它实际写下的内容原样重开。
    const store = new Map<string, string>();
    const ui1 = await loadPage(h, page, store);
    try {
      ui1.byId.get("input")!.value = "任务";
      ui1.byId.get("send")!.dispatch("click");
      await ui1.settle(900);
      // 真实停止：页面发取消，宿主收尾，run_finished 经事件流回到页面。
      ui1.byId.get("stop")!.dispatch("click");
      await ui1.settle(1200);
      assert.match(ui1.statusText(), /已取消/, "前置条件：页面已确认终态");
      // 页面自己写下的存储：终态后仍须指向这个任务，刷新才恢复得出来。
      const stored = JSON.parse(store.get("vsh.run") ?? "null") as { runId?: string } | null;
      assert.ok(stored?.runId, `终态后存储不得丢任务编号，实际 ${JSON.stringify(stored)}`);
      // 原样刷新：用页面实际写下的存储重开页面。
      const ui2 = await loadPage(h, page, store);
      try {
        await ui2.settle(800);
        assert.match(ui2.statusText(), /已取消（.+）/, `刷新后要从实际存储恢复终态与取消原因，实际「${ui2.statusText()}」`);
      } finally {
        ui2.fireWindowEvent("pagehide");
        for (const s of ui2.sources) s.close();
      }
    } finally {
      ui1.fireWindowEvent("pagehide");
      for (const s of ui1.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("恢复失败后提交在途按停止：不得把取消发给恢复失败的任务", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    let release!: (reply: HostReply) => void;
    const gate = new Promise<HostReply>((resolve) => {
      release = resolve;
    });
    let heldReply: HostReply | null = null;
    let submitGated = false;
    const cancelHits: string[] = [];
    const ui = await loadPage(h, page, storedRun(runA), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelHits.push(to);
          return next();
        }
        // 快照拉取失败：恢复按失败收尾，页面不应再把这个任务当作活动身份。
        if (to.endsWith(`/api/runs/${runA}`)) return { status: 500, body: "gateway error" };
        if (to.endsWith("/api/runs") && !submitGated) {
          submitGated = true;
          heldReply = await next();
          return gate;
        }
        return next();
      },
    });
    try {
      await ui.settle(400);
      assert.match(ui.statusText(), /恢复失败/, "前置条件：恢复按失败收尾");
      // 恢复失败后、提交前：活动身份必须已清，直接按停止也不得命中旧任务。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelHits.length, 0, "恢复失败的活动身份必须已清，停止不得命中旧任务");
      ui.byId.get("input")!.value = "新任务";
      ui.byId.get("send")!.dispatch("click");
      await ui.settle(150);
      // 提交在途按停止：不得把取消发给恢复失败的旧任务。
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelHits.length, 0, "恢复失败的任务不得再收到取消");
      assert.ok(heldReply, "前置条件：提交应答已被闸门扣住");
      const held = heldReply as HostReply;
      release(held);
      await ui.settle(800);
      const runB = (JSON.parse(held.body) as { runId?: string }).runId;
      assert.ok(runB && runB !== runA, "前置条件：新任务编号已返回");
      assert.equal(cancelHits.length, 1, "停止意图应只对新任务兑现一次");
      assert.ok(cancelHits[0]!.includes(`/api/runs/${runB}/cancel`), `取消必须指向新任务，实际 ${cancelHits[0]}`);
      assert.ok(!cancelHits.some((hit) => hit.includes(runA)), "取消不得指向恢复失败的旧任务");
    } finally {
      release({ status: 500, body: "test-cleanup" });
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});

test("恢复空快照后按停止：不得给存储里的旧任务发取消", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const runA = await startAwaitingRun(h, page);
    const cancelHits: string[] = [];
    const ui = await loadPage(h, page, storedRun(runA), {
      async intercept(to, _body, next) {
        if (to.includes("/cancel")) {
          cancelHits.push(to);
          return next();
        }
        // 空快照：恢复无事可做，活动身份必须清掉。
        if (to.endsWith(`/api/runs/${runA}`)) return { status: 200, body: JSON.stringify({ events: [] }) };
        return next();
      },
    });
    try {
      await ui.settle(400);
      ui.byId.get("stop")!.dispatch("click");
      await ui.settle(100);
      assert.equal(cancelHits.length, 0, "空快照恢复后活动身份必须已清，停止不得命中旧任务");
    } finally {
      ui.fireWindowEvent("pagehide");
      for (const s of ui.sources) s.close();
    }
  } finally {
    await h.stop();
  }
});


test("手动打开待审会话：一次快照恢复审批并从末位续传，不重复提交", async () => {
  const h = await startHttpHost({ modelId: "mock/tool" });
  try {
    const page = await h.loadPage();
    const session = "web-snapshot-test";
    const id = await h.runtime.startRun("请写入测试文件", session);
    const request = await waitForPending(h, page, id);
    const reads: string[] = [];
    let cursor = 0;
    const route = `/api/sessions/${session}/snapshot`;
    const ui = await loadPage(h, page, new Map([["vsh.session", "web-other-existing"]]), {
      async intercept(to, _, next) {
        reads.push(to);
        const reply = await next();
        if (to === route) cursor = JSON.parse(reply.body).runs[0].lastSeq;
        return reply;
      },
    });
    // 已有其他会话选择时，不应自动切走。
    sessionButtons(ui)[0]!.dispatch("click");
    await ui.settle();
    assert.ok(cursor > 0);
    assert.equal(reads.filter(path => path === route).length, 1);
    assert.ok(!reads.includes(`/api/authorizations/${request}/preview`));
    assert.equal(ui.authCards(request).length, 1);
    assert.equal(ui.byId.get("pendingBadge")!.textContent, "1");
    assert.equal(ui.byId.get("authHeading")!.textContent, "待授权 · 1");
    assert.equal(ui.sources[0]?.openedSince[0], cursor);
    assert.equal(submitAttempts(ui), 0);
    ui.byId.get("stop")!.dispatch("click");
    await ui.settle();
    assert.equal(h.runtime.status(id), "cancelled");
    assert.equal(ui.authCards(request).filter(card => !card.classList.contains("settled")).length, 0);
    assert.equal(ui.byId.get("pendingBadge")!.textContent, "");
    assert.equal(ui.byId.get("authHeading")!.textContent, "审批记录");
  } finally { await h.stop(); }
});


test('草稿附件点击预览本地文本，HTML 不执行，预览不移除附件', async () => {
  const h = await startHttpHost();
  try {
    const ui = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, _, next) {
        if (to.startsWith('/api/attachments?')) return {status:201,body:JSON.stringify({id:'example',name:'example.html',mimeType:'application/octet-stream'})};
        return next();
      },
    });
    const input=ui.byId.get('attachInput')!, text='<img src=x>你好';
    Object.assign(input,{files:[new File([text],'example.html')]});
    input.dispatch('change'); await ui.settle(50);
    const strip=ui.byId.get('attachments')!;
    strip.querySelector('.att-open')!.dispatch('click'); await ui.settle(50);
    const body=ui.byId.get('testBody')!.querySelector('.file-preview-body')!;
    assert.equal(body.children[0]?.textContent,text);
    assert.equal(strip.children.length,1);
  } finally { await h.stop(); }
});

test('聊天大附件：选择后单独上传，发送只带编号，失败恢复附件', async () => {
  const h = await startHttpHost();
  try {
    const ui = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, _, next) {
        if (to.startsWith('/api/attachments?')) return {status:201,body:JSON.stringify({kind:'upload',id:'sample',name:'销售.xlsx',mimeType:'application/octet-stream',bytes:25000000})};
        if (to==='/api/runs') return {status:400,body:'{}'};
        return next();
      },
    });
    const picker=ui.byId.get('attachInput')!;
    Object.assign(picker,{files:[{name:'销售.xlsx',size:25000000}]});
    picker.dispatch('change'); await ui.settle(50);
    assert.equal(ui.byId.get('attachments')!.children.length,1);
    assert.ok(ui.byId.get('attachments')!.querySelector('.att-open'));
    ui.byId.get('send')!.dispatch('click'); await ui.settle(50);
    assert.deepEqual(JSON.parse(ui.posts.find(p=>p.path==='/api/runs')!.body).attachments,[{kind:'upload',id:'sample'}]);
    assert.equal(ui.byId.get('attachments')!.children.length,1);
  } finally { await h.stop(); }
});

test("三栏控制：过滤会话、面板开合、主题持久化和授权资源重载", async () => {
  const h = await startHttpHost();
  try {
    const storage = new Map<string, string>();
    const ui = await loadPage(h, await h.loadPage(), storage, {
      async intercept(to, _, next) {
        if (to === "/api/sessions") return { status: 200, body: JSON.stringify({ sessions: ["web-first-one", "web-next-two"] }) };
        return next();
      },
    });
    const node = (id: string) => ui.byId.get(id)!;
    node("sidebarSearchBtn").dispatch("click");
    assert.equal(node("sidebarSearchRow").hidden, false);
    node("sessionSearch").value = "NEXT";
    node("sessionSearch").dispatch("input");
    const matched = sessionButtons(ui);
    assert.equal(matched.length, 1);
    assert.match(elText(matched[0]!), /next/);
    for (const [panel, button] of [["sidebar", "sidebarToggle"], ["rightPanel", "rightToggle"]] as const) {
      node(button).dispatch("click");
      assert.ok(node(panel).classList.contains("collapsed"));
      node(button).dispatch("click");
      assert.ok(!node(panel).classList.contains("collapsed"));
    }
    node("themeToggle").dispatch("click");
    assert.match(storage.get("vsh.theme") ?? "", /^(light|dark)$/);
    node("reloadResources").dispatch("click");
    await ui.settle();
    assert.deepEqual(ui.posts.map(post => [post.path, post.status]), [["/api/resources/reload", 200]]);
  } finally { await h.stop(); }
});

test("无缓存浏览器自动恢复唯一待审，既不重发也不替用户决定", async () => {
  const h = await startHttpHost({modelId:"mock/tool"});
  try {
    const page = await h.loadPage();
    const id = await h.runtime.startRun("请写入测试文件", "web-cold-test");
    const request = await waitForPending(h, page, id);
    const ui = await loadPage(h, page, new Map());
    try {
      await ui.settle();
      assert.equal(ui.authCards(request).length, 1);
      assert.equal(submitAttempts(ui), 0);
      assert.equal(h.runtime.status(id), "awaiting_authorization");
    } finally { closeStreams(ui); }
  } finally { await h.stop(); }
});


test("1E：工作区树形新建、目录不可用禁用新建、重命名与移除归入未分组", async () => {
  const h = await startHttpHost();
  try {
    const missing = { id: "lost", title: "失效项目", path: "/lost", status: "missing-dir", sessionIds: [] as string[] };
    const w = { id: "w", title: "项目一", path: "/project", status: "ok", sessionIds: [] as string[] };
    let created = false;
    const page = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, body, next) {
        const reply = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
        if (to === "/api/bootstrap") return reply({ ...JSON.parse((await next()).body), defaultCwd: "/default", workspaces: [missing] });
        if (to === "/api/sessions") {
          if (body) {
            created = true;
            w.sessionIds.unshift("web-test-w");
            return reply({ session: { id: "web-test-w", cwd: w.path, createdAt: new Date().toISOString() } });
          }
          return reply({
            sessions: created ? ["web-test-w"] : [],
            metadata: created ? [{ id: "web-test-w", cwd: w.path, workspaceId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }] : [],
            workspaces: [missing],
          });
        }
        if (to === "/api/workspaces/pick-dir") return reply({ status: "unavailable", reason: "测试环境无选择器" });
        if (to === "/api/workspaces") {
          const request = JSON.parse(body!);
          if (request.action === "rename") w.title = request.title;
          return reply({ workspaceId: w.id, workspaces: request.action === "delete" ? [missing] : [w, missing] });
        }
        return next();
      },
    });
    const node = (id: string) => page.byId.get(id)!;
    const wsGroup = (id: string) => node("sessions").querySelectorAll(".ws-group").find(el => el.dataset.workspaceId === id);
    const lostNew = wsGroup("lost")!.querySelectorAll("button").find(b => b.classList.contains("ws-row-btn"))!;
    assert.equal(lostNew.disabled, true);
    // pick-dir 不可用时降级打开自定义模态框手动添加。
    node("workspaceAddBtn").dispatch("click");
    await page.settle(30);
    assert.equal(node("wsModal").open, true);
    const inputs = node("wsModalFields").querySelectorAll("input");
    inputs[0]!.value = w.path;
    inputs[1]!.value = "项目一";
    node("wsModalForm").dispatch("submit");
    await page.settle(30);
    assert.match(node("currentCwd").textContent, /default/);
    // 通过工作区行「⋯」重命名。
    const moreBtn = () => wsGroup("w")!.querySelectorAll("button").find(b => b.getAttribute("aria-label") === `${w.title} 更多操作`)!;
    moreBtn().dispatch("click");
    const renameItem = node("sessionsView").querySelectorAll("button").find(b => b.classList.contains("ctx-menu-item") && b.textContent === "重命名")!;
    renameItem.dispatch("click");
    assert.equal(node("wsModal").open, true);
    node("wsModalFields").querySelectorAll("input")[0]!.value = "新版项目";
    node("wsModalForm").dispatch("submit");
    await page.settle(30);
    assert.match(elText(wsGroup("w")!), /新版项目/);
    // 在该工作区行就地点击「+」新建会话。
    const addSessBtn = wsGroup("w")!.querySelectorAll("button").find(b => b.classList.contains("ws-row-btn"))!;
    addSessBtn.dispatch("click");
    await page.settle(30);
    assert.match(node("currentCwd").textContent, /project/);
    // 移除工作区后，原会话归入「未分组」，当前 cwd 不变。
    moreBtn().dispatch("click");
    const removeItem = node("sessionsView").querySelectorAll("button").find(b => b.classList.contains("ctx-menu-item") && b.textContent === "移除工作区")!;
    removeItem.dispatch("click");
    assert.equal(node("wsModal").open, true);
    node("wsModalForm").dispatch("submit");
    await page.settle(40);
    assert.ok(wsGroup("__ungrouped__"));
    assert.match(elText(wsGroup("__ungrouped__")!), /未分组/);
    assert.match(node("currentCwd").textContent, /project/);
    assert.deepEqual(page.posts.filter(p => p.path !== "/api/workspaces/pick-dir").map(post => JSON.parse(post.body)), [
      { action: "create", path: w.path, title: "项目一" },
      { action: "rename", id: w.id, title: "新版项目" },
      { workspaceId: w.id },
      { action: "delete", id: w.id },
    ]);
  } finally { await h.stop(); }
});

test('Profile：右侧选择器切换宿主能力，失败回退，重载同步其他客户端', async () => {
  const h = await startHttpHost({ profiles: true });
  try {
    await h.runtime.ready;
    const ui = await loadPage(h, await h.loadPage(), new Map());
    const select = ui.byId.get('profileSelect')!;
    assert.equal(select.value, 'default');
    select.value = 'chat';
    select.dispatch('change');
    await ui.settle(30);
    assert.deepEqual(h.runtime.resourceSnapshot().tools, []);
    assert.equal(select.value, 'chat');
    select.value = 'unknown';
    select.dispatch('change');
    await ui.settle(30);
    assert.equal(select.value, 'chat');
    assert.equal(select.disabled, false);
    await h.runtime.switchProfile('default');
    ui.byId.get('reloadResources')!.dispatch('click');
    await ui.settle(30);
    assert.equal(select.value, 'default');
  } finally { await h.stop(); }
});

test('视图插件：挂载失败回收，乱序撤销，旧动作失效，草稿与监听不重复', async () => {
  const h = await startHttpHost();
  try {
    const page = await loadPage(h, await h.loadPage());
    const { plugins, byId } = page;
    assert.equal(plugins.list().length, views.length);
    const send = byId.get('send')!;
    let cleaned = 0;
    assert.throws(() => plugins.register({ slot: 'chat', id: 'broken', mount(ctx) {
      ctx.cleanup(() => cleaned++);
      ctx.listen(send, 'click', () => assert.fail());
      throw Error('broken');
    } }), /broken/);
    assert.equal(cleaned, 1);
    assert.equal(send.listeners.get('click')?.length, 1);
    let first!: ViewContext;
    const off = plugins.register({ slot: 'chat', id: 'a', mount(ctx) { first = ctx; } });
    first.actions.edit('未发送的草稿');
    assert.equal(send.listeners.get('click')?.length, 0);
    const undo = plugins.register({ slot: 'chat', id: 'b', mount() {} });
    first.actions.edit('已失效');
    off(); off(); undo(); undo();
    assert.equal(byId.get('input')!.value, '未发送的草稿');
    assert.equal(send.listeners.get('click')?.length, 1);
    assert.equal(byId.get('chatView')!.hidden, false);
    const restore = plugins.register({ slot: 'workspace', id: 'w', mount() {} });
    assert.equal(byId.get('workspaceAddBtn')!.listeners.get('click')?.length, 0);
    restore();
    assert.equal(byId.get('workspaceAddBtn')!.listeners.get('click')?.length, 1);
    const dispose = plugins.register({ slot: 'workspace', id: 'onClose', mount(ctx) { ctx.cleanup(() => cleaned++); } });
    page.fireWindowEvent('pagehide');
    dispose();
    assert.equal(cleaned, 2);
    assert.equal(send.listeners.get('click')?.length, 0);
    assert.throws(() => plugins.register({ slot: 'chat', id: 'late', mount() {} }), /已关闭/);
    assert.equal(page.attempts.length, 0);
  } finally { await h.stop(); }
});

test('视图插件：紧凑列表响应新建，卸载恢复分组和搜索', async () => {
  const h = await startHttpHost();
  try {
    const page = await loadPage(h, await h.loadPage());
    const layout = page.byId.get('sessionLayout')!;
    layout.value = 'compact'; layout.dispatch('change');
    assert.equal(page.byId.get('sessionsView')!.hidden, true);
    triggerNewSession(page);
    await page.settle();
    assert.ok(page.byId.get('sessionsSlot')!.querySelector('button.active'));
    layout.value = 'default'; layout.dispatch('change');
    assert.ok(page.byId.get('sessions')!.querySelector('.sess-row.active'));
    assert.equal(page.byId.get('sessionSearch')!.listeners.get('input')?.length, 1);
  } finally { await h.stop(); }
});

test('视图插件：待审批期间换面板保留同一卡片和流，决定只提交一次', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const user = await h.loadPage();
    const run = await startAwaitingRun(h, user);
    const id = await waitForPending(h, user, run);
    const page = await loadPage(h, user, storedRun(run));
    const card = page.authCards(id)[0]!;
    const button = card.querySelector('button')!;
    const count = page.sources.length;
    let ctx!: ViewContext;
    const restore = page.plugins.register({ slot: 'approval', id: 'alt', mount(value) { ctx = value; } });
    assert.equal((ctx.read() as { id: string }[])[0]?.id, id);
    button.dispatch('click');
    assert.equal(page.attempts.length, 0);
    restore();
    ctx.actions.decide(id, 'denied');
    assert.equal(page.sources.length, count);
    assert.equal(page.authCards(id)[0], card);
    assert.equal(button.listeners.get('click')?.length, 1);
    button.dispatch('click'); button.dispatch('click');
    await page.settle();
    assert.equal(page.attempts.filter(x => x.path.includes('/authorizations/')).length, 1);
    for (const source of page.sources) source.close();
  } finally { await h.stop(); }
});

const views = ['workspace', 'sessions', 'chat', 'approval', 'settings'];
for (const omitted of views) test(`裁剪 ${omitted} 脚本和专属 DOM 后，剩余视图可恢复和处理任务`, async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const user = await h.loadPage(), runId = await startAwaitingRun(h, user);
    const id = await waitForPending(h, user, runId);
    const page = await loadPage(h, user, storedRun(runId), { omit: [omitted] });
    try {
      assert.deepEqual(Array.from(page.plugins.list(), plugin => plugin.slot), views.filter(name => name !== omitted));
      assert.ok(page.byId.has(`${omitted}Slot`) && !page.byId.has(`${omitted}View`));
      const undo = page.plugins.register({ slot: omitted, id: 'replacement', mount(ctx) {
        assert.ok(ctx.read());
        ctx.root.textContent = '替代实现';
      } });
      assert.ok(page.plugins.list().some(p => p.slot === omitted && p.id === 'replacement'));
      undo();
      assert.ok(!page.plugins.list().some(p => p.slot === omitted));
      assert.equal(page.sources.length, 1);
      assert.equal(page.attempts.length, 0);
      if (omitted !== 'workspace') {
        assert.equal(page.byId.get('workspaceAddBtn')!.disabled, false);
        assert.equal(page.byId.get('sessionSearch')!.listeners.get('input')?.length, 1);
      }
      if (omitted !== 'sessions') assert.ok(page.byId.has('sessions'));
      if (omitted !== 'chat') assert.match(page.byId.get('thread')!.querySelector('.result')!.textContent, /等待授权/);
      if (omitted === 'approval') {
        assert.equal(page.byId.has('pendingBadge'), false);
        page.sources[0]!.deliver({ seq: 500, event: { runId, type: 'authorization_decided', requestId: id, decision: 'denied' } });
        assert.match(page.byId.get('thread')!.querySelector('.result')!.textContent, /已拒绝/);
        assert.equal(page.attempts.length, 0);
      } else {
        const card = page.authCards(id)[0]!;
        card.querySelectorAll('button')[1]!.dispatch('click');
        await page.settle(450);
        assert.equal(page.attempts.length, 1);
        assert.equal(page.attempts[0]!.path, `/api/authorizations/${id}`);
        assert.equal(card.querySelector('.verdict')!.textContent, '已拒绝');
      }
    } finally { page.fireWindowEvent('pagehide'); }
  } finally { await h.stop(); }
});

test('替换聊天时只更新 Store，隐藏节点不收流、不提供数据，恢复后补齐正文', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const user = await h.loadPage(), runId = await startAwaitingRun(h, user);
    await waitForPending(h, user, runId);
    const page = await loadPage(h, user, storedRun(runId));
    try {
      let ctx!: ViewContext, updates = 0;
      const restore = page.plugins.register({ slot: 'chat', id: 'probe', mount(value) {
        ctx = value;
        value.watch(() => updates++);
      } });
      const input = page.byId.get('input')!;
      input.value = '隐藏输入';
      ctx.actions.edit('独立草稿');
      page.sources[0]!.deliver({ seq: 500, event: { runId, type: 'text_delta', messageId: 'probe', delta: '替换期间新增' } });
      const snapshot = () => ctx.read() as { draft: string; messages: { text: string; messageId?: string; runId?: string; callId?: string }[] };
      assert.ok(updates >= 2);
      assert.equal(input.value, '隐藏输入');
      assert.equal(snapshot().draft, '独立草稿');
      assert.doesNotMatch(page.threadText(), /替换期间新增/);
      assert.equal(snapshot().messages.at(-1)!.messageId, 'probe');
      assert.equal(snapshot().messages.at(-1)!.runId, runId);
      assert.ok(snapshot().messages.some(row => row.callId && row.runId === runId));
      snapshot().messages.at(-1)!.text = '篡改副本';
      assert.equal(snapshot().messages.at(-1)!.text, '替换期间新增');
      restore();
      assert.match(page.threadText(), /替换期间新增/);
      assert.equal(input.value, '独立草稿');
      assert.equal(page.attempts.length, 0);
    } finally { page.fireWindowEvent('pagehide'); }
  } finally { await h.stop(); }
});


test('斜杠命令：键盘补全、模型候选、插件撤销和转义发送', async () => {
  const h = await startHttpHost();
  try {
    const page = await loadPage(h, await h.loadPage());
    const node = (id: string) => page.byId.get(id)!;
    const input = node('input'), menu = node('slashMenu');
    const type = (text: string) => { input.value = text; input.dispatch('input'); };
    const key = (key: string) => input.dispatch('keydown', { key, preventDefault() {} });
    const send = async (text: string) => { type(text); pressEnter(input); await page.settle(25); };
    type('/'); assert.equal(menu.children.length, 8);
    key('ArrowDown'); key('Tab'); assert.equal(input.value, '/new ');
    type('/mo'); pressEnter(input, { isComposing: true }); assert.equal(input.value, '/mo');
    key('Tab'); assert.equal(input.value, '/model ');
    menu.children[0]!.dispatch('click'); assert.equal(input.value, '/model local-mock');
    pressEnter(input); await page.settle(20); assert.match(node('slashText').textContent, /local-mock/);
    key('Escape'); assert.ok(node('slashOutput').hidden);
    await send('/help'); assert.match(node('slashText').textContent, /\/resume/);
    await send('/model bogus'); assert.equal(input.value, '/model bogus');
    const spec = { description: '测试', handler: (args: string) => `<b>${args}</b>` };
    const remove = page.plugins.registerCommand('echo', spec);
    assert.throws(() => page.plugins.registerCommand('help', spec));
    await send('/echo 两 个'); assert.equal(node('slashText').textContent, '<b>两 个</b>');
    remove(); await send('/echo secret'); assert.equal(input.value, '/echo secret');
    assert.match(page.statusText(), /未知命令/);
    let done!: (value: string) => void;
    page.plugins.registerCommand('slow', { description: '等待', handler: () => new Promise<string>(r => { done = r; }) });
    type('/slow'); pressEnter(input); type('下一条'); done('旧结果'); await page.settle(10);
    assert.equal(input.value, '下一条'); assert.ok(node('slashOutput').hidden);
    await send('/session'); const before = node('slashText').textContent.split('\n')[0]!;
    await send('/new'); await page.settle(80); await send('/session');
    assert.notEqual(node('slashText').textContent.split('\n')[0], before);
    const created = node('slashText').textContent.split('\n')[0]!;
    await send('/resume'); assert.ok(node('slashText').textContent.includes(created));
    await send('/new'); await page.settle(80);
    await send('/resume ' + created); await page.settle(80);
    await send('/session'); assert.equal(node('slashText').textContent.split('\n')[0], created);
    await send('/compact'); assert.match(node('slashText').textContent, /没有新的完整轮次/);
    await send('/tools'); assert.match(node('slashText').textContent, /read/);
    await send('/reload'); assert.ok(page.attempts.some(a => a.path === '/api/resources/reload'));
    assert.equal(submitAttempts(page), 0);
    await send('//help'); assert.equal(submitAttempts(page), 1);
    assert.equal(JSON.parse(page.attempts.find(a => a.path === '/api/runs')!.body).prompt, '/help');
    closeStreams(page);
  } finally { await h.stop(); }
});


test('Pi 命令由宿主鉴权，网页补全后执行且不发送给模型', async () => {
  const h = await startHttpHost({ pi: true });
  try {
    const session = await h.loadPage();
    const page = await loadPage(h,session);
    const input = page.byId.get('input')!;
    input.value = '/sample'; input.dispatch('input');
    assert.equal(page.byId.get('slashMenu')!.children.length, 1);
    input.value = '/sample-pi 测试'; input.dispatch('input'); pressEnter(input);
    await page.settle(100);
    assert.equal(page.byId.get('slashText')!.textContent, 'Pi 测试');
    assert.equal(input.value, '编辑我');
    assert.equal(submitAttempts(page), 0);
    assert.equal((await h.call('/api/pi/command', { method: 'POST', cookie:session.cookie, body:'{}' })).status,401);
  } finally { await h.stop(); }
});


test('运行中追加：快捷键、草稿竞态、编辑撤回与事件去重', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const page = await h.loadPage(), runId = await startAwaitingRun(h, page), storage = storedRun(runId);
    const path = '/api/runs/' + runId + '/queue';
    const writes: Record<string, unknown>[] = [];
    let queue: { id: string; revision: number; text: string; mode: string; state: string }[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ui = await loadPage(h, page, storage, {
      async intercept(to, body, next) {
        if (to !== path) return next();
        if (body) {
          const data = JSON.parse(body);
          writes.push(data);
          if (writes.length === 1) await gate;
          if (data.text === '冲突') return { status: 409, body: '{}' };
          if (data.action === 'remove') queue = [];
          else queue = [{ id: 'q', revision: writes.length, mode: data.mode ?? 'steer', text: data.text, state: 'pending' }];
        }
        return { status: 200, body: JSON.stringify({ queue }) };
      },
    });
    try {
      const node = (id: string) => ui.byId.get(id)!;
      const input = node('input'), list = node('queue');
      const type = (value: string) => { input.value = value; input.dispatch('input'); };
      const click = (label: string) => list.querySelectorAll('button').find(b => b.textContent === label)!.dispatch('click');
      type('  引导原文\n');
      pressEnter(input, { shiftKey: true }); pressEnter(input, { isComposing: true });
      assert.equal(writes.length, 0);
      pressEnter(input); pressEnter(input);
      assert.equal(writes.length, 1);
      assert.equal(node('stop').disabled, false);
      type('新草稿'); release(); await ui.settle(15);
      assert.equal(input.value, '新草稿');
      assert.ok(writes[0]!.session);
      assert.deepEqual(writes[0], { session: writes[0]!.session, action: 'add', mode: 'steer', text: '  引导原文\n' });
      assert.equal(userBubbles(ui), 0);
      click('编辑'); node('queueText').value = '修改'; node('queueSave').dispatch('click'); await ui.settle(15);
      assert.deepEqual(writes[1], { session: writes[0]!.session, action: 'edit', id: 'q', revision: 1, text: '修改' });
      assert.equal(list.querySelector('.queue-text')!.textContent, '修改');
      click('撤回'); await ui.settle(15);
      assert.deepEqual(writes[2], { session: writes[0]!.session, action: 'remove', id: 'q', revision: 2 });
      assert.ok(list.hidden);
      type('冲突'); pressEnter(input); await ui.settle(15);
      assert.equal(input.value, '冲突'); assert.match(node('queueError').textContent, /核对/);
      type('跟进正文'); pressEnter(input, { altKey: true }); await ui.settle(15);
      assert.equal(writes[4]!.mode, 'followUp'); assert.equal(input.value, '');
      const live = ui.sources.at(-1)!; let seq = 500;
      const send = (type: string, extra = {}) => live.deliver({ seq: seq++, at: new Date().toISOString(), event: { type, runId, ...extra } });
      queue[0]!.state = 'delivering'; send('queue_changed'); await ui.settle(15);
      assert.equal(list.querySelectorAll('button').length, 0);
      for (let i = 0; i < 2; i++) send('queue_consumed', { id: 'q', text: '跟进正文', mode: 'followUp' });
      assert.equal(userBubbles(ui), 1); assert.ok(list.hidden);
      assert.equal(submitAttempts(ui), 0); assert.doesNotMatch([...storage.values()].join(''), /引导原文|跟进正文/);
    } finally { closeStreams(ui); }
  } finally { await h.stop(); }
});

test('追加刷新：快照和历史恢复上一条正式回复，未送达可提取且不覆盖草稿', async () => {
  const h = await startHttpHost({ modelId: 'mock/tool' });
  try {
    const page = await h.loadPage(), runId = 'run-queue';
    const queue = [{ id: 'q', revision: 1, mode: 'steer', text: '未送达原文', state: 'undelivered' }];
    const addition = { role: 'user', runId, addition: 'followUp', id: 'a', previousReply: '第一段', content: [{ type: 'text', text: '追加内容' }] };
    const ui = await loadPage(h, page, storedRun(runId), {
      async intercept(to, _body, next) {
        const reply = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
        if (to === '/api/runs/' + runId) return reply({ queue, status: 'cancelled', events: [
          { seq: 1, event: { type: 'queue_consumed', runId, mode: 'followUp', id: 'a', text: '追加内容' } },
          { seq: 2, event: { type: 'run_finished', runId, status: 'cancelled' } },
        ] });
        if (to.endsWith('/queue')) return reply({ queue });
        if (to.startsWith('/api/sessions/')) return reply({ messages: [addition, addition] });
        return next();
      },
    });
    try {
      assert.deepEqual(ui.byId.get('thread')!.children.map(n => n.textContent), ['助手：第一段', '我：追加内容']);
      const input = ui.byId.get('input')!;
      input.value = '原草稿'; input.dispatch('input'); ui.byId.get('queue')!.querySelector('button')!.dispatch('click');
      assert.equal(input.value, '原草稿\n未送达原文'); assert.equal(ui.attempts.length, 0);
    } finally { closeStreams(ui); }
  } finally { await h.stop(); }
});

test('设置插件：发现、手动增删、保存、换端点校验、删除确认和聊天联动', async () => {
  const h = await startHttpHost();
  try {
    const storage = new Map<string, string>();
    let confirm = false, conflict = false;
    const page = await loadPage(h, await h.loadPage(), storage, {
      confirm: () => confirm,
      async intercept(to, body, next) {
        if (!to.startsWith('/api/settings/')) return next();
        const ok = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
        if (!body) return ok({ providers: [], revision: 0 });
        if (to.endsWith('/discover')) return ok({ models: ['a', 'b', 'a'] });
        if (conflict) return { status: 409, body: JSON.stringify({ error: 'CONFLICT', detail: '配置有变更' }) };
        const { action, name, protocol, baseUrl, models, enabled, revision } = JSON.parse(body);
        if (action === 'delete') return ok({ providers: [], revision: revision + 1, connections: [] });
        return ok({ revision: revision + 1, savedId: 'p', selected: 'p-a',
          providers: [{ id: 'p', name, protocol, baseUrl, models, enabled, hasKey: true }],
          connections: enabled.map((modelId: string) => ({ id: 'p-' + modelId, modelId, baseUrl, providerName: name, credentialRef: 'ref' })) });
      },
    });
    const node = (id: string) => page.byId.get(id)!;
    const click = async (id: string) => { node(id).dispatch('click'); await page.settle(5); };
    const fill = (id: string, value: string) => { node(id).value = value; node(id).dispatch('input'); };
    const last = () => JSON.parse(page.attempts.at(-1)!.body);
    assert.equal(node('settingsOpen').disabled, false);
    await click('settingsOpen');
    assert.equal(node('settingsDialog').open, true);
    await click('providerNew');
    fill('providerName', '本机');
    fill('providerUrl', 'http://localhost:8080/v1');
    await click('providerDiscover');
    assert.equal(page.attempts.length, 0);
    const sample = crypto.randomUUID();
    fill('providerKey', sample);
    await click('providerDiscover');
    assert.deepEqual(last(), { noAuth:false, apiKey: sample, baseUrl: 'http://localhost:8080/v1', protocol: 'openai-completions' });
    assert.equal(node('modelList').children.length, 2);
    const checkbox = node('modelList').querySelector('input')!;
    checkbox.checked = true;
    checkbox.dispatch('change');
    node('modelList').children[1]!.querySelector('button')!.dispatch('click');
    fill('modelId', 'c');
    pressEnter(node('modelId'));
    await click('providerSave');
    assert.deepEqual(last().enabled, ['a', 'c']);
    assert.deepEqual(last().models, ['a', 'c']);
    assert.equal(last().revision, 0);
    assert.equal(node('providerKey').value, '');
    assert.equal(node('manageModels').textContent, '管理模型');
    assert.equal(node('connSelect').value, '');
    assert.equal(node('useDefault').hidden, false);
    await click('useDefault');
    assert.equal(node('connSelect').value, 'p-a');
    assert.equal(node('connSelect').textContent, 'a');
    fill('input', '/model ');
    assert.equal(node('slashMenu').children.length, 2);
    fill('providerSearch', 'missing');
    assert.equal(node('providerList').querySelectorAll('button').length, 0);
    fill('providerSearch', 'c');
    assert.equal(node('providerList').querySelectorAll('button').length, 1);
    fill('providerName', '修改');
    await click('providerSave');
    assert.equal(last().id, 'p');
    assert.equal(last().apiKey, undefined);
    assert.equal(last().revision, 1);
    node('providerProtocol').value = 'openai-responses';
    node('providerProtocol').dispatch('change');
    await click('providerSave');
    assert.match(node('settingsStatus').textContent, /密钥/);
    node('providerProtocol').value = 'openai-completions';
    fill('providerUrl', 'https://example.org/v1');
    await click('providerDiscover');
    assert.equal(page.attempts.length, 3);
    fill('providerKey', crypto.randomUUID());
    conflict = true;
    await click('providerSave');
    assert.match(node('settingsStatus').textContent, /配置有变更/);
    conflict = false;
    await click('providerDelete');
    assert.equal(page.attempts.length, 4);
    confirm = true;
    await click('providerDelete');
    assert.deepEqual(last(), { action: 'delete', id: 'p', revision: 2 });
    assert.equal(node('connList').children.length, 0);
    assert.equal(node('connSelect').hidden, true);
    assert.equal(node('configureModels').hidden, false);
    fill('input','等待配置的草稿');
    pressEnter(node('input'));
    await page.settle(5);
    assert.equal(node('input').value, '等待配置的草稿');
    assert.match(node('status').textContent, /草稿已保留/);
    assert.equal(node('slashMenu').children.length, 0);
    assert.ok(!JSON.stringify([...storage]).includes(sample));
    fill('providerKey', 'transient');
    const restore = page.plugins.register({ slot: 'settings', id: 'replacement', mount() {} });
    assert.equal(node('settingsDialog').open, false);
    assert.equal(node('providerKey').value, '');
    assert.equal(node('settingsOpen').listeners.get('click')?.length, 0);
    restore();
    await click('settingsOpen');
    assert.equal(node('settingsDialog').open, true);
    node('settingsDialog').dispatch('cancel');
    assert.equal(node('settingsDialog').open, false);
    page.fireWindowEvent('pagehide');
  } finally { await h.stop(); }
});

test('设置读取失败后点击面板不关闭，允许输入并在重试后保留草稿',async()=>{
  const h=await startHttpHost();
  try {
    let offline=true;
    const page=await loadPage(h,await h.loadPage(),new Map(),{
      async intercept(to,body,next){
        if(to!=='/api/settings/providers') return next();
        return offline ? {status:404,body:'{}'} : {status:200,body:JSON.stringify({revision:2,providers:[{id:'a',name:'已存在',models:[],enabled:[]}]})};
      },
    });
    const node=(id:string)=>page.byId.get(id)!;
    node('settingsOpen').dispatch('click');
    await page.settle(5);
    const dialog=node('settingsDialog');
    dialog.dispatch('click',{target:dialog,preventDefault(){}} as DomEvent);
    assert.equal(dialog.open,true);
    assert.equal(Reflect.get(node('settingsEditor'),'inert'),false);
    assert.equal(node('providerSave').disabled,true);
    assert.equal(node('settingsRetry').hidden,false);
    assert.match(node('settingsStatus').textContent,/重启/);
    node('providerName').value='测试草稿';
    node('providerName').dispatch('input');
    offline=false;
    node('settingsRetry').dispatch('click');
    await page.settle(5);
    assert.equal(node('providerName').value,'测试草稿');
    assert.equal(node('providerSave').disabled,false);
    assert.equal(node('settingsRetry').hidden,true);
    assert.equal(dialog.open,true);
    page.fireWindowEvent('pagehide');
  }finally{await h.stop();}
});

test('模型浮层按供应商搜索，默认变化不影响当前会话，删除当前选择后禁止静默发送',async()=>{
  const h=await startHttpHost();
  try {
    const storage=new Map<string,string>();
    const a={id:'alpha',providerName:'甲方',providerId:'p1',modelId:'a',displayName:'一号',baseUrl:'http://localhost/v1'};
    const b={...a,id:'beta',providerName:'乙方',providerId:'p2',modelId:'b',displayName:'二号'};
    let connections=[a,b], defaultId='alpha';
    const page=await loadPage(h,await h.loadPage(),storage,{
      async intercept(to,_,next){
        const reply=await next();
        if(to==='/api/bootstrap' || to==='/api/resources/reload') reply.body=JSON.stringify({...JSON.parse(reply.body),connections,defaultId});
        return reply;
      },
    });
    const n=(id:string)=>page.byId.get(id)!;
    const click=async(id:string)=>{n(id).click();await page.settle(30);};
    const field=n('connSelect');
    assert.equal(field.value,'alpha');
    await click('connSelect');
    assert.equal(n('connPopup').hidden,false);
    assert.equal(n('connList').querySelectorAll('.conn-option').length,2);
    assert.equal(n('connList').querySelectorAll('.conn-default').length,1);
    const search=n('connSearch');search.value='乙方';search.dispatch('input');
    assert.equal(n('connList').querySelectorAll('.conn-option').length,1);
    pressEnter(search);
    assert.equal(field.value,'beta');
    assert.equal(n('connPopup').hidden,true);
    triggerNewSession(page);await page.settle(30);
    assert.equal(field.value,'alpha');
    defaultId='beta';
    await click('reloadResources');
    assert.equal(field.value,'alpha');
    connections=[b];
    await click('reloadResources');
    assert.equal(field.value,'');
    const input=n('input');input.value='不能自动发送';input.dispatch('input');pressEnter(input);
    await page.settle(20);
    assert.equal(page.attempts.some(x=>x.path==='/api/runs'),false);
    assert.equal(input.value,'不能自动发送');
    await click('useDefault');
    assert.equal(field.value,'beta');
    await click('connSelect');
    await click('manageModels');
    assert.equal(n('settingsDialog').open,true);
    page.fireWindowEvent('pagehide');
  }finally{await h.stop();}
});

test('设置子页切换尊重脏草稿、保存失败和离开检查，测试失败仍能保存', async () => {
  const h = await startHttpHost();
  try {
    let saves = 0, allowed = false, disposed = false;
    const page = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, body, next) {
        if (!to.startsWith('/api/settings/')) return next();
        if (!body) return { status: 200, body: JSON.stringify({ revision: 0, providers: [] }) };
        if (to.endsWith('/discover')) return { status: 502, body: JSON.stringify({ detail: '连接超时' }) };
        if (++saves === 1) return { status: 409, body: JSON.stringify({ detail: '稍后再试' }) };
        return { status: 200, body: JSON.stringify({ revision: 1, providers: [], connections: [] }) };
      },
    });
    const api = page.plugins as unknown as { registerSettingsPage(def: object): () => void };
    const unregister = api.registerSettingsPage({ id:'other',title:'其他',mount:()=>({
      canLeave: async () => allowed, dispose(){disposed=true;},
    }) });
    const n = (id:string) => page.byId.get(id)!;
    const click = async (id:string) => { n(id).click(); await page.settle(8); };
    const fill = (id:string,value:string) => { n(id).value=value; n(id).dispatch('input'); };
    await click('settingsOpen');
    assert.equal(n('settingsEmpty').hidden,false);
    await click('providerStart');
    fill('providerName','本机');fill('providerUrl','http://model.example.org:8888');
    assert.equal(n('noAuthRow').hidden,false);
    n('providerNoAuth').checked=true;n('providerNoAuth').dispatch('change');
    await click('providerTest');
    assert.match(n('providerResult').textContent,/连接失败/);
    assert.equal(n('providerSave').disabled,false);
    await click('settingsClose');
    assert.equal(n('settingsPrompt').open,true);
    await click('settingsCancel');
    assert.equal(n('providerName').value,'本机');
    const other=()=>n('settingsNav').children[1]!.click();
    other();await click('settingsSaveContinue');
    assert.equal(n('settingsExtension').hidden,true);
    assert.equal(n('providerName').value,'本机');
    other();n('settingsSaveContinue').click();n('providerSave').click();await page.settle(10);
    assert.equal(saves,2);
    assert.equal(n('settingsExtension').hidden,false);
    await click('settingsClose');assert.equal(n('settingsDialog').open,true);
    allowed=true;await click('settingsClose');assert.equal(disposed,true);
    unregister();await click('settingsOpen');await click('providerStart');fill('providerName','未保存');
    await click('settingsClose');await click('settingsDiscard');
    assert.equal(n('settingsDialog').open,false);assert.equal(saves,2);
    page.fireWindowEvent('pagehide');
  } finally {await h.stop();}
});

test('恢复启用原默认时清除脏态，但不覆盖用户手动指定的新默认', async () => {
  const h = await startHttpHost();
  try {
    const models = ['a','b','c'];
    const provider = { id:'p', name:'本机', baseUrl:'http://localhost/v1', protocol:'openai-completions', noAuth:true,
      models, enabled:models, metadata:Object.fromEntries(models.map(uid=>[uid,{uid}])) };
    const page = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, _, next) {
        if (to !== '/api/settings/providers') return next();
        return {status:200,body:JSON.stringify({providers:[provider],revision:1,defaultId:'a',
          connections:models.map(id=>({id,providerId:'p',modelId:id,baseUrl:provider.baseUrl}))})};
      },
    });
    const n=(id:string)=>page.byId.get(id)!;
    n('settingsOpen').click();await page.settle(10);n('modelsTab').click();
    const rows=n('modelList').children;
    const toggle=()=>{const box=rows[0]!.querySelector('input')!;box.checked=!box.checked;box.dispatch('change');};
    toggle();assert.equal(n('providerSave').disabled,false);
    toggle();assert.equal(n('providerSave').disabled,true);
    toggle();rows[2]!.querySelectorAll('button')[1]!.click();toggle();
    n('providerSave').click();await page.settle(10);
    assert.equal(JSON.parse(page.attempts.at(-1)!.body).defaultModel,'c');
    page.fireWindowEvent('pagehide');
  } finally {await h.stop();}
});

for (const tabs of [false,true]) test(`并行会话：${tabs?'双标签共享本地存储并分别刷新':'单页后台运行、草稿与审批交接'}`, async()=>{
  const h=await startHttpHost({modelId:'mock/tool'});
  const pages: Page[]=[];
  try {
    const auth=await h.loadPage(), shared=new Map<string,string>(), a=new Map<string,string>(), b=tabs?new Map<string,string>():a;
    if(!tabs){
      const boot=JSON.parse((await h.call('/api/bootstrap',{cookie:auth.cookie})).body);
      const wsRes=await h.call('/api/workspaces',{method:'POST',cookie:auth.cookie,header:boot.token,body:JSON.stringify({action:'create',path:boot.defaultCwd,title:'并行测试'})});
      assert.equal(wsRes.status,200);
    }
    async function load(tab:Map<string,string>){const page=await loadPage(h,auth,shared,{tab});pages.push(page);return page;}
    const fill=(page:Page,text:string)=>{const el=page.byId.get('input')!;el.value=text;el.dispatch('input');return el;};
    async function send(page:Page,text:string){pressEnter(fill(page,text));await page.settle(120);const id=postedRunId(page);return {id,request:await waitForPending(h,auth,id)};}
    const first=await load(a), A=await send(first,'ALPHA 写入 notes/mock.txt');
    const sid=a.get('vsh.session')!;
    fill(first,'A 的私有草稿');
    const second=tabs?await load(b):first;
    if(!tabs){
      const addBtn=second.byId.get('sessions')!.querySelectorAll('button').find(el=>el.classList.contains('ws-row-btn') && el.getAttribute('aria-label')!=='并行测试 更多操作')!;
      addBtn.click();
    }else triggerNewSession(second);
    await second.settle(100);
    assert.notEqual(b.get('vsh.session'),sid);
    assert.equal(second.byId.get('input')!.value,'');
    const B=await send(second,'BETA 写入 notes/mock.txt');
    assert.notEqual(A.id,B.id);
    assert.equal(await waitForPending(h,auth,A.id,500),A.request);
    assert.equal(second.authCards(A.request).length,0);
    assert.equal(shared.has('vsh.run')||shared.has('vsh.session'),false);
    let restored: Page;
    if(tabs){
      first.fireWindowEvent('pagehide');second.fireWindowEvent('pagehide');
      restored=await load(a);const other=await load(b);
      assert.equal(other.authCards(B.request).length,1);assert.equal(other.authCards(A.request).length,0);
    }else{
      const button=sessionButtons(second).find(el=>elText(el).includes('ALPHA'));
      assert.ok(button);button.click();await first.settle(150);restored=first;
      assert.equal(first.byId.get('input')!.value,'A 的私有草稿');
    }
    assert.equal(restored.authCards(A.request).length,1);assert.equal(restored.authCards(B.request).length,0);
    restored.byId.get('stop')!.click();await restored.settle(150);
    assert.ok(restored.attempts.some(r=>r.path===`/api/runs/${A.id}/cancel`));
    assert.equal(await waitForPending(h,auth,B.id,500),B.request);
    assert.equal(pages.flatMap(p=>p.attempts).filter(r=>r.path==='/api/runs').length,2);
  }finally{for(const page of pages)page.fireWindowEvent('pagehide');await h.stop();}
});

test('并行会话：两路模型均已返回首片且未结束，切回 A 只停止 A',async()=>{
  const h=await startHttpHost({modelId:'mock/idle-timeout'});
  const auth=await h.loadPage();const page=await loadPage(h,auth);
  try {
    const node=(id:string)=>page.byId.get(id)!;
    async function until(check:()=>boolean){
      const end=Date.now()+2000;
      while(!check() && Date.now()<end) await page.settle(25);
      assert.ok(check(),page.statusText());
    }
    async function send(text:string){
      const input=node('input');input.value=text;input.dispatch('input');pressEnter(input);
      await until(()=>page.threadText().includes('首片之后'));
      return postedRunId(page);
    }
    const a=await send('ALPHA');triggerNewSession(page);await until(()=>page.statusText().includes('已就绪'));
    const b=await send('BETA');assert.notEqual(a,b);
    const active=async()=>JSON.parse((await h.call('/api/sessions',{cookie:auth.cookie})).body).activity;
    assert.equal((await active()).length,2);
    sessionButtons(page).find(el=>elText(el).includes('ALPHA'))!.click();
    await until(()=>page.statusText().includes('任务进行中'));
    assert.ok(!page.threadText().includes('BETA'));
    assert.ok(page.threadText().includes('首片之后'));
    node('stop').click();await until(()=>page.statusText().includes('已取消'));
    assert.equal((await active()).length,1);
    assert.ok(page.attempts.some(item=>item.path===`/api/runs/${a}/cancel`));
  } finally {page.fireWindowEvent('pagehide');await h.stop();}
});

test('侧栏空状态引导、会话折叠上限与菜单重命名移动删除', async () => {
  const h = await startHttpHost();
  try {
    // 1) 无工作区且无会话时展示空状态引导卡片。
    const emptyPage = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, _body, next) {
        if (to === '/api/bootstrap') return { status: 200, body: JSON.stringify({ ...JSON.parse((await next()).body), workspaces: [] }) };
        if (to === '/api/sessions') return { status: 200, body: JSON.stringify({ sessions: [], metadata: [], workspaces: [] }) };
        return next();
      },
    });
    assert.ok(emptyPage.byId.get('sessions')!.querySelector('.ws-empty'));
    assert.match(elText(emptyPage.byId.get('sessions')!.querySelector('.ws-empty')!), /还没有工作区/);
    emptyPage.fireWindowEvent('pagehide');

    // 2) 工作区下 7 个会话默认折叠显示 5 个，点击「展开其余 2 个会话」显示全部；菜单重命名与移动不丢状态。
    const ids = Array.from({ length: 7 }, (_, i) => `s-${i + 1}`);
    const ws = [
      { id: 'ws-a', title: '主工程', path: '/a', status: 'ok', sessionIds: [...ids] },
      { id: 'ws-b', title: '副工程', path: '/b', status: 'ok', sessionIds: [] as string[] },
    ];
    const meta = ids.map((id, i) => ({
      id, cwd: '/a', workspaceId: 'ws-a',
      title: `任务 ${i + 1}`,
      createdAt: `2026-03-0${i + 1}T00:00:00.000Z`,
      updatedAt: `2026-03-0${i + 1}T00:00:00.000Z`,
    }));
    const page = await loadPage(h, await h.loadPage(), new Map(), {
      async intercept(to, body, next) {
        const reply = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
        if (to === '/api/bootstrap') return reply({ ...JSON.parse((await next()).body), workspaces: ws });
        if (to === '/api/sessions' && !body) return reply({ sessions: meta.map(m => m.id), metadata: meta, workspaces: ws });
        if (to.startsWith('/api/sessions/') && body) {
          const id = decodeURIComponent(to.split('/')[3]!);
          const req = JSON.parse(body);
          const row = meta.find(m => m.id === id);
          if (req.action === 'rename' && row) row.title = req.title;
          if (req.action === 'move' && row) row.workspaceId = req.workspaceId;
          if (req.action === 'delete') {
            const idx = meta.findIndex(m => m.id === id);
            if (idx >= 0) meta.splice(idx, 1);
          }
          return reply({ ok: true, sessions: meta.map(m => m.id), metadata: meta, workspaces: ws, activity: [] });
        }
        return next();
      },
    });
    const node = (id: string) => page.byId.get(id)!;
    assert.equal(sessionButtons(page).length, 5);
    const expandBtn = node('sessions').querySelectorAll('button').find(b => b.classList.contains('ws-more-toggle'))!;
    assert.match(expandBtn.textContent, /展开其余 2 个会话/);
    expandBtn.dispatch('click');
    assert.equal(sessionButtons(page).length, 7);

    // 通过会话行「⋯」重命名并移动到「副工程」，验证不改 cwd。
    const targetMore = () => node('sessions').querySelectorAll('button').find(b => b.classList.contains('sess-more'))!;
    targetMore().dispatch('click');
    node('sessionsView').querySelectorAll('button').find(b => b.classList.contains('ctx-menu-item') && b.textContent === '重命名')!.dispatch('click');
    assert.equal(node('wsModal').open, true);
    node('wsModalFields').querySelectorAll('input')[0]!.value = '置顶调研';
    node('wsModalForm').dispatch('submit');
    await page.settle(30);
    assert.match(elText(node('sessions')), /置顶调研/);

    targetMore().dispatch('click');
    const moveSub = node('sessionsView').querySelector('.ctx-menu-sublabel')!;
    assert.match(moveSub.textContent, /不改会话目录/);
    node('sessionsView').querySelectorAll('button').find(b => b.classList.contains('ctx-menu-item') && b.textContent === '副工程')!.dispatch('click');
    await page.settle(30);
    const groupB = node('sessions').querySelectorAll('.ws-group').find(el => el.dataset.workspaceId === 'ws-b')!;
    assert.match(elText(groupB), /置顶调研/);
    page.fireWindowEvent('pagehide');
  } finally { await h.stop(); }
});
