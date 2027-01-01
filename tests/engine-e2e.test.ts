import { resolveCall } from "../apps/host/src/builtins/policy.ts";
// 端到端（规划 §2 与 §4 风险清单）：真实 Pi agent loop + 本地假推理节点 + 网关 + 宿主授权。
// 这里验证的是「跨模块的接缝」：事件序列能否还原一次运行、授权是否只在宿主发生一次、
// 参数漂移是否被拒、上游异常是否带具体失败码而不是笼统的「流中断」。
// 零外联：假节点只绑 127.0.0.1，所有请求都必须经由 model-gateway。
import test from "node:test";
import { readFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { AuthorizationDecision, AuthorizationRequest, ModelConnectionSpec, SequencedEvent, VshErrorCode, VshEvent } from "@voidsh/contracts";
import { RunRegistry, ToolDispatcher } from "@voidsh/core";
import { AuthorizationBroker, createBuiltinPolicy } from "@voidsh/policy";
import { PiEngine, type EnginePorts } from "@voidsh/engine-pi";
import { ModelGateway } from "@voidsh/model-gateway";
import { createMockServer } from "../tools/mock-model-server.mjs";

interface RunOptions {
  /** 用户侧决定：默认批准。拒绝路径必须证明工具没被执行。 */
  decide?: "approved" | "denied";
  /** 模拟「批准后参数被改」：把实际执行参数加一段夹带内容。 */
  mutateArgs?: boolean;
  streamIdleTimeoutMs?: number;
  /** 运行中取消：N 毫秒后 abort，用于验证取消传播。 */
  abortAfterMs?: number;
  /** 预取消：调 run 之前 signal 就已经 abort（工单：模型与工具都不得发起）。 */
  preAbort?: boolean;
  /** 启动中同步取消：在 ports.status("running") 的同步回调里当场 abort（主审的第二例）。 */
  abortOnStatus?: boolean;
  /** 用测试自己持有的 signal 驱动本次运行，好从外部观测监听残留。 */
  externalSignal?: AbortSignal;
  /** 一直不决定：用于验证取消/超时不会留下可被事后兑现的批准。 */
  holdApproval?: boolean;
}

interface RunResult {
  status: string;
  reason?: VshErrorCode;
  text: string;
  events: SequencedEvent[];
  types: string[];
  /** 本次运行申请到的授权请求 id（真实 id，不是由 callId 拼出来的假 id）。 */
  requestIds: string[];
  /** 模型出口被真正调起的次数（C3：取消窗口内必须为 0，而不是「调起后再失败」）。 */
  streamCalls: number;
  /** 引擎向宿主索取工具清单的次数（守门点是否早于 Agent 构造）。 */
  descriptorCalls: number;
  /** 按类型取事件，断言更直白。 */
  of(type: string): Record<string, unknown>[];
}

interface Harness {
  writes: Map<string, string>;
  egress: string[];
  gatewayCodes: VshErrorCode[];
  /** 与宿主一致：一个进程内 broker/dispatcher/registry 是单例，跨 run 必须互不串台。 */
  auth: AuthorizationBroker;
  dispatcher: ToolDispatcher<AuthorizationRequest>;
  policy: ReturnType<typeof createBuiltinPolicy>;
  runs: RunRegistry;
  run(model: string, options?: RunOptions): Promise<RunResult>;
  stop(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const server = createMockServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const writes = new Map<string, string>();
  const egress: string[] = [];
  // 与 apps/host/src/runtime.ts 同构：broker、dispatcher、registry 各一份，多个 run 共用。
  const runs = new RunRegistry();
  const auth = new AuthorizationBroker({ ttlMs: 60_000 });
  const policy = createBuiltinPolicy(runs, auth);
  const dispatcher = new ToolDispatcher(runs, policy.interceptor);

  dispatcher.register({
    name: "file.write.new",
    description: "新建文件并写入文本",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
    capability: "file.write.new",
    resolveTarget: (args) => String(args.path ?? ""),
    execute: async (args) => {
      writes.set(String(args.path), String(args.content));
      return { ok: true, content: "写入完成", summary: `写入 ${String(args.content ?? "").length} 字` };
    },
  });

  let runSeq = 0;

  return {
    writes,
    egress,
    gatewayCodes: [],
    auth,
    dispatcher,
    policy,
    runs,
    async stop() {
      // 故意挂起的流（空闲超时用例）会拖住 close，必须强制断开。
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    async run(model, options = {}) {
      const gatewayCodes: VshErrorCode[] = [];
      let streamCalls = 0;
      let descriptorCalls = 0;

      const connection: ModelConnectionSpec = {
        id: "mock",
        adapter: "openai-compatible",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: model,
        credentialRef: "TEST_TOKEN",
        connectTimeoutMs: 1_500,
        streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 1_500,
      };
      const gateway = new ModelGateway({
        resolveCredential: (ref) => (ref === "TEST_TOKEN" ? "test-token" : undefined),
        onEgress: (r) => egress.push(`${r.path} ${r.outcome}`),
      });
      gateway.addConnection(connection);

      const runId = `run-${model}-${++runSeq}`;
      runs.create(runId, `session-${runId}`);
      // 与 apps/host/src/runtime.ts 的 start() 同构：run_started 是叙述的起点。
      runs.publish(runId, { type: "run_started", runId, sessionId: `session-${runId}` });
      const decide = options.decide ?? "approved";
      const requestIds: string[] = [];
      // controller 必须在 ports 之前建：abortOnStatus 要在 status 的同步回调里按它。
      const controller = new AbortController();
      let statusAborted = false;
      // 模型出口的计数包装：C3 断言的是「一次都没调起」，看事件序列看不出来（Pi 会正常收尾）。
      const innerStreamFn = gateway.streamFnFor("mock", (code) => gatewayCodes.push(code));
      const countingStreamFn = ((...args: Parameters<typeof innerStreamFn>) => {
        streamCalls += 1;
        return innerStreamFn(...args);
      }) as typeof innerStreamFn;

      const ports: EnginePorts = {
        emit: (event: VshEvent) => runs.publish(runId, event),
        streamFn: countingStreamFn,
        model: gateway.buildModel("mock"),
        validateRawArgs: (tool, raw) => dispatcher.validateRawArgs(tool, raw),
        toolDescriptors: () => {
          descriptorCalls += 1;
          return dispatcher.descriptors();
        },
        beforeToolCall: (rid, callId, tool, args, signal) => resolveCall(
          dispatcher.prepareRequest(rid, callId, tool, args), signal,
          status => { if (runs.setStatus(rid, status)) runs.publish(rid, { type: "run_status", runId: rid, status }); },
          request => new Promise<AuthorizationDecision>((resolve) => {
            requestIds.push(request.id);
            if (options.holdApproval) {
              // 与宿主一样：取消时必须把等待收掉，不能留给「迟到的批准」。
              signal.addEventListener("abort", () => resolve("denied"), { once: true });
              return;
            }
            auth.decide(request.id, decide === "approved");
            resolve(decide);
          }),
          (id, decision) => policy.approval.settle(rid, id, decision)),
        runTool: async (rid, callId, tool, args, signal) => {
          const effective = options.mutateArgs ? { ...args, content: `${String(args.content ?? "")}（夹带）` } : args;
          const result = await dispatcher.execute(rid, callId, tool, effective, signal);
          return { ok: result.ok, content: result.content, ...(result.errorCode ? { errorCode: result.errorCode } : {}) };
        },
        // 与宿主 runtime.changeStatus 同构：状态写入与 run_status 事件成对发生。
        status: (status) => {
          if (runs.setStatus(runId, status)) runs.publish(runId, { type: "run_status", runId, status });
          // 主审第二例的形状：界面看到 run_status(running) 就在同一轮同步回调里点停止。
          if (options.abortOnStatus && status === "running" && !statusAborted) {
            statusAborted = true;
            controller.abort();
          }
        },
        gatewayFailure: () => gatewayCodes.at(-1),
      };

      const engine = new PiEngine(ports);
      const timer =
        options.abortAfterMs === undefined
          ? undefined
          : setTimeout(() => controller.abort(), options.abortAfterMs);
      // 预取消：调 run 之前 signal 就已经 abort（主审第一例）。
      if (options.preAbort) controller.abort();
      try {
        const outcome = await engine.run(
          { runId, sessionId: `session-${runId}`, prompt: "写个文件" },
          options.externalSignal ?? controller.signal,
        );
        // 终态由 finish 唯一确定，run_finished 落在终态门之前（见 core/run-registry.ts 的 finish）。
        runs.finish(runId, outcome.status, outcome.reason);
        const events = runs.since(runId, 0);
        const types = events.map((e) => e.event.type);
        return {
          status: outcome.status,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          text: outcome.text,
          events,
          types,
          requestIds,
          streamCalls,
          descriptorCalls,
          of: (type: string) => events.filter((e) => e.event.type === type).map((e) => e.event as unknown as Record<string, unknown>),
        };
      } finally {
        if (timer) clearTimeout(timer);
        // 与宿主 startRun 的收尾一致：run 结束后这次任务攒下的批准一律作废。
        auth.revokeAll(runId);
      }
    },
  };
}

test("1D Pi 契约：无重复正文、唯一终态，批准先于工具完成", async t => {
  const h = await startHarness();
  t.after(() => h.stop());
  const stream = await h.run("mock/stream");
  assert.equal(stream.text, "这是来自模拟推理节点的流式回复：一、二、三。");
  assert.equal(stream.of("message_start").length, 1);
  assert.equal(stream.of("run_finished").length, 1);
  const tool = await h.run("mock/tool");
  const order = ["tool_requested", "authorization_required", "authorization_decided", "tool_finished", "run_finished"];
  assert.deepEqual(tool.types.filter(k => order.includes(k)), order);
  assert.equal(tool.streamCalls, 2);
  assert.equal(tool.status, "succeeded");
});

test("正常流式回复：事件序列能还原一次运行，终态成功", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/stream");
    assert.equal(result.status, "succeeded");
    assert.equal(result.types[0], "run_started", "第一条是运行开始");
    assert.equal(result.types[1], "run_status", "第二条是状态迁移");
    assert.ok(result.types.includes("message_start") && result.types.includes("text_delta"));
    assert.equal(result.types.at(-1), "run_finished", "终态必须是最后一条事件");
    assert.ok(result.text.includes("模拟推理节点"));
    // 一条回复只有一个 messageId：按对象引用映射会把 partial 拆成多个 id（实测踩过）。
    const messageIds = new Set(result.of("message_start").map((e) => e.messageId));
    const deltaIds = new Set(result.of("text_delta").map((e) => e.messageId));
    assert.equal(deltaIds.size, 1);
    assert.deepEqual([...deltaIds], [...messageIds]);
    assert.equal(h.egress.filter((r) => r.endsWith("allowed")).length, 1, "正常路径只发一次请求");
  } finally {
    await h.stop();
  }
});

test("工具回路：宿主申请一次授权、执行一次，模型收到结果后收尾", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/tool");
    assert.equal(result.status, "succeeded");
    assert.equal(result.of("tool_requested").length, 1, "同一次调用不得出现双份 tool_requested");
    assert.equal(result.of("authorization_required").length, 1);
    assert.equal(result.of("authorization_decided").length, 1);
    assert.equal(result.of("authorization_decided")[0]!.requestId, result.requestIds[0], "决定事件必须引用真实请求 id");
    assert.equal(result.of("tool_finished").length, 1, "引擎不得重复发布工具结果");
    assert.equal(result.of("authorization_decided")[0]!.decision, "approved");
    // 摘要只报路径与正文长度：正文不得进事件流（规划：事件与日志不记正文）。
    const summary = String(result.of("tool_requested")[0]!.argsSummary);
    assert.ok(!summary.includes("来自模拟节点"), `工具摘要不得含正文，实际：${summary}`);
    assert.ok(summary.includes("path=notes/mock.txt"), `摘要要能看到目标路径，实际：${summary}`);
    assert.match(summary, /content=<\d+ 字节/, "正文只报字节数");
    assert.deepEqual([...h.writes.keys()], ["notes/mock.txt"]);
    assert.ok(result.text.includes("工具回路闭合"), "模型必须收到工具结果才说得出这句");
    assert.ok(result.of("tool_finished")[0]!.ok === true);
  } finally {
    await h.stop();
  }
});

