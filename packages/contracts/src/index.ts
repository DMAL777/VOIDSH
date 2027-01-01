/**
 * @voidsh/contracts —— 版本化消息、权限、错误码、事件与数据格式。
 * 依赖边界：本包不得引用 Pi / DSH / Cordis / 数据库 / UI 运行时，也不得引用 node: 内置模块。
 */

export const CONTRACT_VERSION = "1.0.0" as const;
export const EVENT_SCHEMA_VERSION = 1 as const;

export type RunId = string;
export type SessionId = string;
export type CallId = string;
export type RequestId = string;
export type Seq = number;

export interface WorkspaceSummary {
  id: string;
  path: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  sessionIds: readonly SessionId[];
  status: "ok" | "missing-dir";
}
export interface SessionMetadata {
  readonly cwd?: string;
  readonly title?: string;
  readonly workspaceId?: string | null;
  id: SessionId;
  createdAt: string;
  updatedAt: string;
}

/** 不保存工具参数、审批预览或目标路径。 */
export interface ApprovalRecord {
  request: Pick<AuthorizationRequest, "id" | "runId" | "callId" | "capability" | "operation" | "issuedAt" | "expiresAt">;
  decision: AuthorizationDecision | null;
  resolvedAt: string | null;
}

/** 规划 §2 执行与持久化约束：每次运行有独立 runId，状态取以下六值之一。 */
export type RunStatus = "queued" | "running" | "awaiting_authorization" | "succeeded" | "failed" | "cancelled";

export const TERMINAL_STATUSES: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** 重启时对未完成任务的标注；不是状态机终态，不触发重放。 */
export type RecoveryMark = "interrupted";

/** 本地错误码。规划要求普通日志只存错误码与必要诊断，不记正文、凭据、完整路径。 */
export type VshErrorCode =
  | "VSH_E_GATEWAY_TARGET_NOT_ALLOWED"
  | "VSH_E_GATEWAY_REDIRECT_REFUSED"
  | "VSH_E_GATEWAY_UNAUTHORIZED"
  | "VSH_E_GATEWAY_TIMEOUT"
  | "VSH_E_GATEWAY_STREAM_INTERRUPTED"
  | "VSH_E_GATEWAY_UNAVAILABLE"
  | "VSH_E_ENGINE_CANCELLED"
  | "VSH_E_ENGINE_OUTPUT_LIMIT"
  | "VSH_E_BUDGET_EXCEEDED"
  | "VSH_I_CONTEXT_ROLLBACK"
  | "VSH_I_PI_EXTENSION"
  | "VSH_E_ENGINE_UNAVAILABLE"
  | "VSH_E_POLICY_DENIED"
  | "VSH_E_POLICY_EXPIRED"
  | "VSH_E_POLICY_ARG_MISMATCH"
  | "VSH_E_TOOL_UNKNOWN"
  | "VSH_E_TOOL_FAILED"
  | "VSH_E_FS_OUT_OF_ROOTS"
  | "VSH_E_FS_EXISTS"
  | "VSH_E_FS_VERSION_CONFLICT"
  | "VSH_E_PROFILE_INVALID"
  | "VSH_E_WORKSPACE_INVALID"
  | "VSH_E_SESSION_BUSY"
  | "VSH_E_SESSION_INVALID"
  | "VSH_E_QUEUE_CONFLICT"
  | "VSH_E_PI_REQUEST_EXPIRED"
  | "VSH_E_PICK_DIR_BUSY"
  | "VSH_E_REVEAL_FAILED"
  | "VSH_E_MODEL_REQUIRED"
  | "VSH_E_SESSION_NOT_FOUND"
  | "VSH_E_RUN_NOT_FOUND"
  | "VSH_E_LATE_WRITE_REJECTED"
  | "VSH_E_STORAGE_WRITE_FAILED"
  | "VSH_E_HOST_UNAUTHENTICATED"
  | "VSH_E_HOST_ORIGIN_REJECTED";

export type StopReason = "stop" | "length" | "toolUse" | "aborted" | "error";

