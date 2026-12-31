import type { RunRegistry } from "@voidsh/core";
import type { AuthorizationRequest, AuthorizationDecision, SessionId, VshEvent } from "@voidsh/contracts";
import { createBuiltinPolicy } from "@voidsh/policy";
import type { Context } from "@deepseek-ai/cordis";
import { mountBuiltin } from "../registry.ts";
import type { Storage } from "../registry.ts";

export type PolicyFactory = (runs: RunRegistry) => ReturnType<typeof createBuiltinPolicy>;

function observe(storage: Storage, session: SessionId, event: VshEvent, failed: () => void) {
  if (event.type === "authorization_required") void storage.saveApproval(session, event.request).catch(failed);
  if (event.type === "authorization_decided") void storage.resolveApproval(event.requestId, event.decision).catch(failed);
}

/** 仅显式 false 选择裸调度。缺损的策略绝不能退化为裸调度。 */
export function attachPolicy(runs: RunRegistry, factory: PolicyFactory | false = createBuiltinPolicy, ctx?: Context) {
  if (factory === false) return undefined;
  const plugin = factory(runs);
  if (!plugin?.interceptor || !plugin.approval || !plugin.auth || typeof plugin.waitForAuthorization !== "function") {
    throw new Error("内置审批插件未正确初始化");
  }
  let active = true;
  const dispose = mountBuiltin(ctx, "policy", () => () => {
    active = false;
    plugin.approval.settleAll("denied");
  });
  const interceptor: typeof plugin.interceptor = {
    ...plugin.interceptor,
    request: (...args) => active ? plugin.interceptor.request(...args) : null,
    check: (...args) => active ? plugin.interceptor.check(...args) :
      { kind: "deny", code: "VSH_E_POLICY_DENIED", reason: "未获授权" },
  };
  const waitForAuthorization: typeof plugin.waitForAuthorization = (...args) =>
    active ? plugin.waitForAuthorization(...args) : Promise.resolve("denied");
  return { ...plugin, interceptor, waitForAuthorization, observe, dispose };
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
  const decision = await wait(request);
  status("running");
  settle(request.id, decision);
  if (decision !== "approved") return { block: true, reason: decision === "denied"
    ? "本次审批被拒绝，操作未执行。本轮停止该操作；用户后续明确要求重试时，须重新申请审批。"
    : `本次审批未通过（${decision}），操作未执行。` };
}
