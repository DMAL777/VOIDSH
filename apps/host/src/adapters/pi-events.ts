import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import type { ToolDescriptor } from '@voidsh/contracts';

type Args = Record<string, unknown>;
type Hook = (event: Args, ctx: ReturnType<typeof context>) => unknown;
type Command = { description?: string; handler(args: string, ctx: ReturnType<typeof context>): unknown };
type Ask = (title: string, options: string[]) => Promise<boolean>;
export type PiExtension = (pi: {
  on(name: string, handler: Hook): void;
  registerCommand(name: string, command: Command): void;
  getAllTools(): ToolDescriptor[];
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  events: EventEmitter;
}) => unknown;

// 仅由宿主启动脚本预加载受信任模块，不解析网页或工作区提供的代码路径。
const installed: PiExtension[] = [];
export function preloadPiExtension(extension: PiExtension) {
  if (typeof extension !== 'function') throw new TypeError('Pi 扩展入口无效');
  installed.push(extension);
}
export function preloadedPiExtensions() { return installed.slice(); }

function context(session: string, cwd: string, notes: string[], ask?: Ask) {
  return {
    cwd, hasUI: !!ask,
    sessionManager: { getSessionId: () => session, getSessionDir: () => undefined,
      getSessionFile: () => undefined, getEntries: () => [] },
    ui: {
      notify(message: string) { notes.push(String(message).slice(0, 4096)); },
      setStatus(_key: string, _text?: string) {},
      async confirm(title: string, message: string) { return ask ? ask(`${title}\n${message}`, ['Allow Once']) : false; },
      async select(title: string, options: string[]) {
        if (!ask || !options.includes('Allow Once')) return undefined;
        return await ask(title, options) ? 'Allow Once' : undefined;
      },
      async input() { return undefined; },
    },
  };
}

/** 每次运行隔离扩展闭包，工具集只能收窄。命令调用不假装具备终端 UI。 */
export async function openPi(extensions: readonly PiExtension[], tools: ToolDescriptor[], session: string, cwd: string, discover = false) {
  const hooks = new Map<string, Hook[]>(), commands = new Map<string, Command>();
  const notes: string[] = [], events = new EventEmitter();
  const ctx = context(session, cwd, notes);
  let active = new Set(tools.map(t => t.name));
  const permits = new Map<string, { name: string; args: Args }>();
  const seen = new Set<string>();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    permits.clear();
    for (const fn of hooks.get('session_shutdown') ?? []) {
      try { await fn({ type: 'session_shutdown', reason: 'quit' }, ctx); } catch { /* 继续释放其余实例 */ }
    }
    events.removeAllListeners();
  }
  try {
    for (const ext of extensions) await ext({
      events,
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
    if (!discover) for (const type of ['session_start', 'resources_discover']) {
      for (const fn of hooks.get(type) ?? []) await fn({ type, reason: 'startup' }, ctx);
    }
  } catch (error) { await close(); throw error; }
  return {
    close,
    list: () => Array.from(commands, ([name, c]) => ({ name, description: String(c.description || 'Pi 扩展命令').slice(0, 256) })),
    async command(name: string, args: string) {
      const command = commands.get(name);
      if (!command) throw new Error('未注册的 Pi 命令');
      const value = await command.handler(args, ctx);
      if (typeof value === 'string') notes.push(value);
      return notes.join('\n').slice(0, 16384) || '命令已执行';
    },
    async prepare(prompt: string, systemPrompt: string) {
      for (const fn of hooks.get('input') ?? []) {
        const result = await fn({ type: 'input', text: prompt, source: 'interactive' }, ctx) as { action?: string } | undefined;
        if (result && result.action !== 'continue') throw new Error('Pi 扩展已截停输入');
      }
      for (const fn of hooks.get('before_agent_start') ?? []) {
        const result = await fn({ type: 'before_agent_start', prompt, systemPrompt }, ctx) as { systemPrompt?: string } | undefined;
        if (typeof result?.systemPrompt === 'string') systemPrompt = result.systemPrompt;
      }
      return systemPrompt;
    },
    visible: (name: string) => active.has(name),
    async check(id: string, name: string, args: Args, ask: Ask, signal: AbortSignal) {
      if (closed || signal.aborted || !active.has(name) || seen.has(id)) return false;
      seen.add(id);
      const snapshot = structuredClone(args);
      let denied = false;
      const ui = context(session, cwd, notes, async (title, options) => {
        if (denied || closed || signal.aborted) return false;
        if (!(await ask(title, options))) denied = true;
        return !denied;
      });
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
