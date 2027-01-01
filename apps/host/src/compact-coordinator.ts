import type { ChatMessage } from '@voidsh/contracts';
import type { PiRun } from './adapters/pi-events.ts';
import type { Gateway, Storage } from './registry.ts';
import { buildHistory } from './history.ts';
import {
  autoPlan, checkpointFor, historyTokens, prepareCompact,
  type AutoCompact, type CompactOptions, type Summarize,
} from './builtins/services/compaction.ts';

export type { AutoCompact } from './builtins/services/compaction.ts';
type Ports = {
  sessions: Pick<Storage, 'readTranscript' | 'history' | 'latestCompact' | 'saveCompact' | 'undoCompact'>;
  gateway: Gateway;
  generate: Summarize;
  lookup: Parameters<typeof buildHistory>[3];
  busy: (session: string, exceptRun?: string) => boolean;
  auto?: AutoCompact | undefined;
};
type Snapshot = ReturnType<CompactCoordinator['snapshot']>;

/** 手动与自动共用同一会话锁、版本检查、摘要生成及提交边界。 */
export class CompactCoordinator {
  private readonly ports: Ports;
  private readonly locks = new Map<string, AbortController>();
  // 仅留数值水位，不缓存原文。失败、无效及撤销后等待新的可压缩内容。
  private readonly retry = new Map<string, number>();
  private disposed = false;
  constructor(ports: Ports) { this.ports = ports; }
  get size() { return this.locks.size; }
  afterRollback(session:string) { this.defer(session, Infinity); }
  has(session: string) { return this.locks.has(session); }
  dispose() {
    this.disposed = true;
    for (const controller of this.locks.values()) controller.abort();
    this.retry.clear();
  }

  snapshot(session: string, messages: ChatMessage[], runId = '') {
    const ids: string[] = [];
    const context = buildHistory(messages, session, runId, this.ports.lookup, ids, this.ports.sessions.readTranscript?.bind(this.ports.sessions));
    const saved = this.ports.sessions.latestCompact?.(session);
    const previous = checkpointFor(context.history, saved);
    return { session, context, ids, saved, previous, parentId: messages.at(-1)?.id ?? null };
  }

  context(snapshot: Snapshot, checkpoint = snapshot.previous): Snapshot['context'] & { summary?: string } {
    const { context } = snapshot;
    return checkpoint ? { ...context, history: context.history.slice(checkpoint.count), summary: checkpoint.summary } : context;
  }

  private defer(session: string, tokens: number) {
    this.retry.set(session, tokens);
    if (this.retry.size > 512) this.retry.delete(this.retry.keys().next().value!);
  }

  /** 在用户消息成功入账后、调用引擎前，仍以入账前的完整历史作判断。 */
  async beforeRun(snapshot: Snapshot, runId: string, connection: string, window: number, signal: AbortSignal, pi?: PiRun) {
    signal.throwIfAborted();
    const { session, context, previous } = snapshot;
    const { sessions, auto, busy } = this.ports;
    const fallback = this.context(snapshot);
    if (this.disposed || this.has(session) || !sessions.saveCompact || !sessions.latestCompact || busy(session, runId)) return fallback;
    const plan = autoPlan(context.history, previous, window, auto);
    if (!plan) return fallback;
    const retry = this.retry.get(session) ?? 0;
    if (retry === Infinity) this.defer(session, plan.eligible + Math.ceil(plan.threshold / 5));
    if (plan.eligible < retry) return fallback;
    const controller = new AbortController();
    this.locks.set(session, controller);
    try {
      const result = await this.commit(snapshot, connection, '', AbortSignal.any([signal, controller.signal]), pi, plan);
      return this.context(snapshot, result.checkpoint);
    } catch {
      signal.throwIfAborted();
      if (!this.disposed) this.defer(session, plan.eligible + Math.ceil(plan.threshold / 5));
      return fallback;
    } finally { this.locks.delete(session); }
  }

  async manual(session: string, connection: string, options: CompactOptions, pi?: PiRun, undo = false, owner?: string) {
    const controller = new AbortController();
    const { sessions, busy } = this.ports;
    try {
      if (this.disposed || this.has(session) || busy(session, owner)) throw Error('会话忙');
      if (!sessions.saveCompact || !sessions.latestCompact) throw Error('存储不支持压缩');
      this.locks.set(session, controller);
      if (undo) {
        if (!sessions.undoCompact?.(session)) return '没有可撤销的压缩';
        this.defer(session, Infinity);
        return '已撤销最近一次压缩';
      }
      const snapshot = this.snapshot(session, await sessions.history(session));
      const { checkpoint, kept } = await this.commit(snapshot, connection, options.customInstructions ?? '', controller.signal, pi);
      try { await options.onComplete?.(checkpoint); } catch { /* 已提交 */ }
      return `摘要已覆盖 ${checkpoint.count/2} 轮，保留最近 ${kept} 轮原文。可用 /compact undo 撤销。`;
    } catch (error) {
      try { await options.onError?.(error instanceof Error ? error : Error('压缩失败')); } catch { /* 不覆盖原错误 */ }
      if (options.onError) return '压缩未完成，历史保持不变';
      throw error;
    } finally {
      if (this.locks.get(session) === controller) this.locks.delete(session);
    }
  }

  private async commit(snapshot: Snapshot, connection: string, instructions: string, cancel: AbortSignal, pi?: PiRun,
    plan?: NonNullable<ReturnType<typeof autoPlan>>) {
    const { session, context, ids, saved, parentId } = snapshot;
    const { sessions, gateway, generate } = this.ports;
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(180000)]);
    signal.throwIfAborted();
    const result = await prepareCompact(context.history, ids, saved, { gateway, connection, signal, instructions }, generate, pi, plan?.keepRecentTurns);
    signal.throwIfAborted();
    const { checkpoint, fromExtension } = result;
    const after = historyTokens(context.history.slice(checkpoint.count), checkpoint.summary);
    if (plan && (after >= plan.tokens || after * 3 > 65536)) throw Error('压缩未减少有效历史');
    if (this.disposed || sessions.latestCompact!(session)?.id !== saved?.id) throw Error('压缩状态已改变');
    sessions.saveCompact!(session, checkpoint);
    this.retry.delete(session);
    pi?.setContextTokens(after);
    try { await pi?.report({ type:'session_compact', reason:plan ? 'threshold' : 'manual', willRetry:false, fromExtension,
      compactionEntry:{ ...checkpoint, type:'compaction', parentId } }); } catch { /* 已提交 */ }
    return result;
  }
}
