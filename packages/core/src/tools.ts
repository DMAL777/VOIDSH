/**
 * 工具调度：Pi 只提出工具请求，由宿主独占授权与执行（规划 §2 执行与持久化约束）。
 * 具体工具实现通过注入的 executor 委托，core 本身不触碰文件系统或网络。
 */
import type { AuthorizationRequest, AuthorizationDecision, CallId, Capability, RequestId, RunId, ToolDescriptor, VshErrorCode } from "@voidsh/contracts";
import { ApprovalService, AuthorizationBroker, normalizeTarget } from "@voidsh/policy";
import type { RunRegistry } from "./run-registry.ts";

export interface ToolExecutionContext {
  runId: RunId;
  callId: CallId;
  signal: AbortSignal;
  target?: string;
  approvedTarget?: string;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<{ ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode }>;

/** 从参数里取规范化目标；工具实现必须复用同一口径，否则授权摘要会漂移。 */
export type TargetResolver = (args: Record<string, unknown>) => string;

export interface RegisteredTool extends ToolDescriptor {
  validate?: (args: Record<string, unknown>) => string | undefined;
  execute: ToolExecutor;
  /** 需要用户批准的工具登记解析器，用于生成待授权请求。 */
  resolveTarget?: TargetResolver;
  prepareTarget?: (target: string) => Promise<string>;
  isExternal?: (target: string) => boolean;
  beforeApproval?: (ctx: ToolExecutionContext, args: Record<string, unknown>) => Promise<void>;
  preview?: (request: AuthorizationRequest, args: Record<string, unknown>) => string;
}

export interface DispatchResult {
  callId: CallId;
  ok: boolean;
  content: string;
  errorCode?: VshErrorCode;
  denied?: Capability | VshErrorCode;
}

export class ToolDispatcher {
  readonly approval: ApprovalService;
  // 保留本次调用的实际目标；参数摘要仍绑定模型提交的原始参数。
  private readonly targets = new Map<RunId, Map<CallId, { original: string; target: string }>>();
  private readonly cleanups = new Set<(runId: RunId) => void>();
  private readonly tools = new Map<string, RegisteredTool>();

  private readonly runs: RunRegistry;
  constructor(runs: RunRegistry, auth: AuthorizationBroker, ttlMs = 120_000, approval?: ApprovalService) {
    this.runs = runs;
    this.approval = approval ?? new ApprovalService(runs, auth, ttlMs);
  }

  onRelease(cleanup: (runId: RunId) => void): void {
    this.cleanups.add(cleanup);
  }

  private action(runId: RunId, callId: CallId, tool: RegisteredTool, args: Record<string, unknown>) {
    const original = tool.resolveTarget?.(args) ?? "";
    const bound = this.targets.get(runId)?.get(callId);
    if (tool.prepareTarget && bound?.original !== original) return null;
    const target = tool.prepareTarget ? bound!.target : original;
    const external = tool.isExternal?.(target) ?? false;
    return { runId, callId, operation: tool.name, capability: tool.capability, external,
      normalizedTarget: tool.prepareTarget || external ? target : normalizeTarget(target) };
  }

  async prepareCall(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const tool = this.tools.get(name);
    if (!tool || signal.aborted || tool.validate?.(args)) return null;
    if (tool.prepareTarget) {
      const original = tool.resolveTarget!(args);
      let target: string;
      try { target = await tool.prepareTarget(original); }
      catch { return null; } // 未绑定时 execute 拒绝，不能退回原路径。
      if (signal.aborted) return null;
      let calls = this.targets.get(runId);
      if (!calls) this.targets.set(runId, calls = new Map());
      if (!calls.has(callId)) calls.set(callId, { original, target });
    }
    const action = this.action(runId, callId, tool, args);
    if (!action) return null;
    if (tool.beforeApproval && this.approval.evaluate(action) === "ask") {
      await tool.beforeApproval({ runId, callId, signal, target: action.normalizedTarget }, args);
    }
    if (signal.aborted) return null;
    return this.prepareAuthorization(runId, callId, name, args);
  }

