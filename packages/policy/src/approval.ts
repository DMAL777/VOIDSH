import type { AuthorizationRequest, AuthorizationDecision, RunId, RequestId, CallId, Capability, SequencedEvent, VshEvent } from "@voidsh/contracts";
import type { AuthorizationBroker } from "./index.ts";

export type ApprovalMode = "ask" | "never";
export interface Action {
  runId: RunId;
  callId: CallId;
  operation: string;
  capability: Capability;
  normalizedTarget: string;
  external: boolean;
}
export interface PolicyDecision { decision: 'allow'|'ask'|'deny'; reason: string }
export type PolicyHook = (action: Readonly<Action & { sessionId: string }>) => PolicyDecision;
export type ApprovalRule = (action: Readonly<Action & { sessionId: string }>) => "ask" | "deny" | undefined;
interface Events {
  get(id: RunId): { sessionId: string } | undefined;
  publish(id: RunId, event: VshEvent): unknown;
  since(id: RunId, seq: number): SequencedEvent[];
}

interface PendingAuthorization {
  request: AuthorizationRequest;
  resolve: (decision: AuthorizationDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 等待方拿到的就是这条 promise：同一请求 id 再次等待时复用它，不再挂第二个 resolver。 */
  promise: Promise<AuthorizationDecision>;
  /** 申请到达时即生成的预览文本（不存 args 引用）；只随 GET 预览响应返回，绝不入事件/日志/快照。 */
  preview?: string;
}

export class ApprovalService {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly authWaits = new Map<string, { signal: AbortSignal; handler: () => void }>();
  private readonly authTtlMs: number;
  get waitingCount(): number { return this.authWaits.size; }
  private readonly runs: Events;
  private readonly auth: AuthorizationBroker;
  /**
   * 按 run 记账，run 结束就整段释放：
   * - required：已发布过 authorization_required 的请求 id，重复申请不再发第二条；
   * - decided：已发布过 authorization_decided 的请求 id —— 一条请求只记【一次用户决定】，
   *   之后 policy 侧的失配/过期/重放都不得再往事件流里写第二条决定（那是系统伪造的用户意志）。
   */
  private readonly published = new Map<RunId, { required: Set<RequestId>; decided: Set<RequestId> }>();

  // 约定：不用 TS 参数属性（Node 的 strip-only 模式不支持），见 docs/PROGRESS.md §3 D5。
  constructor(runs: Events, auth: AuthorizationBroker, ttlMs = 120_000) {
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
    this.automatic.delete(runId);
    this.auth.releaseRun(runId);
    this.published.delete(runId);
    this.restrictions.delete(runId);
  }

  private readonly automatic = new Map<RunId, Set<CallId>>();
  private provider?: PolicyHook;
  // 嵌入方沿用原审批服务。托管宿主仅在装配期间绑定一次，热更由服务自身负责。
  bindProvider(provider: PolicyHook) {
    if (this.provider || typeof provider !== 'function') throw Error('invalid policy binding');
    this.provider = provider;
  }
  private readonly rules = new Set<ApprovalRule>();
  private readonly modes = new Map<string, ApprovalMode>();

  setPolicy(sessionId: string, mode: ApprovalMode): void {
    this.modes.set(sessionId, mode);
  }

  register(rule: ApprovalRule): () => void {
    this.rules.add(rule);
    return () => { this.rules.delete(rule); };
  }

  // 准备、申请和执行共享同一调用的最严限制。批准只由 broker 兑现，不能解除策略拒绝。
  private readonly restrictions = new Map<RunId, Map<CallId, "ask" | "deny">>();

  evaluate(action: Action): "allow" | "ask" | "deny" {
    const { runId, callId } = action;
    let calls = this.restrictions.get(runId);
    if (!calls) this.restrictions.set(runId, calls = new Map());
    const previous = calls.get(callId);
    if (previous === "deny") return "deny";
    const choice = this.evaluateRules(action, previous === "ask");
    // 规则内部也可能触发求值，不能用外层返回值覆盖内层拒绝。
    const current = calls.get(callId);
    if (current === "deny" || choice === "allow") return current ?? choice;
    calls.set(callId, choice);
    return choice;
  }

