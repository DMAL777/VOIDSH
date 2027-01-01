import { ProviderSettings, SettingsError, keyDirectory } from './builtins/services/providers.ts';
import { createSteering, type Steering } from './builtins/services/steering.ts';
import { PiSession } from './adapters/pi-session.ts';
import { openPi, type PiExtension, type PiRun } from './adapters/pi-events.ts';
/**
 * Cordis 服务：VoidSH 运行时的组合根。
 *
 * 验收要求「最小 Cordis 服务驱动 Pi」（规划 §5 M0）。这里的分工：
 * - Gateway 提供 streamFn（模型出口独占，见 §2 私网推理 API 契约）；
 * - Engine 只跑 agent loop 并映射事件；
 * - ToolDispatcher + AuthorizationBroker 决定「能不能执行」；
 * - FileTools 是唯一碰 fs 的地方。
 * 四者互不持有对方越界的能力：引擎拿不到凭据，core 拿不到 fs。
 */
import { randomUUID } from "node:crypto";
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
  SessionId, SessionSnapshot, ResourceSnapshot, HistoryMessage, ToolDescriptor,
  StopReason,
  VshErrorCode,
  VshEvent,
} from "@voidsh/contracts";
import { RunRegistry, ToolDispatcher } from "@voidsh/core";
import path from "node:path";
import type { ApprovalMode, ApprovalRule } from "@voidsh/policy";
import type { RunOutcome } from "@voidsh/engine-pi";
import type { EgressRecord } from "@voidsh/model-gateway";
import type { Storage, Engine, Gateway, WorkspaceService, ServiceOverrides, ServiceRegistry } from "./registry.ts";
import { createBuiltinRegistry } from "./builtins/services/index.ts";
import { enginePorts } from './engine-ports.ts';
import { attachPolicy } from "./builtins/policy.ts";
import type { PolicyFactory } from "./builtins/policy.ts";
import { ProfileManager } from "./plugins.ts";
import type { PluginConfig } from "./plugins.ts";
import { bashTool, findBash } from './builtins/services/bash.ts';
import { CompactCoordinator, type AutoCompact } from './compact-coordinator.ts';
import { historyTokens } from './builtins/services/compaction.ts';
import { RunArchive } from './run-archive.ts';
import { isTerminal, type RunBudget } from '@voidsh/contracts';
import { buildSystemPrompt } from "./builtins/prompt.ts";

// 可信宿主的装配入口；不向 HTTP 开放模块路径。
export type { PolicyPort, PolicyFactory } from "./builtins/policy.ts";
export { adaptDshPlugin, adaptPiPlugin } from "./adapters/index.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    vsh: VshRuntime;
  }
}

export interface RuntimeConfig {
  autoCompact?: AutoCompact;
  budget?: RunBudget;
  retention?: {maxCompletedRuns?:number; maxCompletedEvents?:number};
  connection?: ModelConnectionSpec;
  /**
   * 额外已批准连接。M0 用它注册同一 mock 节点上的场景端点（工具、重定向、断流、鉴权失败），
   * 好让网关与引擎走完全相同的代码路径；真实部署按需注册，不会自动发现。
   */
  extraConnections?: ModelConnectionSpec[];
  fileRoots: string[];
  backupDir: string;
  /** 受保护的数据库目录。测试可省略或显式传 :memory:。 */
  storeDir?: string;
  /** S04（task-31）：显式只读演示（VSH_DEMO_READONLY=1）——注册表与模型声明都只有 read。 */
  readOnlyDemo?: boolean;
  systemPrompt?: string;
  /** 仅供可信装配端注入，不从网页、模型或会话数据解析。 */
  plugins?: PluginConfig;
  services?: ServiceOverrides;
  piFlags?: Record<string, boolean | string>;
  piExtensions?: readonly PiExtension[];
  policy?: PolicyFactory | false;
  files?: false;
  fileDiscovery?: boolean;
  /** 嵌入方显式启用，标准宿主默认开启。 */
  bash?: boolean | string;
  tools?: (dispatcher: ToolDispatcher<AuthorizationRequest>) => void;
}

