import type { Context } from "@deepseek-ai/cordis";
import { ReversibleRegistry } from "@voidsh/core";
import type { RegisteredTool, ToolDispatcher } from "@voidsh/core";
import type { AuthorizationRequest, RunId, RunStatus, SequencedEvent, SessionId } from "@voidsh/contracts";

export type BeforeRun = Readonly<{ runId: RunId; sessionId: SessionId; prompt: string }>;
export type AfterRun = Readonly<{ runId: RunId; sessionId: SessionId; status: RunStatus }>;
type Snapshot<T> = T extends object ? { readonly [K in keyof T]: Snapshot<T[K]> } : T;
type Observer<T> = (input: T) => void;
type Provider = (input: BeforeRun) => string | undefined;

type Tool = RegisteredTool<AuthorizationRequest>;
type Cleanup = () => void | Promise<void>;
export interface PluginAPI {
  readonly guarded: boolean;
  readonly ctx: Context;
  readonly config: Readonly<Record<string, unknown>>;
  tool(tool: Tool): () => void;
  onDispose(fn: Cleanup): void;
  /** 以下五项仅限 trustedPlugins。观察者不阻塞等待，不采纳其返回值。 */
  onEvent(fn: Observer<Snapshot<SequencedEvent>>): () => void;
  beforeRun(fn: Observer<BeforeRun>): () => void;
  afterRun(fn: Observer<AfterRun>): () => void;
  /** 同步提供附加上下文。prompt 最多 16 KiB，每项最多 4 KiB，合计最多 16 KiB。 */
  contextProvider(fn: Provider): () => void;
  /** 插件自行管理持久化；这里只读取命名槽，不接触会话账本。 */
  memorySlot(name: string, fn: Provider): () => void;
}
export type HostPlugin = (api: PluginAPI) => void | Promise<void>;
export interface Profile {
  plugins: (string | { id: string; config?: Record<string, unknown> })[];
  /** 缺省不额外过滤；空数组表示纯聊天。 */
  tools?: string[];
}
export interface PluginConfig {
  catalog: Record<string, HostPlugin>;
  /** 仅宿主列出的插件可自行声明免审能力、观察运行或提供上下文；进程内代码仍须可信。 */
  trustedPlugins?: string[];
  profiles: Record<string, Profile>;
  initial: string;
}

const valid = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(id);

const CONTEXT_BYTES = 16 * 1024;
const EVENT_BYTES = 64 * 1024;

function clip(text: string, bytes: number) {
  // 只编码有可能放得下的前缀；Buffer.write 不会截断多字节字符。
  if (text.length <= bytes && Buffer.byteLength(text) <= bytes) return text;
  const out = Buffer.alloc(bytes);
  return out.toString('utf8', 0, out.write(text.slice(0, bytes)));
}

