/** 通用工具调度：绑定目标与参数快照；可选拦截器负责外部决策与释放。 */
import type { CallId, Capability, RunId, ToolDescriptor, VshErrorCode } from "@voidsh/contracts";
import { ReversibleRegistry } from "./registrations.ts";
import type { RunRegistry } from "./run-registry.ts";

export interface ToolExecutionContext {
  runId: RunId;
  callId: CallId;
  signal: AbortSignal;
  target?: string;
  externalTarget?: string;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<{ ok: boolean; content: string; details?: unknown; summary?: string; errorCode?: VshErrorCode }>;

/** 从参数里取规范化目标；工具实现必须复用同一口径，否则调用摘要会漂移。 */
export type TargetResolver = (args: Record<string, unknown>) => string;

export interface RegisteredTool<T = unknown> extends ToolDescriptor {
  validate?: (args: Record<string, unknown>) => string | undefined;
  execute: ToolExecutor;
  /** 目标解析器和异步实际目标绑定。 */
  resolveTarget?: TargetResolver;
  prepareTarget?: (target: string) => Promise<string>;
  /** 绑定失败或目标变化时返回的公开错误，不能包含内部异常。 */
  bindingError?: { code: VshErrorCode; reason: string };
  isExternal?: (target: string) => boolean;
  /** 裸调度直接准备，安装拦截器时由其判断是否需要准备。 */
  beforeIntercept?: (ctx: ToolExecutionContext, args: Record<string, unknown>) => Promise<void>;
  preview?: (request: T, args: Record<string, unknown>) => string;
}

export interface DispatchResult {
  callId: CallId;
  ok: boolean;
  content: string;
  details?: unknown;
  errorCode?: VshErrorCode;
  denied?: Capability | VshErrorCode;
}

export interface ToolInvocation {
  runId: RunId;
  callId: CallId;
  operation: string;
  capability: Capability;
  normalizedTarget: string;
  external: boolean;
}

export interface ToolInterceptor<T> {
  normalizeTarget(raw: string): string;
  needsPreparation(action: ToolInvocation): boolean;
  request(action: ToolInvocation, args: Record<string, unknown>): T | null;
  check(action: ToolInvocation, args: Record<string, unknown>):
    | { kind: "allow" }
    | { kind: "deny"; code: VshErrorCode; reason: string };
  releaseRun(runId: RunId): void;
}

export class ToolDispatcher<T = unknown> {
  private readonly interceptor: ToolInterceptor<T> | undefined;
  // 保留本次调用的实际目标；参数摘要仍绑定模型提交的原始参数。
  private readonly targets = new Map<RunId, Map<CallId, { original: string; target: string }>>();
  private readonly cleanups = new Set<(runId: RunId) => void>();
  private readonly tools = new ReversibleRegistry<RegisteredTool<T>>();

  private readonly runs: RunRegistry;
  constructor(runs: RunRegistry, interceptor?: ToolInterceptor<T>) {
    this.runs = runs;
    this.interceptor = interceptor;
  }

  onRelease(cleanup: (runId: RunId) => void): void {
    this.cleanups.add(cleanup);
  }

  private action(runId: RunId, callId: CallId, tool: RegisteredTool<T>, args: Record<string, unknown>) {
    const original = tool.resolveTarget?.(args) ?? "";
    const bound = this.targets.get(runId)?.get(callId);
    if (tool.prepareTarget && bound?.original !== original) return null;
    const target = tool.prepareTarget ? bound!.target : original;
    const external = tool.isExternal?.(target) ?? false;
    return { runId, callId, operation: tool.name, capability: tool.capability, external,
      normalizedTarget: tool.prepareTarget || external || !this.interceptor ? target : this.interceptor.normalizeTarget(target) };
  }

  async prepareCall(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const tool = this.tools.get(name);
    if (!tool || signal.aborted || tool.validate?.(args)) return null;
    if (tool.prepareTarget) {
      const original = tool.resolveTarget!(args);
      let target: string;
      try { target = await tool.prepareTarget(original); }
      catch { return null; } // 未绑定时 execute 拒绝，不能退回原目标。
      if (signal.aborted) return null;
      let calls = this.targets.get(runId);
      if (!calls) this.targets.set(runId, calls = new Map());
      if (!calls.has(callId)) calls.set(callId, { original, target });
    }
    const action = this.action(runId, callId, tool, args);
    if (!action) return null;
    if (tool.beforeIntercept && (!this.interceptor || this.interceptor.needsPreparation(action))) {
      await tool.beforeIntercept({ runId, callId, signal, target: action.normalizedTarget }, args);
    }
    if (signal.aborted) return null;
    return this.prepareRequest(runId, callId, name, args);
  }

  preview(name: string, request: T, args: Record<string, unknown>) {
    return this.tools.get(name)?.preview?.(request, args);
  }

  releaseRun(runId: RunId): void {
    this.targets.delete(runId);
    this.interceptor?.releaseRun(runId);
    for (const cleanup of this.cleanups) cleanup(runId);
  }

  register(tool: RegisteredTool<T>): () => void {
    return this.tools.register(tool.name, tool);
  }

  /** 复制有效实现和清理钩子，调用目标缓存始终按运行独立。 */
  fork(extra: Iterable<RegisteredTool<T>>, allowed?: ReadonlySet<string>) {
    const copy = new ToolDispatcher<T>(this.runs, this.interceptor);
    for (const fn of this.cleanups) copy.onRelease(fn);
    for (const tool of [...this.tools.snapshot().values(), ...extra]) {
      if (!allowed || allowed.has(tool.name)) copy.register(tool);
    }
    return copy;
  }

