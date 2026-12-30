// 授权判定（规划 §2：授权绑定任务、操作、规范化目标、参数摘要与有效期；参数改变必须重批）。
// API 依据：packages/policy/src/index.ts。
import test from "node:test";
import assert from "node:assert/strict";
import { AuthorizationBroker, argsDigest, normalizeTarget, type PolicyOutcome } from "@voidsh/policy";

/** PolicyOutcome 是 union，allow 分支没有 decision/requestId；断言成分支后再取字段。 */
function denied(outcome: PolicyOutcome) {
  if (outcome.kind !== "deny") assert.fail(`期望拒绝，实际 ${outcome.kind}`);
  return outcome;
}

test("参数摘要与键顺序无关，与内容有关", () => {
  assert.equal(argsDigest({ a: 1, b: 2 }), argsDigest({ b: 2, a: 1 }));
  assert.notEqual(argsDigest({ a: 1, b: 2 }), argsDigest({ a: 1, b: 3 }));
  // 嵌套结构也必须稳定：这是「参数没变」判定的基础。
  assert.equal(argsDigest({ x: { p: 1, q: [1, 2] } }), argsDigest({ x: { q: [1, 2], p: 1 } }));
  assert.notEqual(argsDigest({ x: [1, 2] }), argsDigest({ x: [2, 1] }), "数组顺序是语义的一部分");
  assert.match(argsDigest({ a: 1 }), /^[0-9a-f]{16}$/);
});

test("目标规范化统一分隔符、折叠大小写，并拒绝穿越", () => {
  assert.equal(normalizeTarget("C:\\Users\\A\\Notes.txt"), "C:/users/a/notes.txt");
  assert.equal(normalizeTarget("C:/Users/A//Notes.txt"), "C:/users/a/notes.txt");
  assert.equal(normalizeTarget("./a/./b/"), "/a/b");
  assert.throws(() => normalizeTarget("C:\\Users\\A\\..\\..\\Windows"), /escapes the given root/);
  assert.throws(() => normalizeTarget("a/b/../../c"), /escapes the given root/);
  assert.throws(() => normalizeTarget("a\0b"), /NUL/);
});

/** 便于读写的申请参数。 */
function inputFor(callId: string, args: Record<string, unknown>, target = "/scratch/notes.txt") {
  return {
    runId: "run-1",
    callId,
    capability: "file.write.new" as const,
    operation: "file.create",
    normalizedTarget: target,
    args,
  };
}

test("批准后同一参数可通过，换参数必须重批", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const req = broker.createRequest(inputFor("call-1", { path: "/scratch/notes.txt", content: "甲" }));
  assert.equal(req.argsDigest, argsDigest({ path: "/scratch/notes.txt", content: "甲" }));
  assert.equal(broker.decide(req.id, true)?.decision, "approved");
  assert.equal(broker.check(inputFor("call-1", { path: "/scratch/notes.txt", content: "甲" })).kind, "allow");

  assert.equal(denied(broker.check(inputFor("call-1", { path: "/scratch/notes.txt", content: "乙" }))).decision, "mismatch");
  // 一次失配后不得再复用旧授权。
  assert.equal(broker.check(inputFor("call-1", { path: "/scratch/notes.txt", content: "甲" })).kind, "deny");
});

test("换目标、换能力、换任务都要重批", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt", content: "x" };
  broker.decide(broker.createRequest(inputFor("call-1", args)).id, true);
  assert.equal(denied(broker.check({ ...inputFor("call-1", args), normalizedTarget: normalizeTarget("/scratch/b.txt") })).decision, "mismatch");

  broker.decide(broker.createRequest(inputFor("call-2", args)).id, true);
  assert.equal(denied(broker.check({ ...inputFor("call-2", args), capability: "file.read" })).decision, "mismatch");

  broker.decide(broker.createRequest(inputFor("call-3", args)).id, true);
  // run-1 的批准不能套到 run-2 的同名 callId 上：run-2 这次调用从没申请过，
  // 既没有可引用的请求 id，也不得复用别家的批准（旧实现按 auth_callId 共用一条，会被批走）。
  const foreign = denied(broker.check({ ...inputFor("call-3", args), runId: "run-2" }));
  assert.equal(foreign.decision, "denied", "授权不得跨任务复用");
  assert.equal(foreign.requestId, undefined, "不得引用另一个任务的请求 id");
});