function freezeTree(value: unknown) {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

type Hook<T> = { fn: T; label?: string };
class Hooks {
  readonly events = new Set<Hook<Observer<Snapshot<SequencedEvent>>>>();
  readonly before = new Set<Hook<Observer<BeforeRun>>>();
  readonly after = new Set<Hook<Observer<AfterRun>>>();
  readonly providers = new Set<Hook<Provider>>();

  private invoke<T>(fn: (input: T) => unknown, input: T) {
    try {
      const result = fn(input);
      if (typeof result === 'string') return result;
      // 即使 JS 插件误把异步函数注册为同步提供者，也要接住拒绝。
      if (result != null) void Promise.resolve(result).catch(() => {});
    } catch { /* 不记录插件异常正文，不影响同代其他钩子。 */ }
  }

  private notify<T>(hooks: Set<Hook<Observer<T>>>, input: T) {
    for (const hook of [...hooks]) if (hooks.has(hook)) this.invoke(hook.fn, input);
  }

  onEvent(entry: SequencedEvent) {
    if (!this.events.size) return;
    try {
      // 只传输有界的 JSON 副本，不能冻结账本本身，也不能让观察者互相污染。
      const json = JSON.stringify(entry, (_, v) => {
        if (typeof v === 'string' && v.length > EVENT_BYTES) throw new RangeError();
        return v;
      });
      if (Buffer.byteLength(json) > EVENT_BYTES) return;
      const snapshot: SequencedEvent = JSON.parse(json);
      freezeTree(snapshot);
      this.notify(this.events, snapshot);
    } catch { /* 跳过不可序列化或过大的事件。 */ }
  }

  beforeRun({ runId, sessionId, prompt }: BeforeRun) {
    if (!this.before.size && !this.providers.size) return '';
    const input = Object.freeze({ runId, sessionId, prompt: clip(prompt, CONTEXT_BYTES) });
    this.notify(this.before, input);
    let context = '';
    for (const hook of [...this.providers]) {
      if (!this.providers.has(hook)) continue;
      const prefix = `${context ? '\n\n' : ''}[${hook.label}]\n`;
      const remaining = CONTEXT_BYTES - Buffer.byteLength(context) - Buffer.byteLength(prefix);
      if (remaining <= 0) break;
      const text = this.invoke(hook.fn, input);
      if (!text) continue;
      const body = clip(text, Math.min(4096, remaining)).trim();
      if (body) context += prefix + body;
    }
    return context;
  }

  afterRun({ runId, sessionId, status }: AfterRun) {
    this.notify(this.after, Object.freeze({ runId, sessionId, status }));
  }
}

/** 一代 Profile 有独立的注册表。只有发布后的当前代能通知宿主；旧代由运行引用保活。 */
class Generation {
  readonly tools = new ReversibleRegistry<Tool>();
  readonly hooks = new Hooks();
  readonly scopes: Cleanup[] = [];
  readonly allowed?: Set<string>;
  users = 0;
  retired = false;
  closing?: Promise<void>;
  constructor(filter?: string[]) {
    if (filter !== undefined) {
      if (!Array.isArray(filter) || !filter.every(valid)) throw new Error('invalid filter');
      this.allowed = new Set(filter);
    }
  }
  bind(base: ToolDispatcher<AuthorizationRequest>) {
    return base.fork(this.tools.snapshot().values(), this.allowed);
  }
  retire(warn: () => void) {
    this.retired = true;
    if (this.users) return;
    return this.closing ??= (async () => {
      for (const dispose of this.scopes.reverse()) {
        try { await dispose(); } catch { warn(); }
      }
    })();
  }
}

export class ProfileManager {
  private current = new Generation();
  private mounting: Generation | undefined;
  private name?: string;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly catalog: Map<string, HostPlugin>;
  private readonly profiles: Map<string, Profile>;
  private readonly trusted: Set<string>;
  private readonly guarded: boolean;
  private readonly ctx: Context;
  private readonly publish: (name: string, generation: Generation) => void;
  private readonly warn = () => this.ctx.logger.warn('plugin cleanup failed');

  constructor(ctx: Context, config: PluginConfig, guarded: boolean, publish: (name: string, generation: Generation) => void) {
    this.ctx = ctx;
    this.guarded = guarded;
    this.publish = publish;
    this.catalog = new Map(Object.entries(config.catalog));
    const trusted = config.trustedPlugins ?? [];
    if (!Array.isArray(trusted) || !trusted.every(id => valid(id) && this.catalog.has(id))) throw new Error('invalid trusted plugin');
    this.trusted = new Set(trusted);
    this.profiles = new Map(Object.entries(structuredClone(config.profiles)));
    if (![...this.profiles.keys()].every(valid) || !this.profiles.has(config.initial)) throw new Error('invalid profile');
  }

  info() { return { profile: this.name, profiles: [...this.profiles.keys()] }; }

  acquire() {
    const generation = this.current;
    if (this.closed) throw new Error('closed');
    generation.users++;
    let released = false;
    const active = () => !released && !this.closed;
    return {
      generation,
      beforeRun: (input: BeforeRun) => active() ? generation.hooks.beforeRun(input) : '',
      onEvent: (entry: SequencedEvent) => { if (active()) generation.hooks.onEvent(entry); },
      afterRun: (input: AfterRun) => { if (active()) generation.hooks.afterRun(input); },
      release: () => {
        if (released) return;
        released = true;
        if (--generation.users === 0 && generation.retired) void generation.retire(this.warn);
      },
    };
  }

  switch(name: string) {
    const task = this.queue.then(() => this.replace(name));
    this.queue = task.catch(() => {});
    return task;
  }

  private async replace(name: string) {
    const profile = this.profiles.get(name);
    if (this.closed || !profile) throw new Error('profile unavailable');
    const ids = new Set<string>();
    const plan = profile.plugins.map(entry => {
      const { id, config } = typeof entry === 'string' ? { id: entry, config: {} } : entry;
      const plugin = this.catalog.get(id);
      if (!valid(id) || !plugin || ids.has(id)) throw new Error('invalid plugin');
      ids.add(id);
      return { id, plugin, config: Object.freeze(structuredClone(config ?? {})) };
    });
    const next = new Generation(profile.tools);
    this.mounting = next;
    try {
      for (const { id, plugin, config } of plan) {
        if (this.closed) throw new Error('closed');
        // 在子 Fiber 上装资源；显式等待用户初始化，使异步错误也能回滚。
        let child: Context | undefined;
        const scope = await this.ctx.plugin((ctx: Context) => { child = ctx; });
        if (!child || this.closed) {
          await scope.dispose();
          throw new Error('mount failed');
        }
        next.scopes.push(async () => { await scope.dispose(); });
        await plugin(this.api(next, child, config, id));
      }
      if (this.closed) throw new Error('closed');
      this.publish(name, next);
    } catch (error) {
      await next.retire(this.warn);
      throw error;
    } finally {
      this.mounting = undefined;
    }
    const old = this.current;
    this.current = next;
    this.name = name;
    await old.retire(this.warn);
  }

  private api(gen: Generation, ctx: Context, config: PluginAPI['config'], id: string): PluginAPI {
    const trusted = this.trusted.has(id);
    const cleanups: Cleanup[] = [];
    const unregister = new Set<() => void>();
    const register = <T>(hooks: Set<Hook<T>>, fn: T, label?: string) => {
      check();
      if (!trusted) throw new Error('trusted plugin required');
      if (typeof fn !== 'function') throw new Error('invalid plugin hook');
      const hook = { fn, ...(label ? { label } : {}) };
      hooks.add(hook);
      const remove = () => { hooks.delete(hook); unregister.delete(remove); };
      unregister.add(remove);
      return remove;
    };
    let disposed = false;
    const check = () => { if (disposed || gen.retired || this.closed) throw new Error('inactive plugin'); };
    const update = () => { if (!this.closed && this.current === gen && !gen.retired) this.publish(this.name!, gen); };
    ctx.effect(() => async () => {
      disposed = true;
      for (const remove of unregister) remove();
      for (const fn of cleanups.reverse()) {
        try { await fn(); } catch { this.warn(); }
      }
    });
    return { ctx, config, guarded: this.guarded,
      onDispose(fn) { check(); cleanups.push(fn); },
      onEvent: fn => register(gen.hooks.events, fn),
      beforeRun: fn => register(gen.hooks.before, fn),
      afterRun: fn => register(gen.hooks.after, fn),
      contextProvider: fn => register(gen.hooks.providers, fn, `context:${id}`),
      memorySlot(name, fn) {
        if (!valid(name)) throw new Error('invalid memory slot');
        const label = `memory:${id}:${name}`;
        if ([...gen.hooks.providers].some(hook => hook.label === label)) throw new Error('duplicate memory slot');
        return register(gen.hooks.providers, fn, label);
      },
      tool(tool) {
        check();
        if (!valid(tool.name) || ['bash', 'read', 'write', 'edit', 'list', 'search'].includes(tool.name) || tool.name.startsWith('file.') || typeof tool.execute !== 'function') throw new Error('invalid or reserved tool');
        const entry: Tool = { ...tool, parameters: structuredClone(tool.parameters) };
        if (!trusted) {
          entry.capability = 'plugin.invoke';
          entry.isExternal = () => true;
        }
        const undo = gen.tools.register(entry.name, entry);
        let live = true;
        const remove = () => { if (live) { live = false; undo(); update(); } };
        cleanups.push(remove);
        update();
        return remove;
      },
    };
  }

  dispose() {
    this.closed = true;
    return Promise.all([this.mounting?.retire(this.warn), this.current.retire(this.warn)]);
  }
}
