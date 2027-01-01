# 运行账本、预算与扩展接口

## 宿主配置

- `VSH_MAX_STEPS`：单次运行允许的 Pi 模型请求次数。`VSH_MAX_TOKENS`：累计上游已报告的用量；缺失时不猜测。两者仅接受正整数。达到上限后不能继续调用工具或追加模型请求；最后一轮恰好用完且正常停止可以成功。用量在每轮结束时结算，不能保证上游不会在一轮内超出额度。
- `VSH_RUN_TIMEOUT_MS`：用户消息入账后到引擎返回的限时，正整数，最大 2147483647。包括等待审批和运行前自动压缩。预算默认不设，超限为 `failed / VSH_E_BUDGET_EXCEEDED`。手动压缩及摘要服务请求不计入 Pi 步数和 token 账本。
- `VSH_AUTO_COMPACT=0` 关闭自动摘要。默认根据历史窗口的估算用量在 80% 水位触发，保留最近两轮；生成失败回退原历史。自动摘要会通过当前连接额外请求模型，可能产生费用。手动 `/compact`、`/compact undo` 保留。
- 嵌入方可传 `RuntimeConfig.budget`（`maxSteps`、`maxTokens`、`timeoutMs`）、`autoCompact`（`false` 或 `highWatermark`、`keepRecentTurns`）和 `retention`（`maxCompletedRuns`、`maxCompletedEvents`）。

## 冷热分离

默认完成窗口为 128 次运行、20000 条事件，先达到任一上限即按整次运行淘汰；活动运行不裁剪。`runtime.runs` 只表示热窗口，查询历史请用 `runtime.status`、`runtime.since`、`runtime.sessionSnapshot`。自定义存储默认不自动淘汰，支持冷读后可显式配置。

SQLite 首次打开时自动创建 `run_events` 和 `tool_traces`。事件按运行及序号读取，工具请求与完成可用 `runtime.sessions.readToolTraces?.(runId)` 查询。归档不记录工具参数和结果正文、思考正文、审批预览或路径；最终回复从原会话按分片长度重建。冷读保留事件顺序，不保证正文逐字复刻。老库没有轨迹时只合成已有回复与终态。崩溃恢复不执行工具。淘汰只影响内存，磁盘记录随会话删除级联清理。

## Cordis 插件

受信任插件可通过 `api.beforeRun`、`api.onEvent`、`api.afterRun` 注册观察者，通过 `api.contextProvider(fn)`、`api.memorySlot(name, fn)` 同步提供上下文。均返回注销函数，运行期间固定插件代际。上下文提供者返回字符串或 undefined，每项最多 4 KiB，合计最多 16 KiB；持久记忆由插件自行管理。观察者接触的是实时数据，不能把其内容直接当作可公开日志。插件异常不会改变运行结果。未内置跨会话记忆、审查循环或任务调度器。
