# VoidSH 开发路线｜先把日常聊天和文件操作做稳

本页取代旧七阶段规划和 M0.5 书面演练。历史任务单只作参考，不据此恢复开发。负责人决定取舍并亲自验收。

## WebUI 专项入口（2027-01-01）

新会话先读 [交接 §0](docs/SESSION-HANDOFF.md) 和 [接入指南](docs/WEBUI-INTEGRATION.md)。前端槽位、资源打包和模型交互以现行代码及这两份文档为准；下文阶段记录不代表待办。

## 微内核边界（2026-12-31）

- Core 只依赖 contracts。保留运行状态、事件顺序、工具注册与调度、通用拦截器和会话仓储契约。审批记录、规则、凭证和等待不属于内核；Pi 只接收调用前钩子的阻塞结果。依赖检查禁止 Core 重新引入 policy。
- [宿主装配](apps/host/src/runtime.ts)默认启用[审批插件](apps/host/src/builtins/policy.ts)，策略实现仍复用独立的 @voidsh/policy 包。可信创建者可传 `policy: false`，在工作根内直接运行内置文件工具，仍检查版本和写入完整性。要禁用文件工具须另传 `files: false`。策略启动失败不得回落到无策略。无网页或模型开关，路径保护不随审批停用。
- [内置服务](apps/host/src/builtins/services/index.ts)按实例提供 Pi、模型网关、上下文、文件工具、工作区和 SQLite 工厂，`services` 可替换，`files: false` 可单独关闭文件工具。默认 SQLite 与工作区共享事务，改存储模型时需配套替换。默认提示词和[审批面板](apps/web/public/views/approval/index.js)在产品侧。
- 宿主负责生命周期、HTTP 鉴权、会话协调和审批接线。六项内置工厂与审批策略各有 Cordis 子作用域，随宿主释放，已取出的工厂和拦截器随之失效。运行中切换只覆盖工具插件及工具名单，替换存储、网关等服务仍须重建宿主。

### 策略与恢复

自定义策略工厂可只返回带同步拦截器的 [PolicyPort](apps/host/src/builtins/policy.ts)，需要交互时才提供等待器。宿主以请求过期时间与 120 秒上限中较早者为准。内置规则按运行和调用编号保留最严判定，异常或拒绝后不可重评放行。能力标识使用开放字符串，建议用领域前缀，未知能力在默认策略下须审批。

同一 SQLite 数据目录只交给一个运行中的宿主。启动时事务性关闭遗留运行和未决审批，不重放操作。普通查询连接不会触发恢复。自定义存储可实现同步 recoverInterrupted 钩子，返回中断的运行编号集合。

## 网页视图插件

右侧「会话列表」可切换工作区分组和紧凑列表，偏好保存在当前浏览器。紧凑视图平铺会话，搜索和分组在切回默认视图后恢复。工具配置和视图选择相互独立。

[注册器](apps/web/public/ui-plugins.js)只接收本页可信代码。[工作区](apps/web/public/views/workspace/index.js)、[会话](apps/web/public/views/sessions/index.js)、[聊天](apps/web/public/views/chat/index.js)和[审批](apps/web/public/views/approval/index.js)由[页面](apps/web/public/app.js)装配。`window.VoidSH.list()` 返回每个槽位的当前标识。以下示例在页面初始化后运行，调用 `undo()` 恢复上一视图。

```js
const undo = window.VoidSH.register({
  slot: 'sessions', id: 'example.count',
  mount({ root, read, watch }) {
    const paint = state => { root.textContent = `共 ${state.sessionIds.length} 个会话`; };
    paint(read());
    watch(paint);
  },
});
```