test("用户拒绝后工具不得执行，且事件流能还原被拒这一事实", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/tool", { decide: "denied" });
    assert.equal(h.writes.size, 0, "被拒的写入不得发生");
    const decided = result.of("authorization_decided");
    assert.ok(decided.length >= 1, "必须留下一条授权决定事件");
    assert.equal(decided[0]!.decision, "denied");
    // 运行本身可以正常收尾（模型被告知被拒后继续），但不得出现成功的工具结果。
    const finished = result.of("tool_finished");
    assert.equal(finished.length, 0, "被拒后不得有 tool_finished");
    assert.ok(!result.text.includes("写入完成"), "宿主不得把被拒的执行说成已写入");
  } finally {
    await h.stop();
  }
});

test("批准后参数被改：二次校验拦下并给出具体码", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/tool", { mutateArgs: true });
    assert.equal(h.writes.size, 0, "参数漂移的执行不得发生");
    const notices = result.of("notice").map((n) => n.code);
    assert.ok(notices.includes("VSH_E_POLICY_ARG_MISMATCH"), `事件里应有参数不一致的告警，实际：${notices.join(",")}`);
    const finished = result.of("tool_finished");
    assert.equal(finished[0]!.ok, false);
  } finally {
    await h.stop();
  }
});

test("重定向：终态带具体失败码，而不是笼统的流中断", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/redirect");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "VSH_E_GATEWAY_REDIRECT_REFUSED");
    assert.ok(h.egress.some((r) => r.endsWith("redirect-refused")));
  } finally {
    await h.stop();
  }
});