/** 归一化对话消息。工具参数与结果在对话流中展示，不另设隐藏通道。 */
export interface TextBlock {
  type: "text";
  text: string;
}
export type AllowedImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export interface ImageBlock {
  type: "image";
  mimeType: AllowedImageMimeType;
  /** 不含 data: 前缀的纯 base64 内容。 */
  data: string;
  name?: string;
  bytes?: number;
}
export interface AttachmentBlock {
  type: "attachment";
  uploadId?: string;
  name: string;
  mimeType: string;
  bytes: number;
  /** UTF-8 文本文件内容（受单文件上限约束）。 */
  text?: string;
}
export interface Upload { kind: 'upload'; id: string; name: string; mimeType: AllowedImageMimeType | 'application/octet-stream'; bytes: number }
export type RunAttachment =
  | Upload
  | { kind: "image"; name: string; mimeType: AllowedImageMimeType; data: string }
  | { kind: "file"; name: string; mimeType: string; text: string };
export const UPLOAD_LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxImageBytes: 32 * 1024 * 1024,
  maxConcurrent: 3,
} as const;
export const ATTACHMENT_LIMITS = {
  maxCount: 6,
  maxImageBytes: 5 * 1024 * 1024,
  maxFileBytes: 256 * 1024,
  maxTotalFileBytes: 512 * 1024,
  maxNameLength: 128,
} as const;
export interface ToolCallBlock {
  type: "toolCall";
  callId: CallId;
  tool: string;
  args: Record<string, unknown>;
}
export interface ToolResultBlock {
  type: "toolResult";
  callId: CallId;
  ok: boolean;
  content: string;
}

export interface QueuedInput {
  id: string;
  mode: 'steer' | 'followUp';
  text: string;
  revision: number;
  state: 'pending' | 'delivering' | 'consumed' | 'undelivered';
}

export interface ChatMessage {
  addition?: QueuedInput['mode'];
  previousReply?: string;
  id: string;
  role: "user" | "assistant" | "system";
  runId?: RunId;
  content: (TextBlock | ImageBlock | AttachmentBlock | ToolCallBlock | ToolResultBlock)[];
  stopReason?: StopReason;
  createdAt: string;
}

/** 开放的能力标识（建议使用 namespace.action）。命名本身不授予权限。 */
export type Capability = string;

export interface AuthorizationRequest {
  id: RequestId;
  runId: RunId;
  callId: CallId;
  capability: Capability;
  operation: string;
  /** 工具与拦截器约定的规范化目标。 */
  normalizedTarget: string;
  /** 参数摘要，用于「参数改变必须重批」。 */
  argsDigest: string;
  issuedAt: string;
  expiresAt: string;
}

export type AuthorizationDecision = "approved" | "denied" | "expired" | "mismatch";

