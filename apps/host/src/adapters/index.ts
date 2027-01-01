import { Context, Service, type Plugin } from '@deepseek-ai/cordis';
import { mountPlugin, type HostPlugin, type PluginAPI } from "../plugins.ts";
import type { ToolExecutionContext } from "@voidsh/core";

type Args = Record<string, unknown>;
type Result = readonly { type: string; text?: string }[];
type Definition = { name: string; description: string; parameters: Args };
type DshTool = Definition & {
  output: { schema: unknown; render(args: Args, value: unknown): Result };
  execute(args: Args, exec: { signal: AbortSignal; callId: string; runId: string }): Promise<unknown>;
};
type PiTool = Definition & {
  execute(callId: string, args: Args, signal: AbortSignal): Promise<{ content: Result; isError?: boolean }>;
};
type DshContext<S> = Context & { tools: DshTools } & Readonly<Omit<S, 'tools'>>;
type Cleanup = () => void | Promise<void>;
type PiAPI = { registerTool(tool: PiTool): void };
type Extension = (pi: PiAPI) => void | Promise<void>;

/** 只接入可信、预加载的纯文本工具，不解释包路径、补丁或脚本。 */
function bridge(api: PluginAPI, source: string, names: readonly string[]) {
  if (!api.guarded) throw new Error('adapter requires policy');
  const allowed = new Set(names);
  return (tool: Definition, invoke: (args: Args, ctx: ToolExecutionContext) => Promise<Result>) => {
    const { name, parameters, description } = tool;
    if (!allowed.has(name) || !parameters || typeof description !== 'string') throw new Error('unsupported tool');
    const target = `${source}:${name}`;
    return api.tool({ name, parameters, description, capability: 'plugin.invoke',
      resolveTarget: () => target, isExternal: () => true,
      preview: (_, args) => `${target}\n${JSON.stringify(args).slice(0, 4096)}`,
      async execute(args, ctx) {
        if (ctx.externalTarget !== target) return { ok: false, content: '未获授权', errorCode: 'VSH_E_POLICY_DENIED' };
        if (ctx.signal.aborted) return { ok: false, content: '已取消', errorCode: 'VSH_E_ENGINE_CANCELLED' };
        const blocks = await invoke(structuredClone(args), ctx);
        if (!Array.isArray(blocks) || blocks.some(b => b.type !== 'text' || typeof b.text !== 'string')) {
          throw new Error('adapter requires text output');
        }
        return { ok: true, content: blocks.map(b => b.text).join('\n').slice(0, 65536) };
      },
    });
  };
}

/** Service 将 this.ctx 绑定到调用方，嵌套插件卸载时也能单独撤销自己的工具。 */
class DshTools extends Service {
  private readonly add: ReturnType<typeof bridge>;
  constructor(ctx: Context, add: ReturnType<typeof bridge>) {
    super(ctx, 'tools');
    this.add = add;
  }

  register(tool: DshTool, options?: { when?: unknown }) {
    if (options?.when !== undefined || typeof tool.output?.render !== 'function' || typeof tool.execute !== 'function') {
      throw new Error('unsupported DSH tool');
    }
    return this.ctx.effect(() => this.add(tool, async (args, { signal, runId, callId }) => {
      const value = await tool.execute(args, { signal, runId, callId });
      return tool.output.render(args, value);
    }));
  }
}

export function adaptDshPlugin<S extends Record<string, unknown> = Record<never, never>>(module: {
  inject?: readonly string[] | Readonly<Record<string, unknown>>;
  Config?: NonNullable<Plugin.Base<PluginAPI['config']>['Config']>;
  apply(ctx: DshContext<S>, config: PluginAPI['config']): void | Cleanup | Promise<void | Cleanup>;
}, names: readonly string[], services?: Readonly<S>): HostPlugin {
  // 固定宿主批准的映射，只提供本次声明的服务，绝不回退到宿主 ctx。
  const approved = new Map(Object.entries(services ?? {}));
  return async api => {
    const add = bridge(api, 'dsh', names);
    const deps = Array.isArray(module.inject) ? module.inject : Object.keys(module.inject ?? {});
    const inject = new Set<string>(['tools', ...deps]);
    // 独立容器阻止 ctx.get 读取宿主服务，也隔离同名插件的两代 tools。
    const root = new Context();
    api.ctx.effect(() => () => root.fiber.dispose());
    new DshTools(root, add);
    for (const key of inject) {
      if (key === 'tools') continue;
      const service = approved.get(key);
      if (typeof key !== 'string' || !key || key in root || root.get(key) !== undefined ||
          service == null || Context.is(service)) throw new Error('unsupported service');
      root.provide(key, service);
    }
    await mountPlugin(root, { inject: [...inject], ...(module.Config && { Config: module.Config }) },
      api.config, async (ctx, config) => {
        const cleanup = await module.apply(ctx as DshContext<S>, config);
        if (typeof cleanup !== 'function') return;
        if (ctx.fiber.uid === null) await cleanup();
        else ctx.effect(() => cleanup);
      });
  };
}

export function adaptPiPlugin(module: Extension | { default: Extension } | PiTool[], names: readonly string[]): HostPlugin {
  return async api => {
    const add = bridge(api, 'pi', names);
    const registerTool = (tool: PiTool) => {
      if (typeof tool.execute !== 'function') throw new Error('invalid Pi tool');
      add(tool, async (args, { callId, signal }) => {
        const result = await tool.execute(callId, args, signal);
        if (result.isError) throw new Error('Pi tool failed');
        return result.content;
      });
    };
    if (Array.isArray(module)) module.forEach(registerTool);
    else await (typeof module === 'function' ? module : module.default)({ registerTool });
  };
}