test("未批准与已过期的授权都拒绝执行，且能区分", () => {
  let clock = 1_000_000;
  const broker = new AuthorizationBroker({ ttlMs: 1_000, now: () => clock });
  const args = { path: "/scratch/a.txt" };

  // 尚未决定：pending 存在，拒绝但带上 requestId 供 UI 引用。
  const pendingReq = broker.createRequest(inputFor("call-1", args));
  assert.equal(denied(broker.check(inputFor("call-1", args))).requestId, pendingReq.id);

  broker.decide(pendingReq.id, true);
  clock += 1_001;
  assert.equal(denied(broker.check(inputFor("call-1", args))).decision, "expired");

  const deniedReq = broker.createRequest(inputFor("call-2", args));
  broker.decide(deniedReq.id, false);
  assert.equal(denied(broker.check(inputFor("call-2", args))).decision, "denied");
});

test("撤销一个任务的全部授权后，此前的批准不再有效", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt" };
  broker.decide(broker.createRequest(inputFor("call-1", args)).id, true);
  broker.decide(broker.createRequest(inputFor("call-2", args)).id, true);
  broker.decide(broker.createRequest({ ...inputFor("call-3", args), runId: "run-2" }).id, true);

  assert.equal(broker.revokeAll("run-1"), 2);
  assert.equal(denied(broker.check(inputFor("call-1", args))).decision, "denied");
  assert.equal(denied(broker.check(inputFor("call-2", args))).decision, "denied");
  assert.equal(broker.check({ ...inputFor("call-3", args), runId: "run-2" }).kind, "allow", "撤销不得波及别的任务");
});

test("取消时待授权的请求被清掉，不会事后自动放行", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt" };
  const req = broker.createRequest(inputFor("call-9", args));
  broker.revokeAll("run-1");
  assert.equal(broker.peekPending(req.id), undefined);
  assert.equal(denied(broker.check(inputFor("call-9", args))).requestId, undefined, "已清除的待授权不得再被引用");
});

// —— B1：请求身份与单次语义（主审复现的两个缺陷：跨 run 同 callId 冒领、一次批准可重放）——

test("不同任务的同名 callId 各自独立，批准不会串到另一个任务", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt", content: "甲" };
  const a = broker.createRequest(inputFor("call-1", args));
  const b = broker.createRequest({ ...inputFor("call-1", args), runId: "run-2" });
  assert.notEqual(a.id, b.id, "请求 id 必须各自独立，不能由 callId 直接拼出");

  broker.decide(a.id, true);
  assert.equal(broker.check(inputFor("call-1", args)).kind, "allow", "本任务的批准要能兑现");
  const cross = denied(broker.check({ ...inputFor("call-1", args), runId: "run-2" }));
  assert.notEqual(cross.requestId, a.id, "另一个任务的判定不得引用别人的请求");
  assert.equal(cross.requestId, b.id);
});

test("一次批准只兑现一次执行，重复调用不能重放", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt", content: "甲" };
  const req = broker.createRequest(inputFor("call-1", args));
  broker.decide(req.id, true);
  assert.equal(broker.check(inputFor("call-1", args)).kind, "allow");
  const again = denied(broker.check(inputFor("call-1", args)));
  assert.equal(again.decision, "denied");
  assert.equal(again.requestId, req.id, "拒绝仍要引用真实请求，便于 UI 定位");
  assert.equal(again.note, "consumed", "必须能区分「已消费」与「用户拒绝」");
});

