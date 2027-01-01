# VoidSH 内核架构审计与演进评估

> 审计日期：2027-01-01  
> 审计目标：评估 VoidSH 现有核心是否已形成完善的 Agent Harness 架构；在**兼顾 Pi Agent 的简约核心**与 **Cordis 的高扩展性**前提下，评估后续演进的真实改动面与分阶段路线。  
> 对标说明：下文引用的 LocalHarness 架构图仅作为分层视野参考，**不要求**与 VoidSH 一一照搬。

## 一、核心结论

VoidSH 的**核心执行内核（Core Harness）已经成型且边界扎实**：单机、单 Agent、单轮串行工具循环、两阶段工具治理、防重放/防 TOCTOU、失败关闭、单一出口网关、崩溃不重放语义全部落地，并由 AST 边界规则强制守护。

但它目前是**高可靠的 System 1 执行内核**，而不是覆盖参考图全栈的 Agent OS：

- **对照参考图覆盖度**：中间绿框（Core Harness）完成约 70%（强在 Loop / Permissions / Tool Registry，弱在 Context 自动压缩与 Memory 槽）；底层蓝框完成 Gateway 出口收口（强），不含 Managed Runtime；上层橙框（MetaHarness / System 2：Critic、Review/Revision 循环、Task Harness）基本空白，仅预留扩展钩子。
- **改动量总评**：**不大，而且不用动摇内核地基**。`packages/contracts` + `packages/core` + `packages/policy` + `packages/engine-pi` 四个包合计只有 **2,152 行**；真正需要补的“结构化 Trace + 内存淘汰 + 预算/自动压缩闭环 + 宿主拆分 + Cordis 扩展事件面”，**90% 的改动集中在 `apps/host` 与局部契约扩展**，核心包只需极克制的增量改动（甚至可以保持 `packages/core` 仍在 ~800 行量级）。

---

## 二、对标参考图：LocalHarness 分层视野

![LocalHarness 参考架构图](assets/localharness-architecture-ref.png)

*参考图已归档至 `docs/assets/localharness-architecture-ref.png`（1666×1402 PNG，418,148 字节）。*

### 对照表：LocalHarness 参考分层 vs VoidSH 现状

| 参考分层 | VoidSH 现状 | 关键实现模块 |
|---|---|---|
| **Channels（交互入口）** | 仅本机回环 WebUI（HTTP + SSE + 双提交令牌） | `apps/host/src/http.ts`、`apps/web/public/` |
| **Core Harness · Agentic Loop** | **完善**：委托 Pi `Agent` 跑单轮串行工具循环，宿主接管事件、生命周期与 `steer`/`followUp` 队列 | `packages/engine-pi/src/index.ts`、`apps/host/src/builtins/services/steering.ts` |
| **Core Harness · Permissions / 工具治理** | **完善（强项）**：两阶段 `prepareCall` → `execute`、一次性消费、参数摘要绑定、fail-closed 拦截、路径/凭据守卫、覆写批准快照 | `packages/core/src/tools.ts`、`packages/policy/src/index.ts`、`packages/policy/src/approval.ts`、`packages/policy/src/paths.ts`、`apps/host/src/builtins/services/file-tools.ts` |
| **Core Harness · Context / Compaction** | **基础可用**：单轮窗口裁剪（32 对 / 64KiB）+ 工具结果省略 + 手动 `/compact` 摘要检查点与撤销；**无自动压缩、无独立 Cruncher** | `apps/host/src/builtins/services/context.ts`、`apps/host/src/builtins/services/compaction.ts`、`apps/host/src/history.ts` |
| **Core Harness · Plugins / 可插拔** | **骨架齐全、生态空置**：Cordis 服务注册表 + 代际隔离 `ProfileManager` + 信任插件边界 + Pi 扩展适配层；默认启动 `catalog` 为空 | `apps/host/src/registry.ts`、`apps/host/src/plugins.ts`、`apps/host/src/adapters/pi-events.ts` |
| **Core Harness · Memory** | **仅会话历史**：SQLite 存消息、压缩检查点、运行账本与审批审计；无跨会话长期记忆槽/插件 | `apps/host/src/builtins/services/session-store.ts` |
| **MetaHarness（System 2）** | **空白**：预留了 `steering` 和 `beforeToolCall` / `tool_result` / `input` 等钩子，无内建 Critic、Review 循环或后台 Task Harness | `apps/host/src/adapters/pi-events.ts` |
| **Managed Runtime / Gateway** | **Gateway 强、Runtime 无**：`ModelGateway` 做好了唯一出网口管控；不含硬件感知、模型进程启停、请求队列或故障切换 | `apps/model-gateway/src/index.ts`、`apps/host/src/builtins/services/providers.ts` |

