# VoidSH 与 Pi 0.80.3 扩展接口对照

以 `@earendil-works/pi-coding-agent` 0.80.3 发布包的类型声明为基准。统计按成员名去重，包含受限映射。相同名称不保证所有参数、返回值或生命周期都等价。

## 接入与验证

在可信启动脚本中调用 `preloadPiExtension(extension)`，或用 `new VshRuntime(ctx, { ...config, piExtensions: [extension], piFlags: { sample: true } })`。需要标准审批宿主。扩展是本机受信任的 Node 模块，能直接运行代码，审批只约束通过宿主调度的调用。不要加载不可信工作区脚本。启动时先探测命令和工具，随后每次命令或运行各建一个扩展实例，模块顶层全局变量仍由 Node 共享。

在仓库根目录执行，示例依赖独立安装。

```bash
npm --prefix examples/pi-permission-system ci
npm --prefix examples/pi-permission-system run test:compat
npm --prefix examples/pi-permission-system test
pnpm check:full
```

`test:compat` 对照声明检查接口名和事件清单，再加载官方 hello、input-transform、session-name。事件清单检查只检查分类，实际行为由宿主生命周期测试、网页测试和权限扩展测试覆盖。

## ExtensionAPI

| 接口 | 宿主行为 |
|---|---|
| `on`、`events` | 串行钩子和实例内事件总线。总线 on 返回退订函数。未映射事件不会触发。 |
| `registerTool` | 支持参数 schema、文本结果、JSON details、进度和取消。名称不得与已注册工具或内置工具冲突。遵守配置工具白名单、扩展检查和宿主逐次审批。 |
| `getAllTools`、`getActiveTools`、`setActiveTools` | 读取当前可见描述和名称。激活集只能缩小，运行开始后模型已收到的声明不会撤回，实际执行仍复核。 |
| `registerCommand`、`getCommands` | 列出本实例扩展命令。启动时注册的命令进入网页斜杠菜单，同名网页命令优先。 |
| `registerShortcut` | 修饰键加字母或数字，网页空草稿且空闲时生效。也可用 `/key-ctrl-alt-k` 这样的命令触发。浏览器保留键可能无法捕获。 |
| `registerFlag`、`getFlag` | 布尔值或字符串，由宿主 piFlags 配置或扩展默认值提供。 |
| `sendMessage`、`registerMessageRenderer` | 文字通知和进程内自定义条目。组件按 100 列纯文本渲染，依赖 TUI 主题时回退到原文。不自动插入模型上下文。 |
| `sendUserMessage` | 仅网页命令生成待确认草稿，无自动提交或运行中插队。 |
| `appendEntry`、`setSessionName`、`getSessionName`、`setLabel` | 同宿主同会话跨运行共享，重启清空。最多 256 条自定义记录，每条 JSON 最多 65536 字符。名称只供扩展使用。 |
| `exec` | 仅在已启动且启用 Bash 的运行里执行。按参数逐个引用，固定会话目录，支持超时及取消。走 tool_call 和宿主 Bash 审批，不接受递归调用。 |
| `setModel`、`registerProvider`、`unregisterProvider` | 仅注册、移除已有网关模型别名，选择唯一匹配的连接。网页命令可切换连接，运行只能在引擎启动前选择。不接收凭据、新端点、自定义请求头或传输实现。 |
| `getThinkingLevel`、`setThinkingLevel` | 按会话保存，启动时传给引擎，实际推理能力由模型决定。 |

## 事件

| 事件 | 映射范围 |
|---|---|
| `session_start`、`resources_discover`、`session_shutdown` | 实例启动、资源发现通知和释放。不会从扩展返回的路径自动加载代码或资源。 |
| `session_info_changed`、`session_before_switch` | 名称改变和扩展命令请求切换前的取消检查。普通网页切换不触发。 |
| `input`、`before_agent_start` | 支持继续、处理完毕、文本转换和链式系统提示词替换。保留用户原始记录，未接入图像和自定义消息注入。 |
| `context`、`before_provider_request`、`after_provider_response` | 历史裁剪后可替换消息及请求体。响应只读状态码及 content-type、x-request-id、retry-after。 |
| `agent_start`、`agent_end`、`turn_start`、`turn_end` | 转发引擎生命周期，轮次从零开始。 |
| `message_start`、`message_update`、`message_end` | 观察消息和增量，不接受结束时替换历史。 |
| `tool_execution_start`、`tool_execution_update`、`tool_execution_end` | 引擎事件与扩展工具主动上报的进度。 |
| `tool_call`、`tool_result` | 工具参数副本只供检查，拒绝优先。结果可改写文本和 details，不能将执行失败改判成功。 |
| `model_select`、`thinking_level_select` | 扩展 API 设置模型和思考等级时产生。 |
| `project_trust`、`session_before_fork`、`session_before_compact`、`session_compact`、`session_before_tree`、`session_tree`、`user_bash` | 未映射。没有对应的信任协商、分支、手动压缩、树导航和用户感叹号命令流程。 |

## 上下文、会话与网页

- `ui`、`mode`、`hasUI`、`cwd`、`signal`、`abort`、`isIdle` 对应当前实例。工具检查询问时使用 rpc 模式，其余使用 print。`isProjectTrusted` 恒为假，`hasPendingMessages` 恒为假，`getContextUsage` 返回 undefined。`model` 和 `modelRegistry` 只读，提供 getAll、getAvailable 和 find，不提供密钥。
- `getSystemPrompt` 返回扩展准备阶段的提示词，`getSystemPromptOptions` 仅含工作目录。`waitForIdle` 仅适用于空闲命令，`reload` 重载宿主资源。`newSession` 仅建空白会话，`switchSession` 使用宿主会话 ID。未提供 `shutdown`、`compact`、`fork`、`navigateTree`。
- `sessionManager` 包含 `getCwd`、`getSessionId`、`getSessionName`、`getHeader`、`getEntries`、`getEntry`、`getLabel`、`getLeafId`、`getLeafEntry`、`getBranch`、`getTree`。提供打开时的历史快照和进程内条目，树只有一条线性分支。`getSessionDir`、`getSessionFile` 返回 undefined，宿主无 Pi JSONL 会话文件。
- `notify`、`setStatus`、`setWorkingMessage`、`setWidget` 输出文本。`setEditorText`、`getEditorText`、`pasteToEditor` 操作命令草稿，响应不会覆盖期间的新输入。`confirm` 和 `select` 仅工具检查阶段可用，选择只允许 Allow Once。`input` 和 `editor` 视作取消。
- 未提供终端专用的 `onTerminalInput`、`setWorkingVisible`、`setWorkingIndicator`、`setHiddenThinkingLabel`、`setFooter`、`setHeader`、`setTitle`、`custom`、`addAutocompleteProvider`、`setEditorComponent`、`getEditorComponent`、`theme`、`getAllThemes`、`getTheme`、`setTheme`、`getToolsExpanded`、`setToolsExpanded`。
