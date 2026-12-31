import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SessionId } from "@voidsh/contracts";

export interface Workspace {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sessionIds: readonly SessionId[];
  status(): Promise<"ok" | "missing-dir">;
  setTitle(title: string): Promise<void>;
  attachSession(sessionId: SessionId): Promise<void>;
  detachSession(sessionId: SessionId): Promise<void>;
  insertSessionBefore(sessionId: SessionId, beforeSessionId?: SessionId): Promise<void>;
}

export interface WorkspaceRegistry {
  create(path: string, title?: string): Promise<Workspace>;
  get(id: string): Workspace | undefined;
  list(): readonly Workspace[];
  resolveByPath(path: string): Promise<Workspace | undefined>;
  delete(id: string): Promise<boolean>;
}

/** 拒绝盘符相对路径、设备命名空间和网络路径，再校验联接的实际目标。 */
export function validateWorkspacePath(input: string): string {
  const local = (p: string) => process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(p) : path.isAbsolute(p);
  if (!local(input) || input.includes("\0")) throw new Error("expected absolute local workspace path");
  const target = realpathSync.native(input);
  if (!local(target) || path.parse(target).root === target || !statSync(target).isDirectory()) {
    throw new Error("expected non-root workspace directory");
  }
  return target;
}

// 单宿主独占存储。成员关系与不可变 cwd 分开：移除注册只将 workspace_id 置空。
const schema = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL, path TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_workspaces (
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    cwd TEXT NOT NULL, workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    position INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workspace_order ON session_workspaces(workspace_id, position);
  CREATE TRIGGER IF NOT EXISTS immutable_cwd BEFORE UPDATE OF cwd ON session_workspaces BEGIN
    SELECT RAISE(ABORT, 'immutable session cwd');
  END;
`;

export class SQLiteWorkspaces implements WorkspaceRegistry {
  readonly #db: DatabaseSync;
  readonly #guard: (canonicalPath: string) => void;
  readonly #cache = new Map<string, Workspace>();

  readonly #canonicalize: (input: string) => string;

  constructor(db: DatabaseSync, guard: (canonicalPath: string) => void = () => {}, canonicalize = validateWorkspacePath) {
    this.#canonicalize = canonicalize;
    this.#db = db;
    this.#guard = guard;
    db.exec(schema);
    for (const row of db.prepare("SELECT * FROM workspaces ORDER BY rowid").all()) {
      this.#remember(String(row.id), String(row.path), String(row.createdAt));
    }
  }

  #transaction(fn: () => void) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #validate(input: string) {
    const canonical = this.#canonicalize(input);
    this.#guard(canonical);
    return canonical;
  }

  #require(id: string) {
    const workspace = this.get(id);
    if (!workspace) throw new Error("unknown workspace");
    if (this.#validate(workspace.path) !== workspace.path) throw new Error("workspace path changed");
    return workspace;
  }

  /** 仅由仓储在创建全新会话时调用；绝不改写已有会话的执行目录。 */
  createSession(session: SessionId, id: string, now: string) {
    const workspace = this.#require(id);
    this.#transaction(() => {
      this.#db.prepare("INSERT INTO sessions(id,createdAt,updatedAt) VALUES (?,?,?)").run(session, now, now);
      this.#db.prepare(`INSERT INTO session_workspaces(session_id,cwd,workspace_id,position)
        VALUES (?,?,?,0)`).run(session, workspace.path, id);
      this.#prepend(id, session);
    });
  }

  #prepend(id: string, session: SessionId) {
    this.#db.prepare(`UPDATE session_workspaces SET workspace_id=?,
      position=(SELECT coalesce(min(position),0)-1 FROM session_workspaces WHERE workspace_id=?)
      WHERE session_id=?`).run(id, id, session);
    this.#touch(id);
  }

  #touch(id: string) {
    this.#db.prepare("UPDATE workspaces SET updatedAt=? WHERE id=?").run(new Date().toISOString(), id);
  }

  #remember(id: string, directory: string, createdAt: string): Workspace {
    const db = this.#db;
    const current = () => {
      const row = db.prepare("SELECT title,updatedAt FROM workspaces WHERE id=?").get(id);
      if (!row) throw new Error("unknown workspace");
      return row;
    };
    const validate = () => this.#validate(directory);
    const members = () => {
      // 原目录暂时缺失允许旧成员保留；若目录变成指向别处的联接，不再视为有效成员。
      try {
        if (validate() !== directory) return [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return [];
      }
      return db.prepare(`SELECT session_id FROM session_workspaces
        WHERE workspace_id=? AND cwd=? ORDER BY position`).all(id, directory).map(row => String(row.session_id));
    };
    const workspace: Workspace = {
      id, path: directory, createdAt,
      get title() { return String(current().title); },
      get updatedAt() { return String(current().updatedAt); },
      get sessionIds() { return members(); },
      status: async () => {
        try { return this.#validate(directory) === directory ? "ok" : "missing-dir"; }
        catch { return "missing-dir"; }
      },
      setTitle: async title => {
        current();
        db.prepare("UPDATE workspaces SET title=?, updatedAt=? WHERE id=?").run(title, new Date().toISOString(), id);
      },
      attachSession: async session => {
        const row = db.prepare("SELECT cwd,workspace_id FROM session_workspaces WHERE session_id=?").get(session);
        if (!row || row.cwd !== directory) throw new Error("session cwd mismatch");
        if (row.workspace_id === id && members().includes(session)) return;
        this.#require(id);
        this.#transaction(() => this.#prepend(id, session));
      },
      detachSession: async session => {
        current();
        this.#transaction(() => {
          const change = db.prepare("UPDATE session_workspaces SET workspace_id=NULL WHERE session_id=? AND workspace_id=?")
            .run(session, id);
          if (change.changes) this.#touch(id);
        });
      },
      insertSessionBefore: async (session, before) => {
        const order = members();
        if (!order.includes(session) || (before !== undefined && !order.includes(before))) throw new Error("invalid workspace move");
        if (session === before) return;
        order.splice(order.indexOf(session), 1);
        order.splice(before === undefined ? order.length : order.indexOf(before), 0, session);
        this.#transaction(() => {
          const update = db.prepare("UPDATE session_workspaces SET position=? WHERE session_id=? AND workspace_id=?");
          order.forEach((item, i) => update.run(i, item, id));
          this.#touch(id);
        });
      },
    };
    this.#cache.set(id, Object.freeze(workspace));
    return workspace;
  }

  async create(input: string, title?: string): Promise<Workspace> {
    const directory = this.#validate(input);
    const prior = this.#find(directory);
    if (prior) return prior;
    const id = randomUUID();
    const now = new Date().toISOString();
    this.#db.prepare("INSERT INTO workspaces(id,path,title,createdAt,updatedAt) VALUES (?,?,?,?,?)")
      .run(id, directory, title ?? path.basename(directory), now, now);
    return this.#remember(id, directory, now);
  }

  get(id: string) { return this.#cache.get(id); }
  list() { return [...this.#cache.values()].reverse(); }

  #find(directory: string) {
    const row = this.#db.prepare("SELECT id FROM workspaces WHERE path=?").get(directory);
    return row && this.get(String(row.id));
  }

  async resolveByPath(input: string) { return this.#find(this.#validate(input)); }

  async delete(id: string) {
    this.#db.prepare("DELETE FROM workspaces WHERE id=?").run(id);
    return this.#cache.delete(id);
  }
}
