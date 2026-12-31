import type { ChatMessage, RunId, RunStatus, SessionId, VshErrorCode } from "@voidsh/contracts";

export interface RunJournalEntry {
  sessionId: string;
  status: RunStatus;
  reason?: VshErrorCode;
  /** 成功轮的回复原文（仅 succeeded 轮持久化，供旧运行查询「状态和回复」）。 */
  assistantText?: string;
}

/** 聊天与重启恢复共用的存取边界。 */
export interface SessionRepository {
  ensure(id: SessionId): ChatMessage[];
  append(id: SessionId, message: ChatMessage): void;
  history(id: SessionId): ChatMessage[];
  ids(): SessionId[];
  recordRunStart(run: RunId, session: SessionId): void;
  recordRunFinish(run: RunId, status: RunStatus, reason?: VshErrorCode, assistantText?: string): void;
  journal(): Record<RunId, RunJournalEntry>;
  runEntry(run: RunId): RunJournalEntry | undefined;
}
