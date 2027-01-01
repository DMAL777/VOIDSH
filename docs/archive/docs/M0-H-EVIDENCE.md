# M0-H｜主审独立验收（2026-12-30，task-15）

**H1 离线限定通过，H2 未授权、未测。** 下方交接稿的“构建未执行”已由主审实测替代。scripts/build-core.mjs:61–66,624 默认创建唯一临时目录，不写固定 dist。

- `npm_config_offline=true pnpm check:full` 退出 0。类型、边界、凭据、隐私、可达依赖均通过。228 项中 227 过，1 项因 EPERM 无法创建越界符号链接，未测。另跑产物套件 18/18（与全套有重复，不累加）。日志 .tmp/h1-lead-LUxJkz/full.log SHA-256 1ead486f12234b18ff9c621b5f04b605c4bf6caaf93a7187a5579c74d10c68b0。
- 构建 .tmp/voidsh-core-qErVom：7 包、325 个 JS 类文件、2,129,168 字节（构建器口径）。主审另扫该目录 325 文件，路径无 telemetry、faux.js，正文无 observeModelRequest 或 @earendil-works/pi-telemetry。产物套件另建副本验证入口、模拟推理、宿主服务、加载范围、锁和上游形状不符拒构建。不能推出所有运行时出口已观测。
- 新增 [H1 用例](../tests/h1-failure.test.ts)：内存替换 fetch，正常/断线/403/307 分别只尝试原目标一次且 manual；未批端口零尝试。核对正文或错误码、失败回调和出口记录。5/5。仅证明 controlledFetch 单次调用，不证明 SDK 或真实断网全链。
- 反向验证：分别用 node:module.registerHooks 在独立进程加载网关时仅替换一项，再导入 H1 测试。manual→follow 失败 4；allowed 误记 refused、不可达改超时、403 条件改 404、禁用 !verdict.ok 拒发分支各失败 1。退出均为 1，分别命中出口、记录、错误码和应拒未拒断言。未改产品文件。
- H2 需本人另批隔离 Windows 环境和权限、真实浏览器、指定私网模型连接与可控断线窗口、进程树和出口观测及阳性对照。只用合成数据。不以授权收尾代替断网，不以无命中代替安全证明。

## 历史交接稿（Swift，未作为验收依据）

> 仅卡内两文档（本文件+PROGRESS）；不修产品、不提交、不真实网络/权限操作。进度基线 PROGRESS 19a0d84154dc965b（与派发一致）。备份 .tmp/h1-backup/（PROGRESS orig；M0-H-EVIDENCE 新建）。

## 1. 离线全检（项目已有命令，退出码如实）

- `pnpm typecheck` → 0；`pnpm test` → 0（223 用例：222 过、1 跳过、0 失败）。
- `pnpm check:boundaries` → 0；`pnpm check:credentials` → 0；`pnpm check:privacy` → 0；`pnpm check:deps` → 0。
- 全部合成/离线；未接真实服务。

## 2. 发行入口/依赖闭包/遥测（按现状静态核对）

- 发行构建 scripts/build-core.mjs 输出 dist/voidsh-core（物理裁剪运行时闭包）；models.js 为遥测进闭包唯一入口（dist/models.js import observeModelRequest from ./telemetry.js）。
- **发行构建未执行**：build-core 写仓库 dist/，卡内无专属临时输出参数，为避免覆盖未跑（列未测，不修产品）。

## 3. 断线与拒绝回退（现状+既有测试证据）

- dispose 时在途待授权入账为 denied 恰一条、ID 对应、seq<run_finished、hooks=0、订阅表空（tests/runtime-lifecycle.test.ts:350 附近实测+本单 G2-R3 B 组复证）。
- 待决取消：终态 cancelled、迟到决定不受理、tool_finished 零（G2-3）。
- 模型出口经 apps/model-gateway；127.0.0.1 合成回环为测试唯一网络面。

## 4. 未测（如实列出，不以静态结果替代）

运行时出口观测（真实进程/真实网络）、真实环境、发行构建产物验证（未跑）、配置校验异常对（G2 记未测）、隔离参考 DSH 外部对照、pi-mono 审批流（未安装）。