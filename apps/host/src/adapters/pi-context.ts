import type { ChatMessage } from '@voidsh/contracts';
import type { EnginePorts } from '@voidsh/engine-pi';
import { PiSession, sessionView } from './pi-session.ts';
import type { DialogOptions, RequestUI } from './pi-requests.ts';

import type { CompactOptions } from '../builtins/services/compaction.ts';
export type Provider = { name?: string; baseUrl?: string; api?: string; models?: { id: string; name?: string; baseUrl?: string; api?: string }[] };
export type Ask = (title: string, options: string[]) => Promise<boolean>;
export type PiBindings = {
  requestUI?: RequestUI;
  enqueue?: (text:string, mode:'steer'|'followUp') => void;
  hasPending?: () => boolean;
  session?: PiSession; history?: ChatMessage[]; signal?: AbortSignal; abort?: () => void;
  /** 检查点 + 未裁剪有效历史的估值，首个有效 provider usage 到达后替换。 */
  contextTokens?: number;
  models?: EnginePorts['model'][]; current?: EnginePorts['model']; reload?: () => void;
  flags?: Record<string, boolean | string>; allowed?: ReadonlySet<string>;
  switchSession?: (id?: string) => Promise<boolean>;
  notify?: (message: string) => void;
};
export function makeContext(session: string, cwd: string, opts: PiBindings) {
  const state = opts.session ?? new PiSession();
  const { manager, ...metadata } = sessionView(state, session, cwd, opts.history ?? []);
  const pending: CompactOptions[] = [];
  const notes: string[] = [], statuses = new Map<string, string>();
  const models = structuredClone(opts.models ?? []);
  const aliases = new Map<string, typeof models>();
  const catalog = () => [...models, ...Array.from(aliases, ([provider, list]) => list.map(m => ({ ...m, provider }))).flat()];
  function registerProvider(name: string, config: Provider) {
    if (!name || models.some(m => m.provider === name) || Object.keys(config).some(k => !['name','baseUrl','api','models'].includes(k))) {
      throw Error('Pi 仅支持已有网关连接的别名，不接收密钥、自定义请求头或网络实现');
    }
    const matches = models.filter(m => (!config.api || m.api === config.api) && (!config.baseUrl || m.baseUrl === config.baseUrl));
    const selected = config.models?.map(spec => {
      const found = matches.filter(m => m.id === spec.id && (!spec.api || m.api === spec.api) && (!spec.baseUrl || m.baseUrl === spec.baseUrl));
      if (found.length !== 1) throw Error('未找到唯一的宿主模型');
      return { ...found[0]!, name: spec.name ?? found[0]!.name };
    }) ?? matches;
    if (!selected.length) throw Error('未找到已有网关连接');
    aliases.set(name, selected);
  }
  const notify = (message: string) => {
    const text = String(message).slice(0, 4096);
    if (opts.notify) opts.notify(text); else if (notes.length < 64) notes.push(text);
  };
  const info = { prompt: '', idle: !opts.signal, model: structuredClone(opts.current), editor: undefined as string | undefined };
  let tokens = opts.contextTokens;
  const setContextTokens = (count: number) => { if (Number.isSafeInteger(count) && count >= 0) tokens = count; };
  function getContextUsage() {
    const contextWindow = info.model?.contextWindow;
    if (!contextWindow || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined;
    return { tokens: tokens ?? null, contextWindow, percent: tokens === undefined ? null : tokens / contextWindow * 100 };
  }
  async function navigate(id?: string) {
    if (!opts.switchSession || !info.idle) throw Error('仅空闲网页命令支持会话切换');
    return { cancelled: !await opts.switchSession(id) };
  }
  const lifetime = new AbortController();
  function context(ask?: Ask, operation?: AbortSignal) {
    const hasUI = !!(ask || opts.requestUI);
    function dialog(prompt: Parameters<RequestUI>[0], options?: DialogOptions) {
      const signals = [lifetime.signal];
      if (opts.signal) signals.push(opts.signal);
      if (operation) signals.push(operation);
      if (options?.signal) signals.push(options.signal);
      return opts.requestUI?.(prompt, AbortSignal.any(signals), options?.timeout);
    }
    async function text(prompt: Parameters<RequestUI>[0], options?: DialogOptions) {
      const result = await dialog(prompt, options);
      return typeof result === 'string' ? result : undefined;
    }
    return {
      cwd, hasUI, mode: hasUI ? 'rpc' : 'print', sessionManager: manager,
      get model() { return structuredClone(info.model); },
      modelRegistry: {
        getAll: () => structuredClone(catalog()), getAvailable: () => structuredClone(catalog()),
        find: (provider: string, id: string) => structuredClone(catalog().find(m => m.provider === provider && m.id === id)),
      },
      signal: opts.signal, abort() { opts.abort?.(); }, isIdle: () => info.idle,
      isProjectTrusted: () => false, hasPendingMessages: () => opts.hasPending?.() ?? false, getContextUsage,
      compact(options: CompactOptions = {}) {
        if (pending.length) throw Error('本次已请求压缩');
        pending.push(options);
      },
      getSystemPrompt: () => info.prompt, getSystemPromptOptions: () => ({ cwd }),
      newSession: (options?: unknown) => options ? Promise.reject(Error('仅支持空白会话')) : navigate(),
      switchSession: (id: string) => navigate(id),
      async waitForIdle() { if (!info.idle) throw Error('仅空闲命令支持 waitForIdle'); },
      async reload() { if (!info.idle || !opts.reload) throw Error('仅空闲命令支持 reload'); opts.reload(); },
      ui: {
        notify, setStatus(key: string, text?: string) { if (text === undefined) statuses.delete(key); else { statuses.set(key, text.slice(0,4096)); opts.notify?.(text.slice(0,4096)); } },
        setWidget(key: string, lines?: string[]) { if (lines && !Array.isArray(lines)) throw Error('仅支持文本组件'); this.setStatus(key, lines?.join('\n')); },
        setWorkingMessage(text?: string) { this.setStatus('working', text); },
        getEditorText: () => info.editor ?? '', setEditorText(text: string) { info.editor = text; },
        pasteToEditor(text: string) { info.editor = (info.editor ?? '') + text; },
        // tool_call 的确认与一次性许可仍只能由宿主审批系统裁决。
        async confirm(title: string, message: string, opts?: DialogOptions) {
          if (ask) return ask(`${title}\n${message}`, ['Allow Once']);
          return await dialog({ kind: 'confirm', title, message }, opts) === true;
        },
        async select(title: string, options: string[], opts?: DialogOptions) {
          if (ask && options.includes('Allow Once')) return await ask(title, options) ? 'Allow Once' : undefined;
          return text({ kind: 'select', title, options }, opts);
        },
        input(title: string, placeholder?: string, opts?: DialogOptions) {
          return text({ kind: 'input', title, ...(placeholder !== undefined ? { placeholder } : {}) }, opts);
        },
        editor(title: string, prefill?: string, opts?: DialogOptions) {
          return text({ kind: 'editor', title, ...(prefill !== undefined ? { prefill } : {}) }, opts);
        },
      },
    };
  }
  return { context, closeUI: () => lifetime.abort(), pending, info, state, metadata, notes, statuses, notify, aliases, registerProvider, setContextTokens };
}
export type PiContext = ReturnType<ReturnType<typeof makeContext>['context']>;
