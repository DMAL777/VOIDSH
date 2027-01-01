import type { ChatMessage } from '@voidsh/contracts';
import { randomUUID } from 'node:crypto';

type Entry = { id: string; timestamp: string; type: string; parentId: string | null; message?: unknown; customType?: string; data?: unknown };
export class PiSession {
  readonly custom: Entry[] = [];
  readonly labels = new Map<string, string>();
  name: string | undefined;
  thinking = 'off';
  readonly created = new Date().toISOString();
}

/** 以宿主线性历史构造只读分支，扩展元数据只在本进程保留。 */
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
      const copy = structuredClone(data);
      if (customType.length > 128 || (JSON.stringify(copy)?.length ?? 0) > 65536) throw new Error('Pi 条目过长');
      state.custom.push({ id: randomUUID(), type: 'custom', customType, data: copy, timestamp: new Date().toISOString(), parentId: null });
      if (state.custom.length > 256) state.labels.delete(state.custom.shift()!.id);
    },
    setSessionName(name: string) { state.name = name.slice(0, 256); },
    getSessionName: manager.getSessionName,
    setLabel(key: string, label?: string) {
      if (!manager.getEntry(key)) throw new Error('未知会话条目');
      if (label === undefined) state.labels.delete(key); else state.labels.set(key, label.slice(0, 256));
    },
  };
}
