import assert from "node:assert/strict";
import { test } from "node:test";
import { RunRegistry } from "@voidsh/core";
import type { RunUsage, SequencedEvent } from "@voidsh/contracts";

function end(runs: RunRegistry, usage?: RunUsage, tool = false) {
  return runs.publish("r", { type: "message_end", runId: "r", messageId: "m",
    stopReason: tool ? "toolUse" : "stop", ...(usage ? { usage } : {}) });
}

function terminal(runs: RunRegistry) {
  const stream = runs.since("r", 0);
  assert.equal(stream.filter(({ event }) => event.type === "run_finished").length, 1);
  const event = stream.at(-1)!.event;
  assert.equal(event.type, "run_finished");
  return event;
}

test("终态窗口按最后访问淘汰整条，活跃运行与 list 顺序不受影响", () => {
  const runs = new RunRegistry(undefined, { maxCompletedRuns: 2, maxCompletedEvents: 4 });
  runs.create("active", "s");
  for (const id of ["a", "b", "c", "d"]) {
    runs.create(id, "s", 10);
    if (id === "c") runs.since("a", 0);
    if (id === "d") runs.get("a");
    runs.finish(id, "succeeded");
  }
  assert.deepEqual(runs.list().map((r) => r.runId), ["active", "a", "d"]);
  assert.equal(runs.budget("b"), undefined);
  runs.create("big", "s");
  for (let i = 0; i < 4; ++i) runs.publishNotice("info", "VSH_E_TOOL_FAILED", "big");
  runs.finish("big", "succeeded");
  assert.deepEqual(runs.list().map((r) => r.runId), ["active"]);
  runs.finish("active", "succeeded");
  assert.deepEqual(runs.evictCompleted({ maxCompletedEvents: 0 }), ["active"]);
});

test("持久化钩子重入取消时，实时订阅仍先看到触发取消的事件", () => {
  const saved: SequencedEvent[] = [], live: SequencedEvent[] = [];
  const runs = new RunRegistry((_s, _event, entry) => {
    saved.push(entry);
    if (entry.seq === 1) runs.cancel("r");
  });
  runs.create("r", "s");
  runs.observe("r", (entry) => live.push(entry));
  assert.equal(end(runs).seq, 1);
  assert.deepEqual(live.map((entry) => entry.seq), [1, 2, 3]);
  assert.deepEqual(live, saved);
  assert.equal(terminal(runs).status, "cancelled");
});

test("打满派发批次后，直到微任务推完终态才允许淘汰", async () => {
  const runs = new RunRegistry(undefined, { maxCompletedRuns: 0 });
  runs.create("r", "s");
  const live: SequencedEvent[] = [];
  runs.observe("r", (entry) => {
    live.push(entry);
    if (entry.seq < 17) runs.publishNotice("info", "VSH_E_TOOL_FAILED", "r");
  });
  runs.publishNotice("info", "VSH_E_TOOL_FAILED", "r");
  runs.cancel("r");
  const history = runs.since("r", 0);
  assert.equal(history.length, 19);
  assert.equal(live.length, 16);
  assert.deepEqual(runs.evictCompleted(), []);
  await Promise.resolve();
  assert.deepEqual(live, history);
  assert.equal(runs.observerCount(), 0);
  assert.equal(runs.get("r"), undefined);
});

