import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { makeContext, type PiContext, type PiBindings, type Provider, type Ask } from './pi-context.ts';
import type { RegisteredTool } from '@voidsh/core';
import type { AuthorizationRequest, ToolDescriptor } from '@voidsh/contracts';

type Args = Record<string, unknown>;
type Hook = (event: Args, ctx: PiContext) => unknown;
type Command = { description?: string; handler(args: string, ctx: PiContext): unknown };
type PiTool = Pick<ToolDescriptor, 'name' | 'description' | 'parameters'> & {
  execute(id: string, args: Args, signal: AbortSignal, update: (value: unknown) => void, ctx: PiContext): Promise<{
    content: { type: string; text?: string }[]; isError?: boolean; details?: unknown;
  }>;
};
type Exec = (command: string, args: string[], options?: { timeout?: number; signal?: AbortSignal; cwd?: string }) => Promise<{
  code: number; stdout: string; stderr: string; killed: boolean;
}>;
type Renderer = (message: Args, options: Args, theme: unknown) => { render(width: number): string[] } | undefined;
type Level = NonNullable<import('@voidsh/engine-pi').EnginePorts['thinkingLevel']>;
export type PiExtension = (pi: ReturnType<typeof makeContext>['metadata'] & {
  registerProvider(name: string, config: Provider): void;
  unregisterProvider(name: string): void;
  exec: Exec;
  registerShortcut(key: string, spec: { description?: string; handler(ctx: PiContext): unknown }): void;
  registerMessageRenderer(type: string, fn: Renderer): void;
  sendUserMessage(content: string | {type:'text'; text:string}[], options?: {deliverAs?: 'steer'|'followUp'}): void;
  registerTool(tool: PiTool): void;
  registerFlag(name: string, spec: { type: 'string' | 'boolean'; default?: string | boolean; description?: string }): void;
  getFlag(name: string): string | boolean | undefined;
  getCommands(): { name: string; description: string; source: string }[];
  sendMessage(message: { customType: string; content: unknown; display?: boolean }): void;
  getThinkingLevel(): Level;
  setThinkingLevel(level: Level): void;
  setModel(model: { id: string; provider: string }): Promise<boolean>;
  on(name: string, handler: Hook): void;
  registerCommand(name: string, command: Command): void;
  getAllTools(): ToolDescriptor[];
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  events: { on(channel: string, fn: (data: unknown) => void): () => void; emit(channel: string, data: unknown): void };
}) => unknown;

// 仅由宿主启动脚本预加载受信任模块，不解析网页或工作区提供的代码路径。
const installed: PiExtension[] = [];
export function preloadPiExtension(extension: PiExtension) {
  if (typeof extension !== 'function') throw new TypeError('Pi 扩展入口无效');
  installed.push(extension);
}
export function preloadedPiExtensions() { return installed.slice(); }