---

## 三、代码规模与基线快照

### 3.1 核心 TS 源码行数（审计时实测）

| 模块 | 行数 | 占比 | 定位与现状判断 |
|---|---:|---:|---|
| `packages/contracts/src/index.ts` | 270 | 3.1% | 零依赖/零 `node:` 契约层，极干净 |
| `packages/core/src/*.ts` | 703 | 8.1% | `run-registry.ts` 351、`tools.ts` 269、`registrations.ts` 50、`session-repository.ts` 27、`index.ts` 6 —— **极其简约** |
| `packages/policy/src/*.ts` | 763 | 8.8% | `index.ts` 307、`approval.ts` 293、`paths.ts` 163 —— 职责单一 |
| `packages/engine-pi/src/index.ts` | 416 | 4.8% | Pi 引擎适配与事件映射，干净 |
| `apps/model-gateway/src/index.ts` | 494 | 5.7% | 唯一模型出网口，安全边界紧 |
| `apps/host/src/**/*.ts` | 6,006 | 69.4% | 其中 `file-tools.ts` 1,779 行、`file-scan.ts` 522 行、`runtime.ts` 839 行、`http.ts` 528 行 |
| **合计** | **8,652** | **100%** | 内核四包合计仅 **2,152 行（24.9%）**，体积压力几乎全在 `apps/host` |

### 3.2 验证基线与门禁状态

- `scripts/core-baseline.json`（来源提交 `8e9f0cf`，Node `v24.19.0`，`win32/x64`）：`packages: 7`、`totalBytes: 2,428,735`、`webGzipBytes: 23,416`、`readyMs: 366`、`rssBytes: 93,290,496`。
- 审计时实测：
  - `pnpm check:boundaries`：通过。
  - `pnpm typecheck`：通过。
  - `pnpm check:core`：产物构建完成（335 files，2.49MB，7 packages，extracted 1），`tests/core-dist.test.ts` **18/18 通过**。
- 审计时工作树注记：最近提交 `2359e0f`，存在 17 个设置中心相关未提交改动（未在本审计中修改任何既有源码）。

---

## 四、做得扎实的架构优势

