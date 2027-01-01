import type { QueuedInput } from "@voidsh/contracts";
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalRecord, AuthorizationDecision, AuthorizationRequest, ChatMessage,
  RequestId, RunId, RunStatus, RunUsage, SequencedEvent, SessionId, SessionMetadata, VshErrorCode, VshEvent,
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

const compactHead = `SELECT seq FROM compactions WHERE session_id=? AND state IN ('pending','accepted') ORDER BY seq DESC LIMIT 1`;
const selectSessions = `SELECT s.*, w.cwd, COALESCE(s.group_workspace_id, w.workspace_id) AS workspace_id FROM sessions s
  LEFT JOIN session_workspaces w ON w.session_id=s.id`;

function metadata(row: Record<string, unknown>): SessionMetadata {
  return {
    id: String(row.id),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
    ...(typeof row.title === "string" && row.title.trim() ? { title: row.title } : {}),
    workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
  };
}

export type ToolTrace = { runId: RunId; seq: number; at: string; callId: string } & (
  | { type: 'tool_requested'; tool: string }
  | { type: 'tool_finished'; ok: boolean }
);

type StoredRun = RunJournalEntry & { lastSeq: number };
const selectRuns = `SELECT run_id AS runId, session_id AS sessionId, status, reason, reply,
  (SELECT json_extract(payload, '$.stopReason') FROM messages m WHERE m.session_id = r.session_id
   AND json_extract(payload, '$.role') = 'assistant' AND json_extract(payload, '$.runId') = r.run_id
   ORDER BY seq DESC LIMIT 1) AS stopReason,
  coalesce((SELECT max(seq) FROM run_events WHERE run_id=r.run_id),0) AS lastSeq FROM runs r`;