test("token 仅累计有效已知量；超额先占终态，再收审批、传播取消、按序推送同一对象", () => {
  const saved: SequencedEvent[] = [], live: SequencedEvent[] = [], races: boolean[] = [];
  const runs = new RunRegistry((_s, _event, entry) => saved.push(entry), {
    onBudget(runId) {
      races.push(runs.finish(runId, "succeeded"));
      runs.publish(runId, { type: "authorization_decided", runId, requestId: "q", decision: "denied" });
    },
  });
  const record = runs.create("r", "s", 10);
  record.abort.signal.addEventListener("abort", () => races.push(runs.cancel("r"), runs.finish("r", "succeeded")));
  runs.observe("r", (entry) => {
    live.push(entry);
    if (entry.seq === 5) races.push(runs.finish("r", "succeeded"));
  });
  assert.equal(runs.budget("r"), 10);
  for (const usage of [undefined, { totalTokens: NaN }, { totalTokens: -1 }, { totalTokens: 7, inputTokens: 6 }]) {
    assert.equal(runs.beforeStep("r"), true);
    end(runs, usage, true);
    assert.equal(record.terminal, false);
  }
  assert.equal(runs.beforeStep("r"), true);
  assert.equal(end(runs, { totalTokens: 4, inputTokens: 2, outputTokens: 2 }).seq, 5);
  assert.deepEqual(races, [false, false, false, false]);
  assert.equal(record.abort.signal.aborted, true);
  assert.equal(runs.beforeStep("r"), false);
  assert.equal(end(runs).accepted, false);
  assert.deepEqual(saved.slice(4).map(({ event }) => event.type), ["message_end", "authorization_decided", "notice", "run_finished"]);
  assert.deepEqual(saved, runs.since("r", 0));
  assert.equal(live.length, saved.length);
  live.forEach((entry, i) => assert.equal(entry, saved[i]));
  assert.deepEqual(terminal(runs), { type: "run_finished", runId: "r", status: "failed", reason: "VSH_E_BUDGET_EXCEEDED",
    usage: { totalTokens: 11, inputTokens: 8, outputTokens: 2 }, steps: 5 });
});

test("未知用量不误杀；刚好达限可正常结束，不能再启动工具或下一步", () => {
  for (const mode of ["unknown", "exact", "next", "tool", "token-tool"]) {
    const runs = new RunRegistry();
    const record = runs.create("r", "s", { maxSteps: mode === "token-tool" ? 2 : 1, maxTokens: 5 });
    assert.equal(runs.beforeStep("r"), true);
    end(runs, mode === "unknown" || mode === "tool" ? undefined : { totalTokens: 5 }, mode.endsWith("tool"));
    if (mode === "next") assert.equal(runs.beforeStep("r"), false);
    const success = mode === "unknown" || mode === "exact";
    assert.equal(runs.finish("r", "succeeded"), success);
    assert.equal(record.abort.signal.aborted, !success);
    assert.equal(terminal(runs).steps, 1);
    if (mode === "unknown") assert.equal(terminal(runs).usage, undefined);
  }
});

test("独立超时中断挂起任务，正常结束和取消均撤销定时器", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 0);
  const fired: string[] = [];
  const runs = new RunRegistry(undefined, { onBudget(id) { fired.push(id); throw new Error("broken hook"); } });
  const record = runs.create("r", "s");
  t.mock.timers.tick(500);
  assert.equal(runs.armBudget("r", { timeoutMs: 10 }), true);
  assert.equal(runs.armBudget("r", { timeoutMs: 20 }), false);
  runs.create("done", "s", { timeoutMs: 1000 });
  runs.finish("done", "succeeded");
  runs.create("cancel", "s", { timeoutMs: 1000 });
  runs.cancel("cancel");
  t.mock.timers.tick(9);
  assert.equal(record.terminal, false);
  t.mock.timers.tick(1);
  assert.equal(record.abort.signal.aborted, true);
  assert.equal(terminal(runs).reason, "VSH_E_BUDGET_EXCEEDED");
  t.mock.timers.tick(1000);
  assert.deepEqual(fired, ["r"]);
  assert.equal(runs.observerFailures, 1);
});

test("停表前先核对单调时钟，不能被未派发的定时器绕过；落库阶段不再计时", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs = new RunRegistry();
  runs.create("r", "s", { timeoutMs: 10 });
  runs.create("other", "s", { timeoutMs: 10 });
  now = 9;
  runs.stopClock("other");
  now = 10;
  runs.stopClock("r");
  assert.equal(terminal(runs).reason, "VSH_E_BUDGET_EXCEEDED");
  now = 200;
  t.mock.timers.tick(200);
  assert.equal(runs.finish("other", "succeeded"), true);
});

test("拒绝无效预算、定时器溢出，绑定后不读取外部可变引用", () => {
  const runs = new RunRegistry();
  assert.throws(() => runs.create("r", "s", { timeoutMs: 2 ** 31 }), RangeError);
  runs.create("r", "s");
  assert.equal(runs.armBudget("r", { maxSteps: 0 }), false);
  const budget = { maxSteps: 1 };
  assert.equal(runs.armBudget("r", budget), true);
  budget.maxSteps = 50;
  assert.equal(runs.beforeStep("r"), true);
  assert.equal(runs.beforeStep("r"), false);
  assert.equal(terminal(runs).reason, "VSH_E_BUDGET_EXCEEDED");
});
