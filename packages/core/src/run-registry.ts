/**
 * @voidsh/core —— 会话状态机、任务编排、取消、预算与工具请求。
 * 依赖边界：不引用 Pi / Cordis 等上游类型，不直接访问文件系统或网络（通过注入的 executor 委托）。
 */
import type {
  ChatMessage,
  RunId,
  RunStatus,
  Seq,
  SessionId,
  SequencedEvent,
  VshErrorCode,
  VshEvent,
} from "@voidsh/contracts";
import { isTerminal } from "@voidsh/contracts";

export interface RunRecord {
  runId: RunId;
  sessionId: SessionId;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  abort: AbortController;
  /** 事件缓冲，支持按 runId + 事件序号恢复（规划 WebUI 边界：刷新后按序号续传，不重复提交）。 */
  events: SequencedEvent[];
  seq: Seq;
  /** 终态后拒收迟到写入的哨兵。 */
  terminal: boolean;
  /**
   * 终态预留：取消/中断在派发 abort 之前先占位。
   * abort 是同步派发，宿主与引擎的收尾正落在这些回调里；不占位就会被它们抢先用 succeeded 入账。
   */
  closing: boolean;
  /** 用户已发起取消：此后任何非 cancelled 的终态都必须被拒（取消优先于迟到收尾）。 */
  cancelRequested: boolean;
}

/** 实时订阅者：收到的是已入账的那一个对象，与 since 续传给的是同一份叙述。 */
export type RunObserver = (event: SequencedEvent) => void;

export interface PublishResult {
  accepted: boolean;
  seq?: Seq;
  /** 入缓冲的同一个对象，供实时推送与 since 续传共用，避免两条叙述分叉。 */
  sequenced?: SequencedEvent;
  code?:
    | "VSH_E_LATE_WRITE_REJECTED"
    | "VSH_E_RUN_NOT_FOUND"
    /** 事件带的 runId 与要写入的 run 不一致：不得把叙述塞进别的任务。 */
    | "VSH_E_EVENT_RUN_MISMATCH"
    /** 终态叙述只能由 finish() 写：外部伪造 run_finished 或用 run_status 携带终态都不给旁路。 */
    | "VSH_E_FORGED_TERMINAL";
}

export class RunRegistry {
  private readonly runs = new Map<RunId, RunRecord>();
  /** 取消传播到模型与工具（规划：取消向模型和工具传播）。 */
  private readonly budgets = new Map<RunId, number>();
  /**
   * 实时订阅者。事件只在一处入账（本类），推送也就挂在这一处：
   * 绕过入账点另发一份实时叙述，迟早与 since 的续传分叉（M0-C2 的成因）。
   */
  private readonly observers = new Map<RunId, Set<RunObserver>>();
  /** 正在为该 run 派发：订阅者回调里再入账的事件排队交给外层带走，不递归展开。 */
  private readonly dispatching = new Set<RunId>();
  private readonly nestedEvents = new Map<RunId, SequencedEvent[]>();
  /** 订阅者抛错次数：异常不外溢给任务，但也不静默（规划 §5 失败可见）。 */
  observerFailures = 0;
  /** 单轮派发最多带走多少批回写事件；打满就把余下的让给下一个微任务继续按序推。 */
  private readonly dispatchBatches = 16;
  /** 让步次数：某次派发打满单轮批次、靠微任务续推的次数（诊断用，不是错误）。 */
  deferrals = 0;

  /**
   * 订阅某个 run 的实时事件。未入账的 run 不给订阅位（不给未知连接留条目、也不给假历史），
   * 返回的退订函数重复调用无害。
   */
  observe(runId: RunId, observer: RunObserver): () => void {
    if (!this.runs.has(runId)) return () => {};
    let set = this.observers.get(runId);
    if (!set) {
      set = new Set();
      this.observers.set(runId, set);
    }
    set.add(observer);
    return () => {
      const current = this.observers.get(runId);
      if (!current) return;
      current.delete(observer);
      if (current.size === 0) this.observers.delete(runId);
    };
  }

