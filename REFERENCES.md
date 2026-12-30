# VoidSH｜技术参考仓库与选型顺序

配套[开发规划](DEVELOPMENT.md)和[维护规范](MAINTENANCE.md)。面向个人 AI 开发、WebUI 优先。只列通用架构和工程基础设施，不按具体插件选型。这里是阅读清单，不是安装清单，也不是安全背书。优先级表示研究顺序。

## P0｜立项必须读，限三个核心上游

| 仓库 | 重点阅读与实验 | 预期产出 |
|---|---|---|
| [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | 从包清单与类型定义追踪 Cordis 来源、服务注册、装配、Web 模块加载、插槽和宿主启动；区分插件契约和发行版默认行为 | DSH 契约表、参考基线、不可引入的服务和依赖边界；不整体打包 |
| [earendil-works/pi](https://github.com/earendil-works/pi) | 从智能体执行入口到模型请求、事件流、取消和工具回传；比较最小运行时与完整编码助手的依赖闭包 | 最小 Pi 适配器原型、依赖图和异常行为测试；审查遥测相关依赖是否进入选定产物 |
| [cordiverse/cordis](https://github.com/cordiverse/cordis) | 对照上下文、服务注入、生命周期、事件、清理与异常传播，逐项比对 DSH 使用的实现 | 一份差异报告与单实例测试；不是 `@deepseek-ai/cordis` 可直接替换的假设依据 |

选型顺序：先用 DSH 实际依赖的 Cordis 版本做基线，再评估独立来源。严禁同时解析出多个互不兼容的内核实例。Pi 只通过自有接口暴露能力，避免后续升级要求整个 UI 和持久化模型同步修改。

## P1｜兼容设计与隔离边界，按问题阅读

| 仓库 | 可借鉴之处 | 不应照搬 |
|---|---|---|
| [weijiafu14/pi2dsh](https://github.com/weijiafu14/pi2dsh) | 对照 Pi 扩展与 DSH 服务之间的语义差异、版本矩阵和桥接边界 | 它面向已有 DSH 宿主，不能替代独立宿主或证明反向兼容 |
| [microsoft/vscode](https://github.com/microsoft/vscode) | 扩展宿主、进程通信、激活和版本化 API；研究扩展崩溃后的恢复 | 进程分离本身不保证权限隔离；不引入完整工作台 |
| [microsoft/Windows-classic-samples](https://github.com/microsoft/Windows-classic-samples) | Windows 原生进程、权限、访问控制和通信机制的实现参考；按目标系统验证 | 示例不是完整沙箱；不得据此认定已实现网络隔离 |
| [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) | 后续扩展工具协议、请求取消、传输层与错误语义 | 不将协议连接当作信任授权；首版非必需 |
| [tailscale/tailscale](https://github.com/tailscale/tailscale) | 首版部署参考：私网寻址、节点连接状态、直连及中继边界 | 复用已安装客户端，不将其编入宿主；私网连通不等于模型 API 已授权 |
| [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp) | 可选服务端参考：自托管模型 API、流式响应与资源占用；客户端无需加载模型 | 推理服务单独审计，模型权重许可独立于代码许可；不绑定单一后端 |

## P2｜本地测试与可选发布工具

优先准备 pnpm 与 Playwright，让 AI 能重复验证 WebUI。其余工具按风险和分发需求再引入，不作为个人原型的前置条件。

| 仓库 | 评估目标 | 准入测试 |
|---|---|---|
| [pnpm/pnpm](https://github.com/pnpm/pnpm) | 工作区、依赖锁、离线安装及构建脚本策略 | 缓存完整可断网安装；缺包时失败而不是临时下载 |
| [microsoft/playwright](https://github.com/microsoft/playwright) | 中文 Web 界面端到端测试、网络观测和交互回放 | 浏览器预置，合成数据运行；另外验证浏览器之外的进程 |
| [anchore/syft](https://github.com/anchore/syft) | 对目录和发布产物生成 SBOM | 比对锁文件、实际随包文件及打包后不可识别的模块，补齐遗漏 |
| [aquasecurity/trivy](https://github.com/aquasecurity/trivy) | 漏洞、误配置与敏感信息检查 | 评估离线规则库更新和过期处理；不承担无遥测证明 |
| [sigstore/cosign](https://github.com/sigstore/cosign) | 研究发布文件签名与独立验证流程 | 先验证私有密钥托管、离线验签及无公共记录外发；不默认采用公共服务 |

## 如何将参考仓库变成可维护的依赖

1. 记录用途：仅阅读、隔离测试对照、构建工具、生产依赖或源码内置。默认仅阅读；优先使用稳定的公开接口。
2. 核实仓库归属与迁移、许可证、维护状态、发布来源、提交与包之间的映射；原生文件、模型和素材另算。无法确认再分发权时不纳入发布物。
3. 在隔离环境运行最小实验，附反例：缺少依赖、权限拒绝、取消、异常、断网和清理。记录引入前后体积、进程和权限差异。
4. 通过审查后记录固定提交、包版本、校验值、测试范围、风险和替代路径，详见维护规范。禁止将本表链接直接批量克隆并加入运行时。

**核验范围：** 核心方向基于前期仓库定位、pi2dsh 项目说明与本机 DSH 插件开发资料；其余通用仓库为工程调研候选，未逐项核实当前提交、维护活跃度或许可证，也未做运行验证。具体版本和准入结论留给 M0，不以星数或最新标签替代审查。
