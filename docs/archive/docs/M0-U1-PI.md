# M0-U1：上游 Pi（pi-agent-core / pi-ai 1.12.0）与 VoidSH 引擎对照（R2）

> 只读研究记录。证据全部来自盘上获准快照，未联网、未执行、未安装。
> 版本核实：`.upstream-audit/earendil-works-pi-agent-core-1.12.0/package.json:3` 与 `.upstream-audit/pi-ai/package.json:3` 均为 `"version": "1.12.0"`。
> 许可来源：pi-ai `package.json:106` 与 pi-agent-core `package.json:37` 均为 `"license": "MIT"`。
> R2 修订：按主审批准的分层设计重写——补 prepareToolCall 双 signal 检查（:481、:506）与 :268-290 请求转换简述；删「无遥测面」「双方均未实现恢复语义」「无前置授权概念」「仅三包」「block/missing/aborted 只到 tool_requested」等越界断言；U1-V2 限定单个已批准且成功执行样本；声明首轮备份为写后副本非基线。

## 1. 上游 Pi 原生结构（事实，含行号）

- **循环入口**：`.upstream-audit/earendil-works-pi-agent-core-1.12.0/dist/agent-loop.js:16` `agentLoop(prompts, context, config, signal, streamFn)`；`:33` `agentLoopContinue`（末条为 assistant 时拒绝，`:37-39`）；共享 `runLoop`（`:84`）：外层 follow-up 队列、内层工具轮转（`:92-95`），每轮 `prepareNextTurn`（`:98`，注释明说可用于 compaction，`:112-114`）与 `prepareRequest`（`:128`）钩子。
- **请求转换（:268-290 简述）**：`streamAssistantResponse`（`:265`）先经 `transformContext` 钩子（`:267-269`），再 `convertToLlm` 把 AgentMessage[] 转 Message[]（`:271`），`normalizeContext` 归一（`:272`），解析 apiKey（`getApiKey` 钩子优先，`:274`），最后调 `streamFunction` 并合并 identity 与 signal（`:275-281`）；流事件 `start` 时把 partial 推入上下文并发 `message_start`（`:287-292`）。
- **工具准备的双 signal 检查**：`prepareToolCall` 在 `beforeToolCall` 钩子**前**检查 `signal.aborted`（`:481`，命中即返回 immediate error 结果，不调钩子）与**后**再检查（`:506`，命中同样 immediate error）——signal 包夹钩子；注释引 #9986：取消后仍记录结果，不留无结果的调用。
- **工具执行**：`:372` `executeToolCalls`，按 config 选串行（`:380`）或并行（`:414`）；`tool_execution_start` 事件（`:352/:385/:418`）；未知工具走 `missingToolError`（`:492`）；参数经 `validateToolArguments`（`:498`）。**上游不含任何内置工具实现**——`.upstream-audit/earendil-works-pi-agent-core-1.12.0/dist/index.js` 仅导出 agent/agent-loop/proxy/stream-fn/types；工具全部由调用方经 config 注入。
- **Agent 封装**：`.upstream-audit/earendil-works-pi-agent-core-1.12.0/dist/agent.js:93` `Agent` 类（转录、生命周期事件、steering/follow-up 队列 `PendingMessageQueue :60`）；`DEFAULT_MODEL`（`:18-29`）仅为占位常量，语义未验证，不作断言；`convertToLlm` 只透 system/user/assistant/toolResult（`:4-9`）。
- **pi-ai**：`.upstream-audit/pi-ai/dist/index.js` 直接导出面含 `auth/credential-store`、`auth/helpers`、`models`、`utils/*` 等；**telemetry 不在直接导出面**（models.js 内部引用 `observeModelRequest`）。`telemetry.js` 默认 NOOP：`:106` `NOOP_TELEMETRY_METRICS`、`:129` `NOOP_TELEMETRY_CONTEXT`——不配置适配器即不上报，非默认上报。凭据/OAuth/重试等面仅见模块存在，行为未验证，不作断言。

## 2. VoidSH 对照（事实，含行号）

- **引擎只做映射**：`packages/engine-pi/src/index.ts:1-10` 头注明「事件映射 + 生命周期」三不原则（不接管权限、不连模型、不重复执行工具）。`Agent` 为值导入（`:11`），pi-agent-core/pi-ai 其余为类型导入（`:12-13`，含 pi-ai 的 `AssistantMessage`/`Model`）。`EnginePorts`（`:27-56`）：emit/streamFn/toolDescriptors/prepareAuthorization/requestAuthorization/runTool/status/settleAuthorization/gatewayFailure。
- **工具注入**：`:143-162` 由宿主 `toolDescriptors()` 生成 `AgentTool[]`，execute 只转发宿主 `runTool`（唯一执行点），失败回 `isError` 给模型保留一次自修正（`:148-160`）；`:171` `toolExecution: "sequential"`。
- **授权前置**：`:178-200` `beforeToolCall` 内 `prepareAuthorization` → `requestAuthorization` → `settleAuthorization` 回写宿主记账；拒绝时 block 而非终止（`:196-197`）。
- **streamFn→流式事件映射**：`:204-231` 订阅 Pi 事件：`message_start`（assistant 窄化 `:292-295`）→ emit message_start；`message_update` 的 `text_delta`/`thinking_delta` → 同名事件（`:212-218`）；`message_end` → stopReason 映射（`:223`，`mapStopReason :74-89` 把 pending/deferred 归 stop、error 取 `gatewayFailure()` 或流中断码 `:224`）。
- **Abort 路径**：`:245-246` 外部 signal → `agent.abort()` 传播至流与工具；`:250-256` 构造与发请求之间的微任务窗口守门（注销监听/订阅后返回 cancelled）；`:280-287` 终态分型：宿主取消 cancelled / Pi 报 aborted 但本地未取消 failed（网关码）/ 其他失败 failed。
- **宿主组合根**：`apps/host/src/runtime.ts:1-9` 分工注释（Gateway 独占模型出口、Engine 只跑 loop、Dispatcher+Broker 决定能否执行、FileTools 唯一碰 fs）；`authTtlMs = 120_000`（:80 附近）。
- **SessionStore**：`packages/core/src/run-registry.ts:343-344` 内存 `Map<SessionId, ChatMessage[]>`；快照内未见持久化实现（不断言「未实现」，仅「未见」）。