| 槽位 | `read()` 快照 | `actions` |
| --- | --- | --- |
| `workspace` | 工作区、选中项、默认目录、搜索/排序/筛选、高亮与管理状态 | `select(id)`、`edit({title,path})`、`manage('create' 或 'rename' 或 'delete' 或 'reveal', {id,path,title})`、`pickAndCreate()`、`promptAdd(prefill)`、`setSearchOpen(bool)`、`search(value)`、`setSort(mode)`、`setFilter(mode)`、`createSession(workspaceId?)` |
| `sessions` | 当前会话、编号列表、名称/时间/分组 Map、运行与待审 Set、搜索/排序/筛选与工作区 | `open(id)`、`search(value)`、`createSession(workspaceId?)`、`pickAndCreate()`、`manageWorkspace(...)`、`manageSession('rename' 或 'move' 或 'delete', id, fields)` 与对应弹窗入口 |
| `chat` | 会话、草稿、消息文本块、连接、忙碌和状态 | `edit(text)`、`submit()`、`stop()`、`follow(bool)` |
| `approval` | 审批卡片数组，含预览、结果和禁用状态 | `decide(id, 'approved' 或 'denied')`，最终状态以宿主事件为准 |

`mount` 同步执行，仅写自己的 `root`。用 `listen(target, event, fn)` 注册监听，`watch(fn)` 订阅后续更新，`cleanup(fn)` 登记逆序清理，也可返回清理函数。动作在挂载成功后启用，卸载后失效。挂载抛错会清理已登记的资源并保留在用视图。允许乱序撤销，移除顶层时重新挂载下一项，重新挂载失败则跳过该项。页面关闭时统一释放。插件私自创建的副作用由插件负责。

[Store](apps/web/public/store.js)维护会话、草稿、消息和审批状态，视图卸载后停止消费更新，恢复时从快照重绘。删除某个视图目录后，宿主页自动裁掉对应标记内的专属 DOM 和脚本，保留空槽供替代插件注册。没有审批面板时仍可通过 API 决定，超时不会批准。此接口没有安全隔离，不能加载未经审查的脚本。新增随产品发布的脚本要同步维护首页脚本顺序、宿主静态白名单、裁剪清单与页面测试。

## 网页斜杠命令

在聊天框首字符输入 `/`，用 ↑ ↓ 选择、Tab 或点击补全，Enter 执行完整命令，Esc 关闭菜单或结果。`//help` 将 `/help` 作为普通消息发送。命令仅在宿主连接就绪且任务空闲时执行，未知命令保留输入。命令结果只在当前页面显示，不写入模型历史。