1. **硬边界由 AST 门禁强制守护**：`scripts/boundary-rules.mjs` 限制了 `contracts`、`core`、`policy`、`engine-pi`、`model-gateway`、`host` 的依赖方向，`node:child_process` 仅限 `apps/host/src/builtins/services/bash.ts` 与 `apps/host/src/builtins/services/os-shell.ts` 静态具名导入 `{ spawn }`；`scripts/build-core.mjs` 剥离上游遥测并锁定形状哈希。
2. **单一事实源的运行状态机与事件流**：`packages/core/src/run-registry.ts` 是唯一入账点；实时订阅 `observe()` 与断线续传 `since()` 共用同一个 `SequencedEvent` 对象。`closing` / `terminal` / `cancelRequested` 三个哨兵保证了取消优先、不发伪造终态、不重复终态，配合 `apps/host/src/http.ts:319-398` 的先订阅再缓冲消除 SSE 补发乱序。
3. **TOCTOU 与重放防护到位**：工具执行前用 `snapshotArgs()` 深拷贝（`packages/core/src/tools.ts:236-249`），策略层以稳定 JSON + SHA256 绑定参数与规范化路径，授权令牌一次性消费；文件覆写额外绑定 `lstat + digest` 批准快照（`apps/host/src/builtins/services/file-tools.ts:65-83`）；取消路径补齐了 `settlePublishedWithoutWait`（`packages/policy/src/approval.ts:239-252`）。
4. **组合根清晰、失败关闭一致**：`apps/host/src/runtime.ts` 为独立 `cwd` 会话创建独立 `ToolDispatcher`；`ModelGateway`（`apps/model-gateway/src/index.ts:300-379`）禁用环境变量代理、丢弃 SDK 注入的 `init.headers`、强制 `redirect: "manual"`、区分连接超时和流空闲超时且不做隐式重试。
5. **崩溃恢复语义明确**：重启时 `SQLiteStore.recoverInterrupted()`（`apps/host/src/builtins/services/session-store.ts:220-233`）原子地将未完成 run 标为 `failed` 并拒绝未决审批（不重放工具副作用）；`runtime.ts` 的 `restore()` 按持久化 `stopReason` 改判旧账中的假成功。

---

## 五、已确认的架构缺口与债务

| 优先级 | 问题 | 精确位置 | 影响 |
|---|---|---|---|
| **P0** | 只存成功轮次纯文本，无结构化工具轨迹（tool call / result / thinking / usage）持久化 | `apps/host/src/history.ts`、`apps/host/src/builtins/services/session-store.ts` | 无法做跨轮次复盘、上下文精确回放或挂载外部 Critic / Review 插件 |
| **P0** | `RunRegistry` 内存无界留存，历史事件无落盘分离 | `packages/core/src/run-registry.ts:64`（`runs` Map、`RunRecord.events` 无淘汰） | 长期运行 RSS 线性增长；过程事件重启后丢失 |
| **P1** | `RunRegistry.budgets` 只定义未消费 | `packages/core/src/run-registry.ts:66,188,202,330-331`；`packages/engine-pi/src/index.ts:413` 注释注明上游 `usage` 未透传 | 没有真实的 token / 步数 / 时间预算闭环 |
| **P1** | 压缩仅支持空闲时手动 `/compact`，无自动水位触发与 `getContextUsage()` | `apps/host/src/builtins/services/compaction.ts`、`apps/host/src/adapters/pi-context.ts:56` | 长会话容易触顶或靠粗暴裁剪丢信息 |
| **P1** | `runtime.ts` 职责过重（839 行）+ `file-tools.ts` 膨胀（1,779 行） | `apps/host/src/runtime.ts`、`apps/host/src/builtins/services/file-tools.ts` | 后续挂载多插件、新渠道或 System 2 编排器时耦合成本陡增 |
| **P2** | Cordis 扩展面偏窄：`PluginAPI` 仅暴露 `tool()` 和 `onDispose()` | `apps/host/src/plugins.ts:8-14` | 插件目前只能注册工具，还不能订阅运行事件、提供 Memory 槽或挂载审查/任务控制循环 |
| **P2** | 契约重复与小瑕疵：`http.ts` 重复定义终态集合；`runId`/`sessionId` 为裸 `string`；非 bash `result.details` 走 `JSON.parse(JSON.stringify(...))` | `apps/host/src/http.ts:462-466`、`packages/contracts/src/index.ts:9-13,41-45`、`packages/engine-pi/src/index.ts:205` | 存在契约漂移与潜在序列化异常风险 |
| **P2** | `piTools` / `piCommands` 仅构造期 probe 一次；`providers.ts` 主密钥为本机文件；`bash.ts` 无 OS 沙箱 | `apps/host/src/runtime.ts`、`apps/host/src/builtins/services/providers.ts`、`apps/host/src/builtins/services/bash.ts` | 动态能力变更感知弱；系统级隔离需按部署目标另行补齐 |

---