## 3. 差异结论（仅列已证实项）

| 维度 | Pi 原生 1.12.0 | VoidSH | 行号证据 |
|---|---|---|---|
| 内置工具 | 无（调用方注入） | 无（宿主 ToolDispatcher 注入） | agent-loop.js:492 / index.ts:143 |
| 遥测 | 默认 NOOP（telemetry.js:106,129） | 引擎导入面无 pi-ai telemetry（导入面可证）；宿主面未查 | index.ts:11-25 |
| 工具并发 | 串行/并行可选（:380/:414） | 强制串行（index.ts:171） | 两处行号 |
| 工具阻断 | 具备阻断钩子（beforeToolCall，signal 包夹 :481/:506），策略由宿主提供 | 同钩子位置接入人工授权，策略由宿主提供 | agent-loop.js:496-523 / index.ts:178-200 |
| 取消 | signal 传播（agent-loop.js:61）+ 钩子包夹检查 | 三重守门 + 终态分型 | index.ts:114,135,250,280-287 |
| 事件名 | tool_execution_start（上游内部事件） | tool_requested（内部契约） | agent-loop.js:352 / packages/contracts/src:106 |

## 4. 缺证待补件（仅列，不阻塞）

1. **完整 Coding Agent 扩展加载**：快照内含 core/ai/telemetry 三目录（不排除其他存在），快照内未见扩展/插件加载机制可对照；若需对照须另获准上游扩展包（待批）。
2. **内置工具实现**（bash/edit/read 等）：上游无实现可对照，VoidSH FileTools 自研。
3. **上游钩子前后取消顺序**：`prepareNextTurn`/`prepareRequest` 执行中 signal abort 的先后语义，快照内无测试可证，未验证（prepareToolCall 的包夹检查 :481/:506 是工具路径，非全钩子路径）。
4. **会话持久化/compaction 实物**：上游仅钩子（agent-loop.js:98），VoidSH SessionStore 快照内未见持久化实现（run-registry.ts:343-344）；双方恢复语义快照内均未见实现，不断言。
5. **多 Agent/子任务编排**：快照内未见（仅 steering/follow-up 队列）。
6. **版本漂移**：本结论仅对 1.12.0 有效；升级须重核（engine-pi 头注 :9 已立规）。

## 5. 能区分两者的验证用例（设计，未执行）

- **U1-V1 遥测面**：静态断言 engine-pi 导入面无 pi-ai telemetry（index.ts:11-25）；上游默认 NOOP 行为如需动态验证须执行（未做）。
- **U1-V2 工具执行计数**：单个已批准且成功执行的工具调用样本，事件流中 tool_requested 与宿主 tool_finished 叙述恰各一条（宿主唯一发布，index.ts:233-234 注释）；若引擎重复映射会出现双份。不对 block/missing/预取消路径作事件计数断言（这些路径可能完全不进宿主）。
- **U1-V3 并发序**：并发工具请求下授权决定与执行一一对应（强制串行 index.ts:171）；上游并行模式（agent-loop.js:414）的顺序保证未验证，不断言乱序。
- **U1-V4 取消窗口**：signal 在构造 Agent 后、发请求前 abort，应零模型请求零工具调用（index.ts:250-256 守门）；上游同场景无对应守门（未验证，仅结构差异）。
- **U1-V5 钩子包夹取消**：引用上游 prepareToolCall 双检查（agent-loop.js:481、:506）设计：beforeToolCall 期间 abort，钩子后检查应拦截执行并记录 immediate error 结果；VoidSH 侧对应行为未验证。

## 6. 证据边界

本文件全部行号以 2026-12-30 盘上快照为准；未运行任何代码，§5 为设计未验证；推测性断言已按 R1/R2 删除；缺证项见 §4。**备份声明**：首轮 `.tmp/u1-backup-a91k2f/` 为写后副本，不是改前基线，不得引用为基线；R1 改前基线为 `.tmp/u1-r1-backup-k3m8xq/`，R2 改前基线为 `.tmp/u1-r2-backup-p7v2nm/`。