| 命令 | 行为 |
| --- | --- |
| `/help` | 列出已注册命令 |
| `/new` | 在选中的工作区新建会话 |
| `/session` | 显示会话编号、目录和模型 |
| `/resume [会话 ID]` | 列出历史会话或打开指定会话 |
| `/model [连接 ID]` | 列出连接或切换当前页面的模型连接 |
| `/tools` | 显示本页最近一次获取的工具清单 |
| `/compact [摘要重点]` | 把旧的成功轮次交给当前模型生成摘要，可能分多次计费。下次续聊使用摘要和近期历史，原消息保留。详见[压缩与插件接口](docs/PI-COMPAT.md#手动压缩) |
| `/compact undo` | 撤销最近一次压缩，不调用模型 |
| `/reload` | 与右侧重载按钮共用宿主资源重载接口 |

`/model` 和 `/resume` 后输入空格可选择参数。可信网页插件在页面初始化后可以注册命令，处理器接收去除首尾空白的参数字符串和只读的会话、连接编号，可异步返回纯文本。命令名必须以小写英文字母开头，只接受小写英文字母、数字、下划线和连字符，不允许重名。插件卸载时调用返回的撤销函数。

```js
const dispose = window.VoidSH.registerCommand('where', {
  description: '显示当前会话编号',
  handler(args, ctx) { return ctx.session; },
});
// 插件卸载时调用 dispose()
```

`window.VoidSH.registerCommand` 只适用于同源网页插件。宿主还可以预加载可信 Pi 事件扩展，网页通过带鉴权的 `POST /api/pi/command` 调用已登记的命令。网页同名命令优先。

## 试用 Pi 权限扩展

默认宿主不加载第三方扩展。已安装项目依赖后，在仓库根目录执行以下命令。首次安装只影响[独立示例](examples/pi-permission-system/package.json)，已安装时可以跳过第一行。启动前确保原宿主没有占用同一个端口或数据库。

```bash
npm --prefix examples/pi-permission-system ci --ignore-scripts
npm --prefix examples/pi-permission-system test
npm --prefix examples/pi-permission-system start
```

[示例入口](examples/pi-permission-system/start.mjs)沿用宿主的模型、工作区和端口环境变量，默认地址 `http://127.0.0.1:8787`。真实扩展 `pi-permission-system@0.8.0` 使用自己的配置，默认全局策略在 `~/.pi/agent/pi-permissions.jsonc`。可以把 `PI_CODING_AGENT_DIR` 和 `PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR` 指向同一个独立的绝对目录。项目策略位于当前会话工作目录下的 `.pi/agent/pi-permissions.jsonc`。建议在临时工作区先试以下规则。

```json
{
  "defaultPolicy": { "tools": "ask", "bash": "deny", "mcp": "ask", "skills": "ask", "special": "ask" },
  "tools": { "read": "allow", "write": "ask", "edit": "deny" }
}
```

生成工具清单时，扩展只能减少可用工具。`write` 的扩展询问在审批卡中显示为 `pi.write`，选择允许一次后，原生 `write` 仍要独立审批。任一层拒绝、超时或取消都会拦截。`/tools` 展示宿主资源快照，模型实际可用工具还受本轮扩展过滤。`/permission-system` 命令已注册，原包的配置面板需要终端 TUI，网页中会提示该限制。网页不会写入永久授权。

[事件适配器](apps/host/src/adapters/pi-events.ts)接受 `RuntimeConfig.piExtensions` 或由可信入口调用 `preloadPiExtension`。启动时探测命令，每次运行或命令新建扩展实例，结束后通知关闭。已接入 `session_start`、`resources_discover`、`input`、`before_agent_start`、`tool_call`、`session_shutdown` 和命令文本反馈。`input` 只允许继续，其他结果中止本次请求。`sessionManager` 提供会话 ID，不提供 Pi 历史树或会话文件。工具询问支持 `ui.confirm` 与含 `Allow Once` 的 `ui.select`，不支持通用终端控件、任意选项和跨轮授权记忆。仅注册工具的扩展可继续走 `adaptPiPlugin`，不支持将工具注册和事件混在同一入口。

第三方代码与宿主同进程，能直接访问文件和环境变量。双层审批只约束宿主调度的工具调用。只加载已审阅的可信扩展，浏览器不能指定模块路径。只读演示和关闭原生策略的宿主不接受事件扩展。[真实扩展验收](tests/pi-permissions.mjs)使用临时策略与本地模拟模型，不改个人配置。

## 默认工具

标准宿主对模型提供四个工具。`read` 分页读取文本，`write` 新建或完整覆盖文本（空字符串会清空），`edit` 精确替换唯一匹配片段，`bash` 执行命令。`write` 统一按 `file.write.overwrite` 申请权限，覆盖时保留副本。工作区内按审批前快照选择写入方式，新建时同名文件已出现则拒绝。工作区外按次批准后才读取文件并绑定版本。

目录浏览和搜索默认交给 Bash。设置 `VSH_FILE_DISCOVERY=1` 或嵌入配置 `fileDiscovery: true` 可额外启用 `list` 和 `search`。自定义 Profile 的工具过滤请使用短名称。

## Bash 基础工具

标准宿主默认提供 [bash](apps/host/src/builtins/services/bash.ts)，只读演示、read 和 chat 不提供。Windows 使用 Git Bash，其他平台使用系统 Bash。可指定 VSH_BASH_PATH 为解释器绝对路径，或用 VSH_BASH=0 停用。不回退到 CMD 或 PowerShell。嵌入 VshRuntime 时须明确配置 bash 为 true 或绝对路径。

参数 command 是非交互命令，timeout_ms 默认 120000，上限 600000。每次都在会话工作目录启动新进程，目录切换不跨调用保留。标准输出和标准错误各保留前 64 KiB，返回给模型。事件摘要不包含命令正文。取消和超时尝试终止进程树，不能保证收回脱离的进程。

默认策略对 shell.bash 逐次审批。审批前核对完整命令，工作目录不提供隔离。Bash 能按宿主用户权限访问工作区外文件和网络，也不经过文件工具的备份与版本校验。显式关闭策略后没有审批，仅在可信环境使用。

## 工具插件与能力切换

1. [注册栈](packages/core/src/registrations.ts)按名称保留覆盖顺序，每次注册返回独立、幂等的撤销函数。宿主在[插件作用域](apps/host/src/plugins.ts)中提供 `tool`、`onDispose`、`ctx` 和配置。插件可动态增删工具，`file.*` 和六个内置短名称留给内置实现。每轮固定工具描述和调用实现，撤销后仅影响新任务。旧配置最后一个运行结束后按逆序清理。
2. 默认把原生插件的工具按外部能力 `plugin.invoke` 处理。只有宿主明确在 `trustedPlugins` 中列出的插件 ID 才能自行声明免审能力。可信装配端通过 `RuntimeConfig.plugins` 提供 `catalog`、`profiles` 和 `initial`。配置的 `plugins` 按顺序列出 ID 或 `{ id, config }`，`tools` 省略时不额外过滤，空数组关闭工具。切换串行执行，候选加载失败时回收候选作用域，保留原能力和版本。插件自行产生的外部副作用无法自动回滚。
3. 启动时用 `VSH_PROFILE` 选择 `default`（默认）、`read`（仅 `read`）或 `chat`（纯对话）。右侧面板通过鉴权接口 `POST /api/profiles/switch` 提交 `{ name }`。切换影响本宿主所有会话的新任务，其他页面可点重载资源同步显示，重启按环境变量重新选择。网页不能传入模块路径、实现或权限。
4. [适配器](apps/host/src/adapters/index.ts)只接入可信预加载模块，须显式列出工具名并启用审批。DSH 支持 `apply`、`ctx.tools.register`、`ctx.effect` 及文本渲染，Pi 支持 `registerTool` 和工具数组。默认策略对 `plugin.invoke` 按次审批。插件和宿主同进程，加载代码本身不受工具审批保护。未提供第三方沙箱、包安装、HMR 或完整上游插件 API。

## 四个阶段

0. **已封板。** 聊天、记忆、恢复和文件读写已由负责人验收。工具自行校验参数，分发器不识别具体文件工具，宿主通过 Pi 回调裁剪上下文。审批由 policy 统一处理，工作区外按次申请。
1. **个人日常可用。** 只做四件事：用 SQLite 替换存储；用原生 JavaScript 和 CSS 维护中文 WebUI；稳住读、列、搜、改、建五个工具；守住零遥测与模型网关白名单。不做 Windows 底层隔离、DSH 插件和联网功能。
2. **按需接插件。** 日常使用满 1～2 周后，由负责人选一个确实需要的插件，打通 Cordis 适配。不做兼容矩阵。没有真实需求就不启动。
3. **按需加固。** 当前 Bash 面向可信本地环境。处理高敏资料或运行不可信命令前应启用独立系统隔离。

## 阶段 1C-R2｜日常试用基线

1A 完成 SQLite 存储，1B 统一 HTTP 契约、初始化、会话快照和受控资源重载。1C 使用原生三栏界面；两轮整改覆盖长消息、移动抽屉、审批可见性和恢复。详见[验收记录](docs/PROGRESS.md#L1232)。

- 本地演示：先确认 28787 端口空闲，运行 `node scripts/demo-local.mjs`，看到宿主地址后在另一终端运行 `node scripts/check-web-layout.mjs 28787`。八档尺寸检查使用模拟节点，不代表真实推理测试。结束后在演示终端按 Ctrl+C。
- 真实模型：用独立工作根、合成文件和进程环境凭据；运行 `pnpm host`。`VSH_CONTEXT_WINDOW` 为大于 4096 的安全整数，默认 32768，只改变模型描述，不改变推理服务容量或历史裁剪策略。不得用标称窗口代替实测。
- 验收：运行 `pnpm check:full`；另测新建、精准修改、拒绝无落盘、跨表计算和回读。宿主在线时清除测试浏览器存储，唯一待审会话应自动恢复且不重发；有多个待审会话或已有其他会话选择时由用户选择。

## 阶段 1D｜升级保障已落地

[升级操作单](MAINTENANCE.md)规定版本审查、兼容验证、性能对照和离线回滚。日常 `pnpm check:full` 自动核对上游锁、入口和历史格式；实际升级另跑性能门禁与回滚演练。

## 阶段 1E｜工作区注册与新会话绑定

1. **注册表。** 宿主通过 ctx.vsh.workspaceRegistry 提供 create/get/list/delete/resolveByPath。已有本机目录按真实路径去重，UUID 标识，标题允许重复；`POST /api/workspaces` 创建重复路径时返回 `duplicate: true` 与原 `workspaceId`，`reveal` 仅在目录状态正常时经 [os-shell](apps/host/src/builtins/services/os-shell.ts) 在文件管理器中打开；`POST /api/workspaces/pick-dir` 经同一服务调用系统目录选择器（并发互斥返回 409，无图形环境或取消返回结构化状态）。`os-shell.ts` 与 `bash.ts` 是架构门禁仅允许静态具名导入 `{ spawn }` from `node:child_process` 的两个宿主服务。SQLite 独立保存注册信息、会话顺序与不可变 cwd；`sessions` 表另幂等维护可选 `title` 与 `group_workspace_id`（`POST /api/sessions/:id` 支持 `rename` / `move` / `delete`；移动仅改侧栏分组归属，不改 `session_workspaces.cwd`、不刷新 `updatedAt`，移到未分组时同步清理 `session_workspaces.workspace_id`；运行中或待审批会话删除返回 `409 VSH_E_SESSION_BUSY`）。不向模型开放注册表，不依赖 DSH 运行时。
2. **使用。** 侧栏以「工作区与会话」树形列表展示：无工作区且无会话时展示空状态引导，每组默认展示最近 5 条会话并支持展开其余项；添加项目优先唤起原生目录选择器，不可用时降级到手动路径模态框。工作区行悬停提供 `+`（就地新建会话）与 `⋯`（重命名、在文件管理器中打开、移除工作区）；会话行悬停提供 `⋯`（重命名、移动分组不改 `cwd`、删除会话）。移除只删注册关系，不删项目、历史或会话的目录记录，原会话归入「未分组」。默认和未绑定的历史会话继续用 scratch。目录丢失或变向时保留记录、标注「目录不可用」、禁用该组新建并拒绝运行；恢复原目录后重试。已有会话切换目录留给后续插件，不提供核心切换入口或改写 cwd 的接口。
3. **权限。** 每轮按会话固定文件工具根、审批目标和读写快照，不改全局工作目录。工作区内默认可读，写入与区外访问按次审批；凭据、存储及备份目录继续受保护。VSH_WORKSPACE_ROOT 仍是宿主数据根，不随项目改变。

## 阶段 2 候选（尚未实现）

按日常试用反馈决定是否启动。优先用设置中心或上下文统计验证内置 Cordis 插件的注册和卸载。宿主校验配置与权限，普通界面插件不注入模型提示词。统计应区分单次请求用量、会话累计消耗和窗口占用；供应商未返回的数据标为未知，不按零处理。

## 会话存取边界

[异步仓储](packages/core/src/session-repository.ts)由宿主 [SQLiteStore](apps/host/src/session-store.ts) 实现。默认在工作根的 `.vsh-store/sessions.sqlite` 落盘；`VSH_STORE_DIR` 可指定独立存储目录，测试可用 `:memory:`。不读取或迁移旧 JSON。文件库启用 WAL，备份前先停宿主。

会话元数据独立维护创建和更新时间，消息、审批按序追加，决定只更新一次。`runs` 单独保存轮次与回复，重启恢复时校验会话归属并标记中断。事件流和授权留在内存，审批记录不得用来重放授权。

## 分工

首席主程 GPT 6.3 Astra 亲自设计和修改 contracts、core、engine-pi、model-gateway、Cordis 接线及 SQLite 存储层，负责集成与验证。暂停给本地 Qwen4 派核心修改单；以后仅用于独立叶子工具、文档整理或产品运行模型。具体止损规则见[维护规范](MAINTENANCE.md)。
