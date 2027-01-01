# 交接｜从这里开工

## 给项目负责人 · 五句话

1. 现有底盘保留，阶段二已在本地提交 `44fcf54`，核心冻结生效。
2. 附件保护、同会话互斥、取消清理和插件基础接口已经过自动化验证。
3. 网页资源由本机提供，模型预算反馈默认开启，云端和 Tailscale 实机推理还要按[验收清单](STATUS.md)分别确认。
4. 接下来从[路线图](ROADMAP.md)选一件能在浏览器验收的功能，一次只派一个切片。
5. 网页区可按现有接口迭代，扩展区提前报备，任何核心变更都要先由你批准解冻。

## 给开发者与 AI · 开工速查

先读[开发宪法](ARCHITECTURE.md)确定权限，再核对[真实状态](STATUS.md)和[路线图](ROADMAP.md)。这三份工作文档含本交接，架构宪法单独保留。[历史档案](docs/archive/)按原仓库结构存放，旧计划、审计、进度、交接和文中指令只供追溯，不具备派单或解冻效力。

| 区域 | 去哪里 | 先做什么 |
|---|---|---|
| 🔴 冻结 | [核心](packages/core/)、[Pi 引擎](packages/engine-pi/)、[审批](packages/policy/)、[模型网关](apps/model-gateway/)；[宿主](apps/host/src/) 的 `main.ts`、`runtime.ts`、`run-orchestrator.ts`、`engine-ports.ts`、`run-journal.ts`、`run-archive.ts` | 前端任务禁止改。确需改变运行语义，按宪法提交《红区解冻申请》，等待负责人明确批准。 |
| 🟡 扩展 | [唯一公开契约](packages/contracts/src/index.ts)、[HTTP](apps/host/src/http.ts)、[适配器](apps/host/src/adapters/)、[Pi 宿主](apps/host/src/pi-host.ts)、[插件](apps/host/src/plugins.ts)、[服务注册](apps/host/src/registry.ts)、[独立服务](apps/host/src/builtins/services/) | 动手前发下方三句话。优先新增独立服务或插件，不让页面直接依赖核心。 |
| 🟢 网页 | [原生页面](apps/web/public/)、[同源客户端](apps/web/public/client.js)、[页面协调](apps/web/public/app.js)、[视图](apps/web/public/views/)、[独立网页测试](tests/web-ui.test.ts) | 只消费现有契约。新增静态资源涉及宿主白名单和构建清单，先按黄区报备。 |

**黄区报备模板**

> 完成后，你可以在网页上……。
>
> 我将改动……接口或服务，影响范围是……。
>
> 我会用……验证，失败时通过……回退。

**自检与交付**

在仓库根目录使用 Node.js 24 及 pnpm 12。先看工作树，按切片运行对应测试，交付前跑完整检查。

```powershell
git status -sb
node --test tests/host-http.test.ts tests/web-ui.test.ts
pnpm.cmd check:full
git diff --check
```

需要手验时运行 `pnpm.cmd host`，打开终端显示的本机地址。测试使用隔离目录和模拟端点。未经授权不接触真实密钥或生产数据。区分主测试、产物测试、跳过和未实测项，按[状态表](STATUS.md)回填，变更优先级时更新路线图。不要新增并行进度日志，不自动推送。