interface ActiveRun {
  queue: Steering;
  dispatcher: ToolDispatcher<AuthorizationRequest>;
  engine: Engine;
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
  readonly ready: Promise<void>;
  readonly runs: RunRegistry;
  private readonly archive: RunArchive;
  private readonly leases = new Map<RunId,ReturnType<ProfileManager['acquire']>>();
  readonly sessions: Storage;
  private readonly services: ServiceRegistry;
  private readonly workspacePolicy: WorkspaceService;
  private readonly policy: ReturnType<typeof attachPolicy>;
  private readonly bashPath: string | undefined;
  private readonly filesEnabled: boolean;
  get workspaceRegistry() { return this.sessions.workspaces; }
  get defaultCwd() { return path.resolve(this.config.fileRoots[0]!); }
  private readonly dispatcher: ToolDispatcher<AuthorizationRequest>;
  private readonly profiles?: ProfileManager;
  private readonly gateway: Gateway;
  private resources!: {
    revision: number;
    tools: ToolDescriptor[];
    models: Map<string, ReturnType<Gateway["buildModel"]>>;
  };
  private readonly active = new Map<RunId, ActiveRun>();
  /** 正在处理取消：终态派发的订阅者回调里再调 cancel 不会重入这套收口。 */
  private readonly canceling = new Set<RunId>();
  private counter = 0;
  /** 已随所属上下文释放：dispose 幂等、startRun 拒绝旧引用重启。 */
  private disposed = false;

  private readonly piSessions = new Map<string, PiSession>();
  private piTools: string[] = [];
  private profileAllowed: ReadonlySet<string> | undefined;
  private piCommands: { name: string; description: string }[] = [];
  private readonly config: RuntimeConfig;
  private providers?: ProviderSettings;

  async modelSettings(operation:'list'|'discover'|'change', form:Record<string,unknown>={}) {
    await this.ready;
    if(this.disposed || !this.providers) throw new SettingsError('当前宿主不支持模型设置',403);
    if(operation==='list') return {...this.providers.snapshot(),connections:this.connections()};
    if(operation==='discover') return this.providers.discover(form);
    if(this.active.size || this.journaling.size || this.compacting.size) throw new SettingsError('请等待正在运行的任务结束后再保存',409);
    const result=this.providers.change(form);
    return {...result,connections:this.reloadResources().connections};
  }

