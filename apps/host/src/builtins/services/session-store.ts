import type { QueuedInput } from "@voidsh/contracts";
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalRecord, AuthorizationDecision, AuthorizationRequest, ChatMessage,
  RequestId, RunId, RunStatus, SessionId, SessionMetadata, VshErrorCode,
} from "@voidsh/contracts";
import type { RunJournalEntry, SessionRepository } from "@voidsh/core";

import type { Checkpoint } from './compaction.ts';
import { SQLiteWorkspaces } from "./workspace.ts";
import type { WorkspaceRegistry } from "./workspace.ts";
export { validateWorkspacePath } from "./workspace.ts";

/** SQLite 适配器共享同一连接；工作区绑定必须和新建会话一起提交。 */
export interface SessionWorkspaces extends WorkspaceRegistry {
  createSession(session: SessionId, workspaceId: string, now: string): void;
}

const selectSessions = `SELECT s.*, w.cwd FROM sessions s
  LEFT JOIN session_workspaces w ON w.session_id=s.id`;

function metadata(row: Record<string, unknown>): SessionMetadata {
  return { id: String(row.id), createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
    ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}) };
}

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS model_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, sealed BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS compactions (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS compaction_order ON compactions(session_id,seq);
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, seq);
  CREATE INDEX IF NOT EXISTS assistant_run ON messages(session_id, json_extract(payload, '$.runId'), seq)
    WHERE json_extract(payload, '$.role') = 'assistant';
  CREATE TABLE IF NOT EXISTS approvals (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    request_id TEXT UNIQUE NOT NULL, request TEXT NOT NULL, decision TEXT, resolvedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS approval_order ON approvals(session_id, seq);
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    status TEXT NOT NULL, reason TEXT, reply TEXT
  );
  CREATE TABLE IF NOT EXISTS run_queue (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_session ON runs(session_id);
  CREATE TRIGGER IF NOT EXISTS message_touch AFTER INSERT ON messages BEGIN
    UPDATE sessions SET updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.session_id;
  END;
  CREATE TRIGGER IF NOT EXISTS approval_touch AFTER INSERT ON approvals BEGIN
    UPDATE sessions SET updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.session_id;
  END;
  CREATE TRIGGER IF NOT EXISTS decision_touch AFTER UPDATE OF decision ON approvals BEGIN
    UPDATE sessions SET updatedAt = NEW.resolvedAt WHERE id = NEW.session_id;
  END;
`;

/** 目录由宿主保护；数据库和 SQLite 辅助文件均不得指向链接。 */
function databasePath(dir: string): string {
  if (dir === ":memory:") return dir;
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid storage directory");
  const file = path.join(dir, "sessions.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("invalid storage file");
  }
  return file;
}

/** 原生驱动同步执行单条语句；触发器让追加和元数据更新时间原子提交。 */
export class SQLiteStore implements SessionRepository {
  private readonly db: DatabaseSync;

  private readonly registry: SessionWorkspaces;
  get workspaces(): WorkspaceRegistry { return this.registry; }

  constructor(
    dir = ":memory:",
    validate?: (canonicalPath: string) => void,
    createRegistry: (db: DatabaseSync) => SessionWorkspaces = db => new SQLiteWorkspaces(db, validate),
  ) {
    this.db = new DatabaseSync(databasePath(dir));
    try {
      this.db.exec(schema);
      this.registry = createRegistry(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  readProviders() {
    return this.db.prepare('SELECT revision, sealed FROM model_settings WHERE id=1').get() as
      {revision:number;sealed:Uint8Array} | undefined;
  }

  writeProviders(revision: number, sealed: Uint8Array) {
    const result = revision === 0
      ? this.db.prepare('INSERT OR IGNORE INTO model_settings VALUES (1,1,?)').run(sealed)
      : this.db.prepare('UPDATE model_settings SET revision=revision+1, sealed=? WHERE id=1 AND revision=?').run(sealed, revision);
    return result.changes === 1;
  }

  async createSession(id: SessionId, workspaceId?: string): Promise<SessionMetadata> {
    const now = new Date().toISOString();
    if (workspaceId === undefined) {
      this.db.prepare("INSERT INTO sessions(id,createdAt,updatedAt) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(id, now, now);
    } else {
      this.registry.createSession(id, workspaceId, now);
    }
    return (await this.getSession(id))!;
  }

  async sessionCwd(id: SessionId): Promise<string | undefined> {
    const cwd = this.db.prepare("SELECT cwd FROM session_workspaces WHERE session_id=?").get(id)?.cwd;
    return typeof cwd === "string" ? cwd : undefined;
  }

  async listSessions(): Promise<SessionMetadata[]> {
    return this.db.prepare(`${selectSessions} ORDER BY s.updatedAt DESC, s.rowid DESC`).all()
      .map(metadata);
  }

  async getSession(id: SessionId): Promise<SessionMetadata | undefined> {
    const row = this.db.prepare(`${selectSessions} WHERE s.id=?`).get(id);
    return row && metadata(row);
  }

  async touchSession(id: SessionId): Promise<void> {
    this.db.prepare("UPDATE sessions SET updatedAt = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  async deleteSession(id: SessionId): Promise<void> {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  latestCompact(id: SessionId): Checkpoint | undefined {
    const row = this.db.prepare('SELECT payload FROM compactions WHERE session_id=? ORDER BY seq DESC LIMIT 1').get(id);
    return row ? JSON.parse(String(row.payload)) as Checkpoint : undefined;
  }

  saveCompact(id: SessionId, value: Checkpoint) {
    this.db.prepare('INSERT INTO compactions(session_id,payload) VALUES (?,?)').run(id, JSON.stringify(value));
  }

  undoCompact(id: SessionId) {
    return this.db.prepare('DELETE FROM compactions WHERE seq=(SELECT max(seq) FROM compactions WHERE session_id=?)').run(id).changes === 1;
  }

  async appendMessage(id: SessionId, message: ChatMessage): Promise<void> {
    this.db.prepare("INSERT INTO messages(session_id, payload) VALUES (?, ?)").run(id, JSON.stringify(message));
  }

  async history(id: SessionId): Promise<ChatMessage[]> {
    return this.db.prepare("SELECT payload FROM messages WHERE session_id = ? ORDER BY seq").all(id)
      .map(row => JSON.parse(String(row.payload)) as ChatMessage);
  }

  async saveApproval(session: SessionId, request: AuthorizationRequest): Promise<void> {
    const { id, runId, callId, capability, operation, issuedAt, expiresAt } = request;
    this.db.prepare("INSERT INTO approvals(session_id, request_id, request) VALUES (?, ?, ?)")
      .run(session, id, JSON.stringify({ id, runId, callId, capability, operation, issuedAt, expiresAt }));
  }

  async resolveApproval(id: RequestId, decision: AuthorizationDecision): Promise<boolean> {
    return this.db.prepare("UPDATE approvals SET decision = ?, resolvedAt = ? WHERE request_id = ? AND decision IS NULL")
      .run(decision, new Date().toISOString(), id).changes === 1;
  }

  async listApprovals(id: SessionId): Promise<ApprovalRecord[]> {
    return this.db.prepare("SELECT request, decision, resolvedAt FROM approvals WHERE session_id = ? ORDER BY seq").all(id)
      .map(row => ({ request: JSON.parse(String(row.request)), decision: row.decision, resolvedAt: row.resolvedAt } as ApprovalRecord));
  }

  readQueue(run: RunId): QueuedInput[] {
    const row = this.db.prepare('SELECT payload FROM run_queue WHERE run_id=?').get(run);
    return row ? JSON.parse(String(row.payload)) : [];
  }

  writeQueue(run: RunId, rows: QueuedInput[], message?: ChatMessage): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO run_queue(run_id,payload) VALUES (?,?)').run(run, JSON.stringify(rows));
      if (message) this.db.prepare('INSERT INTO messages(session_id,payload) SELECT session_id,? FROM runs WHERE run_id=?')
        .run(JSON.stringify(message),run);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async recordRunStart(run: RunId, session: SessionId): Promise<void> {
    this.db.prepare("INSERT INTO runs(run_id, session_id, status) VALUES (?, ?, 'running')").run(run, session);
  }

  async recordRunFinish(run: RunId, status: RunStatus, reason?: VshErrorCode, text?: string): Promise<void> {
    const result = this.db.prepare("UPDATE runs SET status = ?, reason = ?, reply = ? WHERE run_id = ?")
      .run(status, reason ?? null, text || null, run);
    if (!result.changes) throw new Error("missing run");
  }

  /** 仅由拥有此库的宿主启动时调用，普通查询和重开连接不触发恢复。 */
  recoverInterrupted(): ReadonlySet<string> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(`UPDATE runs SET status='failed', reason='VSH_E_ENGINE_UNAVAILABLE'
        WHERE status IN ('queued','running','awaiting_authorization') RETURNING run_id`).all();
      this.db.prepare("UPDATE approvals SET decision='denied', resolvedAt=? WHERE decision IS NULL")
        .run(new Date().toISOString());
      this.db.exec("COMMIT");
      return new Set(rows.map(row => String(row.run_id)));
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async journal(): Promise<RunJournalEntry[]> {
    // 只取所属会话最后一条助手消息的停止原因，无需逐会话加载历史。
    return this.db.prepare(`SELECT run_id AS runId, session_id AS sessionId, status, reason, reply,
      (SELECT json_extract(payload, '$.stopReason') FROM messages m WHERE m.session_id = r.session_id
       AND json_extract(payload, '$.role') = 'assistant' AND json_extract(payload, '$.runId') = r.run_id
       ORDER BY seq DESC LIMIT 1) AS stopReason FROM runs r ORDER BY r.rowid`).all()
      .map(({ runId, sessionId, status, reason, reply, stopReason }) => ({
        runId, sessionId, status, ...(reason && { reason }), ...(reply && { assistantText: reply }),
        ...(stopReason && { stopReason }),
      } as RunJournalEntry));
  }

  async runReply(run: RunId): Promise<string | undefined> {
    const reply = this.db.prepare("SELECT reply FROM runs WHERE run_id = ?").get(run)?.reply;
    return typeof reply === "string" ? reply : undefined;
  }

  async close(): Promise<void> {
    if (this.db.isOpen) this.db.close();
  }
}