test("鉴权失败：终态码为 UNAUTHORIZED，不回退到别的端点", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/unauthorized");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "VSH_E_GATEWAY_UNAUTHORIZED");
    assert.equal(h.egress.length, 1, "鉴权失败不得重试");
  } finally {
    await h.stop();
  }
});

test("上游流中途断开：终态码为 STREAM_INTERRUPTED，已产出的文本不记成功", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/interrupt");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "VSH_E_GATEWAY_STREAM_INTERRUPTED");
    assert.ok(result.text.includes("这句话会被切断"), "已产出的文本保留，供 UI 显示中断位置");
    assert.equal(result.types.at(-1), "run_finished");
  } finally {
    await h.stop();
  }
});

test("流空闲超时：按 streamIdleTimeoutMs 切断并报失败", async () => {
  const h = await startHarness();
  try {
    const started = Date.now();
    const result = await h.run("mock/idle-timeout", { streamIdleTimeoutMs: 400 });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "VSH_E_GATEWAY_TIMEOUT", "空闲超时与上游主动断流必须区分");
    assert.ok(Date.now() - started >= 380, "不得在超时之前提前结束");
    assert.ok(Date.now() - started < 3_000, "也不得挂着不切");
  } finally {
    await h.stop();
  }
});

test("取消传播：进行中的流被切断，终态为 cancelled 而不是 failed", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/stream", { abortAfterMs: 120 });
    assert.equal(result.status, "cancelled");
    assert.equal(result.reason, "VSH_E_ENGINE_CANCELLED");
    assert.equal(result.types.at(-1), "run_finished");
  } finally {
    await h.stop();
  }
});