  descriptors(): ToolDescriptor[] {
    return [...this.tools.snapshot().values()].map(({ name, description, parameters, capability }) => ({
      name,
      description,
      parameters,
      capability,
    }));
  }

  /** 检查模型原始参数，防止 schema 强转掩盖非法输入。 */
  validateRawArgs(tool: string, rawArgs: Record<string, unknown>): string | undefined {
    return this.tools.get(tool)?.validate?.(rawArgs);
  }

  has(name: string): boolean {
    return this.tools.get(name) !== undefined;
  }

  prepareRequest(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>) {
    const tool = this.tools.get(name);
    if (!tool) return null;
    // 调用意图与拦截请求只在宿主这一处发布，引擎不得重复（规划 §2：拦截与执行由宿主独占）。
    this.runs.publish(runId, { type: "tool_requested", runId, callId, tool: name, argsSummary: summarize(args) });
    if (tool.validate?.(args)) return null;
    const action = this.action(runId, callId, tool, args);
    return action && this.interceptor ? this.interceptor.request(action, args) : null;
  }

  async execute(
    runId: RunId,
    callId: CallId,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<DispatchResult> {
    // 执行前先深拷贝普通参数：最终校验与真正执行共用同一快照。调用已经排下去、
    // 异步 executor 稍后才读参数时，上游再改原对象也不能改变执行参数。
    const snapshot = snapshotArgs(args);
    const tool = this.tools.get(name);
    if (!tool) {
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: "未注册的工具" });
      return { callId, ok: false, content: "未注册的工具", errorCode: "VSH_E_TOOL_UNKNOWN", denied: "VSH_E_TOOL_UNKNOWN" };
    }

    const invalid = tool.validate?.(snapshot);
    if (invalid) return { callId, ok: false, content: invalid, errorCode: "VSH_E_TOOL_FAILED" };
    const action = this.action(runId, callId, tool, snapshot);
    if (!action) {
      const { code, reason } = tool.bindingError ?? { code: "VSH_E_TOOL_FAILED", reason: "工具目标未绑定或已变化" };
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: reason });
      return { callId, ok: false, content: reason, errorCode: code };
    }
    // 安装了拦截器就必须显式放行；插件异常或错误返回值不能等同于未安装。
    let outcome: ReturnType<ToolInterceptor<T>["check"]> | undefined;
    try {
      outcome = this.interceptor ? this.interceptor.check(action, snapshot) : { kind: "allow" };
    } catch { /* 统一失败，不向调用方回显插件异常。 */ }
    if (outcome?.kind !== "allow") {
      const { code, reason } = outcome?.kind === "deny" ? outcome
        : { code: "VSH_E_TOOL_FAILED" as const, reason: "工具拦截器异常" };
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: reason });
      this.runs.publish(runId, { type: "notice", runId, level: "warn", code });
      return { callId, ok: false, content: reason, errorCode: code, denied: code };
    }

    if (signal.aborted) {
      return { callId, ok: false, content: "已取消", errorCode: "VSH_E_ENGINE_CANCELLED" };
    }

    try {
      const result = await tool.execute(snapshot, { runId, callId, signal, target: action.normalizedTarget, ...(this.interceptor && action.external ? { externalTarget: action.normalizedTarget } : {}) });
      this.runs.publish(runId, {
        type: "tool_finished",
        runId,
        callId,
        ok: result.ok,
        summary: result.summary ?? (result.ok ? "完成" : "失败"),
      });
      return {
        callId,
        ok: result.ok,
        content: result.content,
        ...(result.details !== undefined ? { details: result.details } : {}),
        ...(result.errorCode ? { errorCode: result.errorCode, denied: result.errorCode } : {}),
      };
    } catch (error) {
      const aborted = signal.aborted;
      const code: VshErrorCode = aborted ? "VSH_E_ENGINE_CANCELLED" : "VSH_E_TOOL_FAILED";
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: aborted ? "已取消" : "执行失败" });
      this.runs.publish(runId, { type: "notice", runId, level: "warn", code });
      return { callId, ok: false, content: aborted ? "已取消" : "执行失败", errorCode: code, denied: code };
    }
  }
}

/**
 * 参数快照：普通对象/数组递归复制，标量原样带走。Pi 递来的参数是 JSON 形状，
 * 复制之后上游再怎么改原对象，本次校验与执行看到的都是同一份。
 */
function snapshotArgs(args: Record<string, unknown>): Record<string, unknown> {
  return clonePlain(args) as Record<string, unknown>;
}

function clonePlain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const proto = Object.getPrototypeOf(value) as object | null;
  // 非普通对象（Date、Map、class 实例）不来自 JSON 参数：按引用带过去，不做假复制。
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = clonePlain(item);
  return out;
}

/** 事件只记录正文类参数长度。 */
const BODY_PARAM = /^(command|content|text|body|data|html|markdown|prompt|oldtext|newtext|query)$/i;

/** 参数摘要：只保留必要字段，避免把正文写进事件与日志。 */
export function summarize(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      if (BODY_PARAM.test(key)) {
        parts.push(`${key}=<${Buffer.byteLength(value, "utf8")} 字节，正文不写入事件>`);
        continue;
      }
      parts.push(`${key}=${value.length > 60 ? `${value.slice(0, 60)}…(${value.length}字)` : value}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(", ") || "（无参数）";
}
