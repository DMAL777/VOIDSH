/**
 * Cordis 服务：VoidSH 运行时的组合根。
 *
 * 验收要求「最小 Cordis 服务驱动 Pi」（规划 §5 M0）。这里的分工：
 * - ModelGateway 提供 streamFn（模型出口独占，见 §2 私网推理 API 契约）；
 * - PiEngine 只跑 agent loop 并映射事件；
 * - ToolDispatcher + AuthorizationBroker 决定「能不能执行」；
 * - FileTools 是唯一碰 fs 的地方。
 * 四者互不持有对方越界的能力：引擎拿不到凭据，core 拿不到 fs。
 */
import { Service } from "@deepseek-ai/cordis";
import type { Context } from "@deepseek-ai/cordis";
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  ChatMessage,
  ModelConnectionSpec,
  RunId,
  RunStatus,
  SequencedEvent,
  SessionId,
  VshErrorCode,
  VshEvent,
} from "@voidsh/contracts";
import { RunRegistry, ToolDispatcher } from "@voidsh/core";
import { LocalStore } from "./session-store.ts";
import { AuthorizationBroker } from "@voidsh/policy";
import { PiEngine } from "@voidsh/engine-pi";
import type { EnginePorts, RunOutcome } from "@voidsh/engine-pi";
import { ModelGateway } from "@voidsh/model-gateway";
import type { EgressRecord } from "@voidsh/model-gateway";
import { FileTools } from "./file-tools.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    vsh: VshRuntime;
  }
}

export interface RuntimeConfig {
  connection: ModelConnectionSpec;
  /**
   * 额外已批准连接。M0 用它注册同一 mock 节点上的场景端点（工具、重定向、断流、鉴权失败），
   * 好让网关与引擎走完全相同的代码路径；真实部署按需注册，不会自动发现。
   */
  extraConnections?: ModelConnectionSpec[];
  fileRoots: string[];
  backupDir: string;
  /** S03 本地会话存储目录：显式工作根下、工具 fileRoots 之外（task-30）。未传保持原内存行为。 */
  storeDir?: string;
  /** S04（task-31）：显式只读演示（VSH_DEMO_READONLY=1）——注册表与模型声明都只有 file.read。 */
  readOnlyDemo?: boolean;
  systemPrompt?: string;
}

interface PendingAuthorization {
  request: AuthorizationRequest;
  resolve: (decision: AuthorizationDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 等待方拿到的就是这条 promise：同一请求 id 再次等待时复用它，不再挂第二个 resolver。 */
  promise: Promise<AuthorizationDecision>;
}

interface ActiveRun {
  engine: PiEngine;
  controller: AbortController;
  session: SessionId;
}

/** 运行时已随所属上下文释放：旧引用不得再开新运行（带 code，供调用方分类）。 */
export class RuntimeUnavailableError extends Error {
  readonly code: VshErrorCode = "VSH_E_ENGINE_UNAVAILABLE";
  constructor(message = "runtime is no longer available") {
    super(message);
    this.name = "RuntimeUnavailableError";
  }
}

export class VshRuntime extends Service {
  readonly runs = new RunRegistry();
  readonly sessions: LocalStore;
  private readonly auth: AuthorizationBroker;
  private readonly dispatcher: ToolDispatcher;
  private readonly gateway: ModelGateway;
  private readonly files: FileTools;
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly active = new Map<RunId, ActiveRun>();
  /** 授权等待登记：用于确认等待收尾后 abort 监听已拆掉（不留到 TTL）。 */
  private readonly authWaits = new Map<string, { signal: AbortSignal; handler: () => void }>();
  /** 正在处理取消：终态派发的订阅者回调里再调 cancel 不会重入这套收口。 */
  private readonly canceling = new Set<RunId>();
  private counter = 0;
  /** 单次授权有效期：过期后必须重新申请，不沿用旧批准。 */
  private readonly authTtlMs = 120_000;
  /** 已随所属上下文释放：dispose 幂等、startRun 拒绝旧引用重启。 */
  private disposed = false;

  private readonly config: RuntimeConfig;

