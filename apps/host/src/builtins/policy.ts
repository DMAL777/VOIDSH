import type { RunRegistry, ToolDispatcher, ToolInterceptor } from "@voidsh/core";
import type { AuthorizationRequest, AuthorizationDecision, RunId, SessionId, VshEvent } from "@voidsh/contracts";
import { createBuiltinPolicy, type ApprovalMode, type ApprovalRule } from "@voidsh/policy";
import type { Context } from "@deepseek-ai/cordis";
import { mountBuiltin, type Storage } from "../registry.ts";

type Gate = ToolInterceptor<AuthorizationRequest>;
type Preview = Pick<ToolDispatcher<AuthorizationRequest>, "preview">;

/** 同步策略只需提供拦截器。返回申请时必须提供等待器，否则该调用拒绝。
 * 状态钩子同步执行；撤权在封终态之前，releaseRun 在调度器最终清理时执行。 */
export interface PolicyPort {
  interceptor: Gate;
  waitForAuthorization?(request: AuthorizationRequest, run: RunId, signal: AbortSignal,
    args: Record<string, unknown>, dispatcher: Preview): Promise<AuthorizationDecision>;
  settle?(run: RunId, id: string, decision: AuthorizationDecision): void;
  settlePendingFor?(run: RunId, decision: AuthorizationDecision): void;
  revokeAll?(run: RunId): void;
  dispose?(): void | Promise<void>;
  decide?(id: string, decision: "approved" | "denied"): boolean;
  pendingAuthorizations?(run: RunId): AuthorizationRequest[];
  authorizationPreview?(id: string): string | null;
  setPolicy?(session: SessionId, mode: ApprovalMode): void;
  register?(rule: ApprovalRule): () => void;
  readonly waitingCount?: number;
}

type LegacyPolicy = ReturnType<typeof createBuiltinPolicy>;
export type PolicyFactory = (runs: RunRegistry) => PolicyPort | LegacyPolicy;

function adapt(plugin: PolicyPort | LegacyPolicy): PolicyPort {
  if (!plugin?.interceptor || !(["normalizeTarget", "needsPreparation", "request", "check", "releaseRun"] as const)
    .every(key => typeof plugin.interceptor[key] === "function")) throw new Error("策略拦截器未正确初始化");
  if (!("approval" in plugin || "auth" in plugin)) return plugin;
  if (!("approval" in plugin && "auth" in plugin) || !plugin.approval || !plugin.auth || typeof plugin.waitForAuthorization !== "function") {
    throw new Error("内置审批插件未正确初始化");
  }
  const { approval, auth } = plugin;
  return {
    interceptor: plugin.interceptor,
    waitForAuthorization(request, run, signal, args, dispatcher) {
      // 内置等待器的 abort 会同步登记拒绝。超时应先登记过期，由内置服务去重。
      const expire = () => {
        if (signal.reason === "expired") approval.settle(run, request.id, "expired");
      };
      signal.addEventListener("abort", expire, { once: true });
      return plugin.waitForAuthorization(request, run, signal, args, dispatcher)
        .finally(() => signal.removeEventListener("abort", expire));
    },
    settle: approval.settle.bind(approval),
    settlePendingFor: approval.settlePendingFor.bind(approval),
    revokeAll: auth.revokeAll.bind(auth),
    dispose: () => approval.settleAll("denied"),
    decide: approval.decide.bind(approval),
    pendingAuthorizations: approval.pendingAuthorizations.bind(approval),
    authorizationPreview: approval.authorizationPreview.bind(approval),
    setPolicy: approval.setPolicy.bind(approval),
    register: approval.register.bind(approval),
    get waitingCount() { return approval.waitingCount; },
  };
}

function observe(storage: Storage, session: SessionId, event: VshEvent, failed: () => void) {
  if (event.type === "authorization_required") void storage.saveApproval(session, event.request).catch(failed);
  if (event.type === "authorization_decided") void storage.resolveApproval(event.requestId, event.decision).catch(failed);
}

const denied = { kind: "deny", code: "VSH_E_POLICY_DENIED", reason: "未获授权" } as const;

