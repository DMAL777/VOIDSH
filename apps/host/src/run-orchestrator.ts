import type { AuthorizationRequest, RunId, SessionId, RunStatus, VshEvent, SequencedEvent } from '@voidsh/contracts';
import type { RunRegistry, ToolDispatcher } from '@voidsh/core';
import type { RuntimeConfig } from './runtime-config.ts';
import { RuntimeUnavailableError } from './runtime-config.ts';
import type { Gateway, Storage, ServiceFactories, Engine } from './registry.ts';
import type { PiHost } from './pi-host.ts';
import type { CompactCoordinator } from './compact-coordinator.ts';
import type { ProfileManager } from './plugins.ts';
import type { attachPolicy } from './builtins/policy.ts';
import { runJournal } from './run-journal.ts';
import { createSteering, type Steering } from './builtins/services/steering.ts';
import { openPi, type PiRun } from './adapters/pi-events.ts';
import type { RunOutcome } from "@voidsh/engine-pi";
import { ContextWorkspace } from './builtins/services/context-workspace.ts';
import { enginePorts } from './engine-ports.ts';
import { buildSystemPrompt } from "./builtins/prompt.ts";
interface ActiveRun {
  queue: Steering;
  dispatcher: ToolDispatcher<AuthorizationRequest>;
  engine: Engine;
  controller: AbortController;
  session: SessionId;
}

interface RunPorts {
  config: Pick<RuntimeConfig,'systemPrompt'|'budget'|'piExtensions'|'contextWorkspace'|'runtimeMeter'|'readOnlyDemo'>;
  sessions: Storage;
  runs: RunRegistry;
  policy: ReturnType<typeof attachPolicy>;
  pi: PiHost;
  compacting: CompactCoordinator;
  gateway: Pick<Gateway,'streamFnFor'|'buildModel'>;
  models(): ReadonlyMap<string,ReturnType<Gateway['buildModel']>>;
  dispatcher(cwd?:string): ToolDispatcher<AuthorizationRequest>;
  acquire(): ReturnType<ProfileManager['acquire']> | undefined;
  engine: ServiceFactories['engine'];
  transform: ServiceFactories['context'];
  defaultCwd: string;
  bash: boolean;
  warn(message:string):void;
}