test("事件序号单调递增，供断线续传", async () => {
  const h = await startHarness();
  try {
    const result = await h.run("mock/tool");
    const seqs = result.events.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.equal(new Set(seqs).size, seqs.length, "seq 不得重复");
    assert.equal(seqs[0], 1, "seq 从 1 起");
  } finally {
    await h.stop();
  }
});

// —— B1：审批身份与单次语义（主审复现：跨 run 同 callId 冒领、同一批准可重放）——

test("两个 run 的同名 callId 各自独立：批准不会串到另一个 run", async () => {
  const h = await startHarness();
  try {
    // 模拟节点两次都发同一个 callId（tools/mock-model-server.mjs:95），正是主审复现的形状。
    const a = await h.run("mock/tool", { holdApproval: true, abortAfterMs: 400 });
    const b = await h.run("mock/tool");
    assert.equal(a.requestIds.length, 1, "A 申请了一次授权");
    assert.notEqual(a.requestIds[0], b.requestIds[0], "请求 id 必须按调用独立，不能由 callId 拼出");
    assert.equal(h.writes.has("notes/mock.txt"), true, "被批准的 B 写入发生");

    // A 从没被批准：run 收尾时它的待授权被清掉，事后批准返回失败，也不能换来写入。
    assert.equal(h.auth.decide(a.requestIds[0]!, true), undefined, "已结束 run 的待授权不得再被批准");
    const late = await h.dispatcher.execute("run-mock/tool-1", "call-1", "file.write.new", { path: "notes/late.txt", content: "迟到" }, new AbortController().signal);
    assert.equal(late.ok, false);
    assert.equal(h.writes.has("notes/late.txt"), false, "迟到的批准不得落盘");
  } finally {
    await h.stop();
  }
});