  /** 订阅者数量：给了 runId 看那一个，不给看整张表（收尾泄漏的直接观测量）。 */
  observerCount(runId?: RunId): number {
    if (runId) return this.observers.get(runId)?.size ?? 0;
    let total = 0;
    for (const set of this.observers.values()) total += set.size;
    return total;
  }

  /** 宿主退出用：一次性丢掉所有订阅，之后任何迟到事件都不再回调。 */
  clearObservers(): void {
    this.observers.clear();
    this.nestedEvents.clear();
  }

  /**
   * 把已入账的事件交给订阅者。一个订阅者抛错不影响其余订阅者，也不影响任务；
   * 计数留下痕迹。回调里又产生的事件排在当前批之后同步送达，层数封顶，不会无限递归。
   */
  private dispatch(runId: RunId, events: readonly SequencedEvent[]): void {
    const set = this.observers.get(runId);
    if (!set || set.size === 0 || events.length === 0) return;
    if (this.dispatching.has(runId)) {
      const nested = this.nestedEvents.get(runId) ?? [];
      nested.push(...events);
      this.nestedEvents.set(runId, nested);
      return;
    }
    this.dispatching.add(runId);
    try {
      let batch: SequencedEvent[] = [...events];
      // 单轮最多推 `dispatchBatches` 批：订阅者不断回写时不把派发变成死循环。
      for (let round = 0; batch.length > 0 && round < this.dispatchBatches; round += 1) {
        for (const sequenced of batch) {
          for (const observer of [...this.observers.get(runId) ?? []]) {
            try {
              observer(sequenced);
            } catch {
              this.observerFailures += 1;
            }
          }
        }
        batch = this.takeNested(runId);
      }
      if (batch.length > 0) {
        // 打满单轮批次仍没推完：这些事件**已入账**，不能静默丢掉。留在队列里按原序
        // 交给下一个微任务继续推；期间新订阅者可用 since() 补到同一段，不重不漏。
        this.deferrals += 1;
        this.nestedEvents.set(runId, batch);
        queueMicrotask(() => this.drainDeferred(runId));
      }
    } finally {
      // 队列清空才撤派发标记；叙述已封顶且没有待发事件时不再保留订阅表。
      if (!this.nestedEvents.has(runId)) {
        this.dispatching.delete(runId);
        this.retireObservers(runId);
      }
    }
  }

  /** 取走派发期间被订阅者回写出来的事件（按到达顺序）。 */
  private takeNested(runId: RunId): SequencedEvent[] {
    const nested = this.nestedEvents.get(runId);
    this.nestedEvents.delete(runId);
    return nested ?? [];
  }

  /** 把上一轮打满上限时留下的事件继续按序推出去（每个微任务一轮）。 */
  private drainDeferred(runId: RunId): void {
    const pending = this.takeNested(runId);
    if (pending.length === 0) return;
    // 让步期间这个 run 保持在「派发中」：新入账的事件排在队列后面，不打乱顺序。
    // 续推前必须摘掉标记，否则 dispatch 会把这批事件再塞回队列，永远推不出去。
    this.dispatching.delete(runId);
    this.dispatch(runId, pending);
  }

  /**
   * 终态叙述派发完就不再保留订阅表：这个 run 的实时通道到此为止，
   * 连接持有的退订句柄重复调用也不会重新注册。仍有排队事件时不撤，
   * 否则终态叙述会留在队列里没人推。
   */
  private retireObservers(runId: RunId): void {
    if (!this.runs.get(runId)?.terminal) return;
    this.observers.delete(runId);
  }

  create(runId: RunId, sessionId: SessionId, budgetTokens?: number): RunRecord {
    if (this.runs.has(runId)) throw new Error(`run ${runId} already exists`);
    const record: RunRecord = {
      runId,
      sessionId,
      status: "queued",
      startedAt: new Date().toISOString(),
      abort: new AbortController(),
      events: [],
      seq: 0,
      terminal: false,
      closing: false,
      cancelRequested: false,
    };
    if (budgetTokens !== undefined) this.budgets.set(runId, budgetTokens);
    this.runs.set(runId, record);
    return record;
  }

