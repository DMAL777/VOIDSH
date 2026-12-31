/**
 * 工具调度：Pi 只提出工具请求，由宿主独占授权与执行（规划 §2 执行与持久化约束）。
 * 具体工具实现通过注入的 executor 委托，core 本身不触碰文件系统或网络。
 */
import type { AuthorizationRequest, AuthorizationDecision, CallId, Capability, RequestId, RunId, ToolDescriptor, VshErrorCode } from "@voidsh/contracts";
import { AuthorizationBroker, normalizeTarget } from "@voidsh/policy";
import type { RunRegistry } from "./run-registry.ts";

export interface ToolExecutionContext {
  runId: RunId;
  callId: CallId;
  signal: AbortSignal;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<{ ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode }>;

/** 从参数里取规范化目标；工具实现必须复用同一口径，否则授权摘要会漂移。 */
export type TargetResolver = (args: Record<string, unknown>) => string;

export interface RegisteredTool extends ToolDescriptor {
  execute: ToolExecutor;
  /** 需要用户批准的工具登记解析器，用于生成待授权请求。 */
  resolveTarget?: TargetResolver;
  beforeApproval?: (ctx: ToolExecutionContext, args: Record<string, unknown>) => Promise<void>;
  preview?: (request: AuthorizationRequest, args: Record<string, unknown>) => string;
}

export interface DispatchResult {
  callId: CallId;
  ok: boolean;
  content: string;
  errorCode?: VshErrorCode;
  denied?: Capability | VshErrorCode;
}

const FILE_TOOLS: ReadonlySet<string> = new Set(["file.read", "file.list", "file.search", "file.check", "file.write.new", "file.write.overwrite", "file.edit"]);

interface PendingAuthorization {
  request: AuthorizationRequest;
  resolve: (decision: AuthorizationDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 等待方拿到的就是这条 promise：同一请求 id 再次等待时复用它，不再挂第二个 resolver。 */
  promise: Promise<AuthorizationDecision>;
  /** 申请到达时即生成的预览文本（不存 args 引用）；只随 GET 预览响应返回，绝不入事件/日志/快照。 */
  preview?: string;
}

export class ToolDispatcher {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly authWaits = new Map<string, { signal: AbortSignal; handler: () => void }>();
  private readonly authTtlMs: number;
  private readonly cleanups = new Set<(runId: RunId) => void>();

  get waitingCount(): number { return this.authWaits.size; }

  onRelease(cleanup: (runId: RunId) => void): void {
    this.cleanups.add(cleanup);
  }

  async prepareCall(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const prepare = this.tools.get(name)?.beforeApproval;
    if (prepare) await prepare({ runId, callId, signal }, args);
    if (signal.aborted) return null;
    return this.prepareAuthorization(runId, callId, name, args);
  }

  decide(requestId: string, decision: Extract<AuthorizationDecision, "approved" | "denied">): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (!this.auth.decide(requestId, decision === "approved")) {
      // policy 判定这条决定无效（迟到的批准）：本地等待也必须拆掉，否则工具钩子会挂到超时。
      this.detachWait(requestId);
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.resolve("expired");
      return false;
    }
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    // 决定在用户点下这一刻就入账：等引擎回调再记会被取消抢先——run 已封终态时
    // authorization_decided 会被当迟到写入拒收，叙述里只剩 authorization_required（审计缺一环）。
    // 引擎随后回调 settle 时由 core 的去重集合挡掉，不会记第二条。
    this.settle(entry.request.runId, requestId, decision);
    this.detachWait(requestId);
    entry.resolve(decision);
    return true;
  }

  /**
   * 按 run 列出待授权请求。HTTP 侧的 pending 属于某个 run 的快照，
   * 跨 run 混在一起会让 WebUI 把 A 的批准点到 B 头上。
   */
  pendingAuthorizations(runId: RunId): AuthorizationRequest[] {
    return [...this.pending.values()].filter((entry) => entry.request.runId === runId).map((entry) => entry.request);
  }

