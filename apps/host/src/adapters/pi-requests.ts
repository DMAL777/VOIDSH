import { randomUUID } from 'node:crypto';
import type { PiUIRequest } from '@voidsh/contracts';

export type DialogOptions = { signal?: AbortSignal; timeout?: number };
type Prompt = Omit<PiUIRequest, 'id' | 'sessionId' | 'runId'>;
type Answer = string | boolean | undefined;
export type RequestUI = (prompt: Prompt, signal: AbortSignal, timeout?: number) => Promise<Answer>;

/** 仅承载扩展对话。无审批句柄，不写入运行事件或会话历史。 */
export class PiRequests {
  private readonly pending = new Map<string, { request: PiUIRequest; finish(value?: Answer): void }>();
  private disposed = false;

  list(sessionId: string) {
    return Array.from(this.pending.values()).filter(p => p.request.sessionId === sessionId)
      .map(p => structuredClone(p.request));
  }

  answer(sessionId: string, id: string, value: unknown): boolean {
    const pending = this.pending.get(id);
    if (!pending || pending.request.sessionId !== sessionId) return false;
    const { kind, options } = pending.request;
    if (value === null) pending.finish();
    else if (kind === 'confirm' ? typeof value === 'boolean' :
      typeof value === 'string' && value.length <= 65536 && (kind !== 'select' || options?.includes(value))) {
      pending.finish(value as string | boolean);
    } else throw new TypeError('Pi 回答格式无效');
    return true;
  }

  bind(sessionId: string, runId?: string, sessionSignal?: AbortSignal): RequestUI {
    return async (prompt, signal, timeout = 300_000) => {
      if (sessionSignal) signal = AbortSignal.any([signal, sessionSignal]);
      if (this.disposed || signal.aborted || timeout <= 0) return undefined;
      if (!Number.isFinite(timeout) || timeout > 2_147_483_647 || this.pending.size >= 128 ||
          typeof prompt.title !== 'string' || prompt.title.length > 4096 ||
          [prompt.message, prompt.placeholder, prompt.prefill].some(v => v !== undefined && (typeof v !== 'string' || v.length > 65536)) ||
          (prompt.kind === 'select' && (!Array.isArray(prompt.options) || !prompt.options.length || prompt.options.length > 256 ||
            prompt.options.some(v => typeof v !== 'string' || v.length > 4096) || prompt.options.join('').length > 65536))) {
        throw Error('Pi 对话参数无效或请求过多');
      }
      const id = randomUUID();
      const request = { ...structuredClone(prompt), id, sessionId, ...(runId ? { runId } : {}) };
      return new Promise<Answer>(resolve => {
        const finish = (value?: Answer) => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resolve(value);
        };
        const cancel = () => finish();
        const timer = setTimeout(cancel, timeout).unref();
        this.pending.set(id, { request, finish });
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
    };
  }

  dispose() {
    this.disposed = true;
    for (const item of this.pending.values()) item.finish();
  }
}