  // 约定：不用 TS 参数属性（strip-only 不支持），见 docs/PROGRESS.md §3 D5。
  constructor(ctx: Context, config: RuntimeConfig) {
    super(ctx, "vsh");
    if (config.readOnlyDemo && config.plugins && Object.keys(config.plugins.catalog).length) {
      throw new Error("只读演示不允许附加插件");
    }
    if (config.piExtensions?.length && (config.policy === false || config.readOnlyDemo)) throw new Error('Pi 扩展需要标准审批宿主');
    this.config = config.piExtensions ? { ...config, piExtensions: config.piExtensions.slice() } : config;
    if (config.budget) {
      for (const [key,value] of Object.entries(config.budget)) {
        if (!Number.isSafeInteger(value) || value <= 0 || (key==='timeoutMs' && value>2147483647)) throw RangeError('无效运行预算');
      }
      this.config = {...this.config,budget:{...config.budget}};
    }
    const limits = config.retention ?? (config.services?.storage ? {maxCompletedRuns:Infinity,maxCompletedEvents:Infinity} : {});
    this.runs = new RunRegistry((session,event,item) => {
      this.policy?.observe(this.sessions, session, event, () => this.ctx.logger.warn('approval audit write failed'));
      if (!event.runId) return;
      try { this.sessions.appendRunEvent?.(item); } catch { this.ctx.logger.warn('运行事件归档失败'); }
      const lease = this.leases.get(event.runId);
      lease?.onEvent(item);
      if (event.type==='run_finished') {
        this.leases.delete(event.runId);
        lease?.afterRun({runId:event.runId,sessionId:session,status:event.status});
      }
    }, {...limits,onBudget: id => {
      this.active.get(id)?.queue.close();
      this.policy?.cancel(id);
      void this.writeFailure(id,'VSH_E_BUDGET_EXCEEDED');
    }});
    this.services = createBuiltinRegistry(config.services, ctx);
    try {
      this.policy = attachPolicy(this.runs, config.policy, ctx);
      if (!config.readOnlyDemo && (config.bash === true || typeof config.bash === 'string')) {
        this.bashPath = findBash(typeof config.bash === 'string' ? config.bash : undefined);
        if (!this.bashPath) ctx.logger.warn('未发现 Bash，已跳过 bash 工具。可设置 VSH_BASH_PATH');
      }
      this.filesEnabled = config.files !== false;
      this.dispatcher = new ToolDispatcher(this.runs, this.policy?.interceptor);
      this.gateway = this.services.get("gateway")({
        // M0：凭据引用从环境变量解析。规划要求接系统凭据库且不落日志 —— 见 docs/PROGRESS.md §5 未测项。
        resolveCredential: (ref) => this.providers?.resolve(ref) ?? process.env[ref],
      });
      if (config.connection) this.gateway.addConnection(config.connection);
      for (const spec of config.extraConnections ?? []) this.gateway.addConnection(spec);
      this.workspacePolicy = this.services.get("workspace")({ protectedDirs: [config.backupDir, ...this.protectedDirs()].map(dir => path.resolve(dir)) });
      this.registerTools(this.dispatcher, config.fileRoots);
      this.sessions = this.services.get("storage")(config.storeDir, this.workspacePolicy);
      this.archive = new RunArchive(this.sessions,this.runs);
      this.compacting = new CompactCoordinator({
        sessions: this.sessions, gateway: this.gateway, generate: this.services.get('compaction'),
        auto: config.autoCompact, lookup: id => this.archive.lookup(id),
        busy: (session, except) => [...this.journaling.values()].includes(session) ||
          [...this.active].some(([id, run]) => id !== except && run.session === session),
      });
      if (!config.readOnlyDemo && this.gateway.removeConnection && this.gateway.discoverModels && this.sessions.readProviders && this.sessions.writeProviders) {
        this.providers = new ProviderSettings(this.gateway,this.sessions,config.storeDir);
      }
      this.reloadResources();
      if (config.plugins) {
        this.profiles = new ProfileManager(ctx, config.plugins, !!this.policy, (_, generation) => {
          this.profileAllowed = generation.allowed;
          const tools = generation.bind(this.dispatcher).descriptors();
          this.resources = { ...this.resources, tools, revision: this.resources.revision + 1 };
        });
      }
    } catch (error) {
      this.releaseBuiltins();
      throw error;
    }
    this.ready = this.archive.restore().then(async () => {
      if (!this.disposed && this.config.piExtensions?.length) {
        const probe = await openPi(this.config.piExtensions, this.resources.tools, '', this.defaultCwd, true, { models: [...this.resources.models.values()], flags: this.config.piFlags ?? {} });
        try { this.piCommands = probe.list(); this.piTools = probe.extra.map(t => t.name); } finally { await probe.close(); }
      }
      if (!this.disposed && config.plugins) await this.profiles!.switch(config.plugins.initial);
    }).catch(error => { this.dispose(); throw error; });
    this.ctx.effect(() => () => this.dispose());
  }

  private releaseBuiltins() {
    void Promise.all([this.policy?.dispose(), this.services.dispose()])
      .catch(() => this.ctx.logger.warn("builtin cleanup failed"));
  }

  private protectedDirs() {
    const dir = this.config.storeDir;
    return dir && dir !== ":memory:" ? [dir,keyDirectory] : [keyDirectory];
  }