## 六、兼顾“Pi Agent 简约核心 + Cordis 高扩展性”的演进原则

要同时保住两头，**核心原则是做“外挂”，不做“内塞”**：

1. **锁死 `@voidsh/core` 的简约边界**：永远只放会话状态机、单一事实源事件账本、两阶段工具分发、预算硬闸门与取消传播。**不要**把 MetaHarness（Review/Critic）、Memory 实现、Managed Runtime、渠道协议或任何自然语言意图猜测（详见 `docs/PROJECT-ISSUES-1231.md` 教训）塞进 `core` 或 `engine-pi`。
2. **用 Cordis 当扩展脊柱，而非只当生命周期包装**：现有 `ServiceRegistry`（`apps/host/src/registry.ts`）和代际隔离 `ProfileManager`（`apps/host/src/plugins.ts`）底子很好，只需要把 `PluginAPI` 与宿主服务接口从“只能注册工具”扩成**少量正交的钩子/槽位**（运行事件观察、上下文/记忆提供者、压缩策略、审批后处理、运行前/后钩子）。
3. **Core 负责“绝对可信的单次运行”，Cordis 插件负责“可替换的智能策略”**：例如未来的 Review Loop / Critic / Task Harness、跨会话 Memory、新渠道（CLI/IM/桌面），全部作为 Cordis 服务订阅 `RunRegistry` 事件流并调用公开的 `startRun` / `cancel` / `steer` 入口，这样就算某个 Meta 插件崩了或拔掉，简约核心依然独立可测、零耦合。
4. **守住隐私扫描门禁**：新增结构化事件或轨迹落盘时，必须遵守 `scripts/privacy-scan.mjs`（R2/R3 约束正文不进日志和普通事件；若新增事件类型，需同步评估 `KNOWN_EVENT_TYPES` 枚举）。

---

## 七、现在改起来要动多少？（工作量与风险评估）

### 7.1 总体判定

**改动面可控，不需要重写，也不需要推翻 `core` 或 `policy`。**  
对照现有 8,652 行核心源码，把核心补成“内核完善 + 高扩展底座”的四个阶段总改动量大约在 **1,000–1,600 行增量/重构**，其中 `packages/core` 自身净增不到 150 行。

### 7.2 分阶段改造清单