/** 仅显式 false 选择裸调度。等待器即便忽略 signal，也不能拖住运行或让迟到批准生效。 */
export function attachPolicy(runs: RunRegistry, factory: PolicyFactory | false = createBuiltinPolicy, ctx?: Context) {
  if (factory === false) return undefined;
  const port = adapt(factory(runs));
  const gate = port.interceptor;
  const waiting = new Map<RunId, Set<AbortController>>();
  // 即使替换件的 check 总是允许，等待中、故障或被拒绝的调用也不能绕过准备阶段执行。
  const blocked = new Map<RunId, Map<string, string | null>>();
  const revoked = new Set<RunId>();
  let active = true;
  const available = (run: RunId) => active && !revoked.has(run) && !runs.get(run)?.terminal;
  // 清理失败不能阻止后续取消和释放。策略状态已不可信，后续调用一律拒绝。
  function cleanup(fn: () => void) {
    try { sync(fn()); } catch { active = false; }
  }
  // JS 插件若误将同步钩子实现成异步函数，既不能提前执行，也不能留下未处理拒绝。
  function sync<T>(value: T): T {
    if (value && typeof (value as { then?: unknown }).then === "function") {
      void Promise.resolve(value).catch(() => {});
      throw new Error("策略同步钩子返回了 Promise");
    }
    return value;
  }
  function interrupt(run: RunId) {
    const pending = waiting.get(run);
    waiting.delete(run);
    for (const controller of pending ?? []) controller.abort();
  }
  function cancel(run: RunId) {
    if (revoked.has(run)) return;
    revoked.add(run);
    cleanup(() => port.settlePendingFor?.(run, "denied"));
    interrupt(run);
    cleanup(() => port.revokeAll?.(run));
  }
  let closing: Promise<void> | undefined;
  const unmount = mountBuiltin(ctx, "policy", () => () => {
    active = false;
    for (const run of waiting.keys()) cancel(run);
    cleanup(() => { closing = Promise.resolve(port.dispose?.()).catch(() => ctx?.logger.warn("policy cleanup failed")); });
  });
  const interceptor: Gate = {
    normalizeTarget: raw => sync(gate.normalizeTarget(raw)),
    needsPreparation(action) {
      if (!available(action.runId)) return false;
      const prepare = sync(gate.needsPreparation(action));
      if (typeof prepare !== "boolean") throw new Error("策略准备结果无效");
      return prepare;
    },
    request(action, args) {
      if (!available(action.runId)) return null;
      const { runId, callId } = action;
      const calls = blocked.get(runId) ?? new Map<string, string | null>();
      blocked.set(runId, calls);
      const previous = calls.get(callId);
      calls.set(callId, null);
      const req = sync(gate.request(action, args));
      if (req === null && previous === undefined) calls.delete(callId);
      else if (!req?.id || req.runId !== runId || req.callId !== callId || (previous !== undefined && previous !== req.id)) {
        throw new Error("策略请求无效");
      } else calls.set(callId, req.id);
      return req;
    },
    check: (action, args) => available(action.runId) && !blocked.get(action.runId)?.has(action.callId)
      ? sync(gate.check(action, args)) : denied,
    releaseRun(run) {
      cancel(run);
      blocked.delete(run);
      cleanup(() => gate.releaseRun(run));
      revoked.delete(run);
    },
  };
  async function waitForAuthorization(request: AuthorizationRequest, run: RunId, signal: AbortSignal,
    args: Record<string, unknown>, dispatcher: Preview): Promise<AuthorizationDecision> {
    if (!available(run) || signal.aborted || !port.waitForAuthorization) return "denied";
    const deadline = Math.min(Date.parse(request.expiresAt), Date.now() + 120_000);
    const ms = deadline - Date.now();
    if (!(ms > 0)) return "expired";
    const controller = new AbortController();
    const pending = waiting.get(run) ?? new Set();
    waiting.set(run, pending);
    pending.add(controller);
    const combined = AbortSignal.any([signal, controller.signal]);
    let finish!: (value: AuthorizationDecision) => void;
    const stopped = new Promise<AuthorizationDecision>(resolve => { finish = resolve; });
    const abort = () => finish("denied");
    combined.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; finish("expired"); }, ms);
    try {
      const result = await Promise.race([stopped, port.waitForAuthorization(request, run, combined, args, dispatcher)]);
      if (!available(run) || combined.aborted) return "denied";
      if (Date.now() >= deadline || result === "expired") return "expired";
      if (result === "approved" || result === "mismatch") return result;
      return "denied";
    } catch { return "denied"; }
    finally {
      clearTimeout(timer);
      combined.removeEventListener("abort", abort);
      pending.delete(controller);
      if (!pending.size && waiting.get(run) === pending) waiting.delete(run);
      if (!combined.aborted && (timedOut || Date.now() >= deadline)) {
        controller.abort("expired");
      }
    }
  }
  return {
    interceptor, waitForAuthorization, observe, cancel,
    // 引擎返回后即不可再兑现授权，最终释放时只清掉策略持有的记录。
    settlePendingFor(run: RunId) { if (available(run)) cancel(run); },
    async dispose() { await unmount(); await closing; },
    settle(run: RunId, id: string, decision: AuthorizationDecision) {
      if (!available(run)) return;
      const calls = blocked.get(run);
      if (!calls) return;
      const matches = [...calls].filter(([, requestId]) => requestId === id);
      if (matches.length !== 1) throw new Error("策略请求未唯一绑定");
      const [call] = matches[0]!;
      calls.set(call, null);
      sync(port.settle?.(run, id, decision));
      if (decision === "approved") calls.delete(call);
    },
    get waitingCount() { return port.waitingCount ?? [...waiting.values()].reduce((n, set) => n + set.size, 0); },
    decide: (id: string, decision: "approved" | "denied") => active && port.decide?.(id, decision) === true,
    pendingAuthorizations: (run: RunId) => available(run) ? port.pendingAuthorizations?.(run) ?? [] : [],
    authorizationPreview: (id: string) => active ? port.authorizationPreview?.(id) ?? null : null,
    setPolicy: (session: SessionId, mode: ApprovalMode) => port.setPolicy?.(session, mode),
    register: (rule: ApprovalRule) => port.register?.(rule),
  };
}

/** 等待与决定事件由策略拥有，Pi 只接收是否中止当前工具的结果。 */
export async function resolveCall(
  request: AuthorizationRequest | null,
  signal: AbortSignal,
  status: (state: "running" | "awaiting_authorization") => void,
  wait: (request: AuthorizationRequest) => Promise<AuthorizationDecision>,
  settle: (id: string, decision: AuthorizationDecision) => void,
): Promise<{ block: true; reason: string } | undefined> {
  if (signal.aborted) return { block: true, reason: "运行已取消" };
  if (!request) return;
  status("awaiting_authorization");
  let decision: AuthorizationDecision;
  try { decision = await wait(request); }
  catch { decision = "denied"; }
  finally { status("running"); }
  if (signal.aborted) decision = "denied";
  settle(request.id, decision);
  if (decision !== "approved") return { block: true, reason: decision === "denied"
    ? "本次审批被拒绝，操作未执行。本轮停止该操作；用户后续明确要求重试时，须重新申请审批。"
    : `本次审批未通过（${decision}），操作未执行。` };
}