  get(runId: RunId): RunRecord | undefined {
    return this.runs.get(runId);
  }

  list(sessionId?: SessionId): RunRecord[] {
    const all = [...this.runs.values()];
    return sessionId ? all.filter((r) => r.sessionId === sessionId) : all;
  }

  /**
   * 向指定 run 追加一条事件。四条门（规划 §4 终态唯一、叙述不外泄）：
   * - 事件自带的 runId 必须与目标一致：不能把叙述写进别的任务（串台会污染审计与续传）。
   * - 终态叙述只能由 finish() 写：run_finished 与携带终态的 run_status 都拒收，不给旁路。
   * - closing（取消/中断正在入账）与 terminal 之后不再往该 run 的叙述追加任何东西；
   *   notice 算「已接受」但不入流、不占序号——连接级诊断照常送达，任务叙述本身不再增删。
   */
  publish(runId: RunId, event: VshEvent): PublishResult {
    const record = this.runs.get(runId);
    if (!record) return { accepted: false, code: "VSH_E_RUN_NOT_FOUND" };
    if (event.runId !== runId) return { accepted: false, code: "VSH_E_EVENT_RUN_MISMATCH" };
    if (event.type === "run_finished" || (event.type === "run_status" && isTerminal(event.status))) {
      return { accepted: false, code: "VSH_E_FORGED_TERMINAL" };
    }
    if (record.closing || record.terminal) {
      if (event.type === "notice") return { accepted: true };
      return { accepted: false, code: "VSH_E_LATE_WRITE_REJECTED" };
    }
    record.seq += 1;
    const sequenced: SequencedEvent = { seq: record.seq, at: new Date().toISOString(), event };
    record.events.push(sequenced);
    // 入账即派发：实时推送与续传读的是同一个对象、同一个序号。
    this.dispatch(record.runId, [sequenced]);
    return { accepted: true, seq: record.seq, sequenced };
  }

  /** 终态叙述的唯一写入口：调用方必须已把记录置为 closing，迟到写入才会被挡在外面。 */
  private appendClosing(record: RunRecord, event: VshEvent): SequencedEvent {
    record.seq += 1;
    const sequenced: SequencedEvent = { seq: record.seq, at: new Date().toISOString(), event };
    record.events.push(sequenced);
    return sequenced;
  }

  /**
   * 收尾的唯一路径：先占 closing，再（按需）派发 abort，最后写 notice/run_finished。
   * 顺序是关键——abort 同步派发时宿主与引擎的收尾都落在这些回调里，占位在前才抢不走终态。
   */
  private close(
    record: RunRecord,
    status: RunStatus,
    reason?: VshErrorCode,
    options?: { abortError?: Error; notice?: VshErrorCode },
  ): boolean {
    if (!isTerminal(status)) return false;
    record.closing = true;
    const closingEvents: SequencedEvent[] = [];
    if (options?.abortError) record.abort.abort(options.abortError);
    if (options?.notice) {
      closingEvents.push(this.appendClosing(record, { type: "notice", runId: record.runId, level: "info", code: options.notice }));
    }
    closingEvents.push(this.appendClosing(record, { type: "run_finished", runId: record.runId, status, ...(reason ? { reason } : {}) }));
    record.status = status;
    record.terminal = true;
    record.finishedAt = new Date().toISOString();
    // 顺序要紧：终态标记先立起来，再通知订阅者。回调里回查状态时看到的必须是终态。
    this.dispatch(record.runId, closingEvents);
    return true;
  }

  publishNotice(level: "info" | "warn" | "error", code: VshErrorCode, runId: RunId | null = null): PublishResult {
    return this.publishGlobal({ type: "notice", runId, level, code });
  }