/** 只管理运行的在途状态；资源所有权及服务销毁留给组合根。 */
export class RunOrchestrator {
  private readonly host: RunPorts;
  private readonly journal: ReturnType<typeof runJournal>;
  private readonly policy: RunPorts['policy'];
  private readonly runs: RunRegistry;
  private readonly compacting: CompactCoordinator;
  constructor(host:RunPorts) {
    this.host=host;
    this.runs=host.runs;
    this.policy=host.policy;
    this.compacting=host.compacting;
    this.journal=runJournal(host.sessions,host.runs,host.warn);
  }
  private readonly leases = new Map<RunId,ReturnType<ProfileManager['acquire']>>();
  private readonly active = new Map<RunId, ActiveRun>();
  /** 正在处理取消：终态派发的订阅者回调里再调 cancel 不会重入这套收口。 */
  private readonly canceling = new Set<RunId>();
  private counter = 0;
  /** 已随所属上下文释放：dispose 幂等、startRun 拒绝旧引用重启。 */
  private disposed = false;
  private readonly journaling = new Map<RunId, SessionId>();
  get busy() { return !!(this.active.size || this.journaling.size || this.compacting.size); }
  sessionBusy(session:string,except?:string) {
    return [...this.journaling.values()].includes(session) || [...this.active].some(([id,run])=>id!==except && run.session===session);
  }
  observe(session:string,item:SequencedEvent) {
    const event=item.event;
    if (!event.runId) return;
    const lease = this.leases.get(event.runId);
    lease?.onEvent(item);
    if (event.type==='run_finished') {
      this.leases.delete(event.runId);
      lease?.afterRun({runId:event.runId,sessionId:session,status:event.status});
    }
  }
  onBudget(id:RunId) {
    this.active.get(id)?.queue.close();
    this.policy?.cancel(id);
    void this.journal.writeFailure(id,'VSH_E_BUDGET_EXCEEDED');
  }
  async startRun(prompt:string,session:SessionId,selectedConnection:string):Promise<RunId> {
    // 已随所属上下文释放：旧引用不得再开新运行（在建记录之前抛，带 code 供调用方分类）。
    if (this.disposed) throw new RuntimeUnavailableError();
    const runId = `run-${Date.now().toString(36)}-${++this.counter}`;
    const controller = new AbortController();
    // 先把引擎端口建起来再创建记录：`enginePorts` 里 `gateway.connection(selectedConnection)` 对未知连接
    // 会当场抛 VSH_E_GATEWAY_TARGET_NOT_ALLOWED。校验放在创建之前，失败的 startRun 就不会留下
    // queued 占位、run_started 历史或 active 条目（未知连接的清理路径本来没有 finally 可等）。
    const cwd = await this.host.sessions.sessionCwd(session);
    if (this.disposed) throw new RuntimeUnavailableError();
    let dispatcher=this.host.dispatcher(cwd);
    const lease=this.host.acquire();
    let pi: PiRun | undefined;
    const work = new ContextWorkspace(this.host.sessions,session,()=>{
      this.compacting.afterRollback(session);
      this.publish({type:'notice',runId,
      code:'VSH_I_CONTEXT_ROLLBACK',level:'info',detail:'上游拒绝候选上下文，已回退。未自动重试。'});
    },this.host.warn);
    if (this.host.config.contextWorkspace && !this.host.config.readOnlyDemo && work.available) {
      dispatcher = dispatcher.fork([work.tool()]);
    }
    let handedOff = false;
    try {
      if (lease) dispatcher = lease.generation.bind(dispatcher);
      if (this.host.config.piExtensions?.length) {
        const bindings = await this.host.pi.piBindings(session, selectedConnection);
        pi = await openPi(this.host.config.piExtensions, dispatcher.descriptors(), session, cwd ?? this.host.defaultCwd, false, {
          enqueue: (text,mode) => this.changeQueue(runId,{session,action:'add',mode,text}),
          hasPending: () => this.active.get(runId)?.queue.hasPending() ?? false,
          ...bindings, signal: controller.signal, abort: () => { if (!this.cancel(runId)) controller.abort(); },
          ...(lease?.generation.allowed ? { allowed: lease.generation.allowed } : {}),
        });
        if (pi.extra.length) dispatcher = dispatcher.fork(pi.extra);
      }
      const result = await this.launch(runId, session, controller, selectedConnection, dispatcher, prompt, cwd, work, () => {
        void pi?.close(); lease?.release();
      }, pi, lease);
      handedOff = true;
      return result;
    } finally {
      if (!handedOff) { await pi?.close(); lease?.release(); }
    }
  }

