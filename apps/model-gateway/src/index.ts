/**
 * @voidsh/model-gateway —— 内部域唯一的模型出口。
 * 规划 §2 私网推理 API 契约：只允许访问已批准的目标节点、端口和 API 路径；
 * 禁止跟随重定向、继承通用代理或回退公网；扩展只能引用连接 ID，不能改写端点。
 */
import type { ModelConnectionSpec, VshErrorCode } from "@voidsh/contracts";
import http from "node:http";
import type { FetchFunction, Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";

/**
 * 环境代理检测（M0 保守拒发）。Node 24 的 fetch 在进程以 `NODE_USE_ENV_PROXY=1` 或
 * `--use-env-proxy` 启动时会按 `HTTP(S)_PROXY` 走代理；这条出口绕开网关的目标白名单与头构造，
 * 凭据也可能一并交给第三方代理。网关在这种进程里一个请求都不发。
 * 三个信号：启动时固化的 env/flag（模块加载即快照，之后删变量也拦不住）+ 请求时复核全局 agent
 * 上的环境代理快照（覆盖 `http.setGlobalProxyFromEnv()` 这种运行中启用）。只判有没有，不记录任何值。
 */
const STARTUP_PROXY_FLAGS: { envVar: boolean; nodeOption: boolean } = (() => {
  const flag = /--use-env-proxy/;
  return {
    envVar: process.env.NODE_USE_ENV_PROXY === "1",
    nodeOption: flag.test(process.env.NODE_OPTIONS ?? "") || process.execArgv.some((arg) => flag.test(arg)),
  };
})();

export function envProxyActive(): boolean {
  if (STARTUP_PROXY_FLAGS.envVar || STARTUP_PROXY_FLAGS.nodeOption) return true;
  const agent = http.globalAgent as { options?: { proxyEnv?: unknown } };
  return agent?.options?.proxyEnv != null;
}

export interface AllowedTarget {
  host: string;
  port: number;
  pathnamePrefix: string;
  https: boolean;
}

export interface GatewayConnection {
  spec: ModelConnectionSpec;
  allowed: AllowedTarget;
}

export class GatewayError extends Error {
  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  readonly code: VshErrorCode;

  constructor(code: VshErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = "GatewayError";
  }
}

/** 出口审计：只记连接 ID、目标主机、端口、路径，不记正文与凭据。 */
import type { EgressRecord } from "@voidsh/contracts";
export type { EgressRecord } from "@voidsh/contracts";

// 外发头的唯一来源：下面这两个可信业务常量，加上本次连接现场解析出的凭据。
// 网关根本不读 SDK 递来的 headers，所以 SDK 的 X-Stainless-*、User-Agent、
// openai-organization / openai-project、OPENAI_CUSTOM_HEADERS（含多行 Cookie 与带标记的
// Accept / Content-Type）以及冒名 authorization 都无从继承 —— 名字在名单里也没用，值不来自它。
const OUTBOUND_ACCEPT = "application/json";
const OUTBOUND_CONTENT_TYPE = "application/json";

export function parseConnection(spec: ModelConnectionSpec): GatewayConnection {
  if (spec.protocol !== undefined && spec.protocol !== "openai-completions" && spec.protocol !== "openai-responses") {
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "模型协议不被支持");
  }
  const url = new URL(spec.baseUrl);
  const https = url.protocol === "https:";
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "连接协议不被支持");
  }
  if (hasForbiddenUrlParts(url)) {
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "连接地址不得含用户信息、查询或片段");
  }
  if (hasPathAmbiguity(url.pathname)) {
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "连接路径含编码分隔符或点段歧义");
  }
  if (spec.noAuth !== undefined && (typeof spec.noAuth !== "boolean" || (spec.noAuth && !isLoopback(url.hostname)))) {
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "仅本机回环地址允许免鉴权");
  }
  if (!https && !isLoopback(url.hostname)) {
    // 非回环的明文传输须单独评审（规划：优先使用校验证书的 HTTPS）。
    throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "非回环明文连接需单独评审");
  }
  return {
    spec,
    allowed: {
      host: url.hostname.toLowerCase(),
      port: Number(url.port || (https ? 443 : 80)),
      pathnamePrefix: url.pathname.replace(/\/$/, ""),
      https,
    },
  };
}