  // 约定：不用 TS 参数属性（strip-only 不支持），见 docs/PROGRESS.md §3 D5。
  constructor(ctx: Context, config: RuntimeConfig) {
    super(ctx, "vsh");
    this.config = config;
    this.sessions = new LocalStore(config.storeDir);
    // 强杀后恢复（task-30）：journal 里未收尾的 run 标 failed+明确中断文案（QA 中检），
    // 已完成 run 恢复终态与合成回复事件供旧运行查询；一律不重放授权/工具。
    for (const [runId, entry] of Object.entries(this.sessions.journal())) {
      this.runs.create(runId, entry.sessionId);
      const reply = entry.assistantText;
      if (reply !== undefined && reply !== "") {
        // 合成回复事件对：restart 后 old.events 含回复（QA 断言）。
        const messageId = `${runId}-recovered`;
        this.publish({ type: "message_start", runId, messageId });
        this.publish({ type: "text_delta", runId, messageId, delta: reply });
        this.publish({ type: "message_end", runId, messageId, stopReason: "stop" });
      }
      const st = entry.status;
      if (st === "succeeded" || st === "failed" || st === "cancelled") {
        this.runs.finish(runId, st, entry.reason);
      } else {
        this.publish({ type: "notice", runId, level: "warn", code: "VSH_E_ENGINE_UNAVAILABLE", detail: "进程重启，遗留运行已中断，未重放" });
        this.runs.finish(runId, "failed", "VSH_E_ENGINE_UNAVAILABLE");
      }
    }
    this.auth = new AuthorizationBroker({ ttlMs: this.authTtlMs });
    this.dispatcher = new ToolDispatcher(this.runs, this.auth);
    this.gateway = new ModelGateway({
      // M0：凭据引用从环境变量解析。规划要求接系统凭据库且不落日志 —— 见 docs/PROGRESS.md §5 未测项。
      resolveCredential: (ref) => process.env[ref],
    });
    this.gateway.addConnection(config.connection);
    for (const spec of config.extraConnections ?? []) this.gateway.addConnection(spec);
    this.files = new FileTools({ roots: config.fileRoots, backupDir: config.backupDir }, (notice) => {
      this.publish({ type: "file_change", runId: notice.runId, callId: notice.callId, kind: notice.kind, target: notice.target, bytes: notice.bytes, recoverable: notice.recoverable });
    });
    for (const descriptor of this.files.descriptors()) {
      // 只读演示：注册表只收 file.read，写入工具不可调用也不向模型声明（同一来源）。
      if (this.config.readOnlyDemo && descriptor.name !== "file.read") continue;
      this.dispatcher.register({
        ...descriptor,
        resolveTarget: this.files.resolveTarget,
        execute: (args, ctx2) => this.files.execute(descriptor.name, args, ctx2),
      });
    }
    // 所属上下文（fiber）释放时自动关闭本运行时：Cordis 4.3 的 effect 清理随所属 fiber 触发，
    // 只卸载子 fiber 也会走到这里；dispose 幂等，重复触发不二次收口。
    this.ctx.effect(() => () => this.dispose());
  }

  // ---- 查询接口（WebUI 与测试共用） ----

  egress(): readonly EgressRecord[] {
    return this.gateway.egress;
  }

  connections() {
    // 只回报连接标识与端点主机，凭据引用名可以显示、值永远不显示。
    return this.gateway.listConnections().map(({ id, baseUrl, modelId, credentialRef }) => ({ id, baseUrl, modelId, credentialRef }));
  }

  since(runId: RunId, seq: number): SequencedEvent[] {
    return this.runs.since(runId, seq);
  }

  status(runId: RunId): RunStatus | undefined {
    return this.runs.get(runId)?.status;
  }

  history(session: SessionId): ChatMessage[] {
    return this.sessions.history(session);
  }

  subscribe(runId: RunId, listener: (event: SequencedEvent) => void): () => void {
    // 订阅挂在入账点（注册表）上：这样实时推送与 since 读的是同一份叙述，
    // 工具事件与终态叙述也不会再有绕过订阅的旁路。
    const record = this.runs.get(runId);
    // 未入账的 runId 不留订阅条目；已经终态的也不再接受新注册——叙述已封顶，
    // 实时通道随终态派发结束，再挂监听只会在退出时留下没人撤的条目。
    if (!record || record.terminal) return () => {};
    return this.runs.observe(runId, listener);
  }

  /** 订阅者数量：不给 runId 就看整张表，用于确认收尾后没有残留。 */
  subscriberCount(runId?: RunId): number {
    return this.runs.observerCount(runId);
  }