  private async launch(runId: RunId, session: SessionId, controller: AbortController, connectionId: string,
    dispatcher: ToolDispatcher<AuthorizationRequest>, prompt: string, cwd: string | undefined, work: ContextWorkspace, release: () => void, pi?: PiRun, lease?: ReturnType<ProfileManager['acquire']>): Promise<RunId> {
    let systemPrompt = buildSystemPrompt(dispatcher, this.host.config.systemPrompt, cwd, !!this.policy);
    const extra = lease?.beforeRun({runId,sessionId:session,prompt});
    if (extra) systemPrompt += `\n\n${extra}`;
    const originalPrompt = prompt;
    let handled = false;
    if (pi) ({ prompt, systemPrompt, handled } = await pi.prepare(prompt, systemPrompt));
    if (pi?.info.model) {
      const current = this.host.models().get(connectionId);
      const selected = pi.info.model;
      if (selected.id !== current?.id || selected.provider !== current.provider || selected.baseUrl !== current.baseUrl) {
        const match = [...this.host.models()].filter(([,m]) => m.id === selected.id && m.provider === selected.provider && m.baseUrl === selected.baseUrl);
        if (match.length !== 1) throw Error('Pi 模型连接不唯一');
        connectionId = match[0]![0];
      }
    }
    const manual = pi?.pending.shift();
    if (manual) await this.compacting.manual(session,connectionId,manual,pi);
    if (controller.signal.aborted) throw Error('Pi 已取消');
    const queue = createSteering(this.host.sessions,runId,event => this.publish(event));
    let engine: Engine;
    try {
      const ports = enginePorts({
        gateway:this.host.gateway, model:this.host.models().get(connectionId) ?? this.host.gateway.buildModel(connectionId),
        onStatus:status=>{ if (!controller.signal.aborted && !this.disposed && status>=400) work.response(status); },
        transform:dispatcher.has('context_compact') ? messages=>this.host.transform(work.project(messages)) : this.host.transform, policy:this.policy, bash:this.host.bash,
        active:()=>this.active.has(runId), beforeStep:()=>this.runs.beforeStep(runId),
        publish:event=>{
          // HTTP 200 后仍可能断流。仅完整的助手轮才能把候选变为可恢复版本。
          if (event.type==='message_end' && (event.stopReason==='stop' || event.stopReason==='toolUse') &&
              !controller.signal.aborted && !this.disposed) work.response(200);
          this.publish(event);
        }, changeStatus:(id,status)=>this.changeStatus(id,status),
      },runId,controller.signal,connectionId,dispatcher,pi);
      engine = this.host.engine({...ports,steering:queue,runtimeMeter:this.host.config.runtimeMeter !== false});
    } catch (error) {
      controller.abort();
      throw error;
    }
    const messages = await this.host.sessions.history(session);
    if (this.disposed) throw new RuntimeUnavailableError();
    if (this.compacting.has(session)) throw Error('正在压缩会话');
    const snapshot = this.compacting.snapshot(session, messages, runId);
    const record = this.runs.create(runId, session);
    record.abort.signal.addEventListener('abort', () => controller.abort(), {once:true});
    this.journaling.set(runId,session);
    if (lease) this.leases.set(runId,lease);
    try { await this.journal.begin(runId,session,originalPrompt,event=>this.publish(event)); }
    catch (error) { controller.abort(); throw error; }
    finally { this.journaling.delete(runId); }

    if (this.disposed) throw new RuntimeUnavailableError();
    this.active.set(runId, { queue, engine, controller, session, dispatcher });
    if (this.host.config.budget) this.runs.armBudget(runId,this.host.config.budget);
    pi?.start(detail => this.publish({ type: 'notice', level: 'info', code: 'VSH_I_PI_EXTENSION', runId, detail }));

    // 运行在后台进行；终态由 finish 唯一确定（终态之后的写入会被 registry 拒收）。
    if (handled) this.changeStatus(runId, 'running');
    const completion = handled ? Promise.resolve<RunOutcome>({ status: 'succeeded', text: '' }) : (async () => {
      const window = this.host.models().get(connectionId)?.contextWindow ?? 0;
      const context = manual ? this.compacting.context(snapshot) :
        await this.compacting.beforeRun(snapshot, runId, connectionId, window, controller.signal, pi);
      controller.signal.throwIfAborted();
      work.begin(snapshot.context.history,snapshot.ids,context.summary);
      return engine.run({ runId, sessionId: session, prompt, ...context, systemPrompt }, controller.signal);
    })();
    void completion
      .then((outcome: RunOutcome) => {
        this.runs.stopClock(runId);
        queue.close();
        // 已取消不改判：cancel() 已封 cancelled 终态并入账 journal，迟到的 outcome 不再改写，清理由 finally 做。
        if (this.disposed || record.terminal) return;
        this.policy?.settlePendingFor(runId);
        // 先持久后收口（QA 中检）；持久失败就地降级存储码，绝不让用户看到成功却未存、绝不外抛。
        return this.journal.persistAndFinish(runId, session, outcome.status, outcome.reason, outcome.text, outcome.stopReason);
      })
      .catch(async () => {
        this.runs.stopClock(runId);
        // 兜底：引擎内部已分类错误，走到这里说明有未预期异常，仍必须给出唯一终态。
        // 引擎拒绝走原码（不是存储故障），journal 写失败不得变成 unhandled rejection。
        this.policy?.settlePendingFor(runId);
        // 已取消不改判：cancel 后引擎拒绝的 run，journal 已记 cancelled，不再覆写。
        if (this.disposed || record.terminal) return;
        await this.journal.writeFailure(runId, "VSH_E_ENGINE_UNAVAILABLE");
        this.runs.finish(runId, "failed", "VSH_E_ENGINE_UNAVAILABLE");
      })
      .finally(() => {
        this.active.delete(runId);
        if (!this.disposed) {
          dispatcher.releaseRun(runId);
        }
        // 摘要请求不持有工具许可，只延长扩展实例的生命周期。
        if (pi?.pending.length && !this.disposed && !controller.signal.aborted) {
          return this.compacting.manual(session,connectionId,pi.pending.shift()!,pi).then(release, release);
        }
        release();
      });

    return runId;
  }

