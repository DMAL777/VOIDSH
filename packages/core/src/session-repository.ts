import type {
  ApprovalRecord, AuthorizationDecision, AuthorizationRequest, ChatMessage, RequestId,
  RunId, RunStatus, SessionId, SessionMetadata, StopReason, VshErrorCode,
} from "@voidsh/contracts";

export interface RunJournalEntry {
  runId: RunId;
  sessionId: SessionId;
  status: RunStatus;
  reason?: VshErrorCode;
  assistantText?: string;
  stopReason?: StopReason;
}

/** 审批记录只用于审计；运行中的授权和事件流不从仓储恢复。 */
export interface SessionRepository {
  createSession(id: SessionId, workspaceId?: string): Promise<SessionMetadata>;
  listSessions(): Promise<SessionMetadata[]>;
  getSession(id: SessionId): Promise<SessionMetadata | undefined>;
  touchSession(id: SessionId): Promise<void>;
  deleteSession(id: SessionId): Promise<void>;
  appendMessage(id: SessionId, message: ChatMessage): Promise<void>;
  history(id: SessionId): Promise<ChatMessage[]>;
  saveApproval(id: SessionId, request: AuthorizationRequest): Promise<void>;
  resolveApproval(id: RequestId, decision: AuthorizationDecision): Promise<boolean>;
  listApprovals(id: SessionId): Promise<ApprovalRecord[]>;
  recordRunStart(run: RunId, session: SessionId): Promise<void>;
  recordRunFinish(run: RunId, status: RunStatus, reason?: VshErrorCode, assistantText?: string): Promise<void>;
  journal(): Promise<RunJournalEntry[]>;
  runReply(run: RunId): Promise<string | undefined>;
  close(): Promise<void>;
}
