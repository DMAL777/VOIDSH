import assert from "node:assert/strict";
import test from "node:test";
import { RunRegistry, ToolDispatcher } from "@voidsh/core";
import type { AuthorizationRequest } from "@voidsh/contracts";
import { AuthorizationBroker, createBuiltinPolicy } from "@voidsh/policy";
import { attachPolicy, resolveCall, type PolicyPort } from "../apps/host/src/builtins/policy.ts";

function gate(ttl = 60_000): PolicyPort["interceptor"] {
  return {
    normalizeTarget: raw => raw,
    needsPreparation: () => true,
    request: action => ({ ...action, id: action.callId, argsDigest: "test", issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttl).toISOString() }),
    check: () => ({ kind: "allow" }),
    releaseRun() {},
  };
}

function setup(port: PolicyPort) {
  const runs = new RunRegistry();
  runs.create("run", "session");
  const policy = attachPolicy(runs, () => port)!;
  const dispatcher = new ToolDispatcher<AuthorizationRequest>(runs, policy.interceptor);
  let executed = 0;
  dispatcher.register({ name: "echo", capability: "file.read", description: "测试", parameters: { type: "object" },
    async execute() { executed++; return { ok: true, content: "done" }; } });
  const controller = new AbortController();
  const states: string[] = [];
  async function prepare() {
    const signal = controller.signal;
    const request = await dispatcher.prepareCall("run", "call", "echo", {}, signal);
    return resolveCall(request, signal, status => states.push(status),
      req => policy.waitForAuthorization(req, "run", signal, {}, dispatcher),
      (id, decision) => policy.settle("run", id, decision));
  }
  const execute = () => dispatcher.execute("run", "call", "echo", {}, new AbortController().signal);
  return { policy, dispatcher, controller, prepare, execute, states, executed: () => executed };
}

test("替代策略无需内置类，批准后执行，取消先撤权再释放，卸载幂等", async () => {
  const events: string[] = [];
  const h = setup({ interceptor: { ...gate(), releaseRun: run => events.push(`release ${run}`) },
    async waitForAuthorization() { return "approved"; },
    settle: (_, id, decision) => events.push(`${id} ${decision}`),
    settlePendingFor: run => events.push(`cancel ${run}`), revokeAll: run => events.push(`revoke ${run}`),
    async dispose() { events.push("dispose"); },
  });
  assert.equal(await h.prepare(), undefined);
  assert.equal((await h.execute()).ok, true);
  h.policy.cancel("run");
  assert.equal((await h.execute()).ok, false);
  h.dispatcher.releaseRun("run");
  await h.policy.dispose();
  await h.policy.dispose();
  assert.deepEqual(events, ["call approved", "cancel run", "revoke run", "release run", "dispose"]);
});

for (const mode of ["超时", "信号取消", "运行取消", "卸载"] as const) {
  test(`忽略信号的替代等待器也会因${mode}收口，迟到批准无效`, { timeout: 2000 }, async () => {
    let start!: (signal: AbortSignal) => void;
    let approve!: (decision: "approved") => void;
    const started = new Promise<AbortSignal>(resolve => { start = resolve; });
    const late = new Promise<"approved">(resolve => { approve = resolve; });
    const h = setup({ interceptor: gate(mode === "超时" ? 40 : 60_000),
      waitForAuthorization(_, __, signal) { start(signal); return late; },
    });
    const preparing = h.prepare();
    const signal = await started;
    assert.equal((await h.execute()).ok, false);
    if (mode === "信号取消") h.controller.abort();
    if (mode === "运行取消") h.policy.cancel("run");
    if (mode === "卸载") await h.policy.dispose();
    const result = await preparing;
    assert.equal(result?.block, true);
    if (mode === "超时") assert.match(result!.reason, /expired/);
    assert.ok(signal.aborted);
    assert.equal(h.policy.waitingCount, 0);
    assert.deepEqual(h.states, ["awaiting_authorization", "running"]);
    approve("approved");
    assert.equal((await h.execute()).ok, false);
    assert.equal(h.executed(), 0);
    h.dispatcher.releaseRun("run");
    await h.policy.dispose();
  });
}

test("缺损工厂、等待失败、决定写入失败和执行检查异常都不放行", async () => {
  assert.throws(() => attachPolicy(new RunRegistry(), () => ({} as PolicyPort)));
  const fail = (): never => { throw new Error("failure"); };
  for (const port of [
    { interceptor: gate() },
    { interceptor: gate(), waitForAuthorization: async () => fail() },
    { interceptor: gate(), waitForAuthorization: async () => "approved", settle: fail },
    { interceptor: { ...gate(), request: fail } },
    { interceptor: { ...gate(), request: () => null, check: fail } },
  ] satisfies PolicyPort[]) {
    const h = setup(port);
    await h.prepare().catch(() => {});
    assert.equal((await h.execute()).ok, false);
    assert.equal(h.executed(), 0);
    assert.equal(h.policy.waitingCount, 0);
    await h.policy.dispose();
  }
});

test("统一截止时间先于旧工厂的等待计时器，只登记一次过期并拆除旧等待", { timeout: 2000 }, async () => {
  const runs = new RunRegistry();
  runs.create("run", "session");
  const policy = attachPolicy(runs, registry => createBuiltinPolicy(registry, new AuthorizationBroker({ ttlMs: 50 })))!;
  try {
    const req = policy.interceptor.request({ runId: "run", callId: "call", operation: "file.write.new",
      capability: "file.write.new", external: false, normalizedTarget: "test.txt" }, {})!;
    const decision = await policy.waitForAuthorization(req, "run", new AbortController().signal, {}, { preview: () => "内容" });
    policy.settle("run", req.id, decision);
    assert.equal(decision, "expired");
    assert.equal(policy.waitingCount, 0);
    assert.equal(policy.decide(req.id, "approved"), false);
    assert.deepEqual(runs.since("run", 0).flatMap(({ event }) => event.type === "authorization_decided" ? [event.decision] : []), ["expired"]);
  } finally { await policy.dispose(); }
});

test("旧工厂仍由内置审批服务处理决定与一次性授权", async () => {
  const runs = new RunRegistry();
  runs.create("run", "session");
  const policy = attachPolicy(runs, registry => createBuiltinPolicy(registry))!;
  const action = { runId: "run", callId: "call", operation: "file.write.new", capability: "file.write.new" as const,
    external: false, normalizedTarget: "test.txt" };
  const req = policy.interceptor.request(action, {})!;
  const decision = policy.waitForAuthorization(req, "run", new AbortController().signal, {}, { preview: () => "内容" });
  assert.equal(policy.authorizationPreview(req.id), "内容");
  assert.equal(policy.decide(req.id, "approved"), true);
  policy.settle("run", req.id, await decision);
  assert.equal(policy.interceptor.check(action, {}).kind, "allow");
  assert.equal(policy.interceptor.check(action, {}).kind, "deny");
  policy.interceptor.releaseRun("run");
  await policy.dispose();
});
