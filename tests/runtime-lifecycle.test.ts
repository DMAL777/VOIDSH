// 宿主实时推送与收尾释放（规划 §4 风险清单：事件必须由「已入账序列」驱动一次；
// 取消、退订与 dispose 之后不得残留监听、订阅表条目或待授权等待）。
// 这里刻意用真实 Cordis 上下文实例化 apps/host/src/runtime.ts 的 VshRuntime——
// 之前 runtime 只有源码形状断言，没有进程级断言（docs/PROGRESS.md §6 P-013 未测项⑤）。
// 零外联：假推理节点只绑 127.0.0.1，模型出口仍必须经 apps/model-gateway。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ModelConnectionSpec, SequencedEvent } from "@voidsh/contracts";
import { VshRuntime, adaptDshPlugin, adaptPiPlugin } from "../apps/host/src/runtime.ts";
import { createMockServer } from "../tools/mock-model-server.mjs";

// cordis 只装在 apps/host 下，测试目录解析不到；按主审给的办法用 createRequire 从宿主包解析。
const rootDir = path.resolve(import.meta.dirname, "..");
const requireFromHost = createRequire(path.join(rootDir, "apps", "host", "package.json"));
const { Context } = requireFromHost("@deepseek-ai/cordis") as { Context: new () => CordisContext };
type HostContext = ConstructorParameters<typeof VshRuntime>[0];
interface CordisContext {
  plugin(fn: (nested: CordisContext) => void | Promise<void>): Promise<unknown>;
  fiber: { dispose(): Promise<unknown> };
}

interface Host {
  runtime: VshRuntime;
  scratch: string;
  stop(): Promise<void>;
}

async function startHost(overrides: Partial<import("../apps/host/src/runtime.ts").RuntimeConfig> = {}): Promise<Host> {
  const server = createMockServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "voidsh-lifecycle-"));
  process.env.VSH_TEST_KEY = "local-mock-key";
  const connection: ModelConnectionSpec = {
    id: "local-mock",
    adapter: "openai-compatible",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    modelId: "mock/stream",
    credentialRef: "VSH_TEST_KEY",
    connectTimeoutMs: 4000,
    streamIdleTimeoutMs: 4000,
  };
  const scenarios: ModelConnectionSpec[] = [{ ...connection, id: "local-mock-tool", modelId: "mock/tool" }];

  const ctx = new Context() as unknown as HostContext;
  let runtime: VshRuntime | undefined;
  await (ctx as unknown as CordisContext).plugin((nested: CordisContext) => {
    runtime = new VshRuntime(nested as unknown as HostContext, {
      connection,
      extraConnections: scenarios,
      fileRoots: [scratch],
      backupDir: path.join(scratch, ".vsh-backup"),
      ...overrides,
    });
  });
  if (!runtime) throw new Error("运行时服务未注册");
  const owned = runtime;
  const cordis = ctx as unknown as CordisContext;
  return {
    runtime: owned,
    scratch,
    async stop() {
      owned.dispose();
      await cordis.fiber.dispose();
      // 关闭合成节点：先拆掉仍在流式的连接，否则 close 的回调要等所有连接自己结束（取消路径上会挂住测试）。
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      // 仍在流式的连接可能没干净：测试进程不被合成节点的句柄吊住（残留与否由用例自己断言）。
      (server as unknown as { unref?: () => void }).unref?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 300)),
      ]);
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** 轮询等待终态：只等本机进程内的状态，不靠 sleep 猜。 */
async function waitTerminal(runtime: VshRuntime, runId: string, limitMs = 6000): Promise<string> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const status = runtime.status(runId);
    if (status === "succeeded" || status === "failed" || status === "cancelled") return status;
    if (Date.now() > deadline) return status ?? "unknown";
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/** 订阅只做记录。授权由轮询 pendingAuthorizations 给出（与 WebUI 同一条查询路径），
 *  否则「工具事件漏推」会被批准路径掩盖，看不出推送本身的问题。 */
function recordOnly(runtime: VshRuntime, runId: string, push: SequencedEvent[]): () => void {
  return runtime.subscribe(runId, (event) => push.push(event));
}

/** 模拟界面上有人在点批准/拒绝：谁在等就给谁决定，直到任务终态。返回给过决定的请求 id。 */
async function settleAuthorizations(
  runtime: VshRuntime,
  runId: string,
  decision: "approved" | "denied",
  limitMs = 5000,
): Promise<string[]> {
  const decided: string[] = [];
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    for (const request of runtime.pendingAuthorizations(runId)) {
      if (runtime.decide(request.id, decision)) decided.push(request.id);
    }
    const status = runtime.status(runId);
    if (status === "succeeded" || status === "failed" || status === "cancelled") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  // 收尾后再扫一遍：别让最后一次申请带着 TTL 定时器留在进程里（那正是本单要清的残留）。
  for (const request of runtime.pendingAuthorizations(runId)) {
    if (runtime.decide(request.id, decision)) decided.push(request.id);
  }
  return decided;
}

for (const step of ["recordRunStart", "appendMessage"] as const) {
  test(`持久化故障：${step} 失败不悬挂或调用模型`, async t => {
    const h = await startHost();
    try {
      const r = h.runtime;
      const created = t.mock.method(r.runs, "create");
      t.mock.method(r.sessions, step, async () => { throw new Error("synthetic disk full"); });
      await assert.rejects(r.startRun("合成任务"));
      for (const call of created.mock.calls) assert.equal(r.status(call.arguments[0]), "failed");
      assert.equal(r.egress().length, 0);
    } finally { await h.stop(); }
  });
}

for (const cancel of [false, true]) {
  test(`持久化故障：持续写失败仍收尾且无未处理拒绝，取消=${cancel}`, async t => {
    const h = await startHost();
    try {
      const r = h.runtime;
      const writes = t.mock.method(r.sessions, "recordRunFinish", async () => { throw new Error("synthetic disk full"); });
      const id = await r.startRun("合成任务");
      if (cancel) {
        try { r.cancel(id); } catch (err) { assert.match(String(err), /synthetic disk full/); }
      }
      assert.equal(await waitTerminal(r,id,1500), cancel ? "cancelled" : "failed");
      assert.ok(writes.mock.callCount() >= 1);
      const terminals = r.since(id,0).map(e=>e.event).filter(e=>e.type === "run_finished");
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0]?.reason, cancel ? "VSH_E_ENGINE_CANCELLED" : "VSH_E_STORAGE_WRITE_FAILED");
      assert.equal(r.subscriberCount(), 0);
      if (cancel) assert.equal(r.egress().length, 0);
    } finally { await h.stop(); }
  });
}