  waitForAuthorization(request: AuthorizationRequest, runId: RunId, signal: AbortSignal, args: Record<string, unknown>) {
    return this.approval.waitForAuthorization(request, runId, signal,
      () => this.tools.get(request.operation)?.preview?.(request, args) ?? request.normalizedTarget);
  }

  releaseRun(runId: RunId): void {
    this.targets.delete(runId);
    this.approval.releaseRun(runId);
    for (const cleanup of this.cleanups) cleanup(runId);
  }

  register(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
  }

  descriptors(): ToolDescriptor[] {
    return [...this.tools.values()].map(({ name, description, parameters, capability }) => ({
      name,
      description,
      parameters,
      capability,
    }));
  }

  /** 审批前查模型原始参数，防止 schema 强转掩盖非法输入。 */
  validateRawArgs(tool: string, rawArgs: Record<string, unknown>): string | undefined {
    return this.tools.get(tool)?.validate?.(rawArgs);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  prepareAuthorization(runId: RunId, callId: CallId, name: string, args: Record<string, unknown>) {
    const tool = this.tools.get(name);
    if (!tool) return null;
    // 调用意图与授权申请只在宿主这一处发布，引擎不得重复（规划 §2：授权与执行由宿主独占）。
    this.runs.publish(runId, { type: "tool_requested", runId, callId, tool: name, argsSummary: summarize(args) });
    if (tool.validate?.(args)) return null;
    const action = this.action(runId, callId, tool, args);
    return action && this.approval.request(action, args);
  }

  async execute(
    runId: RunId,
    callId: CallId,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<DispatchResult> {
    // 执行前先深拷贝普通参数：最终校验与真正执行共用同一快照。调用已经排下去、
    // 异步 executor 稍后才读参数时，上游再改原对象也不能改变实际落盘的内容。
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
      const reason = "无法确认真实路径或目标已变化，请核对路径和访问权限后重新申请";
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: reason });
      return { callId, ok: false, content: reason, errorCode: "VSH_E_FS_OUT_OF_ROOTS" };
    }
    const outcome = this.approval.authorize(action, snapshot);
    if (outcome.kind === "deny") {
      const code: VshErrorCode =
        outcome.decision === "mismatch"
          ? "VSH_E_POLICY_ARG_MISMATCH"
          : outcome.decision === "expired"
            ? "VSH_E_POLICY_EXPIRED"
            : "VSH_E_POLICY_DENIED";
      // 重放、过期、失配一律以【工具失败】呈现：它们不是用户的新决定，不发 authorization_decided
      // （决定事件只有 settle() 一个发布点）。从未申请过的调用更没有可引用的请求，造 id 会让审计指向不存在的条目。
      const reason = denySummary(outcome.decision);
      this.runs.publish(runId, { type: "tool_finished", runId, callId, ok: false, summary: reason });
      this.runs.publish(runId, { type: "notice", runId, level: "warn", code });
      return { callId, ok: false, content: reason, errorCode: code, denied: code };
    }

    if (signal.aborted) {
      return { callId, ok: false, content: "已取消", errorCode: "VSH_E_ENGINE_CANCELLED" };
    }

    try {
      const result = await tool.execute(snapshot, { runId, callId, signal, target: action.normalizedTarget, ...(action.external ? { approvedTarget: action.normalizedTarget } : {}) });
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

/** 拒绝原因的对外措辞：区分失配、过期与未授权/重放，便于把失败种类回传给模型。 */
function denySummary(decision: AuthorizationDecision | undefined): string {
  if (decision === "mismatch") return "参数与批准时不一致";
  if (decision === "expired") return "授权已过期";
  return "未获授权";
}

/** 事件只记录正文类参数长度。 */
const BODY_PARAM = /^(content|text|body|data|html|markdown|prompt|oldtext|newtext|query)$/i;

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