  private registerTools(dispatcher: ToolDispatcher<AuthorizationRequest>, roots: string[]) {
    // requireApprovalSnapshots：宿主侧覆盖类调用必须带着批准版本快照进执行入口，缺失即拒（P055 fail-closed）。
    this.config.tools?.(dispatcher);
    if (this.filesEnabled) {
      const files = this.services.get("files")({ roots, protectedDirs: this.protectedDirs(), backupDir: this.config.backupDir, requireApprovalSnapshots: true }, (notice) => {
        this.publish({ type: "file_change", runId: notice.runId, callId: notice.callId, kind: notice.kind, target: notice.target, bytes: notice.bytes, recoverable: notice.recoverable });
      });
      files.register(dispatcher, this.config.readOnlyDemo, this.config.fileDiscovery ? "pi-discovery" : "pi");
    }
    if (this.bashPath) {
      const connections = [...this.config.connection ? [this.config.connection] : [], ...this.config.extraConnections ?? []];
      dispatcher.register(bashTool(this.bashPath, path.resolve(roots[0]!), connections.map(c => c.credentialRef)));
    }
  }

  // ---- 查询接口（WebUI 与测试共用） ----

  newSessionId(): SessionId {
    return `web-${Date.now().toString(36)}-${randomUUID().replaceAll("-", "")}`;
  }

  async createSession(workspaceId?: string) {
    await this.ready;
    if (this.disposed) throw new RuntimeUnavailableError();
    return this.sessions.createSession(this.newSessionId(), workspaceId);
  }

  private defaultConnection(): string {
    const id = this.providers?.defaultId || this.config.connection?.id || this.resources.models.keys().next().value;
    if (!id) throw Object.assign(new Error('请在设置中启用聊天模型'), {code:'VSH_E_MODEL_REQUIRED'});
    return id;
  }

  private async piBindings(session: string, connection = this.defaultConnection()) {
    const history = await this.sessions.history(session);
    const state = this.piSessions.get(session) ?? new PiSession();
    this.piSessions.set(session, state);
    const effective = this.compacting.context(this.compacting.snapshot(session, history));
    const contextTokens = historyTokens(effective.history, 'summary' in effective ? effective.summary : '');
    return { contextTokens, session: state, history, flags: this.config.piFlags ?? {}, models: [...this.resources.models.values()],
      current: this.resources.models.get(connection) ?? this.gateway.buildModel(connection) };
  }

  async piCommand(session: string, name: string, args: string) {
    return (await this.piCommandResult(session, name, args)).text;
  }

  private readonly journaling = new Map<RunId, SessionId>();
  private readonly compacting: CompactCoordinator;

  async piCommandResult(session: string, name: string, args: string, currentConnection?: string): Promise<{text:string; editor?:string | undefined; destination?:string; connection?:string}> {
    await this.ready;
    if (this.disposed || (name !== 'compact' && !this.piCommands.some(c => c.name === name))) throw new Error('未知扩展命令');
    const cwd = await this.sessions.sessionCwd(session) ?? this.defaultCwd;
    this.workspacePolicy.assertSafe(cwd);
    let destination: string | undefined;
    const bindings = await this.piBindings(session, currentConnection);
    const pi = await openPi(this.config.piExtensions ?? [], this.resources.tools, session, cwd, false, {
      ...bindings, ...(this.profileAllowed ? { allowed: this.profileAllowed } : {}),
      switchSession: async id => {
        if (destination || (id !== undefined && !(await this.sessionList()).includes(id))) return false;
        destination = id ?? (await this.createSession()).id;
        return true;
      }, reload: () => this.reloadResources(),
    });
    try {
      if (name === 'compact') {
        try { return { text: await this.compacting.manual(session,currentConnection ?? this.defaultConnection(),{customInstructions:args},pi,args.trim() === 'undo') }; }
        catch (error) {
          const reason = error instanceof Error && ['没有新的完整轮次','会话忙','扩展取消压缩','存储不支持压缩'].includes(error.message) ? error.message : '摘要生成或保存失败';
          return { text:`${reason}，历史保持不变` };
        }
      }
      let text = await pi.command(name, args);
      const selected = pi.info.model;
      const connection = selected && (selected.id !== bindings.current.id || selected.baseUrl !== bindings.current.baseUrl) ? [...this.resources.models].find(([,m]) =>
        m.id === selected.id && m.provider === selected.provider && m.baseUrl === selected.baseUrl)?.[0] : undefined;
      if (pi.pending.length) text = [text, await this.compacting.manual(session,connection ?? currentConnection ?? this.defaultConnection(),pi.pending.shift()!,pi)].filter(Boolean).join('\n');
      return { text, ...(connection ? { connection } : {}), ...(destination ? { destination } : {}), editor: pi.info.editor?.slice(0, 65536) };
    } finally { await pi.close(); }
  }

