# VoidSH 开发路线｜先把日常聊天和文件操作做稳

本页取代旧七阶段规划和 M0.5 书面演练。历史任务单只作参考，不据此恢复开发。负责人决定取舍并亲自验收。

## 四个阶段

0. **已封板。** 聊天、记忆、恢复和文件读写已由负责人验收。工具自行校验参数，分发器不识别具体文件工具，宿主通过 Pi 回调裁剪上下文。审批由 policy 统一处理，工作区外按次申请。
1. **个人日常可用。** 只做四件事：用 SQLite 替换存储；用轻量 React 或 Preact 做好中文 WebUI；稳住读、列、搜、改、建五个工具；守住零遥测与模型网关白名单。不做 Windows 底层隔离、DSH 插件和联网功能。
2. **按需接插件。** 日常使用满 1～2 周后，由负责人选一个确实需要的插件，打通 Cordis 适配。不做兼容矩阵。没有真实需求就不启动。
3. **按需加固。** 只有准备处理高敏资料或开放 Shell、联网时，才启动系统隔离；隔离到位再开放相应能力。

## 会话存取边界

[核心接口](packages/core/src/session-repository.ts)是阶段 1 的替换点。会话用 ensure、append、history、ids；运行记录用 recordRunStart、recordRunFinish、journal、runEntry。重启要能找回原会话、回复和中断状态，不混入别的会话。当前仍用 LocalStore，内存中的审批等待与批准不能跨重启复用。

## 分工

首席主程 GPT 6.3 Astra 亲自设计和修改 contracts、core、engine-pi、model-gateway、Cordis 接线及 SQLite 存储层，负责集成与验证。暂停给本地 Qwen4 派核心修改单；以后仅用于独立叶子工具、文档整理或产品运行模型。具体止损规则见[维护规范](MAINTENANCE.md)。