  // 异常和非约定返回值都不放行，never 只拒绝需要审批的动作。
  private evaluateRules(action: Action, alreadyRequired: boolean): "allow" | "ask" | "deny" {
    const sessionId = this.runs.get(action.runId)?.sessionId ?? action.runId;
    const input = Object.freeze({ ...action, sessionId });
    const sensitive = action.external || action.capability !== 'file.read';
    let ask = alreadyRequired || action.capability === 'pi.approval';
    if (this.provider) {
      try {
        const result = this.provider(input);
        if (result instanceof Promise) { void result.catch(() => {}); return 'deny'; }
        const {decision, reason} = result;
        if (typeof reason !== 'string' || !reason.trim()) return 'deny';
        if (decision === 'ask') ask = true;
        else if (decision !== 'allow') return 'deny';
      } catch { return 'deny'; }
    } else ask ||= sensitive;
    if (this.modes.has(sessionId)) ask ||= sensitive;
    const mode = this.modes.get(sessionId) ?? "ask";
    if (ask && mode !== "ask") return "deny";
    try {
      for (const rule of this.rules) {
        const result = rule(input);
        if (result === "ask") ask = true;
        else if (result !== undefined) return "deny";
      }
    } catch { return "deny"; }
    return !ask ? "allow" : mode === "ask" ? "ask" : "deny";
  }

  request(action: Action, args: Record<string, unknown>) {
    const choice = this.evaluate(action);
    if (choice !== 'ask') {
      // 自动执行也先绑定目标、参数、时限和一次性槽，不发布虚假的人工批准事件。
      if (choice === 'allow' && this.provider && (action.external || action.capability !== 'file.read') && !this.auth.hasSlot(action.runId, action.callId)) {
        const ticket = this.auth.createRequest({ ...action, args });
        this.auth.decide(ticket.id, true);
        const ids=this.automatic.get(action.runId) ?? new Set<CallId>();
        ids.add(action.callId);
        this.automatic.set(action.runId,ids);
      }
      return null;
    }
    const { runId } = action;
    const request = this.auth.createRequest({ ...action, args });
    // 同一 (runId, callId) 的重复申请复用第一次的请求快照，事件也只发一次；
    // 否则重复申请就能刷掉已有决定，或在事件流里造出第二条待授权。
    const book = this.book(runId);
    if (!book.required.has(request.id)) {
      book.required.add(request.id);
      this.runs.publish(runId, { type: "authorization_required", runId, request });
    }
    return request;
  }

  authorize(action: Action, args: Record<string, unknown>) {
    const choice = this.evaluate(action);
    if (choice === "deny") return { kind: "deny", decision: "denied" } as const;
    if (choice === 'allow' && !this.auth.hasSlot(action.runId, action.callId) &&
        (!this.provider || (!action.external && action.capability === 'file.read'))) return { kind: 'allow' } as const;
    if (choice === 'ask' && this.automatic.get(action.runId)?.has(action.callId)) return { kind:'deny', decision:'denied' } as const;
    return this.auth.check({ ...action, args });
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
    // 引擎随后回调 settle 时由 审批层的去重集合挡掉，不会记第二条。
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
  waitForAuthorization(request: AuthorizationRequest, runId: RunId, signal: AbortSignal, preview: () => string): Promise<AuthorizationDecision> {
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
    this.pending.get(request.id)!.preview = preview();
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
      // 决定必须由 审批层的入账点发出去（ApprovalService.settle 是决定事件的唯一发布点）：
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
    // 兜底拆掉仍挂在宿主上的等待：也走 审批层的入账点，不能只 resolve 而漏掉决定事件。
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
}