  changeQueue(runId: RunId, request: Record<string,unknown>) {
    const active = this.active.get(runId);
    if (this.disposed || !active || active.session !== request.session || this.canceling.has(runId) ||
        this.runs.get(runId)?.terminal) throw Error('运行不可用');
    active.queue.change(request);
  }

  cancel(runId: RunId): boolean {
    const record = this.runs.get(runId);
    // 已终态、或这次取消还在进行中（订阅者回调里重入）都不算第二次生效。
    if (!record || record.terminal || this.canceling.has(runId)) return false;
    this.canceling.add(runId);
    this.active.get(runId)?.queue.close();
    try {
      // 顺序要紧：先把在途的待授权作为**真实拒绝**入账（决定事件必须进叙述，否则审计里
      // 只剩 authorization_required），再作废这次攒下的批准，最后才封终态。反过来的话，
      // 终态叙述的同步回调会看到 pending 仍在、decide() 仍返回 true，而 since() 里
      // 根本找不到 authorization_decided。已经被批准过的请求不在 pending 里，不会被改记。
      this.policy?.cancel(runId);
      // 以注册表为准：只有它能把未终态的 run 占成 cancelled。
      if (!this.runs.cancel(runId)) return false;
      // journal 入账失败不得挡住断连：控制器与引擎照样 abort，只留一条告警。
      // reason 必带 VSH_E_ENGINE_CANCELLED：恢复时才能还原取消原因，不然重开只见 cancelled 无来由。
      void this.host.sessions.recordRunFinish(runId, "cancelled", "VSH_E_ENGINE_CANCELLED")
        .catch(() => this.host.warn(`cancel: journal write failed for ${runId}`));
      const run = this.active.get(runId);
      if (!run) return true;
      run.controller.abort();
      run.engine.abort();
      return true;
    } finally {
      this.canceling.delete(runId);
    }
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
      this.policy?.cancel(record.runId);
    }
    // 未收尾的 run 必须先标中断：close 会在占位后派发 abort，在途的模型流与工具这才被拆掉，
    // 每个 run 也留下一条 run_finished(failed, VSH_E_ENGINE_UNAVAILABLE)（规划 §4 重启标中断）。
    // 不先做这一步，记录会停在 running，abort 没人发，连接和等待都会留在这个进程里。
    for (const interruptedId of this.runs.markUnfinishedInterrupted()) {
      void this.journal.writeFailure(interruptedId, "VSH_E_ENGINE_UNAVAILABLE");
    }
    this.compacting.dispose();
    for (const [runId, run] of this.active) {
      run.controller.abort();
      run.engine.abort();
      // 记账在销毁时释放：槽位、待决、批准与事件去重集合都清掉——宿主已经不存在，没有 finally 可等。
      run.dispatcher.releaseRun(runId);
    }
    this.active.clear();
    this.runs.clearObservers();
  }
  /** 状态写入与事件发布必须成对发生，否则事件流无法还原 run 的状态。 */
  private changeStatus(runId: RunId, status: RunStatus): void {
    if (!this.runs.setStatus(runId, status)) return;
    this.publish({ type: "run_status", runId, status });
  }

  publish(event: VshEvent): void {
    // 无 runId 的事件不属于任何 run，不能进任何 run 的叙述（规划 §3 事件必须带 seq 归属 run）。
    if (event.runId === null) {
      this.host.warn(`event without runId dropped: ${event.type}`);
      return;
    }
    const result = this.runs.publish(event.runId, event);
    const sequenced = result.sequenced;
    if (!result.accepted || !sequenced) {
      // 迟到写入：不覆盖终态叙述，只记录类别（规划 §2 终态唯一）。
      this.host.warn(`late write rejected: ${result.code ?? "unknown"}`);
      return;
    }
    // 实时推送由入账点统一派发（见 RunRegistry.dispatch）：这里不再另发一份，避免与续传分叉。
  }
}
