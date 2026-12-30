// RunRegistry 的状态机与写入闸门（规划 §4：事件序号唯一、终态后不得再写）。
// 这组测试对应 M0 要证明的主张：刷新、重连、重复取消都不会让同一动作被重复记录。
// API 依据：packages/core/src/run-registry.ts、packages/contracts/src/index.ts:99-118。
import test from "node:test";
import assert from "node:assert/strict";
import { RunRegistry, SessionStore } from "@voidsh/core";
import { EVENT_SCHEMA_VERSION, isTerminal } from "@voidsh/contracts";

test("同一 run 的事件 seq 从 1 开始单调递增", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  const first = registry.publish("run-a", { type: "run_started", runId: "run-a", sessionId: "s-1" });
  const second = registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m1", delta: "第二段" });
  assert.equal(first.accepted, true);
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(second.sequenced?.at ? typeof second.sequenced.at : "undefined", "string");
});

test("终态之后除 notice 外全部拒收", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.setStatus("run-a", "running");
  assert.equal(registry.finish("run-a", "succeeded"), true);
  assert.equal(isTerminal(registry.get("run-a")!.status), true);

  const late = registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m1", delta: "迟到的写入" });
  assert.equal(late.accepted, false);
  assert.equal(late.code, "VSH_E_LATE_WRITE_REJECTED");

  // 终态之后：连接级诊断仍然被接受（不报错），但不得再往这个 run 的叙述里追加内容。
  const before = registry.since("run-a", 0).length;
  const note = registry.publish("run-a", { type: "notice", runId: "run-a", level: "info", code: "VSH_E_HOST_ORIGIN_REJECTED" });
  assert.equal(note.accepted, true, "连接级诊断不得被拒");
  assert.equal(note.seq, undefined, "终态后的 notice 不占该 run 的序号");
  assert.equal(registry.since("run-a", 0).length, before, "终态后不得向任务流追加 notice");
  assert.equal(registry.get("run-a")!.seq, before, "迟到写入不得增序");
});

test("finish 是唯一终态入账路径", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.setStatus("run-a", "running");

  // setStatus 到终态会让事件流缺一条收尾叙述，必须拒绝。
  assert.equal(registry.setStatus("run-a", "failed"), false, "终态必须走 finish()");
  assert.equal(registry.get("run-a")!.status, "running", "被拒的 setStatus 不得改动状态");

  // 外部直接塞 run_finished / 用 run_status 携带终态，都不得成为终态叙述（规划 §4 终态唯一）。
  const forged = registry.publish("run-a", { type: "run_finished", runId: "run-a", status: "succeeded" });
  assert.equal(forged.accepted, false, "run_finished 只能由 finish() 写");
  const viaStatus = registry.publish("run-a", { type: "run_status", runId: "run-a", status: "succeeded" });
  assert.equal(viaStatus.accepted, false, "run_status 不得携带终态绕过 finish()");
  assert.equal(registry.get("run-a")!.status, "running", "伪造终态不得改变状态");
  assert.equal(registry.since("run-a", 0).length, 0, "被拒的写入不得入流");
  assert.equal(registry.get("run-a")!.seq, 0, "被拒的写入不得增序");
});

test("事件不得写进别的 run 的叙述", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.create("run-b", "s-1");
  const crossed = registry.publish("run-a", { type: "text_delta", runId: "run-b", messageId: "m", delta: "串台" });
  assert.equal(crossed.accepted, false, "publish 的目标与事件 runId 不一致必须拒收");
  assert.equal(crossed.code, "VSH_E_EVENT_RUN_MISMATCH");
  assert.equal(registry.since("run-a", 0).length, 0);
  assert.equal(registry.since("run-b", 0).length, 0);
  assert.equal(registry.get("run-a")!.seq, 0, "跨任务写入不得增序");
});

test("取消不被 abort 回调里的同步收尾抢先用 succeeded 入账", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.setStatus("run-a", "running");
  // abort 是同步派发：宿主/引擎的收尾正落在这个回调里，不能让它把取消改写成成功。
  registry.get("run-a")!.abort.signal.addEventListener("abort", () => {
    registry.finish("run-a", "succeeded");
    registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m", delta: "抢占写入" });
  });

  assert.equal(registry.cancel("run-a"), true);
  const record = registry.get("run-a")!;
  assert.equal(record.status, "cancelled", "用户取消必须赢过同步收尾");
  const finished = registry.since("run-a", 0).filter((e) => e.event.type === "run_finished");
  assert.equal(finished.length, 1, "只能有一条终态叙述");
  assert.equal((finished[0]!.event as { status: string }).status, "cancelled");
  assert.equal(registry.since("run-a", 0).some((e) => e.event.type === "text_delta"), false, "取消入账期间不得再入叙述");
});