test("实时推送与 since 是同一份已入账序列，工具与终态都不绕过订阅", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("写一个文件", "s-1", "local-mock-tool");
    // 与 WebUI 的 stream 同一条接线：先按序号补历史，再订阅实时，两步之间同步完成，不漏不重。
    const replay = h.runtime.since(runId, 0);
    const unsubscribe = recordOnly(h.runtime, runId, push);
    const approvals = settleAuthorizations(h.runtime, runId, "approved");
    const status = await waitTerminal(h.runtime, runId);
    const decided = await approvals;
    unsubscribe();
    assert.ok(decided.length >= 1, `这次运行应至少申请一次授权并由界面给出决定，实际 ${decided.length}`);
    assert.equal(status, "succeeded", `合成节点应能跑完，实际停在 ${status}`);

    const audit = await h.runtime.sessions.listApprovals("s-1");
    assert.deepEqual(audit.map(a => [a.request.id, a.decision]), decided.map(id => [id, "approved"]));
    const buffered = h.runtime.since(runId, 0);
    const delivered = [...replay, ...push];
    assert.deepEqual(
      delivered.map((e) => e.seq),
      buffered.map((e) => e.seq),
      "补历史 + 实时推送拼起来必须与续传读到的序列一致（不重不漏）",
    );
    for (const e of push) {
      assert.ok(buffered.includes(e), `推给订阅者的必须是入账的那一个对象（seq ${e.seq}）`);
    }
    const types = buffered.map((e) => e.event.type);
    for (const needed of ["tool_requested", "authorization_required", "authorization_decided", "tool_finished", "run_finished"]) {
      assert.equal(types.filter((t) => t === needed).length, 1, `${needed} 必须恰好一条：实际 ${JSON.stringify(types)}`);
      assert.ok(push.some((e) => e.event.type === needed), `${needed} 没有推给订阅者：实际推送 ${JSON.stringify(push.map((e) => e.event.type))}`);
    }
    const finished = buffered.at(-1)!.event as { type: string; status: string };
    assert.equal(finished.type, "run_finished");
    assert.equal(finished.status, "succeeded");
  } finally {
    await h.stop();
  }
});

test("取消：订阅者收到恰好一条 run_finished(cancelled)，重复取消第二次无效", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("跑一条会被取消的流", "s-1");
    const unsubscribe = recordOnly(h.runtime, runId, push);
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    assert.equal(h.runtime.cancel(runId), true, "第一次取消生效");
    assert.equal(h.runtime.cancel(runId), false, "重复取消不得第二次生效");
    const status = await waitTerminal(h.runtime, runId);
    unsubscribe();
    assert.equal(status, "cancelled", `取消不得被迟到的成功收尾改写，实际 ${status}`);

    const finished = push.filter((e) => e.event.type === "run_finished");
    assert.equal(finished.length, 1, `取消后必须给订阅者恰好一条收尾叙述，实际 ${finished.length}`);
    assert.equal((finished[0]!.event as { status: string }).status, "cancelled");
    assert.equal(h.runtime.since(runId, 0).filter((e) => e.event.type === "run_finished").length, 1, "缓冲里的收尾也只有一条");
  } finally {
    await h.stop();
  }
});

test("订阅者抛错不得影响任务收尾，且失败可被计数", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("订阅者会抛错的运行", "s-1");
    let thrown = 0;
    let delivered = 0;
    const unsubscribe = h.runtime.subscribe(runId, (event) => {
      delivered += 1;
      if (delivered === 1) {
        thrown += 1;
        throw new Error("订阅者故意抛错");
      }
    });
    const status = await waitTerminal(h.runtime, runId);
    unsubscribe();
    assert.ok(delivered > 0, "订阅者至少被回调一次");
    assert.equal(thrown, 1, "确实抛了一次错");
    assert.equal(status, "succeeded", "订阅者抛错不得改写任务结论");
    const failures = h.runtime.runs.observerFailures;
    assert.equal(failures, 1, `订阅者抛错必须被计数（observerFailures=${failures}）`);
  } finally {
    await h.stop();
  }
});

test("未知 runId 不留订阅条目，也不给假历史", async () => {
  const h = await startHost();
  try {
    const unsubscribe = h.runtime.subscribe("run-does-not-exist", () => {});
    assert.equal(h.runtime.since("run-does-not-exist", 0).length, 0, "不存在的 run 不得凭空造叙述");
    assert.equal(h.runtime.subscriberCount("run-does-not-exist"), 0, "给未知连接订阅不得留下条目");
    unsubscribe();

    const known = await h.runtime.startRun("占位运行", "s-2");
    const off = h.runtime.subscribe(known, () => {});
    assert.equal(h.runtime.subscriberCount(known), 1);
    off();
    assert.equal(h.runtime.subscriberCount(known), 0, "退订后不得留下空的订阅集合");
    assert.equal(h.runtime.subscriberCount(), 0, "退订后整张订阅表不得残留条目");
    await waitTerminal(h.runtime, known);
  } finally {
    await h.stop();
  }
});

test("授权等待收尾后拆掉 abort 监听，正常决定不残留", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("先申请再拒绝", "s-3", "local-mock-tool");
    const unsubscribe = recordOnly(h.runtime, runId, push);
    // 走拒绝分支：拒绝也要把等待与监听一起拆掉，不能只靠 TTL。
    const approvals = settleAuthorizations(h.runtime, runId, "denied");
    const status = await waitTerminal(h.runtime, runId);
    const decided = await approvals;
    unsubscribe();
    assert.equal(decided.length, 1, `这次运行应申请一次授权并被拒绝，实际 ${decided.length}`);
    assert.ok(["succeeded", "failed"].includes(status), `拒绝后运行应正常收口，实际 ${status}`);
    assert.equal(h.runtime.authorizationAbortHooks(), 0, "决定之后不得残留授权等待的 abort 监听");
    assert.deepEqual(h.runtime.pendingAuthorizations(runId), [], "收尾后本 run 不应还有待授权");
  } finally {
    await h.stop();
  }
});

test("dispose 释放订阅表与等待，并把未收尾的 run 标中断", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("dispose 时仍在跑的流", "s-4");
    const push: SequencedEvent[] = [];
    const offA = h.runtime.subscribe(runId, (event) => push.push(event));
    const offB = h.runtime.subscribe(runId, () => {});
    assert.equal(h.runtime.subscriberCount(runId), 2);
    // 不预先退订：dispose 必须自己把订阅表与等待收干净（offA/offB 之后再调用也不能复活条目）。
    h.runtime.dispose();
    const statusAfter = h.runtime.status(runId);
    assert.ok(
      statusAfter === "failed" || statusAfter === "cancelled",
      `dispose 时未收尾的 run 必须进终态，实际停在 ${statusAfter}`,
    );
    assert.equal(
      push.filter((e) => e.event.type === "run_finished").length,
      1,
      `中断也只给一条终态叙述，实际 ${push.filter((e) => e.event.type === "run_finished").length}`,
    );
    offA();
    offB();
    assert.equal(h.runtime.subscriberCount(), 0, "dispose 之后订阅表必须为空");
    assert.deepEqual(h.runtime.pendingAuthorizations(runId), [], "dispose 之后不得有待授权等待");
    assert.equal(h.runtime.authorizationAbortHooks(), 0, "dispose 之后不得残留 abort 监听计数");
  } finally {
    await h.stop();
  }
});

// ---- 退修单补的实测（主审 07:13 消息）----

test("取消待授权的运行：终态叙述的同步回调里不得还有可批准的等待，决定事件必须进叙述", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("读一个文件", "s-5", "local-mock-tool");
    const push: SequencedEvent[] = [];
    let requestId = "";
    const observed: { pending: number; decide: boolean } = { pending: -1, decide: true };
    const unsubscribe = h.runtime.subscribe(runId, (entry) => {
      push.push(entry);
      const event = entry.event;
      if (event.type === "authorization_required") requestId = event.request.id;
      if (event.type === "run_finished") {
        // 这条回调发生在终态派发之内：此刻若 pending 还在、decide 还能返回 true，
        // 说明取消只封了状态，没把在途的批准收干净。
        observed.pending = h.runtime.pendingAuthorizations(runId).length;
        observed.decide = h.runtime.decide(requestId, "approved");
      }
    });
    while (h.runtime.pendingAuthorizations(runId).length === 0 && h.runtime.status(runId) !== "cancelled") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(requestId, "这次运行必须走到待授权");
    assert.equal(h.runtime.cancel(runId), true);
    assert.equal(observed.pending, 0, "终态叙述的同步回调内不得仍有待授权");
    assert.equal(observed.decide, false, "取消之后迟到的批准不得兑现");

    const decided = h.runtime.since(runId, 0).filter((e) => e.event.type === "authorization_decided");
    assert.equal(decided.length, 1, `取消必须把在途请求作为真实决定入账，实际 ${decided.length}`);
    assert.equal((decided[0]!.event as { decision: string }).decision, "denied");
    assert.ok(
      push.some((e) => e.event.type === "authorization_decided"),
      `决定事件也必须推给订阅者，实际推送 ${JSON.stringify(push.map((e) => e.event.type))}`,
    );
    assert.equal(h.runtime.pendingAuthorizations(runId).length, 0);
    assert.equal(h.runtime.subscriberCount(runId), 0, "终态叙述派发完不再保留订阅条目");
    unsubscribe();
  } finally {
    await h.stop();
  }
});