/**
 * 回环判定：只认字面 `localhost`、真实 127/8 点分 IPv4 与 `[::1]`。
 * 早先用 `host.startsWith("127.")` 会把 `127.example.invalid`、`127.0.0.1.evil` 这类
 * 以 127 开头的域名当成回环，从而放行明文非本机目标；`http://[::1]` 又因 URL.hostname
 * 带方括号而被误判为非回环。这里按字面量与点分段严格判定，不做 DNS 也不发请求。
 */
export function isLoopback(host: string): boolean {
  const name = host.replace(/^\[+|\]+$/g, "").toLowerCase();
  if (name === "localhost" || name === "::1") return true;
  const parts = name.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** 用户信息、查询与片段都不在白名单语义内：同 host / port / path 但带上这些就是一次不同的目标。 */
function hasForbiddenUrlParts(url: URL): boolean {
  return url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "";
}

/**
 * 编码分隔符与点段会让「看着在 /v1 下」与「实际落到哪」不一致：`/v1%2Fevil` 前缀匹配成立，
 * 但任何按解码路径路由的下游会把它读成 `/v1/evil`（越出前缀语义）。白名单只对未被改写的
 * 分隔符负责，因此这类目标一律拒；普通百分号编码（如 `%20`）不受影响。
 */
function hasPathAmbiguity(pathname: string): boolean {
  if (/%(?:2f|5c|2e)/i.test(pathname)) return true;
  if (pathname.includes("\\")) return true;
  return pathname.split("/").some((segment) => segment === "." || segment === "..");
}

/** 前缀按完整段限定：`/v1` 放行 `/v1` 与 `/v1/…`，不放行 `/v10`、`/v1evil`。空前缀表示只限 host/port。 */
function pathWithinPrefix(prefix: string, pathname: string): boolean {
  if (prefix === "") return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function checkTarget(connection: GatewayConnection, url: URL): { ok: true } | { ok: false; code: VshErrorCode } {
  const want = connection.allowed;
  const schemeOk = want.https ? url.protocol === "https:" : url.protocol === "http:";
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (!schemeOk || url.hostname.toLowerCase() !== want.host || port !== want.port) {
    return { ok: false, code: "VSH_E_GATEWAY_TARGET_NOT_ALLOWED" };
  }
  if (hasForbiddenUrlParts(url) || hasPathAmbiguity(url.pathname)) {
    return { ok: false, code: "VSH_E_GATEWAY_TARGET_NOT_ALLOWED" };
  }
  if (!pathWithinPrefix(want.pathnamePrefix, url.pathname)) {
    return { ok: false, code: "VSH_E_GATEWAY_TARGET_NOT_ALLOWED" };
  }
  return { ok: true };
}

export interface GatewayOptions {
  /** 凭据引用解析：M0 从环境变量取；生产应接系统凭据库，且永不写入日志与仓库。 */
  resolveCredential: (ref: string) => string | undefined;
  onEgress?: (record: EgressRecord) => void;
}

export class ModelGateway {
  private readonly connections = new Map<string, GatewayConnection>();
  readonly egress: EgressRecord[] = [];

  private readonly options: GatewayOptions;

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(options: GatewayOptions) {
    this.options = options;
  }

  /** 注册连接。重复注册同一 ID 时，端点元组（协议/host/port/路径前缀）任何一项变化都需要显式撤批。 */
  addConnection(spec: ModelConnectionSpec): GatewayConnection {
    if (spec.contextWindow !== undefined && (!Number.isSafeInteger(spec.contextWindow) || spec.contextWindow <= 4096)) {
      throw new RangeError("上下文窗口必须是大于输出预算 4096 的安全整数");
    }
    const connection = parseConnection(spec);
    const existing = this.connections.get(spec.id);
    if (existing) {
      const a = existing.allowed;
      const b = connection.allowed;
      if (a.host !== b.host || a.port !== b.port || a.https !== b.https || a.pathnamePrefix !== b.pathnamePrefix) {
        throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "变更目标节点需重新授权");
      }
    }
    this.connections.set(spec.id, connection);
    return connection;
  }

  /** 同步替换已授权的供应商连接；持久化冲突或注册失败时还原原对象及顺序。 */
  replaceConnections(previous: string[], next: ModelConnectionSpec[], persist: () => void): void {
    const before = new Map(this.connections);
    try {
      for (const id of previous) this.removeConnection(id);
      for (const spec of next) {
        if (this.connections.has(spec.id)) throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "连接 ID 冲突");
        this.addConnection(spec);
      }
      persist();
    } catch (error) {
      this.connections.clear();
      for (const [id, connection] of before) this.connections.set(id, connection);
      throw error;
    }
  }

  removeConnection(id: string): void {
    this.connections.delete(id);
  }

  connection(id: string): GatewayConnection {
    const found = this.connections.get(id);
    if (!found) throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", `未注册的连接 ${id}`);
    return found;
  }

  listConnections(): ModelConnectionSpec[] {
    return [...this.connections.values()].map((c) => c.spec);
  }

  /** 由连接构造 Pi 的模型描述。凭据与端点只在网关内部解析，不向扩展暴露。 */
  buildModel(connectionId: string): Model<"openai-completions"> {
    const connection = this.connection(connectionId);
    return {
      id: connection.spec.modelId,
      name: connection.spec.modelId,
      // 保留旧的对外类型，运行时向 Pi 报告实际协议。
      api: connection.spec.protocol ?? "openai-completions",
      provider: "openai",
      baseUrl: connection.spec.baseUrl,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: connection.spec.contextWindow ?? 32_768,
      maxTokens: 4_096,
      compat: connection.spec.protocol === "openai-responses" ? undefined : { supportsDeveloperRole: false },
    } as Model<"openai-completions">;
  }

  /**
   * 外发头的唯一构造点：名字和值都只来自这里 —— 两个可信业务常量，加上本次连接现场解析的凭据。
   * 这里根本不读 init.headers，所以 SDK 被 OPENAI_ORG_ID / OPENAI_PROJECT_ID /
   * OPENAI_CUSTOM_HEADERS 或冒名 authorization 污染的头，一个值都继承不过来。
   */
  private buildOutboundHeaders(connection: GatewayConnection, requireCredential: boolean): Record<string, string> {
    if (connection.spec.noAuth && isLoopback(connection.allowed.host)) {
      return { accept: OUTBOUND_ACCEPT, "content-type": OUTBOUND_CONTENT_TYPE };
    }
    const headers = this.authHeaders(connection);
    if (requireCredential && !headers.authorization) throw new GatewayError("VSH_E_GATEWAY_UNAUTHORIZED", "未取得连接凭据");
    return { ...headers, accept: OUTBOUND_ACCEPT, "content-type": OUTBOUND_CONTENT_TYPE };
  }

  /**
   * 受控 fetch：网关独占出口。白名单不通过则根本不发请求；强制 redirect: manual；
   * 不传 agent，因此不继承任何通用代理；连接超时与流空闲超时由调用方的 signal 组合实现。
   */
  controlledFetch(
    connection: GatewayConnection,
    signal: AbortSignal,
    /** 失败码回传：Pi 把流错误折叠成 stopReason:"error"，不传出来就分不清是拒发、鉴权失败还是断流。 */
    onFailure?: (code: VshErrorCode, detail: string) => void,
    requireCredential = false,
  ): FetchFunction {
    return async (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      const url = new URL(raw);
      const verdict = checkTarget(connection, url);
      const record = (outcome: EgressRecord["outcome"]) =>
        this.egress.push({
          connectionId: connection.spec.id,
          host: url.hostname,
          port: url.port || (url.protocol === "https:" ? "443" : "80"),
          path: url.pathname,
          method: init?.method ?? "GET",
          outcome,
          at: new Date().toISOString(),
        });

      if (!verdict.ok) {
        record("refused");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        onFailure?.(verdict.code, "目标不在白名单，请求未发出");
        throw new GatewayError(verdict.code);
      }
      if (envProxyActive()) {
        record("proxy-blocked");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        onFailure?.("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "进程启用了环境代理，请求未发出");
        throw new GatewayError(
          "VSH_E_GATEWAY_TARGET_NOT_ALLOWED",
          "检测到进程启用了环境代理（NODE_USE_ENV_PROXY、--use-env-proxy 或 setGlobalProxyFromEnv）：M0 的出口只能由网关自己控制，请求未发出",
        );
      }
      let headers: Record<string, string>;
      try {
        headers = this.buildOutboundHeaders(connection, requireCredential);
      } catch {
        record("refused");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        onFailure?.("VSH_E_GATEWAY_UNAUTHORIZED", "未取得连接凭据");
        throw new GatewayError("VSH_E_GATEWAY_UNAUTHORIZED", "未取得连接凭据");
      }
      let response: Response;
      try {
        response = await fetch(url, {
          ...init,
          // 出口头的唯一构造点：init.headers 不读也不合并，SDK 那一份进不了请求。
          headers,
          redirect: "manual",
          signal,
        });
      } catch (error) {
        const aborted = signal.aborted;
        record(aborted ? "cancelled" : /timeout/i.test(String(error)) ? "timeout" : "unreachable");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        if (aborted) throw new GatewayError("VSH_E_ENGINE_CANCELLED", "运行已取消");
        const code: VshErrorCode = /timeout/i.test(String(error)) ? "VSH_E_GATEWAY_TIMEOUT" : "VSH_E_GATEWAY_UNAVAILABLE";
        onFailure?.(code, "私网推理节点不可达或已中断");
        throw new GatewayError(code, "私网推理节点不可达或已中断");
      }
      if (response.status >= 300 && response.status < 400) {
        record("redirect-refused");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        onFailure?.("VSH_E_GATEWAY_REDIRECT_REFUSED", "不跟随重定向");
        throw new GatewayError("VSH_E_GATEWAY_REDIRECT_REFUSED", "不跟随重定向");
      }
      if (response.status === 401 || response.status === 403) {
        record("refused");
        this.options.onEgress?.(this.egress[this.egress.length - 1]!);
        onFailure?.("VSH_E_GATEWAY_UNAUTHORIZED", "推理服务鉴权失败");
        throw new GatewayError("VSH_E_GATEWAY_UNAUTHORIZED", "推理服务鉴权失败");
      }
      record("allowed");
      this.options.onEgress?.(this.egress[this.egress.length - 1]!);
      return response;
    };
  }

  /**
   * 提供给 Pi 适配层的 streamFn：模型请求只能经由本方法。
   * onFailure 把具体失败码交回调用方 —— Pi 会把流错误折叠成 stopReason:"error"，
   * 不在这里给出的话，运行终态就只剩一个笼统的「流中断」，无法区分拒发、鉴权失败与断流。
   */
  streamFnFor(connectionId: string, onFailure?: (code: VshErrorCode, detail: string) => void, onStatus?: (status:number) => void): StreamFn {
    const connection = this.connection(connectionId);
    return (model, context, options) => {
      // Pi 要求非空凭据；本机占位值只给 SDK，出口重建请求头时一律丢弃。
      const apiKey = connection.spec.noAuth ? "local-no-auth" : this.options.resolveCredential(connection.spec.credentialRef);
      if (!apiKey) {
        onFailure?.("VSH_E_GATEWAY_UNAUTHORIZED", `凭据引用 ${connection.spec.credentialRef} 未解析到凭据`);
        throw new GatewayError("VSH_E_GATEWAY_UNAUTHORIZED", `凭据引用 ${connection.spec.credentialRef} 未解析到凭据`);
      }
      const external = options?.signal;
      const controller = new AbortController();
      const abortFrom = (reason: Error) => controller.abort(reason);
      if (external?.aborted) controller.abort(external.reason);
      else external?.addEventListener("abort", () => controller.abort(external.reason), { once: true });

      // 两类超时分开计：connectTimeoutMs 只覆盖「发出请求 → 拿到响应头」，
      // streamIdleTimeoutMs 每收到一块就重置；否则一条慢而正常的长回复会被连接超时误杀。
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          onFailure?.("VSH_E_GATEWAY_TIMEOUT", "流空闲超时：上游不再产出");
          abortFrom(new Error("stream idle"));
        }, connection.spec.streamIdleTimeoutMs);
      };
      const fetchImpl: FetchFunction = async (input, init) => {
        const connectTimer = setTimeout(() => {
          onFailure?.("VSH_E_GATEWAY_TIMEOUT", "连接超时：未取得响应头");
          abortFrom(new Error("connect timeout"));
        }, connection.spec.connectTimeoutMs);
        try {
          const inner = this.controlledFetch(connection, controller.signal, onFailure, true);
          const response = await inner(input, init);
          if (!controller.signal.aborted) onStatus?.(response.status);
          if (!response.body) return response;
          armIdle();
          // 手动逐块读而不是 pipeThrough：只有在这一层才分得清「上游中途断开」与「根本连不上」。
          // 两者错误码不同，而规划 §2 要求断线时明确失败、不回退、不重试。
          const reader = response.body.getReader();
          // Pi 收到 [DONE] 后可能提前取消，不能再关闭已取消的流或报告断线。
          let cancelled = false;
          const tracked = new ReadableStream<Uint8Array>({
            async pull(ctrl) {
              try {
                const { value, done } = await reader.read();
                if (cancelled) return;
                if (done) {
                  if (idleTimer) clearTimeout(idleTimer);
                  ctrl.close();
                } else {
                  armIdle();
                  ctrl.enqueue(value);
                }
              } catch (error) {
                if (idleTimer) clearTimeout(idleTimer);
                if (cancelled) return;
                if (!controller.signal.aborted) onFailure?.("VSH_E_GATEWAY_STREAM_INTERRUPTED", "上游在流中途断开");
                ctrl.error(error);
              }
            },
            cancel(reason) {
              cancelled = true;
              if (idleTimer) clearTimeout(idleTimer);
              return reader.cancel(reason);
            },
          });
          return new Response(tracked, { status: response.status, statusText: response.statusText, headers: response.headers });
        } finally {
          clearTimeout(connectTimer);
          if (controller.signal.aborted && idleTimer) clearTimeout(idleTimer);
        }
      };

      const requestOptions = { ...options, apiKey, signal: controller.signal, maxRetries: 0, fetch: fetchImpl };
      return connection.spec.protocol === "openai-responses"
        ? streamResponses(model as Model<"openai-responses">, context, requestOptions)
        : streamCompletions(model as Model<"openai-completions">, context, requestOptions);
    };
  }

  /** 发现只用临时端点，不注册或替换同名连接。响应体按解压后的实际字节计限。 */
  async discoverModels(spec: ModelConnectionSpec): Promise<string[]> {
    if (!URL.canParse(spec.baseUrl)) throw new GatewayError("VSH_E_GATEWAY_TARGET_NOT_ALLOWED", "连接地址无效");
    const connection = parseConnection(spec);
    const endpoint = new URL(spec.baseUrl);
    endpoint.pathname = `${connection.allowed.pathnamePrefix}/models`;
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), spec.connectTimeoutMs);
    try {
      const response = await this.controlledFetch(connection, controller.signal, undefined, true)(endpoint.href, { method: "GET" });
      clearTimeout(timer);
      if (!response.ok || !response.body) throw new GatewayError("VSH_E_GATEWAY_UNAVAILABLE", `模型列表请求失败（HTTP ${response.status}）`);
      // 限制整个列表的读取时间，避免上游靠持续少量发送无限占用连接。
      timer = setTimeout(() => controller.abort(), spec.streamIdleTimeoutMs);
      const bytes = new Uint8Array(2 * 1024 * 1024);
      let size = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.byteLength > bytes.length) throw new GatewayError("VSH_E_GATEWAY_UNAVAILABLE", "模型列表超过大小限制");
        bytes.set(value, size);
        size += value.byteLength;
      }
      let result;
      try {
        result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
      } catch {
        throw new GatewayError("VSH_E_GATEWAY_UNAVAILABLE", "模型列表不是有效 JSON，请检查 /models 地址");
      }
      if (!Array.isArray(result?.data)) throw new GatewayError("VSH_E_GATEWAY_UNAVAILABLE", "模型列表格式无效");
      const ids = new Set<string>();
      for (const row of result.data) {
        if (typeof row?.id !== "string") continue;
        const id = row.id.trim();
        if (id && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id)) ids.add(id);
        if (ids.size === 5000) break;
      }
      return [...ids];
    } catch (error) {
      if (controller.signal.aborted) throw new GatewayError("VSH_E_GATEWAY_TIMEOUT", "获取模型列表超时");
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("VSH_E_GATEWAY_UNAVAILABLE", "读取模型列表失败");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** 连接测试：只走一次已批准的模型列表/健康路径，不改配置、不落正文。 */
  async probe(connectionId: string): Promise<{ ok: boolean; code?: VshErrorCode }> {
    const connection = this.connection(connectionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), connection.spec.connectTimeoutMs);
    try {
      const response = await this.controlledFetch(connection, controller.signal)(
        new URL(connection.allowed.pathnamePrefix + "/models", connection.spec.baseUrl).href,
        // 不传 headers：外发头由 controlledFetch 里那个唯一构造点负责。
        { method: "GET" },
      );
      return { ok: response.ok };
    } catch (error) {
      return { ok: false, code: error instanceof GatewayError ? error.code : "VSH_E_GATEWAY_UNAVAILABLE" };
    } finally {
      clearTimeout(timer);
    }
  }

  private authHeaders(connection: GatewayConnection): Record<string, string> {
    const apiKey = this.options.resolveCredential(connection.spec.credentialRef);
    return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  }
}