test("过期的待授权请求：事后批准返回失败，且不能放行", () => {
  let clock = 1_000_000;
  const broker = new AuthorizationBroker({ ttlMs: 1_000, now: () => clock });
  const args = { path: "/scratch/a.txt" };
  const req = broker.createRequest(inputFor("call-1", args));
  clock += 1_001;
  assert.equal(broker.decide(req.id, true), undefined, "过期之后的决定必须失败");
  assert.equal(broker.peekPending(req.id), undefined, "过期待授权不得留在表里");
  assert.equal(denied(broker.check(inputFor("call-1", args))).decision, "expired");
});

test("同一任务重复申请复用同一请求，不产生第二个待授权", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const args = { path: "/scratch/a.txt", content: "甲" };
  const first = broker.createRequest(inputFor("call-1", args));
  const second = broker.createRequest(inputFor("call-1", args));
  assert.equal(second.id, first.id);
  assert.equal(broker.peekPending(first.id), first, "重复申请不得覆盖第一次申请的快照");
  broker.decide(first.id, true);
  assert.equal(broker.check(inputFor("call-1", args)).kind, "allow");
  assert.equal(denied(broker.check(inputFor("call-1", args))).note, "consumed", "重复申请不能换来第二次放行");
});

test("批准后参数快照必须一致：执行前重新计算摘要", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const req = broker.createRequest(inputFor("call-1", { path: "/scratch/a.txt", content: "甲" }));
  broker.decide(req.id, true);
  // 执行时多带一个键（例如被夹带），也算参数变化。
  const drift = denied(broker.check(inputFor("call-1", { path: "/scratch/a.txt", content: "甲", extra: "夹带" })));
  assert.equal(drift.decision, "mismatch");
});

test("revokeAll 只作废并保留记录，releaseRun 才把本次 run 的运行记录删干净", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const call = inputFor("call-9", { path: "/scratch/notes.txt", content: "甲" });
  const req = broker.createRequest(call);
  broker.decide(req.id, true);
  assert.equal(broker.check(call).kind, "allow", "批准在同参数下应先可通过");

  // 取消/收尾第一步：作废，但记录还在，迟到判定仍能引用到真实请求 id（审计不断链）。
  broker.revokeAll(req.runId);
  const afterRevoke = denied(broker.check(call));
  assert.equal(afterRevoke.decision, "denied", "作废之后不得再兑现");
  assert.equal(afterRevoke.requestId, req.id, "记录仍在，判定要指向真实 id");

  // 最后一步：按 run 释放，policy 不再持有这次任务的任何条目。
  const released = broker.releaseRun(req.runId);
  assert.ok(released >= 1, `应至少删掉一条记录，实际 ${released}`);
  assert.deepEqual(broker.pendingForRun(req.runId), [], "不得残留待决请求");
  const afterRelease = denied(broker.check(call));
  assert.equal(afterRelease.kind, "deny");
  assert.equal(afterRelease.requestId, undefined, "记录已删，判定不该引用别的条目");

  // 释放之后同号重新申请要得到一条全新的请求，而不是复用旧的批准。
  const again = broker.createRequest(call);
  assert.equal(broker.check(call).kind, "deny", "新请求未决定前不得通过");
  assert.equal(broker.decide(again.id, true)?.decision, "approved");
  assert.equal(broker.check(call).kind, "allow", "重新批准的记录可正常兑现");
});

test("releaseRun 只清自己的 run，别的任务的记录不受影响", () => {
  const broker = new AuthorizationBroker({ ttlMs: 60_000, now: () => 1_000_000 });
  const a = broker.createRequest(inputFor("call-a", { path: "/scratch/a.txt" }));
  const b = broker.createRequest({ ...inputFor("call-b", { path: "/scratch/b.txt" }), runId: "run-2" });
  broker.decide(a.id, true);
  broker.decide(b.id, true);
  broker.releaseRun(a.runId);
  assert.equal(broker.check({ ...inputFor("call-a", { path: "/scratch/a.txt" }) }).kind, "deny", "被释放的任务不能再兑现");
  assert.equal(broker.check({ ...inputFor("call-b", { path: "/scratch/b.txt" }), runId: "run-2" }).kind, "allow", "另一个任务的批准不得被牵连");
});