test("已批准的请求不被改记为拒绝，取消后也不再兑现", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("读一个文件", "s-6", "local-mock-tool");
    const push: SequencedEvent[] = [];
    const unsubscribe = recordOnly(h.runtime, runId, push);
    while (h.runtime.pendingAuthorizations(runId).length === 0 && h.runtime.status(runId) !== "cancelled") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const [request] = h.runtime.pendingAuthorizations(runId);
    assert.ok(request, "必须走到待授权");
    assert.equal(h.runtime.decide(request!.id, "approved"), true, "先给出批准");
    assert.equal(h.runtime.cancel(runId), true, "批准之后取消");
    const status = await waitTerminal(h.runtime, runId);
    assert.equal(status, "cancelled");

    const decided = push.filter((e) => e.event.type === "authorization_decided");
    assert.equal(decided.length, 1, `一条请求只记一次用户决定，实际 ${JSON.stringify(decided.map((e) => e.event))}`);
    assert.equal((decided[0]!.event as { decision: string }).decision, "approved", "已批准不得被改记为拒绝");
    const finishedTool = push.filter((e) => e.event.type === "tool_finished");
    for (const e of finishedTool) {
      assert.equal((e.event as { ok: boolean }).ok, false, "取消后在途的调用不得报告执行成功");
    }
    assert.equal(h.runtime.decide(request!.id, "approved"), false, "取消之后同一请求的批准不能再兑现");
    unsubscribe();
  } finally {
    await h.stop();
  }
});

test("dispose 时在途的待授权同样入账为拒绝，并留下唯一终态叙述", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("读一个文件", "s-7", "local-mock-tool");
    const push: SequencedEvent[] = [];
    const unsubscribe = recordOnly(h.runtime, runId, push);
    while (h.runtime.pendingAuthorizations(runId).length === 0 && h.runtime.status(runId) !== "cancelled") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const [request] = h.runtime.pendingAuthorizations(runId);
    assert.ok(request, "必须走到待授权");
    h.runtime.dispose();

    const decided = push.filter((e) => e.event.type === "authorization_decided");
    assert.equal(decided.length, 1, `dispose 必须把在途请求入账为一次决定，实际 ${decided.length}`);
    assert.equal((decided[0]!.event as { decision: string }).decision, "denied");
    assert.equal(push.filter((e) => e.event.type === "run_finished").length, 1, "dispose 也只留一条终态叙述");
    assert.equal(h.runtime.pendingAuthorizations(runId).length, 0, "dispose 之后不得有待授权等待");
    assert.equal(h.runtime.authorizationAbortHooks(), 0);
    unsubscribe();
  } finally {
    await h.stop();
  }
});

test("未知连接的 startRun 不创建记录、不写历史、不留订阅条目", async () => {
  const h = await startHost();
  try {
    await assert.rejects(h.runtime.startRun("喂模型", "s-8", "nope"), /未注册的连接/);
    assert.deepEqual(h.runtime.runs.list(), [], "校验失败不得留下 queued 占位");
    assert.equal(h.runtime.subscriberCount(), 0, "未知连接不得在订阅表里留条目");
    // 没有记录就没有叙述可续传：这里显式确认没有「假历史」。
    const ghost = h.runtime.runs.list().map((r) => h.runtime.since(r.runId, 0).length);
    assert.deepEqual(ghost, []);
  } finally {
    await h.stop();
  }
});

// 主审 07:35 实测：订阅回调 `if (e.event.type === "authorization_required") v.cancel(id)` 时，
// 叙述里 seq7 required、seq8 notice、seq9 finished，中间没有 denied；等 pending 建好再取消就正常。
// 成因是 policy 已登记请求（core 已发布 required），但宿主 runtime.pending 还没登记这个等待，
// 于是取消路径的 settlePendingFor 找不到可收的等待，决定事件漏记。
test("在 authorization_required 的同步回调里取消：已发布未结的申请也要补一条真实拒绝", async () => {
  const h = await startHost();
  try {
    const push: SequencedEvent[] = [];
    const runId = await h.runtime.startRun("写一个文件", "s-cancel-in-callback", "local-mock-tool");
    const replay = h.runtime.since(runId, 0);
    let canceled = false;
    const unsubscribe = h.runtime.subscribe(runId, (entry) => {
      push.push(entry);
      if (!canceled && entry.event.type === "authorization_required") {
        canceled = true;
        h.runtime.cancel(runId);
      }
    });
    const status = await waitTerminal(h.runtime, runId);
    unsubscribe();
    assert.equal(canceled, true, "订阅回调应看到 authorization_required 并当场取消");
    assert.equal(status, "cancelled", `应按取消收尾，实际停在 ${status}`);

    const ledger = [...replay, ...push];
    const kinds = ledger.map((e) => e.event.type);
    const required = ledger.find((e) => e.event.type === "authorization_required");
    if (!required) throw new Error(`这次运行应申请一次授权，实际叙述 ${JSON.stringify(kinds)}`);
    const requestId = (required.event as unknown as { request: { id: string } }).request.id;
    const decided = ledger.filter((e) => e.event.type === "authorization_decided");
    assert.equal(
      decided.length,
      1,
      `已发布未结的申请必须补恰好一条决定事件，实际叙述 ${JSON.stringify(kinds)}`,
    );
    const decidedEntry = decided[0]!;
    const decidedEvent = decidedEntry.event as { requestId: string; decision: string };
    assert.equal(decidedEvent.requestId, requestId, "决定事件要指向那条已发布未结的申请");
    assert.equal(decidedEvent.decision, "denied", "取消给出的收口是真实拒绝");
    const finished = ledger.filter((e) => e.event.type === "run_finished");
    assert.equal(finished.length, 1, "终态叙述仍只有一条");
    const finishedEntry = finished[0]!;
    assert.ok(
      decidedEntry.seq > required.seq && decidedEntry.seq < finishedEntry.seq,
      `决定事件要排在 required(${required.seq}) 与 run_finished(${finishedEntry.seq}) 之间，实际 ${decidedEntry.seq}`,
    );
    assert.equal(h.runtime.pendingAuthorizations(runId).length, 0, "取消后不得留下可批准的等待");
  } finally {
    await h.stop();
  }
});

// 反向边界：没有「已发布未结」的申请时，取消不许凭空造决定事件。
test("取消时没有已发布未结的申请，就不许凭空补 authorization_decided", async () => {
  const h = await startHost();
  try {
    const runId = await h.runtime.startRun("只是聊一句", "s-cancel-no-pending", "local-mock");
    const unsubscribe = h.runtime.subscribe(runId, () => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runtime.cancel(runId), true);
    const status = await waitTerminal(h.runtime, runId);
    unsubscribe();
    assert.equal(status, "cancelled");
    const kinds = h.runtime.since(runId, 0).map((e) => e.event.type);
    assert.equal(kinds.filter((t) => t === "authorization_required").length, 0, "这条运行没申请过授权");
    assert.equal(
      kinds.filter((t) => t === "authorization_decided").length,
      0,
      `没申请过就不该出现决定事件：${JSON.stringify(kinds)}`,
    );
    assert.equal(kinds.filter((t) => t === "run_finished").length, 1, "终态叙述恰好一条");
  } finally {
    await h.stop();
  }
});


