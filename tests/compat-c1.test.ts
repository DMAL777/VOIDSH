// tests/compat-c1.test.ts — M0-G2 C1 生命周期离线对照（Swift，2026-12-30，task-14，R2 批准版）
// 仅离线自有合成输入；不执行真实插件、不联网、不装包、不改产品。
// API 基线（主审实测）：c.provide(name,value)→off；c.inject([name],x=>{x.probe.v;x.effect(function*(){yield disposer})})；
// effect 逆序清理（b→a）；off() 撤销后重供新值；重复 provide 抛错。所有等待限时。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ModelConnectionSpec, SequencedEvent } from "@voidsh/contracts";
import { VshRuntime } from "../apps/host/src/runtime.ts";
import { createMockServer } from "../tools/mock-model-server.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");
const requireFromHost = createRequire(path.join(rootDir, "apps", "host", "package.json"));
const cordis = requireFromHost("@deepseek-ai/cordis") as {
  Context: new () => any; Service: unknown;
};

/** 限时等待：轮询到 cond 或超时返回 false（不裸 sleep 猜）。 */
async function until(cond: () => boolean, limitMs = 2000): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) { if (cond()) return true; await new Promise((r) => setTimeout(r, 5)); }
  return cond();
}
const tick = () => new Promise<void>((r) => setImmediate(r));

interface Host { runtime: VshRuntime; ctx: any; nested: any; scratch: string; stop(): Promise<void>; }
async function startHost(): Promise<Host> {
  const server = createMockServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "voidsh-g2r2-"));
  process.env.VSH_TEST_KEY = "local-mock-key";
  const connection: ModelConnectionSpec = { id: "local-mock", adapter: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, modelId: "mock/stream", credentialRef: "VSH_TEST_KEY", connectTimeoutMs: 4000, streamIdleTimeoutMs: 4000 };
  const extraConnections: ModelConnectionSpec[] = [{ ...connection, id: "local-mock-tool", modelId: "mock/tool" }];
  const ctx = new cordis.Context();
  let runtime: VshRuntime | undefined; let nested: any;
  await ctx.plugin((n: any) => {
    nested = n;
    runtime = new VshRuntime(n, { connection, extraConnections, fileRoots: [scratch], backupDir: path.join(scratch, ".vsh-backup") });
  });
  if (!runtime) throw new Error("运行时服务未注册");
  const owned = runtime;
  return { runtime: owned, ctx, nested, scratch, async stop() {
    owned.dispose(); await ctx.fiber.dispose();
    (server as any).closeAllConnections?.(); (server as any).unref?.();
    await Promise.race([new Promise<void>((r) => server.close(() => r())), new Promise<void>((r) => setTimeout(r, 300))]);
    rmSync(scratch, { recursive: true, force: true });
  } };
}
async function waitTerminal(runtime: VshRuntime, runId: string, limitMs = 6000): Promise<string> {
  const deadline = Date.now() + limitMs;
  for (;;) { const s = runtime.status(runId); if (s === "succeeded" || s === "failed" || s === "cancelled") return s; if (Date.now() > deadline) return s ?? "unknown"; await new Promise((r) => setTimeout(r, 5)); }
}

// ---- G2-1 服务/事件/撤销重供（合成 cordis，主审实测基线）----
test("G2-1 撤销重供得 [1,'b','a',3]；重复 provide 抛错；缺失/不合格配置不可用（限时）", async () => {
  const c = new cordis.Context(); const events: unknown[] = [];
  const off = c.provide("probe", { v: 1 });
  await c.inject(["probe"], (x: any) => {
    events.push(x.probe.v);
    x.effect(function* () { yield () => { events.push("a"); }; yield () => { events.push("b"); }; });
  });
  await off(); await tick();
  c.provide("probe", { v: 3 }); await tick();
  assert.deepEqual(events, [1, "b", "a", 3], "逆序清理+依赖方退出+新值可用");
  // 重复 provide（未 off）抛错，错误入账。
  const c2 = new cordis.Context(); const off2 = c2.provide("dup", { v: 1 });
  let threw = false; try { c2.provide("dup", { v: 2 }); } catch { threw = true; }
  assert.equal(threw, true, "同隔离域重复 provide 应抛错");
  off2();
  // 缺失服务：inject 限时内不可用（不进入可用态）。
  const c3 = new cordis.Context(); let injected = false;
  const p = c3.inject(["absent"], () => { injected = true; });
  await Promise.race([Promise.resolve(p).catch(() => {}), until(() => injected, 300).then((v) => { if (!v) throw new Error("timeout"); })]).catch(() => {});
  assert.equal(injected, false, "缺失服务不得进入可用态");
  // ⑤ 主审修正：null 仅证明空值——改为显式配置校验正常例；异常对（校验拒绝）合成基线无校验 API，记未测。
  const c4 = new cordis.Context(); const off4 = c4.provide("okcfg", { v: 1 });
  let okUsable = false;
  await c4.inject(["okcfg"], (x: any) => { okUsable = x.okcfg !== null && x.okcfg !== undefined; });
  assert.equal(okUsable, true, "正常配置应可用");
  off4();
  // 配置校验异常对：未测（合成基线无配置校验 API，不以空值断言冒充）。
});