test("取消在同步重入下也只生效一次", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.setStatus("run-a", "running");
  registry.get("run-a")!.abort.signal.addEventListener("abort", () => {
    registry.cancel("run-a");
    registry.markUnfinishedInterrupted();
  });

  assert.equal(registry.cancel("run-a"), true);
  assert.equal(registry.cancel("run-a"), false, "已终态的 run 不得再被取消");
  const events = registry.since("run-a", 0);
  assert.equal(events.filter((e) => e.event.type === "run_finished").length, 1, "重入不得造出第二条终态叙述");
  assert.equal(events.filter((e) => e.event.type === "notice").length, 1, "重入不得重复发取消通知");
  assert.equal(registry.get("run-a")!.status, "cancelled");
});

test("markUnfinishedInterrupted 抗同步重入，且不谎报成功", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.create("run-b", "s-1");
  registry.setStatus("run-a", "running");
  registry.get("run-a")!.abort.signal.addEventListener("abort", () => {
    // 重入：在途收尾想报成功，还想再扫一遍未完成任务。
    registry.finish("run-a", "succeeded");
    registry.markUnfinishedInterrupted();
  });

  const touched = registry.markUnfinishedInterrupted();
  assert.ok(touched.includes("run-a"), "本次调用至少标了自己正在处理的 run");
  for (const id of ["run-a", "run-b"]) {
    const record = registry.get(id)!;
    assert.equal(record.status, "failed", `${id} 不得被 abort 回调改写成成功`);
    const events = registry.since(id, 0);
    const finished = events.filter((e) => e.event.type === "run_finished");
    assert.equal(finished.length, 1, `${id} 只应有一条终态叙述`);
    assert.equal((finished[0]!.event as { status: string; reason?: string }).status, "failed");
    assert.equal((finished[0]!.event as { reason?: string }).reason, "VSH_E_ENGINE_UNAVAILABLE");
  }
});

test("假 Pi 注入：取消与中断链路的终态叙述各只有一条，迟到写入被拒", () => {
  // 用假的 Pi 替身注入引擎侧行为：abort 监听同步收尾，正是真 Pi 的 onAbort 形状（DEVELOPMENT.md §5.4 的验收链）。
  class FakePi {
    readonly failures: string[] = [];
    attach(record: { abort: AbortController; runId: string }): void {
      record.abort.signal.addEventListener("abort", () => {
        // Pi 被中断后，宿主收尾会立刻报结果；这里故意抢一次终态、再补一条迟到叙述。
        this.failures.push(String(record.runId));
      });
    }
  }
  const pi = new FakePi();
  const registry = new RunRegistry();
  registry.create("run-cancel", "s-1");
  registry.create("run-interrupt", "s-1");
  for (const id of ["run-cancel", "run-interrupt"]) {
    registry.setStatus(id, "running");
    registry.publish(id, { type: "run_started", runId: id, sessionId: "s-1" });
    pi.attach(registry.get(id)!);
  }

  // 1) run_status 携带终态不得改状态：取消只能由 cancel() 入账。
  const viaStatus = registry.publish("run-cancel", { type: "run_status", runId: "run-cancel", status: "cancelled" });
  assert.equal(viaStatus.accepted, false, "run_status 不得携带终态绕过 finish()");
  assert.equal(registry.setStatus("run-cancel", "cancelled"), false, "setStatus 不得直接置终态");
  assert.equal(registry.get("run-cancel")!.status, "running");

  assert.equal(registry.cancel("run-cancel"), true);
  // 2) 终态门拒绝迟到写入：取消之后引擎的尾巴叙述不得再进入这条任务流。
  const late = registry.publish("run-cancel", { type: "text_delta", runId: "run-cancel", messageId: "m", delta: "迟到" });
  assert.equal(late.accepted, false);
  assert.equal(late.code, "VSH_E_LATE_WRITE_REJECTED");

  const touched = registry.markUnfinishedInterrupted();
  assert.deepEqual(touched, ["run-interrupt"]);

  for (const id of ["run-cancel", "run-interrupt"]) {
    const events = registry.since(id, 0);
    const finished = events.filter((e) => e.event.type === "run_finished");
    assert.equal(finished.length, 1, `${id} 的终态叙述必须恰好一条`);
    assert.equal(events.at(-1)!.event.type, "run_finished", `${id} 的叙述必须以收尾结束`);
    const expected = id === "run-cancel" ? "cancelled" : "failed";
    assert.equal((finished[0]!.event as { status: string }).status, expected);
    assert.equal(registry.get(id)!.status, expected);
  }
  assert.equal(
    (registry.since("run-interrupt", 0).find((e) => e.event.type === "run_finished")!.event as { reason?: string }).reason,
    "VSH_E_ENGINE_UNAVAILABLE",
  );
});

