import type { HostPlugin, PluginAPI } from "../plugins.ts";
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
type DshContext = {
  tools: { register(tool: DshTool, options?: { when?: unknown }): () => void };
  effect: PluginAPI['ctx']['effect'];
};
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

export function adaptDshPlugin(module: {
  inject?: readonly string[];
  apply(ctx: DshContext, config: PluginAPI['config']): void | Promise<void>;
}, names: readonly string[]): HostPlugin {
  return async api => {
    const add = bridge(api, 'dsh', names);
    if (module.inject?.some(key => key !== 'tools')) throw new Error('unsupported service');
    await module.apply({ effect: api.ctx.effect.bind(api.ctx), tools: {
      register(tool, options) {
        if (options?.when !== undefined || !tool.output?.render || typeof tool.execute !== 'function') throw new Error('unsupported DSH tool');
        return add(tool, async (args, { signal, runId, callId }) => {
          const value = await tool.execute(args, { signal, runId, callId });
          return tool.output.render(args, value);
        });
      },
    } }, api.config);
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