test("显式关闭策略仍可读、写、编辑真实文件，保留路径与内容校验", async t => {
  const outside = mkdtempSync(path.join(os.tmpdir(), "voidsh-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const external = path.join(outside, "outside.txt");
  writeFileSync(external, "outside");
  const results: { ok: boolean; content: string; errorCode?: string }[] = [];
  const h = await startHost({ policy: false, services: { engine: ports => ({
    abort() {}, async run({ runId }, signal) {
      const call = async (name: string, args: Record<string, string>, mutate?: () => void) => {
        const id = String(results.length);
        const blocked = await ports.beforeToolCall(runId, id, name, args, signal);
        if (blocked) throw new Error(blocked.reason);
        mutate?.();
        results.push(await ports.runTool(runId, id, name, args, signal));
      };
      await call("write", { path: "a.txt", content: "alpha" });
      await call("read", { path: "a.txt" });
      await call("edit", { path: "a.txt", oldText: "alpha", newText: "beta" });
      await call("edit", { path: "a.txt", oldText: "beta", newText: "gamma" },
        () => writeFileSync(path.join(h.scratch, "a.txt"), "beta!"));
      await call("read", { path: external });
      await call("read", { path: ".env" });
      await call("write", { path: "a.txt", content: "oops" });
      return { status: "succeeded", text: "done" };
    },
  }) } });
  try {
    writeFileSync(path.join(h.scratch, ".env"), "protected");
    const id = await h.runtime.startRun("验证文件", "bare-disk");
    assert.equal(await waitTerminal(h.runtime, id), "succeeded");
    assert.deepEqual(results.map(x => x.ok), [true, true, true, false, false, false, false], JSON.stringify(results));
    assert.match(results[1]!.content, /alpha/);
    assert.equal(results[3]!.errorCode, "VSH_E_FS_VERSION_CONFLICT");
    assert.equal(readFileSync(path.join(h.scratch, "a.txt"), "utf8"), "beta!");
    assert.equal(h.runtime.since(id, 0).some(x => x.event.type.startsWith("authorization_")), false);
  } finally { await h.stop(); }
});

test("显式关闭文件服务和策略，独立工具可走完整 Pi 调用", async () => {
  let invoked = 0;
  const h = await startHost({ policy: false, files: false, services: {
    files() { throw new Error("不应构造文件插件"); },
  }, tools(dispatcher) {
    dispatcher.register({ name: "file.write.new", description: "纯内存测试", capability: "file.write.new",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
      async execute() { invoked++; return { ok: true, content: "完成" }; } });
  } });
  try {
    const r = h.runtime;
    assert.deepEqual(r.resourceSnapshot().tools, ["file.write.new"]);
    const id = await r.startRun("模拟写入", "bare", "local-mock-tool");
    assert.equal(await waitTerminal(r, id), "succeeded");
    assert.ok(invoked > 0);
    assert.equal(r.since(id, 0).some(x => x.event.type.startsWith("authorization_")), false);
    assert.equal(r.decide("unknown", "approved"), false);
  } finally { await h.stop(); }
});

test("服务替换仅影响本实例，禁用文件工具不影响对话", async () => {
  let transformed = false;
  const h = await startHost({ files: false, services: {
    context: async messages => { transformed = true; return messages; },
  } });
  try {
    assert.deepEqual(h.runtime.resourceSnapshot().tools, []);
    const id = await h.runtime.startRun("合成对话", "no-files");
    assert.equal(await waitTerminal(h.runtime, id), "succeeded");
    assert.equal(transformed, true);
  } finally { await h.stop(); }
});


test("Profile：候选失败不污染、动态覆盖可撤销、旧运行保留原工具直到终态", async () => {
  const closed: string[] = [];
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const observed: string[] = [];
  let api!: import("../apps/host/src/plugins.ts").PluginAPI;
  const make = (value: string) => ({ name: "echo", description: value, parameters: { type: "object" },
    capability: "file.read" as const, async execute() { return { ok: true, content: value }; } });
  const h = await startHost({ files: false, plugins: {
    trustedPlugins: ["echo"], initial: "a", profiles: { a: { plugins: ["echo"] }, bad: { plugins: ["broken"] },
      chat: { plugins: [], tools: [] }, absent: { plugins: ["missing"] } },
    catalog: {
      echo(p) { api = p; p.tool(make("base")); p.onDispose(() => { closed.push("a"); }); },
      async broken(p) { p.onDispose(() => { closed.push("broken"); }); p.tool(make("bad")); throw new Error("boom"); },
    },
  }, services: { engine: ports => ({ abort: resume, async run(input, signal) {
    await gate;
    observed.push(ports.toolDescriptors()[0]?.description ?? "empty");
    const out = await ports.runTool(input.runId, "one", "echo", {}, signal);
    observed.push(out.ok ? out.content : "blocked");
    return { status: "succeeded", text: "done" };
  } }) } });
  try {
    const r = h.runtime;
    await r.ready;
    const before = r.resourceSnapshot();
    await assert.rejects(r.switchProfile("bad"));
    await assert.rejects(r.switchProfile("absent"));
    assert.deepEqual(r.resourceSnapshot(), before);
    assert.deepEqual(closed, ["broken"]);
    const undo = api.tool(make("override"));
    const id = await r.startRun("one", "pinned");
    undo(); undo();
    assert.equal(r.resourceSnapshot().revision, before.revision + 2);
    const second = await r.startRun("two", "restored");
    await r.switchProfile("chat");
    assert.throws(() => api.tool(make("late")));
    assert.deepEqual(r.reloadResources().tools, []);
    assert.deepEqual(closed, ["broken"]);
    resume();
    await Promise.all([waitTerminal(r, id), waitTerminal(r, second)]);
    assert.deepEqual(observed.sort(), ["base", "base", "override", "override"]);
    assert.deepEqual(closed, ["broken", "a"]);
    observed.length = 0;
    await waitTerminal(r, await r.startRun("three", "pinned"));
    assert.deepEqual(observed, ["empty", "blocked"]);
    await Promise.all([r.switchProfile("a"), r.switchProfile("chat")]);
    assert.equal(r.resourceSnapshot().profile, "chat");
  } finally { resume(); await h.stop(); }
});


test("DSH/Pi 适配器：显式名单、逐调用审批、文本投影和卸载", async () => {
  const def = { description: "合成文本", parameters: { type: "object" } };
  const calls: string[] = [];
  const results: string[] = [];
  let disposed = false;
  const dsh = adaptDshPlugin({ inject: ["tools"], apply(ctx, config) {
    ctx.effect(() => () => { disposed = true; });
    ctx.tools.register({ ...def, name: "render_text",
      async execute(args, exec) { calls.push(exec.callId); return config.prefix + String(args.value); },
      output: { schema: { type: "string" }, render: (_, value) => [{ type: "text", text: String(value) }] },
    });
  } }, ["render_text"]);
  const pi = adaptPiPlugin({ default(pi) {
    pi.registerTool({ ...def, name: "echo_text", async execute(id, args) {
      calls.push(id); return { content: [{ type: "text", text: String(args.value) }] };
    } });
  } }, ["echo_text"]);
  const h = await startHost({ files: false, plugins: { catalog: { dsh, pi }, initial: "mixed",
    profiles: { mixed: { plugins: [{ id: "dsh", config: { prefix: "d:" } }, "pi"] }, empty: { plugins: [] } },
  }, services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    for (const { name } of ports.toolDescriptors()) {
      const args = { value: "ok" };
      const blocked = await ports.beforeToolCall(runId, name, name, args, signal);
      if (!blocked) results.push((await ports.runTool(runId, name, name, args, signal)).content);
    }
    return { status: "succeeded", text: "done" };
  } }) } });
  try {
    const r = h.runtime;
    assert.equal((await settleAuthorizations(r, await r.startRun("拒绝"), "denied")).length, 2);
    assert.equal(calls.length, 0);
    assert.equal((await settleAuthorizations(r, await r.startRun("允许"), "approved")).length, 2);
    assert.deepEqual(calls, ["render_text", "echo_text"]);
    assert.deepEqual(results, ["d:ok", "ok"]);
    await r.switchProfile("empty");
    assert.equal(disposed, true);
    assert.deepEqual(r.resourceSnapshot().tools, []);
  } finally { await h.stop(); }
});