| 阶段 | 目标 | 涉及文件 | 预估改动量 | 风险与兼容性影响 | 是否动内核契约 |
|---|---|---|---|---|---|
| **阶段 1：极小清债**（顺手可做） | 消除契约重复与序列化隐患 | `apps/host/src/http.ts`（复用 `isTerminal`）、`packages/engine-pi/src/index.ts:205`（安全克隆替换 `JSON.parse(JSON.stringify(...))`）、`packages/contracts/src/index.ts`（可选：为 ID 加 brand 类型） | **~50–100 行**（若加 brand 类型另算约 80 行类型标注） | **低**。现有 18/18 产物测试与主套件可完整回归 | 否（brand 可后置） |
| **阶段 2：Trace 落盘 + 内存淘汰**（解锁全局的前提） | 结构化工具轨迹持久化 + `RunRegistry` 活跃窗口 LRU 淘汰 | `apps/host/src/builtins/services/session-store.ts`（新增 `run_events` / `tool_traces` 表与按 run 读写）、`packages/core/src/run-registry.ts`（增 `evictCompleted()` 与事件数/运行数上限）、`apps/host/src/history.ts`（按需重建历史）、`packages/core/src/session-repository.ts`（可选扩展只读查询口） | **~300–450 行**（1 个 schema 迁移 + 2–3 组单测） | **中**。需保证 SQLite 旧库平滑建表、恢复语义不变，且严格区分“对外 SSE 脱敏事件”与“本地会话轨迹” | 轻微（向后兼容增量） |
| **阶段 3：预算与自动压缩闭环**（补全 System 1） | 接通 `usage` 计数与 `budgets` 强制中断；提供 `getContextUsage()` 与自动水位压缩 | `packages/engine-pi/src/index.ts`（终态透传 `usage`）、`packages/contracts/src/index.ts`（可选补充 `RunUsage` 类型/事件字段）、`packages/core/src/run-registry.ts`（消费 `budgets`、累计 usage）、`apps/host/src/builtins/services/compaction.ts`（加水位阈值触发）、`apps/host/src/adapters/pi-context.ts:56`（接通 `getContextUsage()`） | **~250–400 行** | **中**。需注意上游不同协议 `usage` 字段可能缺失（缺省按未知处理，不误杀运行）；若动事件类型需同步检查 `privacy-scan.mjs` 与 `build-core.mjs` | 轻微（可选字段） |
| **阶段 4：拆分 `runtime.ts` + 拓宽 Cordis 扩展面**（搭起 System 2 插槽） | 让宿主编排模块解耦，并把 `PluginAPI` 升级为真正的扩展底座 | `apps/host/src/runtime.ts`（按职责拆出 `run-orchestrator` / `compact-coordinator` / `pi-host` / `settings-facade`，保留 `VshRuntime` 薄门面）、`apps/host/src/plugins.ts`（扩展 `PluginAPI`：`onEvent`、`contextProvider`、`memorySlot`、`beforeRun`/`afterRun` 钩子，保持 `trustedPlugins` 边界）；`file-tools.ts` 可单独拆分为 read/write/edit/preview 子文件（纯重构，不动行为） | **~400–650 行移动/整理**（含 `file-tools.ts` 拆分则另约 300 行搬迁） | **中-低**。主要是结构重组；只要保持 `VshRuntime` 和 `ServiceFactories` 公开签名不变，外部与测试改动很小 | 否（扩展宿主插件契约） |

### 7.3 哪些东西**明确建议现在不动**

- **`packages/policy/`（763 行）**：TOCTOU、一次性消费、批准快照和取消审计已非常成熟，保持稳定即可。
- **`apps/model-gateway/`（494 行）**：唯一出网口和双超时管控已经严密；未来真要做多端点负载均衡/本地推理进程管理（参考图蓝框），应在外围新建独立包，不要污染网关安全边界。
- **内建 MetaHarness（Critic / Review Loop / Task Harness）**：不要在内核没完成阶段 2–4 之前硬写进仓库；先完成阶段 2–4 后，它们可以作为**零侵入的 Cordis 插件**按需插拔。
- **`bash.ts` 的 OS 级沙箱**：改动量远大于上述四项且强依赖平台方案（Windows/WSL/容器），属于独立里程碑，不与本次内核完善混做。

---

## 八、推荐执行顺序

1. **先提交或收口当前 17 个设置中心未提交改动**，避免内核重构和设置中心改动搅在同一个 diff 里。
2. **阶段 1（~1 天内）**：修 `http.ts` 终态复用和 `engine-pi:205` 安全克隆，跑通 `pnpm check:full`。
3. **阶段 2（核心解锁）**：落地 `run_events`/`tool_traces` 表与 `RunRegistry` LRU 淘汰，确保 `core` 行数仍维持在 ~800 行以内。
4. **阶段 3（闭环补全）**：接通 `usage` → `budgets` 与 `getContextUsage()` → 自动水位压缩。
5. **阶段 4（扩展底座）**：拆分 `runtime.ts` 并扩充 Cordis `PluginAPI`；**至此 VoidSH 即形成“简约核心（Pi Agent）+ 高可扩展底座（Cordis）”的完整架构**，后续无论是接 Memory 插件、多渠道，还是按 LocalHarness 图演进 Critic / Review 循环，都可以纯插件化增量推进。

> 每次阶段改动后均需通过既有门禁：`pnpm check:boundaries`、`pnpm typecheck`、`pnpm check:privacy`、`pnpm check:core` 与主测试套件；并对照 `scripts/core-baseline.json` 关注打包体积与启动时延（`readyMs`、`rssBytes`）不出现异常回退。