  /**
   * 审批内存预览：只在请求仍 pending（未决定、未过期）期间可取，其余情形返回 null。
   * 内容取自引擎随申请递来的 args，仅随 GET 预览响应返回，绝不写入事件、日志或快照。
   */
  authorizationPreview(requestId: string): string | null {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return null;
    // 定时器可能滞后：显式判过期，不依赖到期回调已把条目删掉。
    if (Date.now() >= Date.parse(entry.request.expiresAt)) return null;
    return entry.preview ?? null;
  }
  /**
   * 等一次用户决定。三条硬边界：
   * - 已经取消的 run 不再挂新的等待（否则钩子会挂到 TTL）；
   * - 同一请求 id 的并发等待复用同一条 promise：不覆盖旧 resolver，也不会出现两次执行；
   * - 已被决定或已过期的请求直接按 denied 收口，能不能执行仍由 policy 的一次性判定把关。
   */
  waitForAuthorization(request: AuthorizationRequest, runId: RunId, signal: AbortSignal, args: Record<string, unknown>): Promise<AuthorizationDecision> {
    if (signal.aborted) return Promise.resolve("denied");
    const waiting = this.pending.get(request.id);
    if (waiting) return waiting.promise;
    if (!this.auth.peekPending(request.id)) return Promise.resolve("denied");

    let resolveWaiter: (decision: AuthorizationDecision) => void = () => {};
    const promise = new Promise<AuthorizationDecision>((resolve) => {
      resolveWaiter = resolve;
    });
    let settled = false;
    const finish = (decision: AuthorizationDecision): void => {
      if (settled) return;
      settled = true;
      resolveWaiter(decision);
    };
    const timer = setTimeout(() => {
      // 到期：不写入决定，让 policy 的 check 自行判过期；钩子侧以 expired 结束等待。
      this.pending.delete(request.id);
      finish("expired");
    }, this.authTtlMs);
    this.pending.set(request.id, { request, resolve: finish, timer, promise });
    this.pending.get(request.id)!.preview = this.tools.get(request.operation)?.preview?.(request, args) ?? request.normalizedTarget;
    // 运行被取消时不该让工具钩子永远挂着。监听必须随等待一起拆：
    // 决定之后信号还在（同一个 run 的后续等待会复用这条 signal），留着监听就是每次调用攒一个。
    const handler = (): void => this.settlePendingFor(runId, "denied");
    signal.addEventListener("abort", handler, { once: true });
    this.authWaits.set(request.id, { signal, handler });
    promise.finally(() => this.detachWait(request.id)).catch(() => {});
    return promise;
  }