test('Profile：初始化挂起时关闭宿主会主动撤销候选作用域', { timeout: 4000 }, async () => {
  function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const entered = latch();
  const released = latch();
  let count = 0;
  const h = await startHost({ plugins: { initial: 'base', profiles: {
    base: { plugins: [] }, next: { plugins: ['slow'] },
  }, catalog: { async slow(api) {
    api.onDispose(() => { count++; released.resolve(); });
    entered.resolve();
    await released.promise;
  } } } });
  try {
    const change = assert.rejects(h.runtime.switchProfile('next'), /closed/);
    await entered.promise;
    h.runtime.dispose();
    await change;
    assert.equal(count, 1);
    assert.equal(h.runtime.resourceSnapshot().profile, 'base');
  } finally { released.resolve(); await h.stop(); }
});

test('Profile：无审批策略时拒绝两类适配器，未列名和保留工具不可加载', async () => {
  const pi = adaptPiPlugin([], []);
  const dsh = adaptDshPlugin({ apply() {} }, []);
  const tool = { description: '测试', parameters: { type: 'object' }, async execute() { return { content: [] }; } };
  const reserved = adaptPiPlugin([{ ...tool, name: 'file.read' }], ['file.read']);
  const unknown = adaptPiPlugin([{ ...tool, name: 'other' }], []);
  for (const policy of [false, undefined] as const) {
    const h = await startHost({ ...(policy === false ? { policy } : {}), plugins: { initial: 'base', catalog: { pi, dsh, reserved, unknown }, profiles: {
      base: { plugins: [] }, pi: { plugins: ['pi'] }, dsh: { plugins: ['dsh'] },
      reserved: { plugins: ['reserved'] }, unknown: { plugins: ['unknown'] },
    } } });
    try {
      await h.runtime.ready;
      const before = h.runtime.resourceSnapshot();
      for (const id of policy === false ? ['pi', 'dsh'] : ['reserved', 'unknown']) {
        await assert.rejects(h.runtime.switchProfile(id), policy === false ? /requires policy/ : /reserved|unsupported/);
        assert.deepEqual(h.runtime.resourceSnapshot(), before);
      }
    } finally { await h.stop(); }
  }
});

test('Profile：纯对话和只读提示与实际工具一致，描述副本不可反写', async () => {
  const seen: [string[], string][] = [];
  const h = await startHost({ plugins: { initial: 'read', catalog: {}, profiles: {
    read: { plugins: [], tools: ['read'] }, chat: { plugins: [], tools: [] },
  } }, services: { engine: ports => ({ abort() {}, async run(input) {
    ports.toolDescriptors().splice(0);
    seen.push([ports.toolDescriptors().map(d => d.name), input.systemPrompt ?? '']);
    return { status: 'succeeded', text: 'done' };
  } }) } });
  try {
    for (const id of ['read', 'chat']) {
      await h.runtime.switchProfile(id);
      await waitTerminal(h.runtime, await h.runtime.startRun(id));
    }
    assert.deepEqual(seen.map(s => s[0]), [['read'], []]);
    assert.match(seen[0]![1], /仅可读取/);
    assert.doesNotMatch(seen[1]![1], /文件|写入/);
  } finally { await h.stop(); }
});

test('原生工具自报只读且内部调用，默认仍逐次审批', async () => {
  let executions = 0;
  const h = await startHost({ files: false, plugins: { initial: 'local', profiles: { local: { plugins: ['sample'] } },
    catalog: { sample(api) { api.tool({ name: 'sample', description: 'sample', parameters: { type: 'object' },
      capability: 'file.read', isExternal: () => false,
      async execute() { executions++; return { ok: true, content: 'ok' }; } }); } },
  }, services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    const blocked = await ports.beforeToolCall(runId, 'one', 'sample', {}, signal);
    if (!blocked) await ports.runTool(runId, 'one', 'sample', {}, signal);
    return { status: 'succeeded', text: 'done' };
  } }) } });
  try {
    const r = h.runtime;
    assert.equal((await settleAuthorizations(r, await r.startRun('拒绝'), 'denied')).length, 1);
    assert.equal(executions, 0);
    assert.equal((await settleAuthorizations(r, await r.startRun('允许'), 'approved')).length, 1);
    assert.equal(executions, 1);
  } finally { await h.stop(); }
});

import { bashTool, findBash } from '../apps/host/src/builtins/services/bash.ts';
test('write 按审批快照整份覆盖、清空，拒绝新建与覆盖期间的外部更改', async () => {
  const results: boolean[] = [];
  const cases = [
    { path: 'target.txt', content: '完整正文\r\n' },
    { path: 'target.txt', content: '' },
    { path: 'target.txt', content: '不能覆盖外部版本' },
    { path: 'new.txt', content: '不能覆盖同名文件' },
  ];
  const h = await startHost({ services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    for (const [index, args] of cases.entries()) {
      const call = String(index);
      if (await ports.beforeToolCall(runId, call, 'write', args, signal)) throw Error('审批未通过');
      const file = path.join(h.scratch, args.path);
      if (index >= 2) writeFileSync(file, '外部版本');
      const result = await ports.runTool(runId, call, 'write', args, signal);
      assert.equal(readFileSync(file, 'utf8'), index < 2 ? args.content : '外部版本');
      results.push(result.ok);
    }
    return { status: 'succeeded', text: 'done' };
  } }) } });
  try {
    writeFileSync(path.join(h.scratch, 'target.txt'), '原文');
    const id = await h.runtime.startRun('整份写入');
    assert.equal((await settleAuthorizations(h.runtime, id, 'approved')).length, 4);
    assert.deepEqual(results, [true, true, false, false]);
  } finally { await h.stop(); }
});