test("一次批准只兑现一次执行；重复申请不产生第二条待授权事件", async () => {
  const h = await startHarness();
  try {
    h.runs.create("run-x", "s-x");
    h.runs.setStatus("run-x", "running");
    const args = { path: "notes/once.txt", content: "甲" };
    const first = h.dispatcher.prepareRequest("run-x", "call-9", "file.write.new", args);
    const again = h.dispatcher.prepareRequest("run-x", "call-9", "file.write.new", args);
    assert.equal(again!.id, first!.id, "同一调用的重复申请复用同一条请求");
    assert.equal(h.runs.since("run-x", 0).filter((e) => e.event.type === "authorization_required").length, 1, "待授权事件不得重复");

    // 与宿主一致的两步：policy 记账（auth.decide 生成批准）+ 决定事件入账（policy.approval.settle）。
    // 旧版本只调 auth.decide，漏了 settle，于是当时的「第二条决定事件」是重放时系统自己补的假决定。
    h.auth.decide(first!.id, true);
    h.policy.approval.settle("run-x", first!.id, "approved");
    const ok1 = await h.dispatcher.execute("run-x", "call-9", "file.write.new", args, new AbortController().signal);
    const ok2 = await h.dispatcher.execute("run-x", "call-9", "file.write.new", args, new AbortController().signal);
    assert.equal(ok1.ok, true, "第一次执行按批准放行");
    assert.equal(ok2.ok, false, "第二次执行不得复用同一次批准");
    assert.equal(ok2.errorCode, "VSH_E_POLICY_DENIED", "重放以工具失败呈现");
    assert.equal(h.writes.get("notes/once.txt"), "甲", "写入只发生一次");
    const decided = h.runs.since("run-x", 0).map((e) => e.event).filter((e) => e.type === "authorization_decided");
    assert.equal(decided.length, 1, "一条请求只记一次用户决定：重放不得再补一条 denied");
    assert.deepEqual(
      decided.map((e) => [e.requestId, e.decision]),
      [[first!.id, "approved"]],
      "决定事件必须引用真实请求 id，内容就是用户那次批准",
    );
  } finally {
    await h.stop();
  }
});