// ---- G2-2 effect 组 ----
test("G2-2 三独立 effect 共同门闩：entered=3 且 events 空→放闸后完成；一清理抛错不阻断；加载抛错查专属服务与清理计数", async () => {
  const c = new cordis.Context(); const events: string[] = [];
  let gateResolve: () => void = () => {};
  const gate = new Promise<void>((r) => { gateResolve = r; });
  const off = c.provide("g", { v: 0 });
  let entered = 0;
  await c.inject(["g"], (x: any) => {
    for (let i = 0; i < 3; i += 1) {
      // ① 主审修正：effect 体先进入（entered++）再等门闩；events 在放闸后才记。
      x.effect(() => async () => { entered += 1; await gate; events.push(`c${i}`); });
    }
  });
  const disposePromise = c.fiber.dispose(); // ① 先启动子 fiber dispose，不 await
  try {
    assert.ok(await until(() => entered === 3, 1000), "三 effect 须均先进入");
    assert.equal(events.length, 0, "放闸前 events 必须为空");
  } finally {
    gateResolve(); // ① finally 放闸
    await Promise.race([disposePromise, until(() => false, 2000)]);
  }
  assert.ok(await until(() => events.length === 3, 1000), "放闸后三清理均完成");
  assert.deepEqual(events.slice().sort(), ["c0", "c1", "c2"], "三独立清理均执行（超时不单独证明串行）");
  off(); await tick();
  // ② 一清理抛错不阻断其余。
  const c2 = new cordis.Context(); const done: string[] = [];
  const off2 = c2.provide("g2", { v: 0 });
  await c2.inject(["g2"], (x: any) => {
    x.effect(function* () { yield () => { throw new Error("cleanup-throw"); }; });
    x.effect(function* () { yield () => { done.push("other"); }; });
  });
  off2(); await tick();
  assert.deepEqual(done, ["other"], "一个清理抛错不阻断其余独立项");
  // ② 加载抛错查残留：先 provide 专属服务并登记清理，再抛错；查具体服务与清理计数并输出。
  const c3 = new cordis.Context();
  const off3 = c3.provide("residue-probe", { v: 1 });
  let cleaned3 = 0;
  await Promise.resolve(c3.inject(["residue-probe"], (x: any) => {
    x.effect(function* () { yield () => { cleaned3 += 1; }; throw new Error("load-throw"); });
  })).catch(() => {});
  const serviceStillThere = c3.registry.resolve("residue-probe") !== undefined;
  console.log(`[G2-2 残留实测] serviceStillThere=${serviceStillThere} cleaned3=${cleaned3}（加载抛错后如实输出，不改产品）`);
  off3(); await tick();
  assert.ok(typeof serviceStillThere === "boolean" && typeof cleaned3 === "number", "残留实测输出完整");
});

// ---- G2-3 U3（VshRuntime+mock，真实订阅+事件顺序）----
test("G2-3 批准成功各事件恰一条且 seq 有序；待决取消不执行、迟到批准不复活", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("批准成功", "s-1", "local-mock-tool");
    const off = h.runtime.subscribe(runId, (e) => push.push(e));
    const decided: string[] = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      for (const r of h.runtime.pendingAuthorizations(runId)) if (h.runtime.decide(r.id, "approved")) decided.push(r.id);
      const s = h.runtime.status(runId); if (s === "succeeded" || s === "failed" || s === "cancelled") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const status = await waitTerminal(h.runtime, runId); off();
    assert.equal(status, "succeeded", `应成功，实际 ${status}`);
    const types = push.map((e) => e.event.type);
    for (const t of ["tool_requested", "authorization_required", "authorization_decided", "tool_finished", "run_finished"]) {
      assert.equal(types.filter((x) => x === t).length, 1, `${t} 恰一条，实际 ${JSON.stringify(types)}`);
    }
    const seqs = push.map((e) => e.seq); assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "事件 seq 有序");
    assert.equal(decided.length >= 1, true, "应给过批准决定");
  } finally { await h.stop(); }
});

