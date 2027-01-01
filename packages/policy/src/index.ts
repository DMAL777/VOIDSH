/**
 * @voidsh/policy —— 授权判定与能力代理的判定侧。
 * 规划 §2：授权绑定任务、操作、规范化目标、参数摘要和有效期；参数改变必须重批。
 * 注意：这里只是应用层判定，不构成操作系统隔离（隔离由 packages/policy + apps/runner 之外的系统机制负责，M0 未实现）。
 */
import { createHash } from "node:crypto";
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  Capability,
  CallId,
  RequestId,
  RunId,
} from "@voidsh/contracts";

import { ApprovalService } from "./approval.ts";
import type { Action } from "./approval.ts";
export { ApprovalService };
export type { PolicyHook, PolicyDecision, ApprovalRule, ApprovalMode, Action } from "./approval.ts";

export interface Grant {
  request: AuthorizationRequest;
  decidedAt: string;
  decision: AuthorizationDecision;
  /** 一次性语义：批准只兑现一次执行，第二次判定按 consumed 拒（防重放）。 */
  consumed: boolean;
}

/** 拒绝的补充类别：只在 policy 内部使用，不进契约的 AuthorizationDecision 枚举。 */
export type PolicyDenyNote = "pending" | "consumed";

export type PolicyOutcome =
  | { kind: "allow"; grant: Grant }
  | { kind: "deny"; decision: AuthorizationDecision; requestId?: RequestId; note?: PolicyDenyNote };

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

export function argsDigest(args: Record<string, unknown>): string {
  return createHash("sha256").update(stable(args)).digest("hex").slice(0, 16);
}

/** 规范化目标：统一分隔符、去除尾部分隔符、折叠大小写（Windows 语义）、拒绝穿越。 */
export function normalizeTarget(raw: string): string {
  if (raw.includes("\0")) throw new Error("target contains NUL");
  let p = raw.replace(/[\\/]+/g, "/");
  const segments: string[] = [];
  const drive = /^([A-Za-z]:)/.exec(p);
  const prefix = drive ? drive[1]!.toUpperCase() : "";
  if (prefix) p = p.slice(prefix.length);
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") throw new Error("target escapes the given root");
    segments.push(seg.toLowerCase());
  }
  return prefix + "/" + segments.join("/");
}

export interface BrokerOptions {
  /** 授权有效期毫秒。规划要求有效期，过期必须重批。 */
  ttlMs?: number;
  now?: () => number;
}

/** 调用槽：一个任务里的一次工具调用。id 不再由 callId 直接拼出，见 createRequest。 */
function slotKey(runId: RunId, callId: CallId): string {
  return `${runId}\u0000${callId}`;
}

/** 请求 id 里保留可读的任务与调用标识，但唯一性由序号保证；只留 URL 安全字符。 */
function idPart(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe.length > 24 ? safe.slice(0, 24) : safe;
}

export class AuthorizationBroker {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<RequestId, AuthorizationRequest>();
  private readonly grants = new Map<RequestId, Grant>();
  /** (runId, callId) → 该次调用的请求 id。跨 run 的同名 callId 因此互不影响。 */
  private readonly slots = new Map<string, RequestId>();
  private requestSeq = 0;

  hasSlot(runId: RunId, callId: CallId): boolean {
    return this.slots.has(slotKey(runId, callId));
  }