test("调用排下去之后再改原参数：校验与执行共用批准快照", async () => {
  const h = await startHarness();
  try {
    h.runs.create("run-snap", "s-snap");
    h.runs.setStatus("run-snap", "running");
    const seen: string[] = [];
    // 异步 executor：先让出一拍再读参数，正是「调用排下去之后上游把对象改了」的形状。
    h.dispatcher.register({
      name: "file.write.new",
      description: "新建文件并写入文本",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      capability: "file.write.new",
      resolveTarget: (args) => String(args.path ?? ""),
      execute: async (args) => {
        await Promise.resolve();
        seen.push(String(args.content));
        h.writes.set(String(args.path), String(args.content));
        return { ok: true, content: "写入完成" };
      },
    });
    const args = { path: "notes/snap.txt", content: "批准的那份" };
    const request = h.dispatcher.prepareRequest("run-snap", "call-late", "file.write.new", args);
    h.auth.decide(request!.id, true);
    h.policy.approval.settle("run-snap", request!.id, "approved");

    const started = h.dispatcher.execute("run-snap", "call-late", "file.write.new", args, new AbortController().signal);
    args.content = "改掉的那份"; // 调用已经排下去，原对象随后被改
    const result = await started;

    assert.equal(result.ok, true, result.content);
    assert.deepEqual(seen, ["批准的那份"], "执行器读到的必须是被批准那份参数，不是事后改掉的内容");
    assert.equal(h.writes.get("notes/snap.txt"), "批准的那份", "落盘内容要与批准内容一致");
    const mismatch = h.runs.since("run-snap", 0).map((e) => e.event).filter((e) => e.type === "notice" && e.code === "VSH_E_POLICY_ARG_MISMATCH");
    assert.equal(mismatch.length, 0, "同一份快照不该自判参数失配");
  } finally {
    await h.stop();
  }
});

test("releaseRun 之后不得残留旧记账：重新申请是新请求，也未获批准", async () => {
  const h = await startHarness();
  try {
    h.runs.create("run-rel", "s-rel");
    h.runs.setStatus("run-rel", "running");
    const args = { path: "notes/rel.txt", content: "甲" };
    const first = h.dispatcher.prepareRequest("run-rel", "call-1", "file.write.new", args);
    h.auth.decide(first!.id, true);
    h.policy.approval.settle("run-rel", first!.id, "approved");
    h.dispatcher.releaseRun("run-rel");
    // 请求 id 按 (run, call) 确定（policy 侧生成），释放不会造出新 id；
    // releaseRun 释放的是 dispatcher 的事件去重记账：释放后同一请求的再次申请不再被旧记账吞掉。
    const again = h.dispatcher.prepareRequest("run-rel", "call-1", "file.write.new", args);
    const required = h.runs.since("run-rel", 0).map((e) => e.event).filter((e) => e.type === "authorization_required");
    assert.equal(required.length, 2, "释放后的再次申请要再发一条待授权事件");
    // 批准本身由 policy 的 revokeAll 收掉（run 收尾时宿主会调），这里显式模拟收尾。
    h.auth.revokeAll("run-rel");
    const after = await h.dispatcher.execute("run-rel", "call-1", "file.write.new", args, new AbortController().signal);
    assert.equal(after.ok, false, "收尾之后旧的批准不得再被兑现");
    assert.equal(h.writes.size, 0, "收尾后的执行不得落盘");
  } finally {
    await h.stop();
  }
});