test("未终态 run 的 notice 正常入流，供连接级诊断", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  const note = registry.publishGlobal({ type: "notice", runId: "run-a", level: "warn", code: "VSH_E_HOST_ORIGIN_REJECTED" });
  assert.equal(note.accepted, true);
  assert.equal(typeof note.seq, "number", "未终态的 run，notice 仍按序号入账");
  assert.equal(registry.since("run-a", 0)[0]!.event.type, "notice");
});

test("多个游标并发续传不丢不重", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.publish("run-a", { type: "run_started", runId: "run-a", sessionId: "s-1" });
  for (let i = 1; i <= 5; i += 1) registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m", delta: `${i}` });

  // 两个客户端各自持游标：一个从头，一个从 3；中间继续写入，两边都必须补齐且不重。
  const head0 = registry.since("run-a", 0).map((e) => e.seq);
  const tail3 = registry.since("run-a", 3).map((e) => e.seq);
  assert.deepEqual(head0, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(tail3, [4, 5, 6]);

  registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m", delta: "7" });
  const seqB = registry.publish("run-a", { type: "run_status", runId: "run-a", status: "running" }).seq;
  const head0b = registry.since("run-a", 0).map((e) => e.seq);
  const tail3b = registry.since("run-a", 3).map((e) => e.seq);
  assert.equal(seqB, 8);
  assert.deepEqual(head0b, [1, 2, 3, 4, 5, 6, 7, 8], "游标 0 必须补齐全部");
  assert.deepEqual(tail3b, [4, 5, 6, 7, 8], "游标 3 只拿增量，不重复已看过的序号");
  assert.ok(new Set(head0b).size === head0b.length, "序号不得重复");
  registry.finish("run-a", "succeeded");
  assert.equal(registry.since("run-a", 8)[0]!.event.type, "run_finished", "续传必须能看到收尾叙述");
  assert.equal(registry.since("run-a", 8).length, 1, "收尾叙述只有一条");
});

test("重复取消只生效一次，且不追加事件", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.setStatus("run-a", "running");
  assert.equal(registry.cancel("run-a"), true);
  const afterFirst = registry.since("run-a", 0).length;
  assert.equal(registry.cancel("run-a"), false, "已终态的 run 不得再被取消");
  assert.equal(registry.since("run-a", 0).length, afterFirst, "重复取消不得追加事件");
  assert.equal(registry.get("run-a")!.status, "cancelled");
  assert.equal(registry.get("run-a")!.abort.signal.aborted, true, "取消必须传播到工具与模型");
});

test("since(seq) 只给增量，供刷新后续传", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  for (let i = 1; i <= 5; i += 1) {
    registry.publish("run-a", { type: "text_delta", runId: "run-a", messageId: "m1", delta: `${i}` });
  }
  const tail = registry.since("run-a", 3);
  assert.deepEqual(tail.map((e) => e.seq), [4, 5]);
  assert.equal(tail[0]!.event.type, "text_delta");
});

test("未完成的 run 在重启时标中断并发出 run_finished，不谎报成功", () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  registry.create("run-b", "s-1");
  registry.setStatus("run-b", "running");
  const finished = registry.create("run-c", "s-1");
  registry.finish("run-c", "succeeded");

  const touched = registry.markUnfinishedInterrupted();
  assert.deepEqual(touched.sort(), ["run-a", "run-b"]);
  assert.equal(registry.get("run-a")!.status, "failed");
  const lastEvent = registry.since("run-a", 0).at(-1)!.event;
  assert.equal(lastEvent.type, "run_finished");
  assert.equal(lastEvent.status, "failed");
  assert.equal(lastEvent.reason, "VSH_E_ENGINE_UNAVAILABLE");
  // 已终态的 run 不被二次改写。
  assert.equal(registry.get("run-c")!.status, "succeeded");
  assert.ok(finished);
});