  resourceSnapshot(): ResourceSnapshot {
    return { ...(this.piCommands.length ? { piCommands: structuredClone(this.piCommands) } : {}), ...this.profiles?.info(), revision: this.resources.revision, connections: this.connections(),
      defaultId: this.providers?.defaultId || this.config.connection?.id || '',
      tools: [...this.resources.tools.map(tool => tool.name), ...this.piTools.filter(name => !this.profileAllowed || this.profileAllowed.has(name))], readOnlyDemo: !!this.config.readOnlyDemo };
  }

  /** 从宿主白名单重建模型和工具描述；在途运行继续使用旧版本。 */
  reloadResources(): ResourceSnapshot {
    if (this.disposed) throw new RuntimeUnavailableError();
    const models = new Map(this.connections().map(({ id }) => [id, this.gateway.buildModel(id)]));
    this.resources = { models, tools: this.profiles && this.resources ? this.resources.tools : this.dispatcher.descriptors(), revision: (this.resources?.revision ?? 0) + 1 };
    return this.resourceSnapshot();
  }

  async switchProfile(name: string) {
    await this.ready;
    if (!this.profiles || this.disposed) throw new RuntimeUnavailableError();
    await this.profiles.switch(name);
    return this.resourceSnapshot();
  }

  async historyWithStatus(id: SessionId): Promise<HistoryMessage[]> {
    return (await this.history(id)).map(message => {
      const run = message.runId && this.archive.lookup(message.runId);
      return run && run.sessionId === id ? { ...message, runStatus: run.status } : message;
    });
  }

  async sessionSnapshot(id: SessionId): Promise<SessionSnapshot | undefined> {
    await this.ready;
    const [session, messages, approvals] = await Promise.all([
      this.sessions.getSession(id), this.historyWithStatus(id), this.sessions.listApprovals(id),
    ]);
    if (!session) return undefined;
    const previews: SessionSnapshot["previews"] = Object.create(null);
    const runs = [...this.archive.session(id)].map(({ runId, status }) => {
      const pending = this.pendingAuthorizations(runId);
      for (const request of pending) previews[request.id] = this.authorizationPreview(request.id);
      const events=this.since(runId,0);
      return { runId, status, lastSeq: events.at(-1)?.seq ?? 0, events, pending, queue: this.readQueue(runId) };
    });
    return { session, messages, approvals, runs, previews };
  }

  egress(): readonly EgressRecord[] {
    return this.gateway.egress;
  }

  connections() {
    // 只回报连接标识与端点主机，凭据引用名可以显示、值永远不显示。
    return this.gateway.listConnections().map(({ id, baseUrl, modelId, credentialRef }) => ({ id, baseUrl, modelId, credentialRef, ...this.providers?.summary(id) }));
  }

  since(runId: RunId, seq: number): SequencedEvent[] {
    return this.archive.since(runId, seq);
  }

  status(runId: RunId): RunStatus | undefined {
    return this.archive.lookup(runId)?.status;
  }

  history(session: SessionId): Promise<ChatMessage[]> {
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
    return this.policy?.waitingCount ?? 0;
  }

  async sessionList(): Promise<SessionId[]> {
    return (await this.sessions.listSessions()).map(({ id }) => id);
  }

  runReply(runId: RunId): Promise<string | undefined> {
    return this.sessions.runReply(runId);
  }

  // ---- 运行 ----