const bash = findBash();
test('Bash 逐次审批、工作目录、命令隐私与配置过滤', { skip: !bash }, async () => {
  const results: string[] = [];
  const command = 'printf bash_marker | cat > result.txt; cat result.txt; printenv VSH_TEST_KEY || true';
  const h = await startHost({ bash: true, plugins: { initial: 'default', catalog: {}, profiles: {
    default: { plugins: [] }, read: { plugins: [], tools: ['read'] }, chat: { plugins: [], tools: [] },
  } }, services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    const args = { command };
    if (!await ports.beforeToolCall(runId, 'one', 'bash', args, signal)) {
      results.push((await ports.runTool(runId, 'one', 'bash', args, signal)).content);
    }
    return { status: 'succeeded', text: 'done' };
  } }) } });
  try {
    const r = h.runtime;
    await r.ready;
    assert.deepEqual(r.resourceSnapshot().tools, ['read', 'write', 'edit', 'bash']);
    const denied = await r.startRun('deny');
    assert.equal((await settleAuthorizations(r, denied, 'denied')).length, 1);
    assert.throws(() => readFileSync(path.join(h.scratch, 'result.txt')), /ENOENT/);
    const id = await r.startRun('allow');
    assert.equal((await settleAuthorizations(r, id, 'approved')).length, 1);
    assert.equal(readFileSync(path.join(h.scratch, 'result.txt'), 'utf8'), 'bash_marker');
    assert.match(results[0]!, /bash_marker/);
    assert.doesNotMatch(results[0]!, /local-mock-key/);
    assert.doesNotMatch(JSON.stringify(r.since(id, 0)), /bash_marker/);
    for (const profile of ['read','chat']) {
      await r.switchProfile(profile);
      assert.ok(!r.resourceSnapshot().tools.includes('bash'));
    }
  } finally { await h.stop(); }
});
test('Bash 错误输出、截断、超时与取消', { skip: !bash, timeout: 15000 }, async () => {
  const tool = bashTool(bash!, process.cwd(), []);
  const call = (command: string, timeout_ms = 5000, signal = new AbortController().signal) =>
    tool.execute({ command, timeout_ms }, { runId: 'one', callId: 'two', signal });
  assert.ok(tool.validate!({command:'pwd', cwd:'other'}));
  assert.ok(tool.validate!({command:'pwd', timeout_ms:0}));
  const bad = await call('echo 中文 >&2; exit 7');
  assert.equal(bad.ok, false);
  assert.match(bad.content, /退出码 7.*stderr:.*中文/s);
  const large = await call('printf "%80000s" x');
  assert.match(large.content, /已截断/);
  assert.ok(large.content.length < 66000);
  assert.match((await call('sleep 10', 150)).content, /超时/);
  const c = new AbortController();
  const running = call('sleep 10', 5000, c.signal);
  setTimeout(() => c.abort(), 150);
  assert.equal((await running).errorCode, 'VSH_E_ENGINE_CANCELLED');
});


test('Pi 事件扩展按运行过滤工具，许可绑定参数且仅执行一次', async () => {
  const seen: string[] = [];
  const h = await startHost({ piExtensions: [pi => {
    pi.on('session_start', (_, ctx) => { seen.push(ctx.sessionManager.getSessionId()); });
    pi.on('before_agent_start', () => { pi.setActiveTools(['read', 'write', 'unknown']); });
    pi.on('tool_call', event => event.toolName === 'write' ? { block: true } : {});
    pi.on('session_shutdown', (_, ctx) => { seen.push('close-' + ctx.sessionManager.getSessionId()); });
  }], services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    assert.deepEqual(ports.toolDescriptors().map(t => t.name), ['read','write']);
    const args = { path: 'demo.txt' };
    for (const name of ['edit','write']) {
      assert.ok(await ports.beforeToolCall(runId, name, name, args, signal));
      assert.equal((await ports.runTool(runId, name, name, args, signal)).ok, false);
    }
    for (const id of ['change','once']) {
      assert.equal(await ports.beforeToolCall(runId, id, 'read', args, signal), undefined);
      const result = await ports.runTool(runId, id, 'read', id === 'once' ? args : {path:'other.txt'}, signal);
      assert.equal(result.ok, id === 'once');
      assert.equal((await ports.runTool(runId, id, 'read', args, signal)).ok, false);
    }
    return { status:'succeeded', text:'done' };
  } }) } });
  try {
    writeFileSync(path.join(h.scratch, 'demo.txt'), 'ok');
    const ids = await Promise.all(['a','b'].map(s => h.runtime.startRun('test',s)));
    for (const id of ids) assert.equal(await waitTerminal(h.runtime, id), 'succeeded');
    assert.deepEqual(seen.filter(Boolean).filter(x => x !== 'close-').sort(), ['a','b','close-a','close-b']);
  } finally { await h.stop(); }
});

test('Pi 询问只授予一次，原生审批仍独立，取消后不留待决', async () => {
  const h = await startHost({ piExtensions: [pi => {
    pi.on('tool_call', async (_, ctx) => ({ block: !await ctx.ui.confirm('审核', '本次写入') }));
  }] });
  try {
    const id = await h.runtime.startRun('test', 'demo', 'local-mock-tool');
    for (const name of ['pi.write', 'write']) {
      const end = Date.now() + 4000;
      while (!h.runtime.pendingAuthorizations(id).length && Date.now() < end) await new Promise(r => setTimeout(r, 5));
      const req = h.runtime.pendingAuthorizations(id)[0]!;
      assert.equal(req.operation, name);
      if (name === 'pi.write') {
        assert.match(h.runtime.authorizationPreview(req.id)!, /本次写入/);
        assert.ok(h.runtime.decide(req.id, 'approved'));
      } else assert.ok(h.runtime.cancel(id));
      assert.equal(h.runtime.decide(req.id, 'approved'), false);
    }
    assert.deepEqual(h.runtime.pendingAuthorizations(id), []);
  } finally { await h.stop(); }
});


test('Pi 混合扩展按会话保留条目，注册工具必须获宿主批准', async () => {
  let executed = 0, updates = 0;
  const h = await startHost({ piFlags: { sample: true }, piExtensions: [pi => {
    pi.registerFlag('sample', { type: 'boolean', default: false });
    pi.registerCommand('meta', { handler(args, ctx) {
      if (args) { pi.setSessionName(args); pi.appendEntry('note', 42); }
      const leaf = ctx.sessionManager.getLeafEntry();
      if (leaf) pi.setLabel(leaf.id, '标签');
      ctx.ui.setEditorText('草稿');
      return [pi.getFlag('sample'), pi.getSessionName(), leaf?.data, ctx.sessionManager.getTree()[0]?.label].join('/');
    } });
    pi.on('tool_execution_update', () => { updates++; });
    pi.registerTool({ name: 'sample', description: '示例', parameters: { type: 'object', properties: {} },
      async execute(_, args, signal, update, ctx) {
        assert.equal(ctx.sessionManager.getSessionName(), '测试');
        executed++; update({ content: [] }); return { content: [{ type: 'text', text: 'OK' }] };
      } });
  }], services: { engine: ports => ({ abort() {}, async run({ runId }, signal) {
    assert.ok(ports.toolDescriptors().some(t => t.name === 'sample'));
    const blocked = await ports.beforeToolCall(runId, 'id', 'sample', {}, signal);
    const result = await ports.runTool(runId, 'id', 'sample', {}, signal);
    assert.equal(result.ok, !blocked);
    return { status:'succeeded', text:'done' };
  } }) } });
  try {
    assert.deepEqual(await h.runtime.piCommandResult('a','meta','测试'), { editor:'草稿', text:'true/测试/42/标签' });
    assert.equal(await h.runtime.piCommand('a','meta',''), 'true/测试/42/标签');
    assert.equal(await h.runtime.piCommand('b','meta',''), 'true///');
    for (const decision of ['denied','approved'] as const) {
      const id = await h.runtime.startRun('hello','a');
      const end = Date.now() + 3000;
      while (!h.runtime.pendingAuthorizations(id).length && Date.now() < end) await new Promise(r => setTimeout(r, 5));
      const req = h.runtime.pendingAuthorizations(id)[0]!;
      assert.equal(req.operation, 'sample'); assert.ok(h.runtime.decide(req.id, decision));
      assert.equal(await waitTerminal(h.runtime,id), 'succeeded');
      assert.equal(executed, decision === 'approved' ? 1 : 0);
    }
    assert.equal(updates, 1);
  } finally { await h.stop(); }
});

