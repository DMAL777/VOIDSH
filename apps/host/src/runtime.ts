import { UploadStore } from './builtins/services/uploads.ts';
import { ProviderSettings, SettingsError } from './builtins/services/providers.ts';
import { RuntimeUnavailableError, validateConfig, type RuntimeConfig } from './runtime-config.ts';
export { RuntimeUnavailableError, type RuntimeConfig } from './runtime-config.ts';
import { workspaceTools } from './workspace-tools.ts';
import { PiHost } from './pi-host.ts';
import { ContextWorkspace } from './builtins/services/context-workspace.ts';
import { RunOrchestrator } from './run-orchestrator.ts';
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
  RunId,
  RunStatus,
  SequencedEvent,
  SessionId, SessionSnapshot, ResourceSnapshot, HistoryMessage, ToolDescriptor,
} from "@voidsh/contracts";
import { RunRegistry } from "@voidsh/core";
import path from "node:path";
import type { ApprovalMode, ApprovalRule } from "@voidsh/policy";
import type { EgressRecord } from "@voidsh/model-gateway";
import type { Storage, Gateway, ServiceRegistry } from "./registry.ts";
import { createBuiltinRegistry } from "./builtins/services/index.ts";
import { createBuiltinPolicy } from '@voidsh/policy';
import { PolicyController } from './builtins/policy-plugin.ts';
import { attachPolicy } from "./builtins/policy.ts";
import { ProfileManager } from "./plugins.ts";
import { CompactCoordinator } from './compact-coordinator.ts';
import { RunArchive } from './run-archive.ts';
import { isTerminal } from '@voidsh/contracts';

// 可信宿主的装配入口；不向 HTTP 开放模块路径。
export type { PolicyPort, PolicyFactory } from "./builtins/policy.ts";
export { adaptDshPlugin, adaptPiPlugin } from "./adapters/index.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    vsh: VshRuntime;
  }
}
export class VshRuntime extends Service {
  readonly ready: Promise<void>;
  readonly runs: RunRegistry;
  private readonly archive: RunArchive;
  readonly sessions: Storage;
  readonly uploads: UploadStore;
  private readonly services: ServiceRegistry;
  private readonly policy: ReturnType<typeof attachPolicy>;
  get workspaceRegistry() { return this.sessions.workspaces; }
  get defaultCwd() { return path.resolve(this.config.fileRoots[0]!); }
  readonly policyAdmin?: PolicyController;
  get pluginAdmin() { return this.profiles; }
  private readonly profiles?: ProfileManager;
  private readonly gateway: Gateway;
  private resources!: {
    revision: number;
    tools: ToolDescriptor[];
    models: Map<string, ReturnType<Gateway["buildModel"]>>;
  };
  /** 已随所属上下文释放：dispose 幂等、startRun 拒绝旧引用重启。 */
  private disposed = false;
  private profileAllowed: ReadonlySet<string> | undefined;
  private readonly config: RuntimeConfig;
  private providers?: ProviderSettings;

  private readonly orchestrator: RunOrchestrator;
  private readonly defaults: ReturnType<typeof workspaceTools>['defaults'];
  private readonly pi: PiHost;
  async modelSettings(operation:'list'|'discover'|'change', form:Record<string,unknown>={}) {
    await this.ready;
    if(this.disposed || !this.providers) throw new SettingsError('当前宿主不支持模型设置',403);
    if(operation==='list') return {...this.providers.snapshot(),connections:this.connections()};
    if(operation==='discover') return this.providers.discover(form);
    if(this.orchestrator.busy) throw new SettingsError('请等待正在运行的任务结束后再保存',409);
    const result=this.providers.change(form);
    return {...result,connections:this.reloadResources().connections};
  }