function storedRun({ runId, sessionId, status, reason, reply, stopReason, lastSeq }: Record<string, unknown>): StoredRun {
  return { runId, sessionId, status, lastSeq, ...(reason ? { reason } : {}),
    ...(reply ? { assistantText: reply } : {}), ...(stopReason ? { stopReason } : {}) } as StoredRun;
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function usageFields(usage?: RunUsage) {
  if (!usage || !counter(usage.totalTokens)) return {};
  const { totalTokens, inputTokens, outputTokens } = usage;
  return { usage: { totalTokens, ...(counter(inputTokens) && { inputTokens }), ...(counter(outputTokens) && { outputTokens }) } };
}

// 工具名称及调用 ID 可能来自模型，拒绝路径、自由文本、对象及常见凭据形状。
function label(value: string): string {
  return typeof value === 'string' && /^[\p{L}\p{N}_.:@|~-]{1,256}$/u.test(value) &&
    !/(?:sk-[\w-]{16,}|AKIA[\dA-Z]{16}|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.)/i.test(value) ? value : '[redacted]';
}

// 不序列化上游对象。新增类型必须显式选择可持久化字段，实时预览/目标/摘要均不入账。
function archiveEvent(e: VshEvent): VshEvent {
  const { type, runId } = e;
  switch (type) {
    case 'run_started': return { type, runId, sessionId: e.sessionId };
    case 'run_status': return { type, runId, status: e.status };
    case 'queue_changed': return { type, runId };
    case 'queue_consumed': return { type, runId, id: e.id, mode: e.mode, text: '' };
    case 'message_start': return { type, runId, messageId: e.messageId };
    case 'text_delta': case 'thinking_delta': return { type, runId, messageId: e.messageId, delta: '' };
    case 'message_end': return { type, runId, messageId: e.messageId, stopReason: e.stopReason, ...usageFields(e.usage) };
    case 'tool_requested': return { type, runId, callId: label(e.callId), tool: label(e.tool), argsSummary: '' };
    case 'tool_finished': return { type, runId, callId: label(e.callId), ok: e.ok, summary: '' };
    case 'file_change': return { type, runId, callId: label(e.callId), kind: e.kind, bytes: e.bytes, recoverable: e.recoverable, target: '' };
    case 'authorization_required': {
      const { id, callId, capability, operation, issuedAt, expiresAt } = e.request;
      return { type, runId, request: { id, runId, callId: label(callId), capability: label(capability),
        operation: label(operation), issuedAt, expiresAt, normalizedTarget: '', argsDigest: '' } };
    }
    case 'authorization_decided': return { type, runId, requestId: e.requestId, decision: e.decision };
    case 'notice': return { type, runId, level: e.level, code: e.code };
    case 'run_finished': return { type, runId, status: e.status, ...(e.reason && { reason: e.reason }),
      ...usageFields(e.usage), ...(counter(e.steps) && { steps: e.steps }) };
  }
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
  CREATE TABLE IF NOT EXISTS session_branches (
    child TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    parent TEXT REFERENCES sessions(id) ON DELETE SET NULL, message_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS retry_claims (
    original TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE, replacement TEXT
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
  CREATE TABLE IF NOT EXISTS run_transcript (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(run_id,ordinal)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS run_events (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK(seq > 0), at TEXT NOT NULL, payload TEXT NOT NULL,
    chars INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run_id, seq)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS tool_traces (
    run_id TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL,
    tool TEXT, ok INTEGER, PRIMARY KEY(run_id, seq),
    FOREIGN KEY(run_id, seq) REFERENCES run_events(run_id, seq) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS trace_tool AFTER INSERT ON run_events
    WHEN json_extract(NEW.payload, '$.type') IN ('tool_requested','tool_finished') BEGIN
    INSERT INTO tool_traces(run_id, seq, call_id, tool, ok) VALUES
      (NEW.run_id, NEW.seq, json_extract(NEW.payload, '$.callId'),
       json_extract(NEW.payload, '$.tool'), json_extract(NEW.payload, '$.ok'));
  END;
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
export function databasePath(dir: string, name:'sessions.sqlite'|'policy.sqlite'='sessions.sqlite'): string {
  if (dir === ":memory:") return dir;
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid storage directory");
  const file = path.join(dir, name);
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
      // 旧版本已经应用的摘要不应在升级后被误判为待验证。保留撤销记录，防止版本 ID 重用。
      this.db.exec('BEGIN IMMEDIATE');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('compactions') WHERE name='state'").get()) {
        this.db.exec(`ALTER TABLE compactions ADD COLUMN state TEXT NOT NULL DEFAULT 'accepted'
          CHECK(state IN ('pending','accepted','rejected','undone'))`);
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='title'").get()) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN title TEXT");
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='group_workspace_id'").get()) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN group_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL");
      }
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS compaction_version ON compactions(session_id,json_extract(payload,'$.id'));
        CREATE INDEX IF NOT EXISTS compaction_active ON compactions(session_id,seq) WHERE state IN ('pending','accepted');
        COMMIT`);
      this.registry = createRegistry(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private ensurePiMetadata(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS pi_metadata (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, payload TEXT NOT NULL
    )`);
  }

  readPiMetadata(session: SessionId): string | undefined {
    this.ensurePiMetadata();
    return this.db.prepare('SELECT payload FROM pi_metadata WHERE session_id=?').get(session)?.payload as string | undefined;
  }

  writePiMetadata(session: SessionId, payload: string): void {
    this.ensurePiMetadata();
    // 空闲命令可在首条聊天消息之前写入。父行与扩展状态一起提交，不改已有标题和工作区。
    const now = new Date().toISOString();
    this.db.exec('SAVEPOINT pi_metadata_write');
    try {
      this.db.prepare('INSERT INTO sessions(id,createdAt,updatedAt) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING').run(session, now, now);
      this.db.prepare(`INSERT INTO pi_metadata(session_id,payload) VALUES (?,?)
        ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload`).run(session, payload);
      this.db.exec('RELEASE pi_metadata_write');
    } catch (error) {
      this.db.exec('ROLLBACK TO pi_metadata_write; RELEASE pi_metadata_write');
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

  async renameSession(id: SessionId, title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean || clean.length > 128) return false;
    return this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(clean, id).changes === 1;
  }

  async moveSessionGroup(id: SessionId, workspaceId: string | null): Promise<boolean> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id)) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (workspaceId !== null && !this.db.prepare("SELECT 1 FROM workspaces WHERE id=?").get(workspaceId)) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db.prepare("UPDATE sessions SET group_workspace_id=? WHERE id=?").run(workspaceId, id);
      // 仅清空原绑定分组指针，不改 cwd，确保 immutable_cwd 与后续删除工作区不跳回旧组。
      this.db.prepare("UPDATE session_workspaces SET workspace_id=NULL WHERE session_id=?").run(id);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  branchLinks(){
    return this.db.prepare('SELECT child AS id,parent FROM session_branches').all().map(r=>({id:String(r.id),parent:r.parent===null?null:String(r.parent)}));
  }
  // 只在新会话中建立独立的文字快照，不继承权限、工具事件、队列和附件访问权。
  branchText(parent:string,child:string,messageId:string,pairs:{question:string;answer:string}[]){
    const now=new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO sessions(id,createdAt,updatedAt,title,group_workspace_id)
        SELECT ?,?,?,substr('分支 · '||coalesce(title,id),1,128),group_workspace_id FROM sessions WHERE id=?`).run(child,now,now,parent);
      this.db.prepare(`INSERT INTO session_workspaces(session_id,cwd,workspace_id,position)
        SELECT ?,cwd,workspace_id,position FROM session_workspaces WHERE session_id=?`).run(child,parent);
      this.db.prepare('INSERT INTO session_branches(child,parent,message_id) VALUES(?,?,?)').run(child,parent,messageId);
      const turn=this.db.prepare("INSERT INTO runs(run_id,session_id,status,reply) VALUES(?,?,'succeeded',?)");
      const append=this.db.prepare('INSERT INTO messages(session_id,payload) VALUES(?,?)');
      pairs.forEach(({question,answer},i)=>{
        const runId=`branch-${child}-${i}`;
        turn.run(runId,child,answer);
        for(const [role,text] of [['user',question],['assistant',answer]]) append.run(child,JSON.stringify({id:`${runId}-${role}`,runId,role,createdAt:now,content:[{type:'text',text}]}));
      });
      this.db.exec('COMMIT');
    } catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  claimRetry(original:string){
    return this.db.prepare('INSERT OR IGNORE INTO retry_claims(original) VALUES(?)').run(original).changes===1;
  }
  retryResult(original:string,replacement?:string){
    if(replacement) this.db.prepare('UPDATE retry_claims SET replacement=? WHERE original=?').run(replacement,original);
    return this.db.prepare('SELECT replacement FROM retry_claims WHERE original=?').get(original)?.replacement as string|null|undefined;
  }

  referencedUploads(): Set<string> {
    // 查询全部原始消息，包括已压缩的历史及其他会话。查询失败时调用方不得删除原件。
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(block.value,'$.uploadId') AS id
      FROM messages, json_each(messages.payload,'$.content') AS block
      WHERE block.type='object' AND json_extract(block.value,'$.type')='attachment'
      AND json_type(block.value,'$.uploadId')='text'`).all();
    return new Set(rows.map(row => String(row.id)));
  }

  async deleteSession(id: SessionId): Promise<void> {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  private compact(id: SessionId, pendingOnly: boolean): Checkpoint | undefined {
    const row = this.db.prepare(`SELECT payload,state FROM compactions WHERE seq=(${compactHead})`).get(id);
    if (!row || (pendingOnly && row.state !== 'pending')) return;
    return JSON.parse(String(row.payload)) as Checkpoint;
  }

  latestCompact(id: SessionId) { return this.compact(id, false); }
  pendingCompact(id: SessionId) { return this.compact(id, true); }

  saveCompact(id: SessionId, value: Checkpoint) {
    this.db.prepare(`INSERT INTO compactions(session_id,payload,state) VALUES (?,?,'pending')`).run(id, JSON.stringify(value));
  }

  // 先选当前版本，再校验候选。不能跳过已接受的栈顶，去改更早的待验证版本。
  private settleCompact(id: SessionId, checkpointId: string, state: 'accepted' | 'rejected') {
    return this.db.prepare(`UPDATE compactions SET state=? WHERE seq=(${compactHead})
      AND state='pending' AND json_extract(payload,'$.id')=?`).run(state, id, checkpointId).changes === 1;
  }

  acceptCompact(id: SessionId, checkpointId: string) { return this.settleCompact(id, checkpointId, 'accepted'); }
  rejectCompact(id: SessionId, checkpointId: string) { return this.settleCompact(id, checkpointId, 'rejected'); }

  undoCompact(id: SessionId) {
    return this.db.prepare(`UPDATE compactions SET state='undone' WHERE seq=(${compactHead})`).run(id).changes === 1;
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

  // 每次仅写变化的消息。ordinal=-1 是最后提交的封口，未封口记录永不参与恢复。
  writeTranscript(run:RunId, rows:readonly {index:number; json:string}[], seal?:{count:number; status:'cancelled'|'succeeded'; model:string}) {
    this.db.exec('SAVEPOINT transcript_write');
    try {
      const put=this.db.prepare('INSERT OR REPLACE INTO run_transcript(run_id,ordinal,payload) VALUES(?,?,?)');
      if (this.db.prepare('SELECT 1 FROM run_transcript WHERE run_id=? AND ordinal=-1').get(run)) throw Error('transcript sealed');
      for (const row of rows) put.run(run,row.index,row.json);
      if (seal) {
        this.db.prepare('DELETE FROM run_transcript WHERE run_id=? AND ordinal>=?').run(run,seal.count);
        put.run(run,-1,JSON.stringify({version:1,...seal}));
      }
      this.db.exec('RELEASE transcript_write');
    } catch (error) {
      this.db.exec('ROLLBACK TO transcript_write; RELEASE transcript_write');
      throw error;
    }
  }

  readTranscript(session:SessionId,run:RunId) {
    const head=this.db.prepare(`SELECT payload,status FROM run_transcript JOIN runs USING(run_id)
      WHERE session_id=? AND run_id=? AND ordinal=-1 AND status IN ('cancelled','succeeded')`).get(session,run);
    if (!head) return;
    const seal=JSON.parse(String(head.payload));
    if (seal.version!==1 || seal.status!==head.status || typeof seal.model!=='string') return;
    const rows=this.db.prepare('SELECT ordinal,payload FROM run_transcript WHERE run_id=? AND ordinal>=0 ORDER BY ordinal').all(run);
    if (!rows.length || rows.length!==seal.count || rows.some((row,i)=>row.ordinal!==i)) return;
    return {status:head.status,model:String(seal.model), messages:rows.map(row=>JSON.parse(String(row.payload)) as unknown)};
  }

  async recordRunStart(run: RunId, session: SessionId): Promise<void> {
    this.db.prepare("INSERT INTO runs(run_id, session_id, status) VALUES (?, ?, 'running')").run(run, session);
  }

  async recordRunFinish(run: RunId, status: RunStatus, reason?: VshErrorCode, text?: string): Promise<void> {
    const result = this.db.prepare("UPDATE runs SET status = ?, reason = ?, reply = ? WHERE run_id = ?")
      .run(status, reason ?? null, text || null, run);
    if (!result.changes) throw new Error("missing run");
  }

  appendRunEvent({ seq, at, event }: SequencedEvent): void {
    if (!event.runId || !counter(seq) || !seq) throw new Error('invalid run event');
    const chars = event.type === 'text_delta' ? event.delta.length : 0;
    this.db.prepare(`INSERT INTO run_events(run_id,seq,at,payload,chars) VALUES(?,?,?,?,?)`)
      .run(event.runId, seq, at, JSON.stringify(archiveEvent(event)), chars);
  }

  readToolTraces(run: RunId): ToolTrace[] {
    return this.db.prepare(`SELECT seq, at, call_id, tool, ok FROM tool_traces JOIN run_events USING(run_id,seq)
      WHERE run_id=? ORDER BY seq`).all(run).map(row => ({
        runId: run, seq: Number(row.seq), at: String(row.at), callId: String(row.call_id),
        ...(row.ok === null ? { type: 'tool_requested', tool: String(row.tool) } : { type: 'tool_finished', ok: !!row.ok }),
      }));
  }

  readRunEvents(run: RunId, after = 0): SequencedEvent[] {
    const rows = this.db.prepare('SELECT seq, at, payload, chars FROM run_events WHERE run_id=? AND seq>? ORDER BY seq').all(run, after);
    const events = rows.map(row => ({ seq: Number(row.seq), at: String(row.at), event: JSON.parse(String(row.payload)) as VshEvent }));
    // 只还原末条助手回复。按 UTF-16 长度还原原分片，断线续传时不重发已读的前缀。
    const last = events.findLast(({ event }) => 'messageId' in event)?.event;
    if (!last || !('messageId' in last) || (last.type === 'message_end' && last.stopReason === 'toolUse')) return events;
    const chunks = events.flatMap(({ event }, i) => event.type === 'text_delta' && event.messageId === last.messageId
      ? [{ event, length: Number(rows[i]!.chars) }] : []);
    if (!chunks.length) return events;
    const reply = this.db.prepare(`SELECT coalesce((SELECT json_extract(payload,'$.content[0].text') FROM messages m
      WHERE m.session_id=r.session_id AND json_extract(payload,'$.role')='assistant'
        AND json_extract(payload,'$.runId')=r.run_id ORDER BY seq DESC LIMIT 1),reply) AS text
      FROM runs r WHERE run_id=? AND reply IS NOT NULL`).get(run)?.text;
    if (typeof reply === 'string') {
      let offset = after > 0 ? Number(this.db.prepare(`SELECT coalesce(sum(chars),0) AS prefix FROM run_events
        WHERE run_id=? AND seq<=? AND chars>0 AND json_extract(payload,'$.messageId')=?`).get(run, after, last.messageId)?.prefix) : 0;
      for (const [i, { event, length }] of chunks.entries()) {
        event.delta = reply.slice(offset, i === chunks.length - 1 ? undefined : offset + length);
        offset += length;
      }
    }
    return events;
  }

  readRun(run: RunId): StoredRun | undefined {
    const row = this.db.prepare(`${selectRuns} WHERE r.run_id=?`).get(run);
    return row && storedRun(row);
  }

  readSessionRuns(session: SessionId): StoredRun[] {
    return this.db.prepare(`${selectRuns} WHERE r.session_id=? ORDER BY r.rowid`).all(session).map(storedRun);
  }

  /** 仅由拥有此库的宿主启动时调用，普通查询和重开连接不触发恢复。 */
  recoverInterrupted(): ReadonlySet<string> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(`UPDATE runs SET status='failed', reason='VSH_E_ENGINE_UNAVAILABLE'
        WHERE status IN ('queued','running','awaiting_authorization') RETURNING run_id`).all();
      const interrupted = new Set(rows.map(row => String(row.run_id)));
      const at = new Date().toISOString();
      this.db.prepare("UPDATE approvals SET decision='denied', resolvedAt=? WHERE decision IS NULL").run(at);
      // journal 与事件分两次提交，崩溃也可能发生在两者之间。仅补已有归档的尾部，旧库仍由宿主合成。
      const tails = this.db.prepare(`SELECT r.run_id, r.status, r.reason, e.seq, json_extract(e.payload,'$.type') AS kind
        FROM runs r CROSS JOIN run_events e ON e.run_id=r.run_id AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=r.run_id)
        WHERE r.status IN ('failed','cancelled','succeeded') AND (json_extract(e.payload,'$.type')!='run_finished'
          OR json_extract(e.payload,'$.status')!=r.status)`).all();
      for (const tail of tails) {
        const runId = String(tail.run_id);
        let seq = Number(tail.seq);
        if (tail.kind === 'run_finished') {
          this.db.prepare('DELETE FROM run_events WHERE run_id=? AND seq=?').run(runId, seq--);
        }
        if (interrupted.has(runId)) this.appendRunEvent({ seq: ++seq, at, event: {
          type: 'notice', runId, level: 'warn', code: 'VSH_E_ENGINE_UNAVAILABLE',
        } });
        this.appendRunEvent({ seq: ++seq, at, event: { type: 'run_finished', runId, status: tail.status as RunStatus,
          ...(tail.reason && { reason: tail.reason as VshErrorCode }) } });
      }
      this.db.exec("COMMIT");
      return interrupted;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async journal(): Promise<RunJournalEntry[]> {
    // 只取所属会话最后一条助手消息的停止原因，无需逐会话加载历史。
    return this.db.prepare(`${selectRuns} ORDER BY r.rowid`).all().map(row => {
      const { lastSeq, ...entry } = storedRun(row);
      return entry;
    });
  }

  async runReply(run: RunId): Promise<string | undefined> {
    const reply = this.db.prepare("SELECT reply FROM runs WHERE run_id = ?").get(run)?.reply;
    return typeof reply === "string" ? reply : undefined;
  }

  async close(): Promise<void> {
    if (this.db.isOpen) this.db.close();
  }
}