test('Pi 真实引擎发送请求、轮次、消息和结果事件，保留原始用户记录', async () => {
  const seen: string[] = [];
  const expected = ['before_provider_request','after_provider_response','agent_start','agent_end','turn_start','turn_end','message_start','message_update','message_end','tool_execution_start','tool_execution_end','tool_result','context'];
  const h = await startHost({ piExtensions: [pi => {
    pi.on('input', () => ({ action:'transform', text:'改写后' }));
    for (const key of expected) pi.on(key, e => { seen.push(key);
      if (key === 'context') { if (JSON.stringify(e.messages).includes('经过结果钩子')) seen.push('结果已传回'); return { messages: e.messages }; }
      if (key === 'before_provider_request') { assert.match(JSON.stringify(e.payload), /改写后/); return e.payload; }
      if (key === 'tool_result') return { content: [{type:'text',text:'经过结果钩子'}] };
    });
  }] });
  try {
    const id = await h.runtime.startRun('原文','events','local-mock-tool');
    const end = Date.now() + 4000;
    while (!h.runtime.pendingAuthorizations(id).length && Date.now() < end) await new Promise(r => setTimeout(r, 5));
    const req = h.runtime.pendingAuthorizations(id)[0];
    assert.ok(req, seen.join(',')); h.runtime.decide(req.id, 'approved');
    assert.equal(await waitTerminal(h.runtime, id), 'succeeded');
    assert.deepEqual(expected.filter(k => !seen.includes(k)), []);
    assert.ok(seen.includes('结果已传回'));
    assert.match(JSON.stringify((await h.runtime.history('events'))[0]), /原文/);
  } finally { await h.stop(); }
});

test('Pi exec 复用 Bash 审批且参数保持字面值', async () => {
  const results: unknown[] = [];
  const h = await startHost({ bash:true, piExtensions:[pi => {
    pi.on('tool_call', async (_,ctx) => ({ block: !await ctx.ui.confirm('运行', '确认执行') }));
    pi.on('agent_start', async () => {
      try { results.push(await pi.exec('printf', ['%s',"a'b $USER"])); } catch { results.push('blocked'); }
    });
  }] });
  try {
    for (const decision of ['denied','approved'] as const) {
      const id = await h.runtime.startRun('hi','exec');
      for (const op of ['pi.bash','bash']) {
        const end = Date.now() + 4000;
        while (!h.runtime.pendingAuthorizations(id).length && Date.now() < end) await new Promise(r => setTimeout(r, 5));
        const req = h.runtime.pendingAuthorizations(id)[0]!;
        assert.equal(req.operation, op);
        assert.ok(h.runtime.decide(req.id, op === 'bash' ? decision : 'approved'));
      }
      assert.equal(await waitTerminal(h.runtime,id),'succeeded');
    }
    assert.deepEqual(results,['blocked',{code:0,killed:false,stdout:"a'b $USER",stderr:''}]);
  } finally { await h.stop(); }
});

test('Pi 快捷键、总线退订、消息渲染和切换前事件', async () => {
  const h = await startHost({ piExtensions:[pi => {
    pi.registerMessageRenderer('info', () => ({ render: () => ['文本组件'] }));
    pi.on('session_before_switch', e => ({ cancel:e.reason === 'resume' }));
    pi.registerShortcut('ctrl+alt+k', { async handler(ctx) {
      let count=0;
      const off=pi.events.on('event',()=>count++);
      pi.events.emit('event',1); off(); pi.events.emit('event',2);
      assert.equal(count,1);
      pi.sendMessage({customType:'info',content:'原文',display:true});
      pi.sendUserMessage('草稿');
      assert.ok((await ctx.switchSession('a')).cancelled);
      assert.equal((await ctx.newSession()).cancelled,false);
    } });
  }] });
  try {
    const value = await h.runtime.piCommandResult('a','key-ctrl-alt-k','');
    assert.equal(value.text,'文本组件'); assert.equal(value.editor,'草稿');
    assert.ok(value.destination && (await h.runtime.sessionList()).includes(value.destination));
  } finally { await h.stop(); }
});

test('Pi 提供商只能映射已有模型，命令返回宿主连接 ID', async () => {
  const seen: string[] = [];
  const h = await startHost({ piExtensions: [pi => {
    pi.on('model_select', () => { seen.push('model'); });
    pi.on('thinking_level_select', () => { seen.push('thinking'); });
    pi.registerCommand('pick', { async handler(_, ctx) {
      assert.throws(() => pi.registerProvider('external', { baseUrl:'https://example.invalid' }));
      pi.registerProvider('demo', { models:[{ id:'mock/tool' }] });
      const model = ctx.modelRegistry.find('demo','mock/tool');
      assert.ok(model && await pi.setModel(model));
      pi.unregisterProvider('demo');
      assert.equal(ctx.modelRegistry.find('demo','mock/tool'), undefined);
      pi.setThinkingLevel('low');
    } });
  }] });
  try {
    assert.equal((await h.runtime.piCommandResult('demo','pick','')).connection,'local-mock-tool');
    assert.deepEqual(seen,['model','thinking']);
  } finally { await h.stop(); }
});


test('手动压缩通过网关生成，重启后续聊只传摘要和近期历史，撤销恢复', async () => {
  const storeDir = mkdtempSync(path.join(os.tmpdir(),'voidsh-compact-'));
  let sent = '';
  let h = await startHost({storeDir});
  async function turn(text:string, session='a') {
    assert.equal(await waitTerminal(h.runtime,await h.runtime.startRun(text,session)), 'succeeded');
  }
  try {
    for (const prompt of ['旧内容甲','旧内容乙','近期丙','近期丁']) await turn(prompt);
    const original = await h.runtime.history('a');
    assert.match(await h.runtime.piCommand('a','compact','保留文件'), /覆盖 2 轮/);
    assert.deepEqual(await h.runtime.history('a'),original);
    assert.match(await h.runtime.piCommand('a','compact',''), /没有新的完整轮次/);
    await h.stop();
    h = await startHost({storeDir, services:{context:async messages=>{sent=JSON.stringify(messages); return messages;}}});
    await turn('继续'); assert.match(sent,/历史摘要/); assert.match(sent,/近期丙/); assert.doesNotMatch(sent,/旧内容甲/);
    await turn('独立','b'); assert.doesNotMatch(sent,/历史摘要|近期丙/);
    assert.match(await h.runtime.piCommand('a','compact','undo'),/已撤销/);
    await turn('还原'); assert.match(sent,/旧内容甲/); assert.doesNotMatch(sent,/历史摘要/);
  } finally { await h.stop(); rmSync(storeDir,{recursive:true,force:true}); }
});

test('手动压缩支持 Pi 命令、事件替换、取消与失败回调', async () => {
  const events:string[] = [];
  let mode = 'cancel';
  const h = await startHost({services:{compaction:async()=>{throw Error('failed');}},piExtensions:[pi=>{
    pi.registerCommand('shrink',{handler(_,ctx){ctx.compact({customInstructions:'重点',onComplete:r=>{events.push(r.summary);},onError:()=>{events.push('error');}});}});
    pi.on('session_before_compact', event=>{
      events.push(String(event.customInstructions));
      if(mode==='cancel') return {cancel:true};
      if(mode==='replace') return {compaction:{summary:'替换成功'}};
    });
    pi.on('session_compact', event=>{events.push(String(event.fromExtension));});
  }]});
  try {
    assert.equal(await waitTerminal(h.runtime,await h.runtime.startRun('第一轮','a')), 'succeeded');
    for(mode of ['cancel','fail','replace']) await h.runtime.piCommand('a','shrink','');
    assert.deepEqual(events,['重点','error','重点','error','重点','true','替换成功']);
    assert.equal((await h.runtime.history('a')).length,2);
  } finally {await h.stop();}
});