  /** 仍在等待用户决定的授权数：等待拆除后应为 0。 */
  authorizationAbortHooks(): number {
    return this.authWaits.size;
  }

  /** S03：会话清单与旧运行回复（GET /api/sessions*、/api/runs/:id 的 reply 字段）。 */
  sessionList(): SessionId[] {
    return this.sessions.ids();
  }

  runReply(runId: RunId): string | undefined {
    return this.sessions.runEntry(runId)?.assistantText;
  }

  // ---- 运行 ----

  startRun(prompt: string, session: SessionId = "default", connectionId: string = this.config.connection.id): RunId {
    // 已随所属上下文释放：旧引用不得再开新运行（在建记录之前抛，带 code 供调用方分类）。
    if (this.disposed) throw new RuntimeUnavailableError();
    const runId = `run-${Date.now().toString(36)}-${++this.counter}`;
    const controller = new AbortController();
    // 先把引擎端口建起来再创建记录：`enginePorts` 里 `gateway.connection(connectionId)` 对未知连接
    // 会当场抛 VSH_E_GATEWAY_TARGET_NOT_ALLOWED。校验放在创建之前，失败的 startRun 就不会留下
    // queued 占位、run_started 历史或 active 条目（未知连接的清理路径本来没有 finally 可等）。
    let engine: PiEngine;
    try {
      engine = new PiEngine(this.enginePorts(runId, controller.signal, connectionId));
    } catch (error) {
      controller.abort();
      throw error;
    }
    this.runs.create(runId, session);
    this.publish({ type: "run_started", runId, sessionId: session });
    this.sessions.recordRunStart(runId, session);
    // 会话历史只读一次，按 runId 用 Map 收集成功轮双方非空文本，再 flatMap 完整对：
    // 成功判据是运行注册表的实际 status（engine-pi failed/cancelled 也可带 finalText，
    // index.ts:287,290,292）；交错运行、空回复不会产出 user,user 或孤条（QA R3）。
    const textOf = (m: ChatMessage): string =>
      m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
    const byRun = new Map<RunId, { user?: string; assistant?: string }>();
    for (const m of this.sessions.history(session)) {
      if (m.runId === undefined) continue;
      const text = textOf(m);
      if (text === "") continue;
      const slot = byRun.get(m.runId) ?? {};
      if (m.role === "user") slot.user = text;
      else if (m.role === "assistant") slot.assistant = text;
      byRun.set(m.runId, slot);
    }
    const history: { role: "user" | "assistant"; text: string }[] = [];
    for (const [rid, pair] of byRun) {
      if (this.status(rid) !== "succeeded") continue;
      if (pair.user === undefined || pair.assistant === undefined) continue;
      history.push({ role: "user", text: pair.user }, { role: "assistant", text: pair.assistant });
    }
    this.sessions.append(session, {
      id: `${runId}-user`,
      role: "user",
      runId,
      content: [{ type: "text", text: prompt }],
      createdAt: new Date().toISOString(),
    });

    this.active.set(runId, { engine, controller, session });

    // 运行在后台进行；终态由 finish 唯一确定（终态之后的写入会被 registry 拒收）。
    void engine
      .run({ runId, sessionId: session, prompt, history, ...(this.config.systemPrompt ? { systemPrompt: this.config.systemPrompt } : {}) }, controller.signal)
      .then((outcome: RunOutcome) => {
        this.settlePendingFor(runId, "denied");
        // 先持久助手消息、再标记成功：写入失败会落 catch，绝不让用户看到成功却未存（QA 中检）。
        if (outcome.text) {
          this.sessions.append(session, {
            id: `${runId}-assistant`,
            role: "assistant",
            runId,
            content: [{ type: "text", text: outcome.text }],
            ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}),
            createdAt: new Date().toISOString(),
          });
        }
        // journal 持久化先于 runs.finish（QA 中检）：写失败落 catch，绝不报成功却未持久。
        // finish() 内部会在置终态之前写入 run_finished，这里不再自行发一条，避免双份叙述。
        this.sessions.recordRunFinish(runId, outcome.status, outcome.reason, outcome.text);
        this.runs.finish(runId, outcome.status, outcome.reason);
      })
      .catch(() => {
        // 兜底：引擎内部已分类错误，走到这里说明有未预期异常，仍必须给出唯一终态。
        this.settlePendingFor(runId, "denied");
        this.sessions.recordRunFinish(runId, "failed", "VSH_E_ENGINE_UNAVAILABLE");
        this.runs.finish(runId, "failed", "VSH_E_ENGINE_UNAVAILABLE");
      })
      .finally(() => {
        this.active.delete(runId);
        // 任务收尾：先作废（revokeAll 让在途的迟到判定拿到明确的 denied），再整条释放运行记录
        // （releaseRun 删掉槽/待决/批准，policy 侧不再持有本次 run 的任何状态），事件去重集合同样释放。
        this.auth.revokeAll(runId);
        this.auth.releaseRun(runId);
        this.dispatcher.releaseRun(runId);
      });