/** 每次运行隔离扩展闭包，工具集只能收窄。命令调用不假装具备终端 UI。 */
export async function openPi(extensions: readonly PiExtension[], tools: ToolDescriptor[], session: string, cwd: string, discover = false, opts: PiBindings = {}) {
  const hooks = new Map<string, Hook[]>(), commands = new Map<string, Command>();
  const events = new EventEmitter();
  const { context, closeUI, pending, metadata, state, info, notes, statuses, notify, aliases, registerProvider, setContextTokens } = makeContext(session, cwd, opts);
  const ctx = context();
  const extra: RegisteredTool<AuthorizationRequest>[] = [];
  const renderers = new Map<string, Renderer>();
  const shortcuts = new Map<string,string>();
  const flags = new Map<string, boolean | string | undefined>();
  const list = () => Array.from(commands, ([name,c]) => ({ name, ...(shortcuts.has(name) ? { shortcut: shortcuts.get(name)! } : {}), description: String(c.description || 'Pi 扩展命令').slice(0,256) }));
  tools = structuredClone(tools);
  let runBash: ((args: Args, signal: AbortSignal) => Promise<unknown>) | undefined;
  let executing = false;
  let sealed = false, started = false;
  let active = new Set(tools.map(t => t.name));
  const permits = new Map<string, { name: string; args: Args }>();
  const seen = new Set<string>();
  let closed = false;
  async function report(event: { type: string; [key: string]: unknown }): Promise<Args> {
    if (closed) return event;
    const { type } = event;
    if (type === 'agent_end') info.idle = true;
    if (type === 'message_end') {
      const message = event.message as { role?: string; usage?: { totalTokens?: number } } | undefined;
      // Pi 用全零 usage 表示未上报；只取最近一次上下文，不累计跨工具轮的计费量。
      const total = message?.usage?.totalTokens;
      if (message?.role === 'assistant' && typeof total === 'number' && total > 0) setContextTokens(total);
    }
    if (type === 'context' && Array.isArray(event.messages)) {
      try {
        setContextTokens(Math.ceil((Buffer.byteLength(info.prompt) + Buffer.byteLength(JSON.stringify(event.messages))) / 3));
      } catch { /* 自定义工具详情可能不可序列化，估算失败不阻断运行。 */ }
    }
    if (changes.length && !['thinking_level_select','session_info_changed'].includes(type)) await flush();
    for (const fn of hooks.get(type) ?? []) {
      const patch = await fn(structuredClone(event), ctx);
      if (patch === undefined) continue;
      if (type === 'before_provider_request') event.payload = patch;
      if (patch && typeof patch === 'object') {
        if (type === 'context' && 'messages' in patch) {
          if (!Array.isArray(patch.messages)) throw Error('Pi 上下文格式无效');
          event.messages = structuredClone(patch.messages);
        }
        if (type === 'tool_result') for (const k of ['content','details','isError']) {
          if (Object.hasOwn(patch, k)) event[k] = structuredClone((patch as Args)[k]);
        }
      }
    }
    return event;
  }
  const changes: {type: string; [key:string]: unknown}[] = [];
  async function flush() {
    for (let i = 0; changes.length; i++) {
      if (i >= 64) throw Error('Pi 元数据事件递归过深');
      await report(changes.shift()!);
    }
  }
  const navigate = opts.switchSession;
  if (navigate) opts.switchSession = async id => {
    const reason = id === undefined ? 'new' : 'resume';
    for (const fn of hooks.get('session_before_switch') ?? []) {
      const res = await fn({ type:'session_before_switch', reason, sessionFile: id }, ctx);
      if (res && typeof res === 'object' && 'cancel' in res && res.cancel) return false;
    }
    return navigate(id);
  };
  async function close() {
    if (closed) return;
    closed = true;
    closeUI();
    permits.clear();
    for (const fn of hooks.get('session_shutdown') ?? []) {
      try { await fn({ type: 'session_shutdown', reason: 'quit' }, ctx); } catch { /* 继续释放其余实例 */ }
    }
    events.removeAllListeners();
  }
  try {
    for (const ext of extensions) await ext({
      registerProvider, unregisterProvider(name) { aliases.delete(name); },
      async exec(command, args, options = {}) {
        if (!started || closed || executing || !runBash || !opts.signal || opts.signal.aborted || !active.has('bash') ||
          (options.cwd !== undefined && options.cwd !== cwd)) throw Error('Pi exec 需要运行中的会话及可用的 Bash 工具');
        if (!command || !Array.isArray(args) || [command,...args].some(v => typeof v !== 'string' || v.includes('\0'))) throw Error('无效命令');
        const line = [command,...args].map(v => "'" + v.replaceAll("'", `'"'"'`) + "'").join(' ');
        const signal = options.signal ? AbortSignal.any([opts.signal, options.signal]) : opts.signal;
        executing = true;
        try {
          const result = await runBash({ command: line, ...(options.timeout !== undefined ? { timeout_ms: options.timeout } : {}) }, signal);
          if (!result || typeof result !== 'object' || !('stdout' in result)) throw Error('Bash 未执行');
          return result as Awaited<ReturnType<Exec>>;
        } finally { executing = false; }
      },
      events: {
        on(channel, fn) { events.on(channel, fn); return () => { events.off(channel, fn); }; },
        emit(channel, data) { events.emit(channel, data); },
      }, ...metadata,
      setSessionName(name) {
        const old = state.name;
        metadata.setSessionName(name.trim());
        if (old !== state.name) changes.push({ type: 'session_info_changed', name: state.name });
      },
      registerShortcut(key, spec) {
        key = key.toLowerCase();
        if (!/^(?:(?:ctrl|shift|alt|meta)\+)+[a-z0-9]$/.test(key)) throw Error('暂不支持此快捷键');
        const name = 'key-' + key.replaceAll('+','-');
        if (commands.has(name)) throw Error('快捷键冲突');
        shortcuts.set(name,key);
        commands.set(name, { description: spec.description ?? key, handler: (_, ctx) => spec.handler(ctx) });
      },
      registerMessageRenderer(type, fn) { renderers.set(type, fn); },
      sendUserMessage(content, options) {
        if (typeof content !== 'string' && (!Array.isArray(content) || content.some(b => b?.type !== 'text' || typeof b.text !== 'string'))) {
          throw Error('追加消息仅支持文本');
        }
        const text = typeof content === 'string' ? content : content.map(b => b.text).join('');
        if (started && !closed && opts.enqueue && !opts.signal?.aborted) {
          return opts.enqueue(text, options?.deliverAs ?? 'steer');
        }
        if (typeof text !== 'string' || !info.idle || opts.signal) throw Error('仅支持网页命令生成文本草稿');
        ctx.ui.setEditorText(text);
      },
      getCommands: () => list().map(c => ({ ...c, source: 'extension' })),
      registerFlag(name, spec) {
        const value = Object.hasOwn(opts.flags ?? {}, name) ? opts.flags![name] : spec.default;
        if (flags.has(name) || (value !== undefined && typeof value !== spec.type)) throw Error('Pi 标志重名或类型不符');
        flags.set(name, value);
      },
      getFlag: name => flags.get(name),
      sendMessage(message) {
        if (typeof message.content !== 'string') throw Error('仅支持文本扩展消息');
        metadata.appendEntry(message.customType, message.content);
        if (message.display !== false) {
          let text = message.content;
          try {
            const view = renderers.get(message.customType)?.({ ...message, role: 'custom', timestamp: Date.now() }, { expanded: true }, undefined);
            if (view) text = view.render(100).join('\n');
          } catch { /* 依赖 TUI 主题的渲染器降级到原文 */ }
          notify(text);
        }
      },
      getThinkingLevel: () => state.thinking as Level,
      setThinkingLevel(level) {
        if (!['off','minimal','low','medium','high','xhigh','max'].includes(level)) throw Error('无效思考等级');
        if (state.thinking !== level) changes.push({ type:'thinking_level_select', previousLevel: state.thinking, level });
        state.thinking = level;
      },
      async setModel(model) {
        const selected = aliases.get(model.provider)?.filter(m => m.id === model.id) ??
          opts.models?.filter(m => m.id === model.id && m.provider === model.provider);
        if (started || selected?.length !== 1) return false;
        const previousModel = info.model;
        info.model = structuredClone(selected[0]);
        await report({ type: 'model_select', model: info.model, previousModel, source: 'set' });
        return true;
      },
      registerTool(tool) {
        const { name, description, parameters } = tool;
        if (sealed || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name) || typeof description !== 'string' || !parameters ||
            typeof tool.execute !== 'function' || tools.some(t => t.name === name) || ['read','write','edit','bash','list','search'].includes(name)) throw Error('Pi 工具无效或重名');
        if (opts.allowed && !opts.allowed.has(name)) return;
        const descriptor = { name, description, parameters: structuredClone(parameters), capability: 'plugin.invoke' };
        const target = `pi:${name}`;
        extra.push({ ...descriptor, resolveTarget: () => target, isExternal: () => true,
          preview: (_, args) => `${target}
${JSON.stringify(args).slice(0,4096)}`,
          async execute(args, exec) {
            if (closed || exec.signal.aborted || exec.externalTarget !== target) throw Error('Pi 工具未授权');
            let chain = Promise.resolve();
            const value = await tool.execute(exec.callId, structuredClone(args), exec.signal, partialResult => {
              chain = chain.then(async () => { await report({ type: 'tool_execution_update', toolName: name, toolCallId: exec.callId, args, partialResult }); });
              void chain.catch(() => {});
            }, context(undefined, exec.signal));
            await chain;
            if (!Array.isArray(value.content) || value.content.some(b => b.type !== 'text' || typeof b.text !== 'string')) throw Error('仅支持文本工具结果');
            return { ok: !value.isError, details: value.details, content: value.content.map(b => b.text).join('\n').slice(0,65536) };
          },
        });
        tools.push(descriptor); active.add(name);
      },
      on(type, fn) {
        if (typeof fn !== 'function') throw new Error('Pi 事件无效');
        const group = hooks.get(type) ?? [];
        group.push(fn); hooks.set(type, group);
      },
      registerCommand(name, command) {
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || commands.has(name) || typeof command.handler !== 'function') throw new Error('Pi 命令无效或重名');
        commands.set(name, command);
      },
      getAllTools: () => structuredClone(tools), getActiveTools: () => [...active],
      setActiveTools(names) { active = new Set(names.filter(name => active.has(name))); },
    });
    sealed = true;
    if (!discover) {
      await report({ type:'session_start', reason:'startup' });
      await report({ type:'resources_discover', cwd, reason:'startup' });
      await flush();
    }
  } catch (error) { await close(); throw error; }
  return {
    close, list, extra, report, info, pending, setContextTokens,
    async beforeCompact(preparation: Args, customInstructions: string, signal: AbortSignal, reason: 'manual' | 'threshold' = 'manual') {
      let summary: unknown;
      for (const fn of hooks.get('session_before_compact') ?? []) {
        const value = await fn({type:'session_before_compact', reason, willRetry:false, signal, customInstructions,
          preparation:structuredClone(preparation), branchEntries:ctx.sessionManager.getBranch()},ctx) as
          { cancel?: boolean; compaction?: { summary:string; firstKeptEntryId?: string } } | undefined;
        if (value?.cancel) throw Error('扩展取消压缩');
        if (value?.compaction) {
          if (value.compaction.firstKeptEntryId !== undefined && value.compaction.firstKeptEntryId !== preparation.firstKeptEntryId) throw Error('扩展提出无效压缩边界');
          if (typeof value.compaction.summary !== 'string') throw Error('扩展摘要无效');
          summary = value.compaction.summary;
        }
      }
      return summary;
    },
    bindBash(fn: NonNullable<typeof runBash>) { runBash = fn; },
    start(send: (text: string) => void) {
      started = true;
      opts.notify = send;
      for (const text of [...notes, ...statuses.values()]) send(text.slice(0,4096));
    },
    thinking: () => state.thinking as Level,
    async command(name: string, args: string) {
      const command = commands.get(name);
      if (!command) throw new Error('未注册的 Pi 命令');
      const value = await command.handler(args, ctx);
      await flush();
      if (typeof value === 'string') notes.push(value);
      notes.push(...statuses.values());
      return notes.join('\n').slice(0, 16384) || '命令已执行';
    },
    async prepare(prompt: string, systemPrompt: string) {
      info.prompt = systemPrompt;
      for (const fn of hooks.get('input') ?? []) {
        const result = await fn({ type: 'input', text: prompt, source: 'interactive' }, ctx) as { action?: string; text?: string; images?: unknown[] } | undefined;
        if (result?.action === 'handled') return { prompt, systemPrompt, handled: true };
        if (result?.action === 'transform' && typeof result.text === 'string' && !result.images?.length) prompt = result.text;
        else if (result && result.action !== 'continue') throw new Error('Pi 扩展已截停输入');
      }
      for (const fn of hooks.get('before_agent_start') ?? []) {
        const result = await fn({ type: 'before_agent_start', prompt, systemPrompt, systemPromptOptions: ctx.getSystemPromptOptions() }, ctx) as { systemPrompt?: string } | undefined;
        if (typeof result?.systemPrompt === 'string') info.prompt = systemPrompt = result.systemPrompt;
      }
      await flush();
      return { prompt, systemPrompt, handled: false };
    },
    visible: (name: string) => active.has(name),
    async check(id: string, name: string, args: Args, ask: Ask, signal: AbortSignal) {
      if (closed || signal.aborted || !active.has(name) || seen.has(id)) return false;
      seen.add(id);
      const snapshot = structuredClone(args);
      let denied = false;
      const ui = context(async (title, options) => {
        if (denied || closed || signal.aborted) return false;
        if (!(await ask(title, options))) denied = true;
        return !denied;
      }, signal);
      for (const fn of hooks.get('tool_call') ?? []) {
        const result = await fn({ type: 'tool_call', toolCallId: id, toolName: name, input: structuredClone(snapshot) }, ui);
        // Pi 允许钩子返回 void、{} 或 { block: false }。
        const allowed = result === undefined || (result !== null && typeof result === 'object' &&
          Object.getPrototypeOf(result) === Object.prototype && ('block' in result ? result.block === false : !Object.keys(result).length));
        if (!allowed || denied || signal.aborted || closed) return false;
      }
      if (closed || signal.aborted || !active.has(name) || !isDeepStrictEqual(snapshot, args)) return false;
      permits.set(id, { name, args: snapshot });
      return true;
    },
    consume(id: string, name: string, args: Args) {
      const permit = permits.get(id);
      permits.delete(id);
      return !closed && active.has(name) && permit?.name === name && isDeepStrictEqual(permit.args, args);
    },
  };
}
export type PiRun = Awaited<ReturnType<typeof openPi>>;
