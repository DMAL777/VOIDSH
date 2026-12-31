/**
 * S03 本地会话存储（task-30）：显式工作根下的单机持久化，原子文件写入。
 *
 * 边界（规划 §5 / 卡 / QA 中检）：
 * - storeDir 可选：未传时保持原内存行为（SessionStore 同形 API，不落盘）。
 * - 存储目录由宿主显式传入（工作根下、工具 fileRoots 之外）；本模块不发现、不遍历别处。
 * - 不跟随存储路径链接：目录与文件用 lstat 校验；临时文件 wx 独占创建（存在即拒，
 *   不覆盖不跟链接），rename 原子替换。
 * - 只存会话原文（user/assistant 文本消息）与轮次状态（runId→status/reason/回复文本）；
 *   不保存凭据、工具参数、系统提示。
 * - 任意 session id 安全：数据字典一律无原型（Object.create(null)），__proto__ 等
 *   键不触原型链。
 * - 写入失败抛错：调用方（runtime）据此不报成功（先持久助手消息，再标记成功）。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ChatMessage, RunId, RunStatus, SessionId, VshErrorCode } from "@voidsh/contracts";

export interface RunJournalEntry {
  sessionId: string;
  status: RunStatus;
  reason?: VshErrorCode;
  /** 成功轮的回复原文（仅 succeeded 轮持久化，供旧运行查询「状态和回复」）。 */
  assistantText?: string;
}

type SessionsFile = Record<SessionId, ChatMessage[]>;
type RunsFile = Record<RunId, RunJournalEntry>;

/** 原子写：同目录 wx 独占临时文件 + fsync + rename；EEXIST 有限重试（崩溃残留不无限撞）。 */
function atomicWriteJson(file: string, data: unknown): void {
  for (let attempt = 0; ; attempt++) {
    const tmp = `${file}.${process.pid}.${attempt}.tmp`;
    let fd: number;
    try {
      fd = openSync(tmp, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && attempt < 3) continue;
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    return;
  }
}

/** 只接受正规文件：符号链接、目录、设备一律拒绝（不跟随存储路径链接）。 */
function assertPlainFile(file: string): void {
  const st = lstatSync(file);
  if (st.isSymbolicLink()) throw new Error(`storage path is a symlink: ${file}`);
  if (!st.isFile()) throw new Error(`storage path is not a regular file: ${file}`);
}

/** 无原型字典：任意 session/run id（含 __proto__）不触原型链。 */
function nullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export class LocalStore {
  private readonly dir: string | undefined;
  private readonly sessionsFile: string | undefined;
  private readonly runsFile: string | undefined;
  private sessions: SessionsFile = nullDict<ChatMessage[]>();
  private runs: RunsFile = nullDict<RunJournalEntry>();

  constructor(dir?: string) {
    this.dir = dir;
    if (dir === undefined) return; // 未传：原内存行为，不落盘。
    const st = existsSync(dir) ? lstatSync(dir) : undefined;
    if (st?.isSymbolicLink()) throw new Error(`store dir is a symlink: ${dir}`);
    mkdirSync(dir, { recursive: true });
    const dirAfter = lstatSync(dir);
    if (!dirAfter.isDirectory()) throw new Error(`store dir is not a directory: ${dir}`);
    this.sessionsFile = path.join(dir, "sessions.json");
    this.runsFile = path.join(dir, "runs.json");
    this.load();
  }

  private load(): void {
    if (this.sessionsFile !== undefined && existsSync(this.sessionsFile)) {
      assertPlainFile(this.sessionsFile);
      this.sessions = Object.assign(nullDict<ChatMessage[]>(), JSON.parse(readFileSync(this.sessionsFile, "utf8")) as SessionsFile);
    }
    if (this.runsFile !== undefined && existsSync(this.runsFile)) {
      assertPlainFile(this.runsFile);
      this.runs = Object.assign(nullDict<RunJournalEntry>(), JSON.parse(readFileSync(this.runsFile, "utf8")) as RunsFile);
    }
  }

  // ---- 会话原文（SessionStore 同形 API，runtime 直接替换） ----

  ensure(sessionId: SessionId): ChatMessage[] {
    let list = this.sessions[sessionId];
    if (!list) {
      list = [];
      this.sessions[sessionId] = list;
    }
    return list;
  }

  append(sessionId: SessionId, message: ChatMessage): void {
    // P121：同步持久化抛错则原样重抛并回滚本次内存变更——已有数组弹出新项（引用保留），
    // 新键整键删除，不留未提交记录。
    const preExisting = this.sessions[sessionId] !== undefined;
    const list = this.ensure(sessionId);
    list.push(message);
    try {
      this.persistSessions();
    } catch (error) {
      if (preExisting) list.pop();
      else delete this.sessions[sessionId];
      throw error;
    }
  }

  private persistSessions(): void {
    if (this.sessionsFile !== undefined) atomicWriteJson(this.sessionsFile, this.sessions);
  }

  history(sessionId: SessionId): ChatMessage[] {
    return [...(this.sessions[sessionId] ?? [])];
  }

  ids(): SessionId[] {
    return Object.keys(this.sessions);
  }

  // ---- 轮次状态（重启恢复用） ----

  recordRunStart(runId: RunId, sessionId: SessionId): void {
    // P121：持久化失败回滚——已有条目恢复引用，新键删除；原样重抛，不复制整库。
    const before = this.runs[runId];
    this.runs[runId] = { sessionId, status: "running" };
    try {
      this.persistRuns();
    } catch (error) {
      if (before !== undefined) this.runs[runId] = before;
      else delete this.runs[runId];
      throw error;
    }
  }

  recordRunFinish(runId: RunId, status: RunStatus, reason?: VshErrorCode, assistantText?: string): void {
    // P121：持久化失败回滚——已有条目恢复原引用，新键删除；原样重抛。
    const before = this.runs[runId];
    const entry = before ?? { sessionId: "", status };
    this.runs[runId] = {
      ...entry,
      status,
      ...(reason !== undefined ? { reason } : {}),
      ...(assistantText !== undefined && assistantText !== "" ? { assistantText } : {}),
    };
    try {
      this.persistRuns();
    } catch (error) {
      if (before !== undefined) this.runs[runId] = before;
      else delete this.runs[runId];
      throw error;
    }
  }

  private persistRuns(): void {
    if (this.runsFile !== undefined) atomicWriteJson(this.runsFile, this.runs);
  }

  journal(): RunsFile {
    return { ...this.runs };
  }

  runEntry(runId: RunId): RunJournalEntry | undefined {
    return this.runs[runId];
  }
}