  // 约定：不用 TS 参数属性（strip-only 不支持），见 docs/PROGRESS.md §3 D5。
  constructor(ctx: Context, config: RuntimeConfig) {
    super(ctx, "vsh");
    this.config = validateConfig(config);
    this.uploads = new UploadStore(config.storeDir);
    const warn=(message:string)=>this.ctx.logger.warn(message);
    const limits = config.retention ?? (config.services?.storage ? {maxCompletedRuns:Infinity,maxCompletedEvents:Infinity} : {});
    this.runs = new RunRegistry((session,event,item) => {
      this.policy?.observe(this.sessions, session, event, () => this.ctx.logger.warn('approval audit write failed'));
      if (!event.runId) return;
      try { this.sessions.appendRunEvent?.(item); } catch { this.ctx.logger.warn('运行事件归档失败'); }
      this.orchestrator.observe(session,item);
    }, {...limits,onBudget:id=>this.orchestrator.onBudget(id)});
    this.services = createBuiltinRegistry(config.services, ctx);
    try {
      if(config.managedPolicy){
        if(config.policy!==undefined || config.readOnlyDemo) throw Error('conflicting policy');
        const controller=this.policyAdmin=new PolicyController(ctx,config.storeDir??':memory:',config.managedPolicy);
        this.policy=attachPolicy(this.runs,runs=>{
          const gate=createBuiltinPolicy(runs);
          gate.approval.bindProvider(controller.evaluate);
          return gate;
        },ctx);
      } else this.policy = attachPolicy(this.runs, config.policy, ctx);
      const tools=workspaceTools(this.config,this.services,this.runs,this.policy,event=>this.orchestrator.publish(event),warn);
      this.gateway = this.services.get("gateway")({
        // M0：凭据引用从环境变量解析。规划要求接系统凭据库且不落日志 —— 见 docs/PROGRESS.md §5 未测项。
        resolveCredential: (ref) => this.providers?.resolve(ref) ?? process.env[ref],
      });
      if (config.connection) this.gateway.addConnection(config.connection);
      for (const spec of config.extraConnections ?? []) this.gateway.addConnection(spec);
      this.sessions=this.services.get('storage')(config.storeDir,tools.workspace);
      this.archive = new RunArchive(this.sessions,this.runs);
      const compacting = new CompactCoordinator({
        sessions: this.sessions, gateway: this.gateway, generate: this.services.get('compaction'),
        auto: config.autoCompact, lookup: id => this.archive.lookup(id),
        busy:(session,except)=>this.orchestrator.sessionBusy(session,except),
      });
      this.pi=new PiHost({
        sessions:this.sessions, workspace:tools.workspace, compacting, defaultCwd:this.defaultCwd,
        extensions:this.config.piExtensions ?? [], flags:config.piFlags ?? {},
        resources:()=>this.resources, allowed:()=>this.profileAllowed,
        model:id=>this.gateway.buildModel(id), defaultConnection:()=>this.defaultConnection(),
        sessionList:()=>this.sessionList(), createSession:()=>this.createSession(), reloadResources:()=>this.reloadResources(),
      });
      this.orchestrator=new RunOrchestrator({
        uploads:this.uploads, config:this.config, sessions:this.sessions, runs:this.runs, policy:this.policy, pi:this.pi, compacting,
        gateway:this.gateway, models:()=>this.resources.models, dispatcher:tools.forRun, acquire:()=>this.profiles?.acquire(),
        engine:ports=>this.services.get('engine')(ports), transform:this.services.get('context'),
        defaultCwd:this.defaultCwd, bash:tools.bash, warn,
      });
      // 清单使用独立描述器；运行实例始终由编排器按会话创建。
      const catalog = new ContextWorkspace(this.sessions,'',()=>{},warn);
      this.defaults=config.contextWorkspace && !config.readOnlyDemo && catalog.available
        ? tools.defaults.fork([catalog.tool()]) : tools.defaults;
      if (!config.readOnlyDemo && this.gateway.removeConnection && this.gateway.discoverModels && this.sessions.readProviders && this.sessions.writeProviders) {
        this.providers = new ProviderSettings(this.gateway,this.sessions,config.storeDir);
      }
      this.reloadResources();
      if (config.plugins) {
        this.profiles = new ProfileManager(ctx, config.plugins, !!this.policy, (_, generation) => {
          this.profileAllowed = generation.allowed;
          const tools = generation.bind(this.defaults).descriptors();
          this.resources = { ...this.resources, tools, revision: this.resources.revision + 1 };
        });
      }
    } catch (error) {
      this.releaseBuiltins();
      throw error;
    }
    this.ready = this.archive.restore().then(async () => {
      if (!this.disposed) await this.policyAdmin?.start();
      if (!this.disposed) await this.pi.probe();
      if (!this.disposed && config.plugins) await this.profiles!.switch(config.plugins.initial);
    }).catch(error => { this.dispose(); throw error; });
    this.ctx.effect(() => () => this.dispose());
  }