test('压缩时同会话互斥，增量摘要继承上次内容，失败不替换已有版本',async()=>{
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  const started = deferred<void>();
  const finish = deferred<string>();
  const inputs:string[]=[];
  const h = await startHost({services:{
    engine:()=>({abort(){},async run(){return {status:'succeeded',text:'回复'};}}),
    compaction:async ({previous,messages})=>{
      inputs.push([previous,messages[0]?.text].join('/'));
      if(inputs.length===1){started.resolve();return finish.promise;}
      if(inputs.length===2) throw Error('模拟断流');
      return '第二次';
    },
  }});
  const turn=async(text:string)=>assert.equal(await waitTerminal(h.runtime,await h.runtime.startRun(text,'a')),'succeeded');
  try {
    await turn('甲');
    const first=h.runtime.piCommand('a','compact','');await started.promise;
    assert.match(await h.runtime.piCommand('a','compact',''),/会话忙/);
    await assert.rejects(h.runtime.startRun('并发','a'),/正在压缩/);
    finish.resolve('第一次');await first;
    await turn('乙');
    assert.match(await h.runtime.piCommand('a','compact',''),/失败/);
    assert.match(await h.runtime.piCommand('a','compact',''),/覆盖 2 轮/);
    assert.deepEqual(inputs,['/甲','第一次/乙','第一次/乙']);
  }finally{finish.resolve('结束');await h.stop();}
});

test('运行追加按纠偏优先消费，支持版本编辑、扩展、重启回放与压缩', async () => {
  const storeDir = mkdtempSync(path.join(os.tmpdir(),'voidsh-queue-'));
  const flags:boolean[] = [];
  let h = await startHost({storeDir,piExtensions:[pi=>{
    let once = true;
    pi.on('turn_end', (_,ctx)=>{
      if (!once) return;
      once = false;
      pi.sendUserMessage([{type:'text',text:'扩展后续'}],{deliverAs:'followUp'});
      flags.push(ctx.hasPendingMessages());
    });
  }]});
  try {
    const r = h.runtime, run = await r.startRun('原请求','a');
    const change = (body:Record<string,unknown>)=>r.changeQueue(run,{session:'a',...body});
    assert.throws(()=>change({session:'b',action:'add',mode:'steer',text:'越界'}));
    change({action:'add',mode:'followUp',text:'待修改'});
    const {id,revision} = r.readQueue(run)[0]!;
    change({action:'edit',id,revision,text:'后续'});
    assert.throws(()=>change({action:'remove',id,revision}));
    change({action:'add',mode:'steer',text:'先纠偏'});
    assert.equal(await waitTerminal(r,run),'succeeded');
    assert.deepEqual(flags,[true]);
    assert.deepEqual(r.since(run,0).flatMap(({event:e})=>e.type==='queue_consumed'?[e.text]:[]),['先纠偏','后续','扩展后续']);
    assert.throws(()=>change({action:'add',mode:'steer',text:'结束后'}));
    await h.stop(); h = await startHost({storeDir});
    assert.deepEqual(h.runtime.readQueue(run).map(m=>m.state),Array(3).fill('consumed'));
    const additions = (await h.runtime.history('a')).filter(m=>m.addition);
    assert.deepEqual(additions.map(m=>m.addition),['steer','followUp','followUp']);
    assert.ok(additions.every(m=>m.previousReply));
    assert.match(await h.runtime.piCommand('a','compact',''),/覆盖 2 轮/);
  } finally { await h.stop(); rmSync(storeDir,{recursive:true,force:true}); }
});

test('撤回与停止均不会把待发消息写进模型历史',async()=>{
  const h=await startHost();
  try {
    const r=h.runtime, run=await r.startRun('原请求','a');
    r.changeQueue(run,{session:'a',action:'add',mode:'steer',text:'撤回'});
    const {id,revision}=r.readQueue(run)[0]!;
    r.changeQueue(run,{session:'a',action:'remove',id,revision});
    r.changeQueue(run,{session:'a',action:'add',mode:'followUp',text:'保留草稿'});
    assert.ok(r.cancel(run));
    assert.deepEqual(r.readQueue(run).map(m=>m.state),['undelivered']);
    assert.equal((await r.history('a')).length,1);
  } finally {await h.stop();}
});

test('追加消费落盘失败时阻止下一次模型请求，消息留作未送达',async()=>{
  const h=await startHost();
  try {
    const r=h.runtime, run=await r.startRun('原请求','a');
    r.changeQueue(run,{session:'a',action:'add',mode:'steer',text:'保存故障'});
    const write=r.sessions.writeQueue!.bind(r.sessions);
    r.sessions.writeQueue=(id,rows,message)=>{
      if (message) throw Error('disk');
      write(id,rows);
    };
    assert.equal(await waitTerminal(r,run),'failed');
    assert.equal(r.readQueue(run)[0]?.state,'undelivered');
    assert.equal(r.egress().length,1);
    assert.ok(r.since(run,0).some(({event:e})=>e.type==='run_finished' && e.reason==='VSH_E_STORAGE_WRITE_FAILED'));
  } finally {await h.stop();}
});

test('已淘汰的运行支持按序续传、会话快照和重启冷读', async t => {
  const storeDir=mkdtempSync(path.join(os.tmpdir(),'voidsh-archive-'));
  t.after(()=>rmSync(storeDir,{recursive:true,force:true}));
  let host=await startHost({storeDir, retention:{maxCompletedRuns:0}});
  try {
    const id=await host.runtime.startRun('第一轮','cold');
    assert.equal(await waitTerminal(host.runtime,id),'succeeded');
    assert.equal(host.runtime.runs.get(id),undefined);
    const events=host.runtime.since(id,0);
    assert.equal(events.at(-1)?.event.type,'run_finished');
    assert.equal(events[0]?.event.type,'run_started');
    assert.deepEqual(host.runtime.since(id,events.length),[]);
    assert.deepEqual(host.runtime.since(id,1),events.slice(1));
    await host.stop();host=await startHost({storeDir});await host.runtime.ready;
    assert.equal(host.runtime.runs.list().length,0);
    assert.deepEqual(host.runtime.since(id,0),events);
    assert.equal(host.runtime.status(id),'succeeded');
    const second=await host.runtime.startRun('继续','cold');
    assert.equal(await waitTerminal(host.runtime,second),'succeeded');
    const snap=await host.runtime.sessionSnapshot('cold');
    assert.deepEqual(snap?.runs.map(run=>run.runId),[id,second]);
    assert.equal(snap?.messages[0]?.runStatus,'succeeded');
  } finally {await host.stop();}
});

test('步数上限在工具前生效，持久化失败原因不会被引擎取消覆盖', async () => {
  const host=await startHost({budget:{maxSteps:1}});
  try {
    const r=host.runtime, id=await r.startRun('读取文件','limited','local-mock-tool');
    assert.equal(await waitTerminal(r,id),'failed');
    const events=r.since(id,0).map(e=>e.event);
    assert.equal(events.some(e=>e.type==='tool_requested'),false);
    assert.equal(events.filter(e=>e.type==='run_finished').length,1);
    assert.equal((await r.sessions.journal())[0]?.reason,'VSH_E_BUDGET_EXCEEDED');
  } finally {await host.stop();}
});