  settlePendingFor(runId: RunId, decision: AuthorizationDecision): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.request.runId !== runId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.detachWait(id);
      // 决定必须由 core 的入账点发出去（ToolDispatcher.settle 是决定事件的唯一发布点）：
      // 少这一步，取消路径上的叙述只剩 authorization_required，审计里看不到这次拒绝。
      // 等待方随后同步拿到同一个决定，引擎再回调 settle 会被去重，不会记第二条。
      this.settle(runId, id, decision);
      entry.resolve(decision);
    }
    this.settlePublishedWithoutWait(runId, decision);
  }

  /**
   * 还有一类等待收不掉：policy 已登记、core 已把 authorization_required 入账，但宿主这边
   * 还没把等待登记进 pending —— 界面在 required 到达的那一刻（同一轮同步回调里）就点取消，
   * 正好落在这个窗口。不补这一刀，叙述里就是 required → notice → run_finished，
   * 审计看不到这次拒绝；把决定留到引擎回调再记又会被终态挡掉。
   *
   * 判据只用已入账的叙述：required 出现过、decided 没出现过，才补决定。
   * 从未申请过授权、或还没发出 required 的调用一律不凭空补一条决定事件。
   * policy 侧那条待决不用这里清：cancel/dispose 紧接着的 auth.revokeAll 会把它撤掉。
   */
  private settlePublishedWithoutWait(runId: RunId, decision: AuthorizationDecision): void {
    const open = new Set<string>();
    for (const { event } of this.runs.since(runId, 0)) {
      // required 事件带的是整份请求快照（request.id），decided 带的才是 requestId。
      if (event.type === "authorization_required") open.add(event.request.id);
      else if (event.type === "authorization_decided") open.delete(event.requestId);
    }
    if (open.size === 0) return;
    for (const request of this.auth.pendingForRun(runId)) {
      // 已由上面按等待收口的（有 resolver 要叫醒）不重复处理；没发过 required 的不能凭空补决定。
      if (this.pending.has(request.id) || !open.has(request.id)) continue;
      this.settle(runId, request.id, decision);
    }
  }

  settleAll(decision: AuthorizationDecision): void {
    // 兜底拆掉仍挂在宿主上的等待：也走 core 的入账点，不能只 resolve 而漏掉决定事件。
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.detachWait(id);
      this.settle(entry.request.runId, id, decision);
      entry.resolve(decision);
    }
  }

  /**
   * 同步拆掉某次授权等待在 abort 信号上的监听与登记。
   * 只靠 promise 的 finally 不够：那是微任务，取消/dispose 之后立刻检查仍会看到残留。
   */
  private detachWait(requestId: string): void {
    const hook = this.authWaits.get(requestId);
    if (!hook) return;
    hook.signal.removeEventListener("abort", hook.handler);
    this.authWaits.delete(requestId);
  }

  private readonly tools = new Map<string, RegisteredTool>();

  private readonly runs: RunRegistry;
  private readonly auth: AuthorizationBroker;

  /**
   * 按 run 记账，run 结束就整段释放：
   * - required：已发布过 authorization_required 的请求 id，重复申请不再发第二条；
   * - decided：已发布过 authorization_decided 的请求 id —— 一条请求只记【一次用户决定】，
   *   之后 policy 侧的失配/过期/重放都不得再往事件流里写第二条决定（那是系统伪造的用户意志）。
   */
  private readonly published = new Map<RunId, { required: Set<RequestId>; decided: Set<RequestId> }>();

  // 约定：不用 TS 参数属性（Node 的 strip-only 模式不支持），见 docs/PROGRESS.md §3 D5。
  constructor(runs: RunRegistry, auth: AuthorizationBroker, ttlMs = 120_000) {
    this.authTtlMs = ttlMs;
    this.runs = runs;
    this.auth = auth;
  }

  private book(runId: RunId): { required: Set<RequestId>; decided: Set<RequestId> } {
    let entry = this.published.get(runId);
    if (!entry) {
      entry = { required: new Set(), decided: new Set() };
      this.published.set(runId, entry);
    }
    return entry;
  }

  /** run 收尾（完成、失败、取消、销毁）时调用：去重集合不得跨 run 残留或无限增长。 */
  releaseRun(runId: RunId): void {
    this.auth.releaseRun(runId);
    this.published.delete(runId);
    for (const cleanup of this.cleanups) cleanup(runId);
  }

  register(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
  }

  descriptors(): ToolDescriptor[] {
    return [...this.tools.values()].map(({ name, description, parameters, capability }) => ({
      name,
      description,
      parameters,
      capability,
    }));
  }

  /** 审批前查模型原始参数，防止 schema 强转掩盖非法输入。 */
  validateRawArgs(tool: string, rawArgs: Record<string, unknown>): string | undefined {
    if (FILE_TOOLS.has(tool) && (!Object.hasOwn(rawArgs, "path") || typeof rawArgs.path !== "string")) {
      return "path 必填且必须是字符串：缺失或非字符串一律拒绝";
    }
    if (tool === "file.search" && (!Object.hasOwn(rawArgs, "query") || typeof rawArgs.query !== "string")) {
      return "query 必填且必须是字符串：缺失或非字符串一律拒绝";
    }
    if (tool === "file.read") {
      const rawOffset = rawArgs.offset;
      if (rawOffset !== undefined && (typeof rawOffset !== "number" || !Number.isSafeInteger(rawOffset) || rawOffset < 1)) {
        return "offset 必须是正安全整数行号（1 起始）";
      }
      const rawLimit = rawArgs.limit;
      if (rawLimit !== undefined && (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1)) {
        return "limit 必须是正安全整数行数";
      }
    }
    if ((tool === "file.write.new" || tool === "file.write.overwrite") && typeof rawArgs.content !== "string") {
      return "content 必填且必须是字符串（显式空串合法）：缺失或非字符串一律拒绝";
    }
    if (tool === "file.edit" && (typeof rawArgs.oldText !== "string" || typeof rawArgs.newText !== "string")) {
      return "oldText/newText 必填且必须是字符串（newText 显式空串合法）：缺失或非字符串一律拒绝";
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** 生成待授权请求（只读能力不申请，直接放行）。返回 null 表示无需人工批准。 */
  prepareAuthorization(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>) {
    const tool = this.tools.get(name);
    if (!tool) return null;
    // 调用意图与授权申请只在宿主这一处发布，引擎不得重复（规划 §2：授权与执行由宿主独占）。
    this.runs.publish(runId, { type: "tool_requested", runId, callId, tool: name, argsSummary: summarize(args) });
    if (tool.capability === "file.read") return null;
    const target = tool.resolveTarget ? tool.resolveTarget(args) : "";
    const request = this.auth.createRequest({
      runId,
      callId,
      capability: tool.capability,
      operation: tool.name,
      normalizedTarget: normalizeTarget(target),
      args,
    });
    // 同一 (runId, callId) 的重复申请复用第一次的请求快照，事件也只发一次；
    // 否则重复申请就能刷掉已有决定，或在事件流里造出第二条待授权。
    const book = this.book(runId);
    if (!book.required.has(request.id)) {
      book.required.add(request.id);
      this.runs.publish(runId, { type: "authorization_required", runId, request });
    }
    return request;
  }

  /**
   * 记录用户的决定。引擎拿到决定后必须回调这里：少了这一步，
   * 用户拒绝就在事件流里完全不可见（只剩 authorization_required），审计缺一环。
   * 决定事件的唯一发布点仍是本类，引擎不得自己发。requestId 必须是真实请求 id：
   * 用 callId 拼出来的假 id 会让 UI 点到的请求与实际记入审计的请求不是同一条。
   */
  settle(runId: RunId, requestId: RequestId, decision: AuthorizationDecision): void {
    this.publishDecision(runId, requestId, decision);
  }

  private publishDecision(runId: RunId, requestId: RequestId, decision: AuthorizationDecision): void {
    const book = this.book(runId);
    // 一条请求只记【一次】用户决定：之后的失配、过期、重放都是系统的执行判定，
    // 只能以工具失败的形式出现，不能再写成第二条 authorization_decided。
    if (book.decided.has(requestId)) return;
    book.decided.add(requestId);
    this.runs.publish(runId, { type: "authorization_decided", runId, requestId, decision });
  }

  async execute(
    runId: RunId,
    callId: CallId,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<DispatchResult> {
    // 执行前先深拷贝普通参数：最终校验与真正执行共用同一快照。调用已经排下去、
    // 异步 executor 稍后才读参数时，上游再改原对象也不能改变实际落盘的内容。
    const snapshot = snapshotArgs(args);
    const tool = this.tools.get(name);
    if (!tool) {
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: "未注册的工具" });
      return { callId, ok: false, content: "未注册的工具", errorCode: "VSH_E_TOOL_UNKNOWN", denied: "VSH_E_TOOL_UNKNOWN" };
    }

    if (tool.capability !== "file.read") {
      const target = tool.resolveTarget ? tool.resolveTarget(snapshot) : "";
      const outcome = this.auth.check({
        runId,
        callId,
        capability: tool.capability,
        operation: tool.name,
        normalizedTarget: normalizeTarget(target),
        args: snapshot,
      });
      if (outcome.kind === "deny") {
        const code: VshErrorCode =
          outcome.decision === "mismatch"
            ? "VSH_E_POLICY_ARG_MISMATCH"
            : outcome.decision === "expired"
              ? "VSH_E_POLICY_EXPIRED"
              : "VSH_E_POLICY_DENIED";
        // 重放、过期、失配一律以【工具失败】呈现：它们不是用户的新决定，不发 authorization_decided
        // （决定事件只有 settle() 一个发布点）。从未申请过的调用更没有可引用的请求，造 id 会让审计指向不存在的条目。
        const reason = denySummary(outcome.decision);
        this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: reason });
        this.runs.publish(runId, { type: "notice", runId, level: "warn", code });
        return { callId, ok: false, content: reason, errorCode: code, denied: code };
      }
      // 用户的批准决定已由 settle() 记过一次，这里不再重复发布 authorization_decided。
    }

    if (signal.aborted) {
      return { callId, ok: false, content: "已取消", errorCode: "VSH_E_ENGINE_CANCELLED" };
    }

    try {
      const result = await tool.execute(snapshot, { runId, callId, signal });
      this.runs.publish(runId, {
        type: "tool_finished",
        runId,
        callId,
        ok: result.ok,
        summary: result.summary ?? (result.ok ? "完成" : "失败"),
      });
      return {
        callId,
        ok: result.ok,
        content: result.content,
        ...(result.errorCode ? { errorCode: result.errorCode, denied: result.errorCode } : {}),
      };
    } catch (error) {
      const aborted = signal.aborted;
      const code: VshErrorCode = aborted ? "VSH_E_ENGINE_CANCELLED" : "VSH_E_TOOL_FAILED";
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: aborted ? "已取消" : "执行失败" });
      this.runs.publish(runId, { type: "notice", runId, level: "warn", code });
      return { callId, ok: false, content: aborted ? "已取消" : "执行失败", errorCode: code, denied: code };
    }
  }
}