  private releaseBuiltins() {
    void Promise.all([this.policyAdmin?.dispose(),this.policy?.dispose(), this.services.dispose()])
      .catch(() => this.ctx.logger.warn("builtin cleanup failed"));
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

  async piCommand(session: string, name: string, args: string) {
    return (await this.piCommandResult(session, name, args)).text;
  }

  async piCommandResult(session:string,name:string,args:string,currentConnection?:string) {
    await this.ready;
    if (this.disposed) throw new RuntimeUnavailableError();
    return this.pi.command(session,name,args,currentConnection);
  }
  resourceSnapshot(): ResourceSnapshot {
    return { ...(this.pi.commands.length ? { piCommands: structuredClone(this.pi.commands) } : {}), ...this.profiles?.info(), revision: this.resources.revision, connections: this.connections(),
      defaultId: this.providers?.defaultId || this.config.connection?.id || '',
      tools: [...this.resources.tools.map(tool => tool.name), ...this.pi.tools.filter(name => !this.profileAllowed || this.profileAllowed.has(name))], readOnlyDemo: !!this.config.readOnlyDemo };
  }

  /** 从宿主白名单重建模型和工具描述；在途运行继续使用旧版本。 */
  reloadResources(): ResourceSnapshot {
    if (this.disposed) throw new RuntimeUnavailableError();
    const models = new Map(this.connections().map(({ id }) => [id, this.gateway.buildModel(id)]));
    this.resources = { models, tools: this.profiles && this.resources ? this.resources.tools : this.defaults.descriptors(), revision: (this.resources?.revision ?? 0) + 1 };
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

  async startRun(prompt: string, session: SessionId = "default", connectionId?: string, attachments?: readonly import("@voidsh/contracts").RunAttachment[]): Promise<RunId> {
    await this.ready;
    const selectedConnection = connectionId ?? this.defaultConnection();
    return this.orchestrator.startRun(prompt,session,selectedConnection,attachments);
  }
  readQueue(runId: RunId) {
    const rows = this.sessions.readQueue?.(runId) ?? [];
    if (!isTerminal(this.status(runId) ?? 'queued')) return rows;
    return rows.map(row => row.state === 'consumed' ? row : {...row,state:'undelivered' as const});
  }

  changeQueue(runId: RunId, request: Record<string,unknown>) {
    this.orchestrator.changeQueue(runId,request);
  }
  withIdleSession<T>(session:SessionId, operation:()=>Promise<T>) {
    return this.orchestrator.withIdleSession(session,operation);
  }
  forgetPiSession(session:SessionId) { this.pi.forgetSession(session); }
  piRequests(session:SessionId) { return this.pi.listRequests(session); }
  answerPiRequest(session:SessionId,id:string,value:unknown) { return this.pi.answerRequest(session,id,value); }
  cancelCleanup(runId:RunId) {return this.orchestrator.cancelCleanup(runId);}
  cancel(runId:RunId) {return this.orchestrator.cancel(runId);}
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
    this.orchestrator.dispose();
    this.uploads.dispose();
    this.pi.dispose();
    void this.profiles?.dispose();
    this.releaseBuiltins();
    void this.sessions.close().catch(() => this.ctx.logger.warn("database close failed"));
  }
}