    return runId;
  }

  cancel(runId: RunId): boolean {
    const record = this.runs.get(runId);
    // 已终态、或这次取消还在进行中（订阅者回调里重入）都不算第二次生效。
    if (!record || record.terminal || this.canceling.has(runId)) return false;
    this.canceling.add(runId);
    try {
      // 顺序要紧：先把在途的待授权作为**真实拒绝**入账（决定事件必须进叙述，否则审计里
      // 只剩 authorization_required），再作废这次攒下的批准，最后才封终态。反过来的话，
      // 终态叙述的同步回调会看到 pending 仍在、decide() 仍返回 true，而 since() 里
      // 根本找不到 authorization_decided。已经被批准过的请求不在 pending 里，不会被改记。
      this.settlePendingFor(runId, "denied");
      // 取消之后这次任务攒下的批准全部作废：迟到到达的执行请求不能再兑现。
      // 只作废、不删记录，也不提前清事件去重集合：在途的判定还要靠它去重，都留到 run 的 finally 释放。
      this.auth.revokeAll(runId);
      // 以注册表为准：只有它能把未终态的 run 占成 cancelled。
      if (!this.runs.cancel(runId)) return false;
      this.sessions.recordRunFinish(runId, "cancelled");
      const run = this.active.get(runId);
      if (!run) return true;
      run.controller.abort();
      run.engine.abort();
      return true;
    } finally {
      this.canceling.delete(runId);
    }
  }

  // ---- 授权 ----

  /**
   * WebUI 提交决定。只有仍在等待的决定有效：请求不存在、已被决定、或在 policy 侧已过期，
   * 都返回 false，并把等待方按 expired 收口（绝不落到执行）。
   */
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
    this.dispatcher.settle(entry.request.runId, requestId, decision);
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

  dispose(): void {
    // 防重入：显式 dispose 与所属 fiber 释放触发的清理可能都到达，只收口一次。
    if (this.disposed) return;
    this.disposed = true;
    // 销毁走与取消同一套收口，顺序不能换：先把在途的待授权作为**真实拒绝**入账
    // （决定事件必须进叙述，否则审计里只剩 authorization_required），再作废这次攒下的批准，
    // 最后才让注册表封终态。反过来的话，终态叙述的同步回调会看到 pending 仍在、
    // decide() 仍返回 true，而叙述里根本没有 authorization_decided。
    for (const record of this.runs.list()) {
      if (record.terminal) continue;
      this.settlePendingFor(record.runId, "denied");
      this.auth.revokeAll(record.runId);
    }
    // 未收尾的 run 必须先标中断：close 会在占位后派发 abort，在途的模型流与工具这才被拆掉，
    // 每个 run 也留下一条 run_finished(failed, VSH_E_ENGINE_UNAVAILABLE)（规划 §4 重启标中断）。
    // 不先做这一步，记录会停在 running，abort 没人发，连接和等待都会留在这个进程里。
    for (const interruptedId of this.runs.markUnfinishedInterrupted()) {
      this.sessions.recordRunFinish(interruptedId, "failed", "VSH_E_ENGINE_UNAVAILABLE");
    }
    for (const [runId, run] of this.active) {
      run.controller.abort();
      run.engine.abort();
      // 记账在销毁时释放：槽位、待决、批准与事件去重集合都清掉——宿主已经不存在，没有 finally 可等。
      this.auth.releaseRun(runId);
      this.dispatcher.releaseRun(runId);
    }
    this.active.clear();
    // 兜底：所属 run 已终态却还挂着的等待（边角情况）一并按拒绝拆掉，不留 120s 定时器在进程里。
    this.settleAll("denied");
    // 订阅表也在此刻清空：宿主退出后不该再有能回调的监听。
    this.runs.clearObservers();
  }

  // ---- 内部接线 ----

  private enginePorts(runId: RunId, signal: AbortSignal, connectionId: string): EnginePorts {
    // 网关的具体失败码只经这个闭包交给本次 run 的引擎；run 之间互不共享。
    let gatewayFailure: VshErrorCode | undefined;
    return {
      emit: (event) => this.publish(event),
      gatewayFailure: () => gatewayFailure,
      // 模型出口只有一个：连接 ID 决定端点与凭据引用，扩展与引擎都拿不到 base URL 之外的自由。
      streamFn: this.gateway.streamFnFor(connectionId, (code) => {
        gatewayFailure = code;
      }),
      model: this.gateway.buildModel(connectionId),
      toolDescriptors: () => this.dispatcher.descriptors(),
      prepareAuthorization: (r, callId, tool, args) => this.dispatcher.prepareAuthorization(r, callId, tool, args),
      requestAuthorization: (request, waitSignal) => this.waitForAuthorization(request, runId, waitSignal),
      runTool: (r, callId, tool, args, toolSignal) => this.dispatcher.execute(r, callId, tool, args, toolSignal),
      status: (status) => this.changeStatus(runId, status),
      // 引擎递来的就是 policy 生成的真实请求 id（engine-pi 回写 request.id），这里原样入账，绝不拼造。
      settleAuthorization: (r, requestId, decision) => {
        this.dispatcher.settle(r, requestId, decision);
      },
    };
  }

  /** 状态写入与事件发布必须成对发生，否则事件流无法还原 run 的状态。 */
  private changeStatus(runId: RunId, status: RunStatus): void {
    if (!this.runs.setStatus(runId, status)) return;
    this.publish({ type: "run_status", runId, status });
  }

  private publish(event: VshEvent): void {
    // 无 runId 的事件不属于任何 run，不能进任何 run 的叙述（规划 §3 事件必须带 seq 归属 run）。
    if (event.runId === null) {
      this.ctx.logger.warn(`event without runId dropped: ${event.type}`);
      return;
    }
    const result = this.runs.publish(event.runId, event);
    const sequenced = result.sequenced;
    if (!result.accepted || !sequenced) {
      // 迟到写入：不覆盖终态叙述，只记录类别（规划 §2 终态唯一）。
      this.ctx.logger.warn(`late write rejected: ${result.code ?? "unknown"}`);
      return;
    }
    // 实时推送由入账点统一派发（见 RunRegistry.dispatch）：这里不再另发一份，避免与续传分叉。
  }

  /**
   * 等一次用户决定。三条硬边界：
   * - 已经取消的 run 不再挂新的等待（否则钩子会挂到 TTL）；
   * - 同一请求 id 的并发等待复用同一条 promise：不覆盖旧 resolver，也不会出现两次执行；
   * - 已被决定或已过期的请求直接按 denied 收口，能不能执行仍由 policy 的一次性判定把关。
   */
  private waitForAuthorization(request: AuthorizationRequest, runId: RunId, signal: AbortSignal): Promise<AuthorizationDecision> {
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
    // 运行被取消时不该让工具钩子永远挂着。监听必须随等待一起拆：
    // 决定之后信号还在（同一个 run 的后续等待会复用这条 signal），留着监听就是每次调用攒一个。
    const handler = (): void => this.settlePendingFor(runId, "denied");
    signal.addEventListener("abort", handler, { once: true });
    this.authWaits.set(request.id, { signal, handler });
    promise.finally(() => this.detachWait(request.id)).catch(() => {});
    return promise;
  }

  private settlePendingFor(runId: RunId, decision: AuthorizationDecision): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.request.runId !== runId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.detachWait(id);
      // 决定必须由 core 的入账点发出去（ToolDispatcher.settle 是决定事件的唯一发布点）：
      // 少这一步，取消路径上的叙述只剩 authorization_required，审计里看不到这次拒绝。
      // 等待方随后同步拿到同一个决定，引擎再回调 settle 会被去重，不会记第二条。
      this.dispatcher.settle(runId, id, decision);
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
      this.dispatcher.settle(runId, request.id, decision);
    }
  }

  private settleAll(decision: AuthorizationDecision): void {
    // 兜底拆掉仍挂在宿主上的等待：也走 core 的入账点，不能只 resolve 而漏掉决定事件。
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.detachWait(id);
      this.dispatcher.settle(entry.request.runId, id, decision);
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
}

export type { VshErrorCode };
