/**
 * @voidsh/engine-pi —— 把 Pi 的 agent loop 接进内部契约。
 *
 * 依赖边界（规划 §2 职责表）：本包只做「事件映射 + 生命周期」，
 * - 不接管权限决策：授权申请与判定由宿主注入的端口完成（见 requestAuthorization / prepareAuthorization）；
 * - 不自行连接模型：streamFn 由 apps/model-gateway 注入，本包拿不到凭据也不发起网络请求；
 * - 不重复执行工具：工具执行只在宿主 ToolDispatcher 内发生一次。
 *
 * 上游用法全部照抄自 .upstream-audit 的 d.ts（见 docs/PROGRESS.md §2），改版本时必须重新核对。
 */
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage, AgentTool, AgentToolResult, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  CallId,
  RequestId,
  RunId,
  RunStatus,
  StopReason,
  ToolDescriptor,
  VshErrorCode,
  VshEvent,
} from "@voidsh/contracts";

export interface EnginePorts {
  /** 事件出口：宿主负责加 seq、终态唯一与拒收迟到写入。 */
  emit(event: VshEvent): void;
  /** 模型出口：由 model-gateway 注入，引擎不感知凭据与端点。 */
  streamFn: StreamFn;
  model: Model<"openai-completions">;
  /** 工具清单来自宿主注册表，引擎只声明给模型，不实现工具。 */
  toolDescriptors(): ToolDescriptor[];
  /** 生成待授权请求；返回 null 表示该能力免人工批准（只读）。 */
  prepareAuthorization(runId: RunId, callId: CallId, tool: string, args: Record<string, unknown>): AuthorizationRequest | null;
  /** 等待用户决定。宿主实现里挂 UI，取消时以 denied 结束而不是抛错。 */
  requestAuthorization(request: AuthorizationRequest, signal: AbortSignal): Promise<AuthorizationDecision>;
  /** 唯一执行点：内部已二次校验授权（防参数漂移）。 */
  runTool(
    runId: RunId,
    callId: CallId,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode }>;
  /** 状态迁移：引擎只在「待授权 / 运行」之间切换，终态由宿主判定。 */
  status(status: Extract<RunStatus, "running" | "awaiting_authorization">): void;
  /** 把用户的决定交回宿主记账：authorization_decided 只能由宿主的 ToolDispatcher 发布。 */
  settleAuthorization(runId: RunId, requestId: RequestId, decision: AuthorizationDecision): void;
  /**
   * 网关最近一次给出的具体失败码。Pi 把上游错误折叠成 stopReason:"error"，
   * 光看它只能报「流中断」；拒发、鉴权失败、重定向这些区别必须保留到运行终态。
   */
  gatewayFailure(): VshErrorCode | undefined;
}

export interface RunInput {
  runId: RunId;
  sessionId: string;
  prompt: string;
  systemPrompt?: string;
  /**
   * 同会话已完成的历史（双方消息，按序）。宿主负责「当前消息只传一次」：
   * history 不含本轮 prompt，引擎也不得把它再拼进 prompt。失败/取消的历史不污染（宿主只记成功轮）。
   */
  history?: { role: "user" | "assistant"; text: string }[];
}

export interface RunOutcome {
  status: Extract<RunStatus, "succeeded" | "failed" | "cancelled">;
  reason?: VshErrorCode;
  stopReason?: StopReason;
  /** 助手最终文本，用于会话历史；不在事件流之外另开叙述通道。 */
  text: string;
}

/** Pi 的 StopReason 含 pending/deferred 等中间值，映射到内部契约的五值。 */
function mapStopReason(reason: string): StopReason {
  switch (reason) {
    case "stop":
    case "pending":
    case "deferred":
      return "stop";
    case "length":
      return "length";
    case "toolUse":
      return "toolUse";
    case "aborted":
      return "aborted";
    default:
      return "error";
  }
}

/**
 * 一轮任务 = 一个 Pi Agent 实例。规划要求每次运行有独立 runId，
 * 且实例不复用可避免跨任务的工具与状态串台（这也是取消语义的边界）。
 */
export class PiEngine {
  private agent: Agent | undefined;
  private readonly ports: EnginePorts;

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(ports: EnginePorts) {
    this.ports = ports;
  }

  /** 宿主取消入口：Pi 的 abort 会把中断传播到模型流与工具（§2 取消传播约束）。 */
  abort(): void {
    this.agent?.abort();
  }

