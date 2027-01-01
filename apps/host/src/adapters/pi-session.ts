import type { ChatMessage } from '@voidsh/contracts';
import { randomUUID } from 'node:crypto';

type Entry = { id: string; timestamp: string; type: string; parentId: string | null; message?: unknown; customType?: string; data?: unknown };
type Metadata = { custom: Entry[]; labels: Map<string, string>; name: string | undefined };
export class PiSession {
  private data: Metadata = { custom: [], labels: new Map(), name: undefined };
  private readonly save: ((json: string) => void) | undefined;
  get custom() { return this.data.custom; }
  get labels() { return this.data.labels; }
  get name() { return this.data.name; }
  thinking = 'off';
  readonly created: string;

  constructor(json?: string, save?: (json: string) => void) {
    this.save = save;
    const stored = json === undefined ? undefined : JSON.parse(json);
    this.created = stored?.created ?? new Date().toISOString();
    if (stored) this.data = { custom: stored.custom, labels: new Map(stored.labels), name: stored.name };
  }

  // 同步 Pi API 必须在返回前完成写入，失败时内存保留上一个成功版本。
  update(patch: Partial<Metadata>) {
    const next = { ...this.data, ...patch };
    this.save?.(JSON.stringify({ ...next, labels: [...next.labels], created: this.created }));
    this.data = next;
  }
}

/** 以宿主线性历史和独立保存的扩展元数据构造只读分支。 */
export function sessionView(state: PiSession, id: string, cwd: string, history: ChatMessage[]) {
  const messages: Entry[] = history.map(m => ({ type: 'message', id: m.id, parentId: null, timestamp: m.createdAt,
    message: { role: m.role, content: m.content, timestamp: Date.parse(m.createdAt) } }));
  function entries() {
    const rows = [...messages, ...state.custom].sort((a,b) => a.timestamp.localeCompare(b.timestamp));
    return structuredClone(rows.map((row, i) => ({ ...row, parentId: rows[i - 1]?.id ?? null })));
  }
  type Branch = { entry: Entry; children: Branch[]; label?: string };
  const manager = {
    getCwd: () => cwd, getSessionId: () => id, getSessionDir: () => undefined, getSessionFile: () => undefined,
    getHeader: () => ({ type: 'session', id, version: 3, cwd, timestamp: history[0]?.createdAt ?? state.created }),
    getSessionName: () => state.name, getEntries: entries,
    getEntry: (key: string) => entries().find(e => e.id === key), getLabel: (key: string) => state.labels.get(key),
    getLeafEntry: () => entries().at(-1), getLeafId: () => entries().at(-1)?.id ?? null,
    getBranch(key?: string) { const rows = entries(); return key === undefined ? rows : rows.slice(0, rows.findIndex(e => e.id === key) + 1); },
    getTree() {
      let children: Branch[] = [];
      for (const entry of entries().reverse()) {
        const label = state.labels.get(entry.id);
        children = [{ entry, children, ...(label ? { label } : {}) }];
      }
      return children;
    },
  };
  return { manager,
    appendEntry(customType: string, data?: unknown) {
      const json = JSON.stringify(structuredClone(data));
      if (typeof customType !== 'string' || customType.length > 128 || (json?.length ?? 0) > 65536) throw new Error('Pi 条目格式无效或过长');
      const custom = state.custom.slice();
      const labels = new Map(state.labels);
      custom.push({ id: randomUUID(), type: 'custom', customType, ...(json === undefined ? {} : { data: JSON.parse(json) }), timestamp: new Date().toISOString(), parentId: null });
      if (custom.length > 256) labels.delete(custom.shift()!.id);
      state.update({ custom, labels });
    },
    setSessionName(name: string) { state.update({ name: name.slice(0, 256) }); },
    getSessionName: manager.getSessionName,
    setLabel(key: string, label?: string) {
      if (!manager.getEntry(key)) throw new Error('未知会话条目');
      const labels = new Map(state.labels);
      if (label === undefined) labels.delete(key); else labels.set(key, label.slice(0, 256));
      state.update({ labels });
    },
  };
}