/** message_end 为单次请求用量，run_finished 为已知用量之和；未知时省略。 */
export interface RunUsage {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface RunBudget {
  maxTokens?: number;
  maxSteps?: number;
  timeoutMs?: number;
}

/** 事件：宿主→WebUI 的唯一对外叙述，带递增序号，终态后拒收迟到写入。 */
export type VshEvent =
  | { type: 'queue_changed'; runId: RunId }
  | { type: 'queue_consumed'; runId: RunId; id: string; mode: QueuedInput['mode']; text: string }
  | { type: "run_started"; runId: RunId; sessionId: SessionId }
  | { type: "run_status"; runId: RunId; status: RunStatus }
  | { type: "message_start"; runId: RunId; messageId: string }
  | { type: "text_delta"; runId: RunId; messageId: string; delta: string }
  | { type: "thinking_delta"; runId: RunId; messageId: string; delta: string }
  | { type: "message_end"; runId: RunId; messageId: string; stopReason: StopReason; usage?: RunUsage }
  | { type: "tool_requested"; runId: RunId; callId: CallId; tool: string; argsSummary: string }
  | { type: "authorization_required"; runId: RunId; request: AuthorizationRequest }
  | { type: "authorization_decided"; runId: RunId; requestId: RequestId; decision: AuthorizationDecision }
  | { type: "tool_finished"; runId: RunId; callId: CallId; ok: boolean; summary: string }
  | { type: "file_change"; runId: RunId; callId: CallId; kind: "created" | "replaced"; target: string; bytes: number; recoverable: boolean }
  | { type: "notice"; runId: RunId | null; level: "info" | "warn" | "error"; code: VshErrorCode; detail?: string }
  | { type: "run_finished"; runId: RunId; status: RunStatus; reason?: VshErrorCode; usage?: RunUsage; steps?: number };

export interface SequencedEvent {
  seq: Seq;
  at: string;
  event: VshEvent;
}

/** 模型连接描述（不含凭据本体，只含引用名）。 */
export interface ModelConnectionSpec {
  id: string;
  adapter: "openai-compatible";
  protocol?: "openai-completions" | "openai-responses";
  baseUrl: string;
  modelId: string;
  credentialRef: string;
  /** 显式免鉴权时不发送凭据。 */
  noAuth?: boolean;
  connectTimeoutMs: number;
  streamIdleTimeoutMs: number;
  /** 连接声明的模型窗口，不是实测余量。 */
  contextWindow?: number;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  capability: Capability;
}

export interface EgressRecord {
  connectionId: string;
  host: string;
  port: string;
  path: string;
  method: string;
  outcome: "allowed" | "refused" | "proxy-blocked" | "redirect-refused" | "unreachable" | "timeout" | "cancelled";
  at: string;
}

export type ConnectionSummary = Pick<ModelConnectionSpec, "id" | "baseUrl" | "modelId" | "credentialRef"> & {
  providerId?: string;
  providerName?: string;
  displayName?: string;
};
export interface ResourceSnapshot {
  defaultId?: string;
  piCommands?: { name: string; description: string }[];
  profile?: string;
  profiles?: string[];
  connections: ConnectionSummary[];
  tools: string[];
  revision: number;
  readOnlyDemo: boolean;
}
export type PolicyMode = 'ask'|'read-only'|'yolo';
export interface PolicyStatus {
  enabled: boolean;
  mode: PolicyMode;
  effective: PolicyMode|'deny';
  fault?: 'load'|'reload'|'evaluate'|'storage'|'unloaded';
  version: number;
}
export interface BootstrapResponse extends ResourceSnapshot {
  policy?: PolicyStatus;
  token: string;
  port: number;
  initialSessionId: SessionId;
  defaultCwd: string;
  workspaces: WorkspaceSummary[];
  /** 仅列待审会话标识，不携带预览、正文或决定。 */
  pendingSessions?: SessionId[];
}
export interface StartRunRequest { prompt: string; session?: SessionId; connection?: string; attachments?: (RunAttachment | {kind:"upload"; id:string})[] }
export interface DecisionRequest { decision: Extract<AuthorizationDecision, "approved" | "denied"> }
export interface RunResponse {
  queue: QueuedInput[];
  runId: RunId;
  status: RunStatus | null;
  events: SequencedEvent[];
  pending: AuthorizationRequest[];
  reply: string | null;
}
export type HistoryMessage = ChatMessage & { runStatus?: RunStatus };
export interface SessionSnapshot {
  session: SessionMetadata;
  messages: HistoryMessage[];
  approvals: ApprovalRecord[];
  runs: Array<{
    runId: RunId;
    status: RunStatus;
    lastSeq: Seq;
    queue: QueuedInput[];
    events: SequencedEvent[];
    pending: AuthorizationRequest[];
  }>;
  /** 仅限本次 no-store 响应，不得落盘或写入事件。 */
  previews: Record<RequestId, string | null>;
}
export interface ModelMetadata {
  uid?: string;
  name?: string;
  contextWindow?: number;
}
// 原生网页不依赖编译器。客户端路由表由回归测试逐项与此处比对。
export const API_PATHS = {
  bootstrap:'/api/bootstrap', profiles:'/api/profiles/switch', reload:'/api/resources/reload',
  plugins:'/api/plugins',
  policy:'/api/plugins/policy',
  actions:'/api/sessions/:id/actions',
  context:'/api/sessions/:id/context', diagnostics:'/api/sessions/:id/diagnostics',
  piCommand:'/api/pi/command', piRequests:'/api/sessions/:id/pi/requests',
  piAnswer:'/api/sessions/:id/pi/requests/:request', runs:'/api/runs', run:'/api/runs/:id',
  queue:'/api/runs/:id/queue', cancel:'/api/runs/:id/cancel', events:'/api/runs/:id/events',
  pickDir:'/api/workspaces/pick-dir', workspaces:'/api/workspaces', sessions:'/api/sessions',
  session:'/api/sessions/:id', snapshot:'/api/sessions/:id/snapshot', egress:'/api/egress',
  providers:'/api/settings/providers', discover:'/api/settings/discover',
  attachments:'/api/attachments', attachment:'/api/attachments/:id',
  approval:'/api/authorizations/:id', preview:'/api/authorizations/:id/preview',
  connections:'/api/connections', legacySession:'/api/session',
} as const;
export interface PiUIRequest {
  id:string; sessionId:SessionId; runId?:RunId;
  kind:'input'|'editor'|'select'|'confirm'; title:string;
  placeholder?:string; prefill?:string; options?:string[]; message?:string;
}
export interface ProviderEndpoint {
  id?:string; protocol:NonNullable<ModelConnectionSpec['protocol']>; baseUrl:string;
  /** 仅用于提交，不进入快照或诊断。 */
  apiKey?:string; noAuth?:boolean;
}
export type QueueChange = {session:SessionId} & (
  | {action:'add';mode:QueuedInput['mode'];text:string}
  | {action:'edit';id:string;revision:number;text:string}
  | {action:'remove';id:string;revision:number});
/** 写入体。上传及删除的 session、name 走查询参数，文件本体为二进制流。 */
export interface HttpRequests {
  actions:{action:'branch';messageId:string}|{action:'retry';runId:string;confirmed:true;connection:string};
  plugins:{id:string;enabled:boolean;version:number;config:Record<string,boolean|number>};
  policy:{enabled:boolean;mode:PolicyMode;version:number;confirmYolo?:true};
  startRun:StartRunRequest;
  createSession:{workspaceId?:string};
  manageSession:{action:'rename';title:string}|{action:'move';workspaceId:string|null}|{action:'delete'};
  workspaces:{action:'create';path:string;title?:string}|{action:'rename';id:string;title:string}|{action:'delete'|'reveal';id:string};
  pickDir:{defaultPath?:string};
  upload:{session:SessionId;name:string}; removeAttachment:{session:SessionId};
  queue:QueueChange; decide:DecisionRequest;
  piCommand:{session:SessionId;name:string;args:string;connection?:string};
  piAnswer:{value:string|boolean|null};
  switchProfile:{name:string};
  discovery:ProviderEndpoint;
  settings:{action:'delete';revision:number;id:string} | (ProviderEndpoint & {
    action:'save';revision:number;name:string;models:string[];enabled:string[];
    defaultModel?:string;metadata?:Record<string,ModelMetadata>;
  });
  reload:Record<string,never>; cancel:Record<string,never>;
}
export interface HttpResponses {
  actions:{destination:string;draft:string}|{runId:string}|{branches:{id:string;parent:string|null}[];choices:{messageId:string;preview:string}[];retry:null|{runId:string;tools:number;changes:number;preview:string}};
  context:{tokens:number;window:number|null;source:'configured'|'unknown';canUndo:boolean};
  diagnostics:{entries:{scope:'host'|'plugin'|'tool';run:number;code:string}[]};
  policy:PolicyStatus;
  plugins:{version:number;items:{id:string;enabled:boolean;error:boolean;tools:string[];config:Record<string,boolean|number>}[];otherTools:string[]};
  removeAttachment:{ok:true};
  switchProfile:ResourceSnapshot;
  piRequests:{requests:PiUIRequest[]};
  piAnswer:{ok:true};
  upload: Upload;
  discovery: {models:string[]};
  settings: {revision:number;defaultId:string;providers:Array<{id:string;name:string;protocol:string;baseUrl:string;hasKey:boolean;noAuth:boolean;metadata:Record<string,ModelMetadata>;models:string[];enabled:string[]}>;connections?:ConnectionSummary[];savedId?:string;selected?:string};
  bootstrap: BootstrapResponse;
  session: { connections: ConnectionSummary[] };
  connections: { connections: ConnectionSummary[] };
  reload: ResourceSnapshot;
  piCommand: { text: string; editor?:string | undefined; destination?:SessionId; connection?:string };
  egress: { egress: readonly EgressRecord[] };
  workspaces: { workspaces: WorkspaceSummary[]; workspaceId?: string; duplicate?: boolean };
  pickDir:
    | { status: "selected"; path: string }
    | { status: "cancelled" }
    | { status: "unavailable"; reason: string };
  createSession: { session: SessionMetadata };
  sessions: { sessions: SessionId[]; metadata: SessionMetadata[]; workspaces: WorkspaceSummary[]; activity?: {session: SessionId; pending: boolean}[] };
  manageSession: { ok: true; sessions: SessionId[]; metadata: SessionMetadata[]; workspaces: WorkspaceSummary[]; activity?: {session: SessionId; pending: boolean}[] };
  history: { sessionId: SessionId; messages: HistoryMessage[] };
  snapshot: SessionSnapshot;
  startRun: { runId: RunId };
  queue: { queue: QueuedInput[] };
  run: RunResponse;
  cancel: { cancelled: boolean; cleanup?: {confirmed:boolean; fileChanges:number; bash:boolean} };
  preview: { preview: string | null };
  decide: { decided: boolean };
  error: { error: string; detail?: string };
}
