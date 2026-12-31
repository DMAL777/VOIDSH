import type { Context } from "@deepseek-ai/cordis";
import { ReversibleRegistry } from "@voidsh/core";
import type { RegisteredTool, ToolDispatcher } from "@voidsh/core";
import type { AuthorizationRequest } from "@voidsh/contracts";

type Tool = RegisteredTool<AuthorizationRequest>;
type Cleanup = () => void | Promise<void>;
export interface PluginAPI {
  readonly guarded: boolean;
  readonly ctx: Context;
  readonly config: Readonly<Record<string, unknown>>;
  tool(tool: Tool): () => void;
  onDispose(fn: Cleanup): void;
}
export type HostPlugin = (api: PluginAPI) => void | Promise<void>;
export interface Profile {
  plugins: (string | { id: string; config?: Record<string, unknown> })[];
  /** 缺省不额外过滤；空数组表示纯聊天。 */
  tools?: string[];
}
export interface PluginConfig {
  catalog: Record<string, HostPlugin>;
  /** 仅宿主列出的插件可自行声明免审能力；进程内代码仍须可信。 */
  trustedPlugins?: string[];
  profiles: Record<string, Profile>;
  initial: string;
}

const valid = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(id);

/** 一代 Profile 有独立的注册表。只有发布后的当前代能通知宿主；旧代由运行引用保活。 */
class Generation {
  readonly tools = new ReversibleRegistry<Tool>();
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
    return { generation, release: () => {
      if (released) return;
      released = true;
      if (--generation.users === 0 && generation.retired) void generation.retire(this.warn);
    } };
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
        await plugin(this.api(next, child, config, this.trusted.has(id)));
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

  private api(gen: Generation, ctx: Context, config: PluginAPI['config'], trusted: boolean): PluginAPI {
    const cleanups: Cleanup[] = [];
    let disposed = false;
    const check = () => { if (disposed || gen.retired || this.closed) throw new Error('inactive plugin'); };
    const update = () => { if (!this.closed && this.current === gen && !gen.retired) this.publish(this.name!, gen); };
    ctx.effect(() => async () => {
      disposed = true;
      for (const fn of cleanups.reverse()) {
        try { await fn(); } catch { this.warn(); }
      }
    });
    return { ctx, config, guarded: this.guarded,
      onDispose(fn) { check(); cleanups.push(fn); },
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