/**
 * 参数快照：普通对象/数组递归复制，标量原样带走。Pi 递来的参数是 JSON 形状，
 * 复制之后上游再怎么改原对象，本次校验与执行看到的都是同一份。
 */
function snapshotArgs(args: Record<string, unknown>): Record<string, unknown> {
  return clonePlain(args) as Record<string, unknown>;
}

function clonePlain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const proto = Object.getPrototypeOf(value) as object | null;
  // 非普通对象（Date、Map、class 实例）不来自 JSON 参数：按引用带过去，不做假复制。
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = clonePlain(item);
  return out;
}

/** 拒绝原因的对外措辞：区分失配、过期与未授权/重放，便于把失败种类回传给模型。 */
function denySummary(decision: AuthorizationDecision | undefined): string {
  if (decision === "mismatch") return "参数与批准时不一致";
  if (decision === "expired") return "授权已过期";
  return "未获授权";
}

/** 可能承载正文的参数名：摘要里只报长度，绝不落正文（规划：事件与日志不记正文）。oldText/newText 是 file.edit 的正文对，query 是检索词（可能来自敏感片段），同等待遇。 */
const BODY_PARAM = /^(content|text|body|data|html|markdown|prompt|oldtext|newtext|query)$/i;

/** 参数摘要：只保留必要字段，避免把正文写进事件与日志。 */
export function summarize(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      if (BODY_PARAM.test(key)) {
        parts.push(`${key}=<${Buffer.byteLength(value, "utf8")} 字节，正文不写入事件>`);
        continue;
      }
      parts.push(`${key}=${value.length > 60 ? `${value.slice(0, 60)}…(${value.length}字)` : value}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(", ") || "（无参数）";
}