  async startRun(prompt: string, session: SessionId = "default", connectionId?: string): Promise<RunId> {
    await this.ready;
    const selectedConnection = connectionId ?? this.defaultConnection();
    // 已随所属上下文释放：旧引用不得再开新运行（在建记录之前抛，带 code 供调用方分类）。
    if (this.disposed) throw new RuntimeUnavailableError();
    const runId = `run-${Date.now().toString(36)}-${++this.counter}`;
    const controller = new AbortController();
    // 先把引擎端口建起来再创建记录：`enginePorts` 里 `gateway.connection(selectedConnection)` 对未知连接
    // 会当场抛 VSH_E_GATEWAY_TARGET_NOT_ALLOWED。校验放在创建之前，失败的 startRun 就不会留下
    // queued 占位、run_started 历史或 active 条目（未知连接的清理路径本来没有 finally 可等）。
    const cwd = await this.sessions.sessionCwd(session);
    if (this.disposed) throw new RuntimeUnavailableError();
    // 共享审批规则与待决队列；路径解析、读摘要与批准快照随运行隔离。绝不修改进程 cwd。
    let dispatcher = this.dispatcher;
    if (cwd !== undefined) {
      try {
        if (this.workspacePolicy.validate(cwd) !== cwd) throw new Error();
        this.workspacePolicy.assertSafe(cwd);
      } catch {
        throw Object.assign(new Error("工作目录已失效"), { code: "VSH_E_WORKSPACE_INVALID" });
      }
      dispatcher = new ToolDispatcher(this.runs, this.policy?.interceptor);
      this.registerTools(dispatcher, [cwd]);
    }
    const lease = this.profiles?.acquire();
    let pi: PiRun | undefined;
    let handedOff = false;
    try {
      if (lease) dispatcher = lease.generation.bind(dispatcher);
      if (this.config.piExtensions?.length) {
        const bindings = await this.piBindings(session, selectedConnection);
        pi = await openPi(this.config.piExtensions, dispatcher.descriptors(), session, cwd ?? this.defaultCwd, false, {
          enqueue: (text,mode) => this.changeQueue(runId,{session,action:'add',mode,text}),
          hasPending: () => this.active.get(runId)?.queue.hasPending() ?? false,
          ...bindings, signal: controller.signal, abort: () => { if (!this.cancel(runId)) controller.abort(); },
          ...(lease?.generation.allowed ? { allowed: lease.generation.allowed } : {}),
        });
        if (pi.extra.length) dispatcher = dispatcher.fork(pi.extra);
      }
      const result = await this.launch(runId, session, controller, selectedConnection, dispatcher, prompt, cwd, () => {
        void pi?.close(); lease?.release();
      }, pi, lease);
      handedOff = true;
      return result;
    } finally {
      if (!handedOff) { await pi?.close(); lease?.release(); }
    }
  }

