import type {
  ChatMessage, RunId, RunStatus, SessionId, SessionMetadata, StopReason, VshErrorCode,
} from "@voidsh/contracts";

export interface RunJournalEntry {
  runId: RunId;
  sessionId: SessionId;
  status: RunStatus;
  reason?: VshErrorCode;
  assistantText?: string;
  stopReason?: StopReason;
}

export interface SessionRepository {
  createSession(id: SessionId, workspaceId?: string): Promise<SessionMetadata>;
  listSessions(): Promise<SessionMetadata[]>;
  getSession(id: SessionId): Promise<SessionMetadata | undefined>;
  touchSession(id: SessionId): Promise<void>;
  deleteSession(id: SessionId): Promise<void>;
  appendMessage(id: SessionId, message: ChatMessage): Promise<void>;
  history(id: SessionId): Promise<ChatMessage[]>;
  recordRunStart(run: RunId, session: SessionId): Promise<void>;
  recordRunFinish(run: RunId, status: RunStatus, reason?: VshErrorCode, assistantText?: string): Promise<void>;
  journal(): Promise<RunJournalEntry[]>;
  runReply(run: RunId): Promise<string | undefined>;
  close(): Promise<void>;
}