test("G2-3 待决取消：终态 cancelled、迟到决定不受理、tool_finished 零", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("待决取消", "s-2", "local-mock-tool");
    const off = h.runtime.subscribe(runId, (e) => push.push(e));
    assert.ok(await until(() => h.runtime.pendingAuthorizations(runId).length > 0, 3000), "应先有待授权");
    const requestId = h.runtime.pendingAuthorizations(runId)[0]!.id;
    assert.equal(h.runtime.cancel(runId), true, "待决时取消生效");
    const status = await waitTerminal(h.runtime, runId);
    const late = h.runtime.decide(requestId, "approved");
    off();
    assert.equal(status, "cancelled", `终态应 cancelled，实际 ${status}`);
    assert.equal(late, false, "迟到批准不得受理");
    assert.equal(h.runtime.status(runId), "cancelled", "迟到批准不得改写终态");
    const types = push.map((e) => e.event.type);
    assert.equal(types.filter((t) => t === "tool_finished").length, 0, "取消后工具不得完成");
    assert.equal(types.filter((t) => t === "run_finished").length, 1, "收尾恰一条");
  } finally { await h.stop(); }
});

// ---- G2-4 A/B（真实订阅+事件顺序+迟到决定前后证据，全限时）----
test("G2-4 A：子 fiber dispose 后根 effect 清理=0、子=1；输出兜底前 ev；断言缺口或完全撤销两种一致状态", async () => {
  const h = await startHost();
  const ev: Record<string, unknown> = {};
  let rootClean = 0; let childClean = 0;
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("A 子卸载", "s-a", "local-mock-tool");
    const off = h.runtime.subscribe(runId, (e) => push.push(e));
    assert.ok(await until(() => h.runtime.pendingAuthorizations(runId).length > 0, 3000), "A 应先有待授权");
    const requestId = h.runtime.pendingAuthorizations(runId)[0]!.id;
    h.ctx.effect(() => () => { rootClean += 1; }); // 根 effect 清理计数
    h.nested.effect(() => () => { childClean += 1; }); // 子 effect 清理计数
    ev.before = { pending: h.runtime.pendingAuthorizations(runId).length, decided: push.filter((e) => e.event.type === "authorization_decided").length };
    await h.nested.fiber.dispose(); // 仅卸载子 fiber（非根）
    ev.after = { childClean, rootClean, rootAlive: h.runtime.status(runId) !== undefined, pendingAfterUnload: h.runtime.pendingAuthorizations(runId).length, hooks: h.runtime.authorizationAbortHooks() };
    ev.lateDecideAccepted = h.runtime.decide(requestId, "approved");
    ev.statusAfter = h.runtime.status(runId);
    console.log(`[G2-4 A 兜底前 ev] ${JSON.stringify(ev)}`); // ③ 输出兜底前 ev
    off();
  } finally { await h.stop(); }
  assert.equal(ev.after && (ev.after as any).childClean, 1, "子 effect 清理应为 1");
  assert.equal((ev.after as any).rootClean, 0, "根 effect 清理应为 0（仅卸载子）");
  const gapObserved = ((ev.after as any).pendingAfterUnload >= 1) || ev.lateDecideAccepted === true;
  const fullyRevoked = ((ev.after as any).pendingAfterUnload === 0) && ev.lateDecideAccepted === false;
  assert.ok(gapObserved !== fullyRevoked, `A 组必须落在两种一致状态之一（缺口=${gapObserved} 完全撤销=${fullyRevoked}），实际 ev=${JSON.stringify(ev)}`);
});

test("G2-4 B：有待决时直接 dispose；从订阅断言 authorization_decided=denied、ID 匹配、seq<run_finished", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("B dispose", "s-b", "local-mock-tool");
    const off = h.runtime.subscribe(runId, (e) => push.push(e));
    assert.ok(await until(() => h.runtime.pendingAuthorizations(runId).length > 0, 3000), "B 应先有待授权");
    const request = h.runtime.pendingAuthorizations(runId)[0]!;
    // ④ 主审修正：不手动 decide，直接有待决时 dispose；从历史/订阅断言实际入账。
    h.runtime.dispose();
    const decided = push.filter((e) => e.event.type === "authorization_decided");
    const finished = push.filter((e) => e.event.type === "run_finished");
    assert.equal(decided.length, 1, `dispose 必须在途请求入账为一次决定，实际 ${decided.length}`);
    assert.equal((decided[0]!.event as { decision: string }).decision, "denied", "在途待授权应入账为 denied");
    assert.equal((decided[0]!.event as { requestId: string }).requestId, request.id, "决定 ID 须与待授权请求对应");
    assert.ok(finished.length >= 1, "须有终态叙述");
    assert.ok((decided[0]!.seq) < (finished[0]!.seq), "authorization_decided 的 seq 须早于 run_finished");
    assert.equal(h.runtime.pendingAuthorizations(runId).length, 0, "dispose 后无待决");
    assert.equal(h.runtime.authorizationAbortHooks(), 0, "dispose 后 hooks=0");
    assert.equal(h.runtime.subscriberCount(), 0, "dispose 后订阅表空");
    off();
  } finally { await h.stop(); }
});