  private async launch(runId: RunId, session: SessionId, controller: AbortController, connectionId: string,
    dispatcher: ToolDispatcher<AuthorizationRequest>, prompt: string, cwd: string | undefined, release: () => void, pi?: PiRun, lease?: ReturnType<ProfileManager['acquire']>): Promise<RunId> {
    let systemPrompt = buildSystemPrompt(dispatcher, this.config.systemPrompt, cwd, !!this.policy);
    const extra = lease?.beforeRun({runId,sessionId:session,prompt});
    if (extra) systemPrompt += `

${extra}`;
    const originalPrompt = prompt;
    let handled = false;
    if (pi) ({ prompt, systemPrompt, handled } = await pi.prepare(prompt, systemPrompt));
    if (pi?.info.model) {
      const current = this.resources.models.get(connectionId);
      const selected = pi.info.model;
      if (selected.id !== current?.id || selected.provider !== current.provider || selected.baseUrl !== current.baseUrl) {
        const match = [...this.resources.models].filter(([,m]) => m.id === selected.id && m.provider === selected.provider && m.baseUrl === selected.baseUrl);
        if (match.length !== 1) throw Error('Pi 模型连接不唯一');
        connectionId = match[0]![0];
      }
    }
    const manual = pi?.pending.shift();
    if (manual) await this.compacting.manual(session,connectionId,manual,pi);
    if (controller.signal.aborted) throw Error('Pi 已取消');
    const queue = createSteering(this.sessions,runId,event => this.publish(event));
    let engine: Engine;
    try {
      const ports = enginePorts({
        gateway:this.gateway, model:this.resources.models.get(connectionId) ?? this.gateway.buildModel(connectionId),
        transform:this.services.get('context'), policy:this.policy, bash:!!this.bashPath,
        active:()=>this.active.has(runId), beforeStep:()=>this.runs.beforeStep(runId),
        publish:event=>this.publish(event), changeStatus:(id,status)=>this.changeStatus(id,status),
      },runId,controller.signal,connectionId,dispatcher,pi);
      engine = this.services.get('engine')({...ports,steering:queue});
    } catch (error) {
      controller.abort();
      throw error;
    }
    const messages = await this.sessions.history(session);
    if (this.disposed) throw new RuntimeUnavailableError();
    if (this.compacting.has(session)) throw Error('正在压缩会话');
    const snapshot = this.compacting.snapshot(session, messages, runId);
    const record = this.runs.create(runId, session);
    record.abort.signal.addEventListener('abort', () => controller.abort(), {once:true});
    this.journaling.set(runId,session);
    if (lease) this.leases.set(runId,lease);
    // journal 落盘失败（recordRunStart / 用户消息 append）就地收口：不留 queued 占位、不发模型请求。
    let started = false;
    try {
      await this.sessions.createSession(session);
      await this.sessions.recordRunStart(runId, session);
      started = true;
      this.publish({ type: "run_started", runId, sessionId: session });
      await this.sessions.appendMessage(session, {
        id: `${runId}-user`,
        role: "user",
        runId,
        content: [{ type: "text", text: originalPrompt }],
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      // journal 落盘失败：abort 这个尚未开跑的 run，收口 failed 终态（不留 queued 占位），原错误上抛给调用方。
      // 存储码而非引擎码：这不是「进程重启遗留中断」，UI 得如实说保存失败。
      // 此处 engine.run 还没被调用，模型请求必然未发出。
      controller.abort();
      if (started) await this.writeFailure(runId, "VSH_E_STORAGE_WRITE_FAILED");
      this.runs.finish(runId, "failed", "VSH_E_STORAGE_WRITE_FAILED");
      throw error;
    } finally { this.journaling.delete(runId); }

    if (this.disposed) throw new RuntimeUnavailableError();
    this.active.set(runId, { queue, engine, controller, session, dispatcher });
    if (this.config.budget) this.runs.armBudget(runId,this.config.budget);
    pi?.start(detail => this.publish({ type: 'notice', level: 'info', code: 'VSH_I_PI_EXTENSION', runId, detail }));

    // 运行在后台进行；终态由 finish 唯一确定（终态之后的写入会被 registry 拒收）。
    if (handled) this.changeStatus(runId, 'running');
    const completion = handled ? Promise.resolve<RunOutcome>({ status: 'succeeded', text: '' }) : (async () => {
      const window = this.resources.models.get(connectionId)?.contextWindow ?? 0;
      const context = manual ? this.compacting.context(snapshot) :
        await this.compacting.beforeRun(snapshot, runId, connectionId, window, controller.signal, pi);
      controller.signal.throwIfAborted();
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
        return this.persistAndFinish(runId, session, outcome.status, outcome.reason, outcome.text, outcome.stopReason);
      })
      .catch(async () => {
        this.runs.stopClock(runId);
        // 兜底：引擎内部已分类错误，走到这里说明有未预期异常，仍必须给出唯一终态。
        // 引擎拒绝走原码（不是存储故障），journal 写失败不得变成 unhandled rejection。
        this.policy?.settlePendingFor(runId);
        // 已取消不改判：cancel 后引擎拒绝的 run，journal 已记 cancelled，不再覆写。
        if (this.disposed || record.terminal) return;
        await this.writeFailure(runId, "VSH_E_ENGINE_UNAVAILABLE");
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

  readQueue(runId: RunId) {
    const rows = this.sessions.readQueue?.(runId) ?? [];
    if (!isTerminal(this.status(runId) ?? 'queued')) return rows;
    return rows.map(row => row.state === 'consumed' ? row : {...row,state:'undelivered' as const});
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
      void this.sessions.recordRunFinish(runId, "cancelled", "VSH_E_ENGINE_CANCELLED")
        .catch(() => this.ctx.logger.warn(`cancel: journal write failed for ${runId}`));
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
  setApprovalPolicy(sessionId: SessionId, mode: ApprovalMode): void {
    this.policy?.setPolicy(sessionId, mode);
  }

  registerApprovalRule(rule: ApprovalRule): () => void {
    return this.policy?.register(rule) ?? (() => {});
  }


  /**
   * WebUI 提交决定。只有仍在等待的决定有效：请求不存在、已被决定、或在 policy 侧已过期，
   * 都返回 false，并把等待方按 expired 收口（绝不落到执行）。
   */
  decide(requestId: string, decision: Extract<AuthorizationDecision, "approved" | "denied">): boolean {
    return this.policy?.decide(requestId, decision) ?? false;
  }
  /**
   * 按 run 列出待授权请求。HTTP 侧的 pending 属于某个 run 的快照，
   * 跨 run 混在一起会让 WebUI 把 A 的批准点到 B 头上。
   */
  pendingAuthorizations(runId: RunId): AuthorizationRequest[] {
    return this.policy?.pendingAuthorizations(runId) ?? [];
  }

  /**
   * 审批内存预览：只在请求仍 pending（未决定、未过期）期间可取，其余情形返回 null。
   * 内容取自引擎随申请递来的 args，仅随 GET 预览响应返回，绝不写入事件、日志或快照。
   */
  authorizationPreview(requestId: string): string | null {
    return this.policy?.authorizationPreview(requestId) ?? null;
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
      void this.writeFailure(interruptedId, "VSH_E_ENGINE_UNAVAILABLE");
    }
    this.compacting.dispose();
    for (const [runId, run] of this.active) {
      run.controller.abort();
      run.engine.abort();
      // 记账在销毁时释放：槽位、待决、批准与事件去重集合都清掉——宿主已经不存在，没有 finally 可等。
      run.dispatcher.releaseRun(runId);
    }
    this.active.clear();
    this.piSessions.clear();
    void this.profiles?.dispose();
    // 订阅表也在此刻清空：宿主退出后不该再有能回调的监听。
    this.runs.clearObservers();
    this.releaseBuiltins();
    void this.sessions.close().catch(() => this.ctx.logger.warn("database close failed"));
  }

  private async writeFailure(run: RunId, reason: VshErrorCode): Promise<void> {
    try {
      await this.sessions.recordRunFinish(run, "failed", reason);
    } catch {
      this.ctx.logger.warn(`journal write failed for ${run}`);
    }
  }

  // ---- 内部接线 ----

  /**
   * 引擎正常收尾的统一入口（.then 路径）：先持久助手消息与 journal、再封注册表终态。
   * 持久失败就地降级 failed+存储码（不谎报进程重启）、绝不外抛——then 里抛出会被 .catch
   * 接住，catch 里同一故障再抛就是 unhandled rejection，run 反而停在非终态。
   * 取消优先由 registry 保证：cancelRequested 时 finish 拒非 cancelled 终态。
   */
  private async persistAndFinish(runId: RunId, session: SessionId, status: RunOutcome["status"], reason: VshErrorCode | undefined, text?: string, stopReason?: StopReason): Promise<void> {
    try {
      if (text) {
        await this.sessions.appendMessage(session, {
          id: `${runId}-assistant`,
          role: "assistant",
          runId,
          content: [{ type: "text", text }],
          ...(stopReason ? { stopReason } : {}),
          createdAt: new Date().toISOString(),
        });
      }
      if (this.runs.get(runId)?.terminal !== false) return;
      await this.sessions.recordRunFinish(runId, status, reason, text);
      this.runs.finish(runId, status, reason);
    } catch {
      if (this.runs.get(runId)?.terminal !== false) return;
      await this.writeFailure(runId, "VSH_E_STORAGE_WRITE_FAILED");
      this.runs.finish(runId, "failed", "VSH_E_STORAGE_WRITE_FAILED");
    }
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
}