  async run(input: RunInput, signal: AbortSignal): Promise<RunOutcome> {
    const { runId } = input;
    // 预取消（M0-C3）：signal 在调 run 之前就已 abort。这里必须直接返回，
    // 一次模型请求、一次工具调用、一次授权申请都不能发生 —— 也不能写 running 状态，
    // 否则叙述里会出现「运行过」的假象（主审实测：running / message_start / message_end 都留下了）。
    if (signal.aborted) {
      return { status: "cancelled", reason: "VSH_E_ENGINE_CANCELLED", text: "" };
    }
    // messageId 由本侧生成：Pi 的消息对象没有稳定 id，且每个 chunk 会给出新的 partial 对象，
    // 按对象引用映射会把一条回复拆成多个 id（实测踩过）。因此以「最近一次 message_start」为准。
    let seqCounter = 0;
    let currentMessageId: string | undefined;
    const openMessage = (): string => {
      currentMessageId ??= `${runId}-m${++seqCounter}`;
      return currentMessageId;
    };
    const closeMessage = (): string => {
      const id = currentMessageId ?? `${runId}-m${++seqCounter}`;
      currentMessageId = undefined;
      return id;
    };

    // 进入运行态：状态与事件成对写入，事件流本身要能还原 run 的当前状态。
    this.ports.status("running");
    // status("running") 会同步派发 run_status，界面（或订阅者）可以在同一个回调里当场点停止：
    // 这一眼必须在构造 Agent / 发起请求之前补上，否则预取消与「启动中取消」一样会打到模型。
    if (signal.aborted) {
      return { status: "cancelled", reason: "VSH_E_ENGINE_CANCELLED", text: "" };
    }

    let finalText = "";
    let stopReason: StopReason | undefined;
    let failure: VshErrorCode | undefined;

    const tools: AgentTool[] = this.ports.toolDescriptors().map((descriptor) => ({
      name: descriptor.name,
      label: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.parameters,
      // 工具失败由 execute 返回 isError，不抛异常：Pi 的 loop 会把失败结果回给模型，保留一次自我修正机会。
      execute: async (toolCallId, params, toolSignal): Promise<AgentToolResult> => {
        const result = await this.ports.runTool(
          runId,
          toolCallId,
          descriptor.name,
          (params ?? {}) as Record<string, unknown>,
          toolSignal ?? signal,
        );
        if (!result.ok) {
          this.ports.emit({ type: "notice", runId, level: "error", code: result.errorCode ?? "VSH_E_TOOL_FAILED", ...(result.summary ? { detail: result.summary } : {}) });
        }
        return { content: [{ type: "text", text: result.content }], details: { ok: result.ok, summary: result.summary ?? "" }, isError: !result.ok };
      },
    }));

    const agent = new Agent({
      streamFn: this.ports.streamFn,
      // 归因头显式关闭：自托管节点不需要知道调用方是 Pi（隐私默认）。
      identity: { attribution: null },
      // 会话标识只用本地 runId，不引入上游的远程会话。
      sessionId: runId,
      // 工具串行执行，保证授权与执行顺序可审计，也避免并发写同一目标。
      toolExecution: "sequential",
      initialState: {
        model: this.ports.model,
        systemPrompt: input.systemPrompt ?? "你是 VoidSH 的本地助手。所有工具调用都会被逐条请求授权。",
        tools,
        // 同会话按序历史进入初始消息（仅文本块；当前 prompt 不在此列，只传一次）。
        messages: (input.history ?? []).map((h) => ({ role: h.role, content: [{ type: "text", text: h.text }] })) as unknown as AgentMessage[],
      },
      beforeToolCall: async (context, hookSignal) => {
        // 取消之后即使模型还在往里推，也绝不放行工具：授权申请与写入都得停在门外。
        if (signal.aborted) return { block: true, reason: "运行已取消" };
        const callId = context.toolCall.id as CallId;
        const tool = context.toolCall.name;
        const args = (context.args ?? {}) as Record<string, unknown>;
        // 策略事件（tool_requested / authorization_required / authorization_decided）由宿主的
        // ToolDispatcher 唯一发布，这里只做「要不要放行」的控制流，避免同一调用出现双份叙述。
        const request = this.ports.prepareAuthorization(runId, callId, tool, args);
        if (!request) return undefined;

        this.ports.status("awaiting_authorization");
        const decision = await this.ports.requestAuthorization(request, hookSignal ?? signal);
        this.ports.status("running");
        // 决定必须回写宿主：否则用户拒绝在事件流里不可见，审计缺一环。
        // 回写的是真实请求 id —— 用 callId 拼的假 id 会让审计指向另一条（甚至不存在的）请求。
        this.ports.settleAuthorization(runId, request.id, decision);
        if (decision !== "approved") {
          // 阻塞而不是终止：让模型知道被拒，可以继续别的路径或结束。
          return { block: true, reason: `本地策略未通过（${decision}）` };
        }
        return undefined;
      },
    });
    this.agent = agent;

    const unsubscribe = agent.subscribe((event) => {
      switch (event.type) {
        case "message_start": {
          if (isAssistant(event.message)) {
            this.ports.emit({ type: "message_start", runId, messageId: openMessage() });
          }
          break;
        }
        case "message_update": {
          if (!isAssistant(event.message)) break;
          const messageId = openMessage();
          const part = event.assistantMessageEvent;
          if (part.type === "text_delta") this.ports.emit({ type: "text_delta", runId, messageId, delta: part.delta });
          else if (part.type === "thinking_delta") this.ports.emit({ type: "thinking_delta", runId, messageId, delta: part.delta });
          break;
        }
        case "message_end": {
          if (!isAssistant(event.message)) break;
          const message = event.message;
          stopReason = mapStopReason(message.stopReason);
          if (message.stopReason === "error") failure = this.ports.gatewayFailure() ?? "VSH_E_GATEWAY_STREAM_INTERRUPTED";
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => (block as { text: string }).text)
            .join("");
          finalText += text;
          this.ports.emit({ type: "message_end", runId, messageId: closeMessage(), stopReason });
          break;
        }
        // tool_execution_* 不映射成事件：工具结果叙述由宿主的 ToolDispatcher 唯一发布（见 core/tools.ts），
        // 在这里再发一次会让同一次调用出现两条 tool_finished。
        case "agent_end": {
          if (signal.aborted) failure = "VSH_E_ENGINE_CANCELLED";
          break;
        }
        default:
          break;
      }
    });