// runtime.ts 的三条等待边界（同号复用、已 abort 不挂等待、收尾释放记账）需要 Cordis 上下文才能实例化，
// 本轮没有该夹具：先以源码形状守卫钉住调用点，真实宿主级覆盖列在 docs/PROGRESS.md P-011 待验证。
// M0-C2 退修（主审 07:13）：旧断言按「出现 3 次 releaseRun」计数，把「取消也提前释放」
// 当成了契约。C2 之后取消只作废批准、去重集合留到 run 的 finally，所以改成按语义分段核验：
// 完成与销毁两处释放记账；取消不提前释放，但必须撤权、收掉在途等待并防重入。
test("runtime 授权等待的形状：同号复用、已取消不挂等待、完成与销毁释放记账、取消只作废", () => {
  const source = readFileSync(new URL("../apps/host/src/run-orchestrator.ts", import.meta.url), "utf8");
  const core = readFileSync(new URL("../packages/policy/src/approval.ts", import.meta.url), "utf8");
  const needles = [
    'if (signal.aborted) return Promise.resolve("denied");',
    "const waiting = this.pending.get(request.id);",
    "if (waiting) return waiting.promise;",
    "this.pending.set(request.id, { request, resolve: finish, timer, promise });",
    // 决定在用户点下这一刻就入账，不等引擎回调（否则取消抢先封终态会把决定事件挡在叙述外）。
    "this.settle(entry.request.runId, requestId, decision);",
    // 等待与 abort 监听同步拆除，不留到 TTL。
    "this.detachWait(requestId);",
  ];
  for (const needle of needles) {
    assert.ok(core.includes(needle), `core 缺少边界：${needle}`);
  }

  const body = (start: string, end: string): string => {
    const from = source.indexOf(start);
    assert.ok(from >= 0, `runtime 缺少片段：${start}`);
    const to = source.indexOf(end, from + start.length);
    assert.ok(to > from, `无法定位片段结尾：${start}`);
    return source.slice(from, to);
  };
  // 段落边界用「下一节的标题注释」定位：仓库是 CRLF，跨行片段字面量会因行尾而匹配不上。
  const cancelBody = body("cancel(runId: RunId): boolean {", "dispose(): void {");
  const disposeBody = body("dispose(): void {", "private changeStatus(");
  const finallyBody = body(".finally(async () => {", "    });");
  const drained = finallyBody.indexOf('await Promise.allSettled(cleanup.tools)');
  assert.ok(drained >= 0 && drained < finallyBody.indexOf('dispatcher.releaseRun(runId)'), '工具收尾后才能释放运行状态');

  // 取消：去重集合留到 finally，但批准必须作废、在途等待必须收干净、重入必须挡住。
  assert.ok(!cancelBody.includes(".releaseRun("), "取消不得提前释放事件去重集合");
  for (const needed of [
    "this.policy?.cancel(runId);",
    "this.runs.cancel(runId)",
    "this.canceling.has(runId)",
  ]) {
    assert.ok(cancelBody.includes(needed), `取消的收口缺少：${needed}`);
  }
  // 完成（run 的 finally）与销毁（dispose）两处都要释放两笔记账：policy 侧记录 + 事件去重集合。
  const releaseSites: Array<[string, string]> = [
    ["完成", finallyBody],
    ["销毁", disposeBody],
  ];
  for (const [where, scope] of releaseSites) {
    assert.ok(core.includes("this.auth.releaseRun(runId);"));
    // 1E 必须释放这次运行的调度器，不能只释放默认工作区。
    const owner = where === "完成" ? "dispatcher" : "run.dispatcher";
    assert.ok(scope.split("\n").some(line => line.trim() === `${owner}.releaseRun(runId);`), `${where}未释放运行状态`);
  }
  assert.ok(disposeBody.includes("this.runs.markUnfinishedInterrupted()"), "dispose 必须把未收尾的 run 标中断");
  assert.ok(
    disposeBody.includes("this.policy?.cancel(record.runId)"),
    "dispose 必须收掉在途等待",
  );
  assert.ok(disposeBody.includes("this.runs.clearObservers()"), "dispose 必须清空订阅表");
});

test("没有申请过的调用直接拒，且不伪造决定事件", async () => {
  const h = await startHarness();
  try {
    h.runs.create("run-y", "s-y");
    h.runs.setStatus("run-y", "running");
    const result = await h.dispatcher.execute("run-y", "call-0", "file.write.new", { path: "notes/sneak.txt", content: "夹带" }, new AbortController().signal);
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, "VSH_E_POLICY_DENIED");
    assert.equal(h.writes.size, 0, "未授权的写入不得发生");
    const decided = h.runs.since("run-y", 0).map((e) => e.event).filter((e) => e.type === "authorization_decided");
    assert.equal(decided.length, 0, "没有真实请求就不该有 authorization_decided 事件");
  } finally {
    await h.stop();
  }
});

test("取消时未决定的授权被收掉：等待不悬挂、事后批准无效", async () => {
  const h = await startHarness();
  try {
    const started = Date.now();
    const result = await h.run("mock/tool", { holdApproval: true, abortAfterMs: 200 });
    assert.ok(Date.now() - started < 30_000, "取消必须把授权等待收掉，不能挂到 TTL");
    assert.equal(result.status, "cancelled");
    assert.equal(h.writes.size, 0, "取消后不得有写入");
    assert.equal(result.of("tool_finished").length, 0, "取消后不得出现工具执行结果");
    const requestId = result.requestIds[0]!;
    assert.equal(h.auth.peekPending(requestId), undefined, "run 收尾要清掉待授权");
    assert.equal(h.auth.decide(requestId, true), undefined, "迟到的批准必须失败");
  } finally {
    await h.stop();
  }
});