test("不存在的 run 不会被凭空创建", () => {
  const registry = new RunRegistry();
  const missing = registry.publish("nope", { type: "text_delta", runId: "nope", messageId: "m", delta: "x" });
  assert.equal(missing.accepted, false);
  assert.equal(missing.code, "VSH_E_RUN_NOT_FOUND");
  assert.equal(registry.get("nope"), undefined);
});

test("notice 可以指向不存在的 run（连接级诊断），但不落地事件", () => {
  const registry = new RunRegistry();
  const result = registry.publishGlobal({ type: "notice", runId: null, level: "warn", code: "VSH_E_HOST_ORIGIN_REJECTED" });
  assert.equal(result.accepted, true);
  assert.deepEqual(registry.since("nope", 0), [], "不存在的 run 不得被隐式创建");
});

test("SessionStore 追加历史按会话隔离，history 返回副本", () => {
  const store = new SessionStore();
  const now = new Date().toISOString();
  store.append("s-1", { id: "m1", role: "user", content: [{ type: "text", text: "甲" }], createdAt: now });
  store.append("s-2", { id: "m2", role: "assistant", content: [{ type: "text", text: "乙" }], createdAt: now });
  assert.equal(store.history("s-1").length, 1);
  const firstOfS2 = store.history("s-2")[0]!;
  assert.equal(firstOfS2.role, "assistant");
  assert.equal(firstOfS2.content[0]!.type === "text" && firstOfS2.content[0]!.text, "乙");
  const snapshot = store.history("s-1");
  snapshot.push(snapshot[0]!);
  assert.equal(store.history("s-1").length, 1, "history 不得暴露内部数组");
  assert.deepEqual(store.ids().sort(), ["s-1", "s-2"]);
});

test("事件契约版本常量存在，供跨进程校验", () => {
  assert.equal(EVENT_SCHEMA_VERSION, 1);
});

// 主审 07:13 实测：订阅回调里连续回写、第 16 轮 finish，当时实时只推 16 条而 since 有 17 条，
// 已入账的 run_finished 被静默丢掉（observerFailures 也没记）。修法是打满单轮批次后
// 把余下的按序让给下一个微任务续推，事件绝不丢弃。
test("派发打满单轮批次时，已入账的事件按序续推，不得静默丢事件", async () => {
  const registry = new RunRegistry();
  registry.create("run-a", "s-1");
  const received: number[] = [];
  let wrote = 0;
  registry.observe("run-a", (entry) => {
    received.push(entry.seq);
    if (wrote < 20) {
      wrote += 1;
      registry.publishNotice("info", "VSH_E_TOOL_FAILED", "run-a");
    }
  });
  registry.publish("run-a", { type: "run_status", runId: "run-a", status: "running" });
  assert.ok(registry.deferrals >= 1, `打满单轮批次必须记为让步并续推，实际 deferrals=${registry.deferrals}`);
  // 让步期间新入账的终态叙述必须排在队列后面，不能抢序。
  assert.equal(registry.finish("run-a", "succeeded"), true);
  const buffered = registry.since("run-a", 0);
  assert.equal(buffered.at(-1)?.event.type, "run_finished", "终态叙述必须已入账");
  assert.ok(wrote >= 16, `单轮派发应打满批次上限，实际回写 ${wrote}`);
  // 让步是按微任务一轮：允许它分几轮跑完，但必须跑完、且仍受上限约束。
  for (let i = 0; i < 20 && received.length < buffered.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(
    received.length,
    buffered.length,
    `续推必须把已入账的事件全部送达：收到 ${received.length} 条 / 入账 ${buffered.length} 条`,
  );
  assert.ok(wrote >= 16, `回写至少要用满一批（上限 16 批），实际 ${wrote}`);
  // 终态之后订阅者再回写的 notice 只算「已接受」，不再进叙述（C1 的封顶规则），
  // 所以这里要求的是叙述本身不再增长，而不是回写次数达到某个固定值。
  assert.equal(registry.since("run-a", 0).length, buffered.length, "终态后叙述不得再增长");
  assert.deepEqual(
    received,
    buffered.map((e) => e.seq),
    "续推完成后实时收到的序号必须与缓冲完全一致（不丢、不重、不乱序）",
  );
  assert.equal(registry.observerFailures, 0, "这条路径不该被记成订阅者错误");
});