    // 取消传播：外部 signal 直接 abort Pi，Pi 再把中断传向流与工具。
    const onAbort = () => agent.abort();
    signal.addEventListener("abort", onAbort, { once: true });

    // 最后的守门点：构造 Agent 与发起请求之间还有微任务窗口，取消可能正好落在这里。
    // 走这条路要把刚注册的监听与订阅注销干净，否则每次取消都在 signal 上留一个钩子。
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      agent.abort();
      this.agent = undefined;
      return { status: "cancelled", reason: "VSH_E_ENGINE_CANCELLED", text: "" };
    }

    try {
      await agent.prompt(input.prompt);
      await agent.waitForIdle();
    } catch (error) {
      failure = failure ?? (signal.aborted ? "VSH_E_ENGINE_CANCELLED" : "VSH_E_ENGINE_UNAVAILABLE");
      this.ports.emit({
        type: "notice",
        runId,
        level: "error",
        code: failure,
        // 只带诊断类别，不带正文（规划：日志不记正文与凭据）。
        detail: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      this.agent = undefined;
    }

    // 中断有两种来源，必须分开记：宿主取消算 cancelled；
    // 网关或上游把流打断（Pi 报 aborted 但本次 run 的 signal 并未 abort）算 failed，
    // 原因取网关给出的具体码。两者都不能记成成功。
    if (signal.aborted) {
      return { status: "cancelled", reason: "VSH_E_ENGINE_CANCELLED", ...(stopReason ? { stopReason } : {}), text: finalText };
    }
    if (stopReason === "aborted") {
      return { status: "failed", reason: this.ports.gatewayFailure() ?? "VSH_E_GATEWAY_STREAM_INTERRUPTED", stopReason, text: finalText };
    }
    if (failure) return { status: "failed", reason: failure, ...(stopReason ? { stopReason } : {}), text: finalText };
    return { status: "succeeded", ...(stopReason ? { stopReason } : {}), text: finalText };
  }
}

/** AgentMessage 允许宿主自定义消息类型，因此按 AssistantMessage 的独有字段窄化，而不是只看 role。 */
function isAssistant(message: AgentMessage): message is AssistantMessage {
  // partial 消息同样带 stopReason（流中途为 "pending"）与 api/provider；usage 只在终态出现，不能用来窄化。
  return message.role === "assistant" && "stopReason" in message && "api" in message;
}