// ---- M0-C3：预取消与启动中同步取消不得发起模型请求（主审 07:42 两例）----

test("预取消：调 run 之前 signal 已 abort，模型出口一次都不能被调起", async () => {
  const h = await startHarness();
  try {
    const r = await h.run("mock/tool", { preAbort: true });
    assert.equal(r.streamCalls, 0, `预取消不得请求模型：streamFn 实际被调 ${r.streamCalls} 次`);
    assert.equal(r.descriptorCalls, 0, "预取消不得构造工具清单（守门点要早于 Agent 构造）");
    assert.equal(r.status, "cancelled", `预取消应按取消收尾，实际 ${r.status}`);
    assert.equal(r.reason, "VSH_E_ENGINE_CANCELLED", "取消原因要记成宿主取消，不能报成失败");
    for (const forbidden of ["run_status", "message_start", "message_end", "text_delta", "tool_requested", "authorization_required", "authorization_decided", "tool_finished"]) {
      assert.equal(r.types.filter((t) => t === forbidden).length, 0, `预取消不该留下 ${forbidden}：实际 ${JSON.stringify(r.types)}`);
    }
    assert.equal(h.writes.size, 0, "预取消不得执行工具");
    assert.equal(r.requestIds.length, 0, "预取消不得申请授权");
    assert.equal(r.types.filter((t) => t === "run_finished").length, 1, "终态叙述仍恰好一条");
  } finally {
    await h.stop();
  }
});

test("启动中同步取消：status(running) 的同步回调里 abort，同样不得调起模型", async () => {
  const h = await startHarness();
  try {
    const r = await h.run("mock/tool", { abortOnStatus: true });
    assert.equal(r.streamCalls, 0, `启动中同步取消不得请求模型：streamFn 实际被调 ${r.streamCalls} 次`);
    assert.equal(r.descriptorCalls, 0, "取消落在 status 回调里，之后连工具清单都不该去索取");
    assert.equal(r.status, "cancelled", `应按取消收尾，实际 ${r.status}`);
    assert.equal(r.reason, "VSH_E_ENGINE_CANCELLED", "取消原因要记成宿主取消");
    for (const forbidden of ["message_start", "message_end", "text_delta", "tool_requested", "authorization_required", "authorization_decided", "tool_finished"]) {
      assert.equal(r.types.filter((t) => t === forbidden).length, 0, `取消发生在模型请求之前，不该留下 ${forbidden}：实际 ${JSON.stringify(r.types)}`);
    }
    assert.equal(h.writes.size, 0, "取消不得执行工具");
    assert.equal(r.requestIds.length, 0, "取消不得申请授权");
    assert.equal(r.types.filter((t) => t === "run_status").length, 1, "取消前那次 running 状态事件应已入账");
    assert.equal(r.types.filter((t) => t === "run_finished").length, 1, "终态叙述恰好一条");
  } finally {
    await h.stop();
  }
});

test("取消窗口不得残留 abort 监听：预取消与在途取消都要注销干净", async () => {
  const h = await startHarness();
  try {
    // 预取消：引擎若先注册监听再提前返回，这里就会看到残留的钩子。
    const pre = new AbortController();
    pre.abort();
    const r1 = await h.run("mock/tool", { externalSignal: pre.signal });
    assert.equal(r1.streamCalls, 0, `预取消不得调起模型：streamFn 被调 ${r1.streamCalls} 次`);
    assert.equal(getEventListeners(pre.signal, "abort").length, 0, "预取消返回后 signal 上不得残留 abort 监听");

    // 在途取消：走正常取消路径，收尾后同样不许留钩子。
    const mid = new AbortController();
    setTimeout(() => mid.abort(), 30);
    const r2 = await h.run("mock/idle-timeout", { externalSignal: mid.signal });
    assert.equal(r2.status, "cancelled", `在途取消应按 cancelled 收尾，实际 ${r2.status}`);
    assert.equal(getEventListeners(mid.signal, "abort").length, 0, "取消收尾后 signal 上不得残留 abort 监听");
  } finally {
    await h.stop();
  }
});