  constructor(options: BrokerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 120_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Pi 只提出工具请求；宿主在此登记待授权请求，等待用户决定。
   * 两条硬约束：
   * - id 必须独立唯一。旧实现用 `auth_${callId}`，两个 run 的同名 callId 会落到同一个键，
   *   后一次申请覆盖前一次，用户批 A 实际批到了 B（主审已复现）。
   * - 同一 (runId, callId) 重复申请复用第一次的快照，不换发新请求，
   *   否则靠重复申请就能刷掉已有决定或骗取第二次放行。
   */
  createRequest(input: {
    runId: RunId;
    callId: CallId;
    capability: Capability;
    operation: string;
    normalizedTarget: string;
    args: Record<string, unknown>;
  }): AuthorizationRequest {
    const key = slotKey(input.runId, input.callId);
    const existing = this.slots.get(key);
    if (existing !== undefined) {
      return this.pending.get(existing) ?? this.grants.get(existing)!.request;
    }
    const issuedAtMs = this.now();
    const request: AuthorizationRequest = {
      id: `auth_${++this.requestSeq}-${idPart(input.runId)}-${idPart(input.callId)}`,
      runId: input.runId,
      callId: input.callId,
      capability: input.capability,
      operation: input.operation,
      normalizedTarget: input.normalizedTarget,
      argsDigest: argsDigest(input.args),
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(issuedAtMs + this.ttlMs).toISOString(),
    };
    this.pending.set(request.id, request);
    this.slots.set(key, request.id);
    return request;
  }

  peekPending(id: RequestId): AuthorizationRequest | undefined {
    return this.pending.get(id);
  }

  /** 按任务列出仍在等待决定的请求（HTTP 侧必须按 run 过滤，否则 WebUI 会串台）。 */
  pendingForRun(runId: RunId): AuthorizationRequest[] {
    return [...this.pending.values()].filter((request) => request.runId === runId);
  }

  /**
   * 记录用户的决定。返回 undefined 表示这条决定无效：请求不存在、已被决定、或已经过期。
   * 过期后到达的决定只留一条 expired 判定依据，绝不记成批准。
   */
  decide(id: RequestId, approve: boolean): Grant | undefined {
    const request = this.pending.get(id);
    if (!request) return undefined;
    this.pending.delete(id);
    const decidedAtMs = this.now();
    if (new Date(request.expiresAt).getTime() <= decidedAtMs) {
      this.grants.set(id, { request, decidedAt: new Date(decidedAtMs).toISOString(), decision: "expired", consumed: true });
      return undefined;
    }
    const grant: Grant = {
      request,
      decidedAt: new Date(decidedAtMs).toISOString(),
      decision: approve ? "approved" : "denied",
      consumed: false,
    };
    this.grants.set(id, grant);
    return grant;
  }

  /**
   * 工具执行前的最终判定。找不到已批准授权则保持待授权；目标或参数摘要变化一律视为未授权，
   * 必须重新申请（规划：参数改变必须重批）。一次批准只兑现一次执行。
   */
  check(input: {
    runId: RunId;
    callId: CallId;
    capability: Capability;
    operation: string;
    normalizedTarget: string;
    args: Record<string, unknown>;
  }): PolicyOutcome {
    const id = this.slots.get(slotKey(input.runId, input.callId));
    if (id === undefined) {
      // 这个任务里的这次调用从没申请过授权：没有任何批准可以套用，直接拒。
      // 不标 expired —— 这里没有等待中的请求，也没有可引用的请求 id。
      return { kind: "deny", decision: "denied" };
    }
    const decidedAtMs = this.now();
    const grant = this.grants.get(id);
    if (!grant) {
      const request = this.pending.get(id)!;
      if (new Date(request.expiresAt).getTime() <= decidedAtMs) {
        this.pending.delete(id);
        this.grants.set(id, { request, decidedAt: new Date(decidedAtMs).toISOString(), decision: "expired", consumed: true });
        return { kind: "deny", decision: "expired", requestId: id };
      }
      return { kind: "deny", decision: "expired", requestId: id, note: "pending" };
    }
    // 已经作废的授权（用户拒绝、上次参数失配、已过期、被撤销）直接拒。
    // 少了这一步，一次篡改尝试之后原授权仍会被放行 —— 「参数改变必须重批」就成了空话。
    if (grant.decision !== "approved") {
      return { kind: "deny", decision: grant.decision, requestId: id };
    }
    const digest = argsDigest(input.args);
    if (
      grant.request.runId !== input.runId ||
      grant.request.capability !== input.capability ||
      grant.request.operation !== input.operation ||
      grant.request.normalizedTarget !== input.normalizedTarget ||
      grant.request.argsDigest !== digest
    ) {
      this.grants.set(id, { ...grant, decision: "mismatch", consumed: true });
      return { kind: "deny", decision: "mismatch", requestId: id };
    }
    if (new Date(grant.request.expiresAt).getTime() <= decidedAtMs) {
      this.grants.set(id, { ...grant, decision: "expired", consumed: true });
      return { kind: "deny", decision: "expired", requestId: id };
    }
    if (grant.consumed) {
      // 重放：同一次调用的第二次执行。与「用户拒绝」分开记，便于审计看出成因。
      return { kind: "deny", decision: "denied", requestId: id, note: "consumed" };
    }
    const used: Grant = { ...grant, consumed: true };
    this.grants.set(id, used);
    return { kind: "allow", grant: used };
  }

  /**
   * 任务彻底收尾：把这次 run 的运行记录整条删掉（槽、待决请求、已决批准）。
   * 与 revokeAll 的分工：revokeAll 只【作废】批准并保留记录，让迟到到达的判定仍能引用到真实 id；
   * releaseRun 是最后一步，删掉之后不存在任何可被复用的条目，check 走「无槽 → denied」的兜底。
   */
  releaseRun(runId: RunId): number {
    let n = 0;
    for (const [key, id] of [...this.slots]) {
      const request = this.pending.get(id) ?? this.grants.get(id)?.request;
      if (!request || request.runId !== runId) continue;
      this.slots.delete(key);
      this.pending.delete(id);
      this.grants.delete(id);
      n += 1;
    }
    // 槽之外可能还有孤儿记录（例如槽被复用），一并扫掉，确保按 run 释放是完整的。
    for (const [id, grant] of [...this.grants]) {
      if (grant.request.runId === runId && this.grants.delete(id)) n += 1;
    }
    for (const [id, request] of [...this.pending]) {
      if (request.runId === runId && this.pending.delete(id)) n += 1;
    }
    return n;
  }

  revokeAll(runId: RunId): number {
    let n = 0;
    for (const [key, id] of [...this.slots]) {
      const request = this.pending.get(id) ?? this.grants.get(id)?.request;
      if (!request || request.runId !== runId) continue;
      if (this.pending.has(id)) {
        // 还没决定的：整条撤掉，之后的判定不该再引用它。
        this.pending.delete(id);
        this.slots.delete(key);
        continue;
      }
      const grant = this.grants.get(id);
      if (grant) {
        this.grants.set(id, { ...grant, decision: "denied", consumed: true });
        n += 1;
      }
    }
    return n;
  }
}

export { FileGuardError, FilePolicy, pathSkipKind } from "./paths.ts";

type ToolArgs = Record<string, unknown>;
interface PreviewPort {
  preview(name: string, request: AuthorizationRequest, args: ToolArgs): string | undefined;
}

/** 宿主显式装配；多个工作目录的调度器可共享一个策略实例。 */
export function createBuiltinPolicy(
  runs: ConstructorParameters<typeof ApprovalService>[0],
  auth = new AuthorizationBroker(),
  ttlMs = 120_000,
  approval = new ApprovalService(runs, auth, ttlMs),
) {
  return {
    auth,
    approval,
    interceptor: {
      normalizeTarget,
      needsPreparation: (action: Action) => approval.evaluate(action) !== "deny",
      request: (action: Action, args: ToolArgs) => approval.request(action, args),
      check(action: Action, args: ToolArgs) {
        const result = approval.authorize(action, args);
        if (result.kind === "allow") return { kind: "allow" } as const;
        if (result.decision === "mismatch") return { kind: "deny", code: "VSH_E_POLICY_ARG_MISMATCH", reason: "参数与批准时不一致" } as const;
        if (result.decision === "expired") return { kind: "deny", code: "VSH_E_POLICY_EXPIRED", reason: "授权已过期" } as const;
        return { kind: "deny", code: "VSH_E_POLICY_DENIED", reason: "未获授权" } as const;
      },
      releaseRun: (runId: RunId) => approval.releaseRun(runId),
    },
    waitForAuthorization(request: AuthorizationRequest, runId: RunId, signal: AbortSignal, args: ToolArgs, dispatcher: PreviewPort) {
      return approval.waitForAuthorization(request, runId, signal,
        () => dispatcher.preview(request.operation, request, args) ?? request.normalizedTarget);
    },
  };
}
