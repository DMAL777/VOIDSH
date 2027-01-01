# ADR-0001 · 执行引擎：宿主进程内编排上游库，不派生上游 Node，也不 fork 上游源码

- 状态：已采纳（M0，2026-12-29）
- 决策人：本人（认可方向）+ lead（实现与取证）
- 关联：[MAINTENANCE.md §2](../../MAINTENANCE.md)、[DEVELOPMENT.md](../../DEVELOPMENT.md)、[docs/PROGRESS.md §2/§3/§4.7](../PROGRESS.md)

## 背景

本项目的信任边界是：执行只发生在本人机器上的宿主进程里，模型请求只能经由一个受控出口，工具执行只能由宿主授权。审查上游 `@earendil-works/pi-ai@1.12.0` 时发现三件与这条边界直接冲突的事实（均已定位到文件，见 PROGRESS.md §2）：

1. 内置 `providers/radius-config.js` 带 `radius.pi.dev` 默认端点；
2. `providers/preferred.js` 等路径做 provider 自动发现；
3. `auth/oauth/`、`@google/genai`、`@aws-sdk/*`、`http(s)-proxy-agent` 等会向外发请求的实现，全部在 pi-ai 声明的依赖里（10 个 runtime 依赖）。

同时 `@earendil-works/pi-telemetry@1.12.0` 确实存在于依赖树中（pi-ai 的 `dist/models.js:6` 经 `dist/telemetry.js` 进入可达闭包）。

## 候选方案

| 方案 | 做法 | 代价 |
|---|---|---|
| A 派生上游 Node | 让 pi 自己的 node 进程跑执行循环，宿主只下发任务 | 出口控制权回到上游代码：默认端点、provider 发现、凭据读取都在我们改不到的地方；工具授权要多造一层跨进程协议；「宿主独占执行」变成「宿主转发执行」 |
| B 宿主进程内编排 | 用 `pi-agent-core` + `pi-ai` 两个库，模型出口由本地 `apps/model-gateway` 注入 `streamFn`，工具由 `packages/policy` 授权后由宿主执行 | 上游 API 变化直接命中我们（靠 `packages/contracts` 与测试吸收）；provider SDK 与遥测包仍在安装树里，需要静态 + 动态两条证据链 |
| C 内置并修改上游源码（vendor） | 把 radius / oauth / 无用 provider 删掉后自带 | MAINTENANCE.md §2 明确禁止「每轮重新删除上游遥测的长期补丁链」；每次升级重做补丁，且丢上游回归测试 |

## 决策

采纳 B。四道控制落在本地代码，不侵入上游：

1. **出口**：`Agent`/`streamFn` 由网关注入。实测证明该注入对上游实现有约束力：`pi-ai/dist/api/openai-completions.js:125` 把 `options.fetch` 传给 `createClient`，`:472-502` 构造 `new OpenAI({ baseURL: model.baseUrl, fetch })` —— 端点来自白名单 connection，HTTP 栈用我们传入的受控 fetch（拒 redirect、连接与空闲超时、出口审计、失败码归类）。重试也有两层，都要关：`:134` 的 `requestOptions.maxRetries: 0` 关掉 OpenAI SDK 自带重试，`:136-140` 的 `retryProviderRequest(..., { maxRetries: options?.maxRetries })` 是 pi-ai 自己的一层，由网关传 `maxRetries: 0` 关闭（`apps/model-gateway/src/index.ts:288`）。只关其中一层是不够的 —— 这点写在这里防止后人只看到 `:134` 就以为重试已全禁。
2. **工具**：`beforeToolCall` 只做授权判定，实际执行走 `EnginePorts.runTool` → `ToolDispatcher.execute`；参数在授权后改变则 `check()` 拒（`VSH_E_POLICY_ARG_MISMATCH`）。
3. **身份与归因**：`identity: { attribution: null }`（`packages/engine-pi/src/index.ts`）关掉 `utils/identity.js` 的 `https://pi.dev` 归因常量；上游包内的 URL 字面量由 `scripts/dep-graph.mjs` 逐项处置。
4. **未采用的能力**：不引用 `streamProxy`（pi-agent-core 根入口会再导出它，其 `dist/proxy.js:72` 有 `fetch(proxyUrl/api/stream)`，端点由调用方传入）；不引用 radius / oauth 路径。

不 fork、不 vendor、不改上游一行代码：`upstreams.lock.json` 里每个上游的 `ourPatches` 为空。

## 后果（接受什么）

- 依赖闭包里仍有 `openai`（在 `api/openai-completions` 入口的可达集合内，实测）与 `pi-telemetry`（在两个入口的可达集合内）。这两条不是「缺席」，所以必须一直带证据：静态由 `pnpm check:deps` 拦（已把二者登记为「已处置」并附代码行依据），动态要靠进程出口监听，属未测项（PROGRESS.md §5）。
- 安装体积债：pi-ai dist 5.0 MB / 979 文件，其中 anthropic / google / aws / proxy-agent 等实现不在可达集合内但仍被安装。M0 接受，是否 vendor 收缩留到升级操作单里决定。
- 上游契约漂移由本地 `packages/contracts` 与 35 项测试吸收。实际依赖的上游扩展点是 `Agent` 的 `streamFn`、`identity`、`sessionId`、`toolExecution`、`beforeToolCall` 与 `streamSimple` 的 `fetch` / `maxRetries`（`packages/engine-pi/src/index.ts:152-166`、`apps/model-gateway/src/index.ts:284-290`）。这些点一旦被上游改掉或收回，本 ADR 的决策前提即失效。

## 什么情况下推翻

- 上游把模型端点硬编码或收回 `streamFn`/`fetch` 注入点；
- 运行时出口监听发现未经网关的请求（包括 telemetry 上报）；
- 出现必须修改上游才能实现的能力。此时先在 ADR-0002 里评估「接口层 shim」而非「删补丁式 vendor」。