  /** 允许向不存在的 run 发 notice，用于连接级诊断。 */
  publishGlobal(event: VshEvent): PublishResult {
    if (event.type !== "notice") return { accepted: false, code: "VSH_E_RUN_NOT_FOUND" };
    const runId = event.runId;
    const record = runId ? this.runs.get(runId) : undefined;
    if (!record) return { accepted: true };
    return this.publish(runId!, event);
  }

  since(runId: RunId, seq: Seq): SequencedEvent[] {
    return this.runs.get(runId)?.events.filter((e) => e.seq > seq) ?? [];
  }

  /**
   * 状态迁移：只接受非终态。终态必须走 finish()——它保证 run_finished 恰好落在终态门之前；
   * 直接 setStatus 到终态会让这个 run 的事件流缺一条收尾，续传的客户端永远看不到结论。
   */
  setStatus(runId: RunId, status: RunStatus): boolean {
    const record = this.runs.get(runId);
    if (!record) return false;
    if (record.closing || record.terminal) return false;
    if (isTerminal(status)) return false;
    record.status = status;
    return true;
  }

  /**
   * 结束一个 run 的唯一入口。已终态或被别的收尾占位时返回 false 且不追加事件；
   * 用户已发起取消（cancelRequested）时，任何非 cancelled 的终态都被拒——取消优先于迟到的成功/失败收尾。
   */
  finish(runId: RunId, status: Extract<RunStatus, "succeeded" | "failed" | "cancelled">, reason?: VshErrorCode): boolean {
    const record = this.runs.get(runId);
    if (!record || record.closing || record.terminal) return false;
    if (record.cancelRequested && status !== "cancelled") return false;
    return this.close(record, status, reason);
  }

  /**
   * 标记用户已取消：先置取消意图，再由 close() 占 closing 并派发 abort，最后入账 cancelled。
   * abort 的同步回调里宿主/引擎再调 finish()/cancel() 都会被挡（见 finish 的 cancelRequested 判定）。
   */
  cancel(runId: RunId, reason: VshErrorCode = "VSH_E_ENGINE_CANCELLED"): boolean {
    const record = this.runs.get(runId);
    if (!record || record.closing || record.terminal) return false;
    record.cancelRequested = true;
    return this.close(record, "cancelled", reason, { abortError: new Error("cancelled"), notice: reason });
  }

  budget(runId: RunId): number | undefined {
    return this.budgets.get(runId);
  }

  /**
   * 引擎不可用时把所有未收尾的 run 标 failed（规划 §4 重启标中断），每个 run 恰好一条
   * run_finished(failed, VSH_E_ENGINE_UNAVAILABLE)。
   * 抗同步重入：close() 先占 closing 再派发 abort，回调里再调 finish/cancel/本方法都不会改写这条结论，
   * 也不会造出第二条终态叙述；被重入接管的 run 不出现在返回列表里（它已有一条终态叙述）。
   * 快照再遍历：abort 回调可能新增记录，直接迭代 Map 会漏项。
   */
  markUnfinishedInterrupted(): RunId[] {
    const ids: RunId[] = [];
    for (const record of [...this.runs.values()]) {
      if (record.closing || record.terminal) continue;
      if (this.close(record, "failed", "VSH_E_ENGINE_UNAVAILABLE", { abortError: new Error("interrupted") })) {
        ids.push(record.runId);
      }
    }
    return ids;
  }
}

export class SessionStore {
  private readonly sessions = new Map<SessionId, ChatMessage[]>();

  ensure(sessionId: SessionId): ChatMessage[] {
    let list = this.sessions.get(sessionId);
    if (!list) {
      list = [];
      this.sessions.set(sessionId, list);
    }
    return list;
  }

  append(sessionId: SessionId, message: ChatMessage): void {
    this.ensure(sessionId).push(message);
  }

  history(sessionId: SessionId): ChatMessage[] {
    return [...this.ensure(sessionId)];
  }

  ids(): SessionId[] {
    return [...this.sessions.keys()];
  }
}
