# M0-U2：Cordis 原生生命周期与 DSH 装配方式对照（R2 重写）

> 只读研究记录。未运行插件/上游、未联网、未改配置。R2 修正：§2 分写两层处置语义（fiber 级并发 / 单 effect 内逆序串行）；_reload 失败表述改为「失败仍走清理，不保证自动恢复上一可用实例，区分部分清理与恢复旧版本」；版本段以 app.asar/dsh/package.json:7 精确 4.1.0 为准；UI 模板注明为作者指引非强制要求。
> **版本**：运行安装 DSH `0.2.2-rc.5`（Desktop app.asar 锚点）；安装 cordis **精确 `4.1.0`**（`app.asar/dsh/package.json:7` `"@deepseek-ai/cordis": "4.1.0"`，非 peer 范围）；快照 `.upstream-audit/deepseek-ai-cordis-4.3.0` 为 4.3.0——两版本不同，行号结论限 4.3.0 快照可见部分，差异未验证（缺证①）。
> **许可证**：cordis `MIT`；dsh-agent-loop `MIT`（package.json:32）。
> **DSH 用户文档**：`docs/user/index.md` 存在（read 实读，:5-6 重定向 `./guide/quickstart`）。

## 1. Cordis 注册与依赖注入（4.3.0 快照）

- **Service**：`src/service.ts:12` 抽象类；构造器（:44-60）经 `ctx.reflect.provide` 注册，拥有者 fiber 卸载自动注销（:38-42）。
- **provide/注销（reflect.ts:350-414，公开可观察）**：provide 经 `ctx.fiber.effect` 注册；重复注册同名服务抛 `service "name" has been registered at <fiber>`（:364）；注销 effect：删 store → notify → 等 dependents 清理（无直接 dependents 也让拍，保证子 cleanup 仍可访问继承服务，:372-380）→ 删 provision。`notify()`（:393-414）：对注入相关 fiber 重新评估后 emit `internal/service`——服务替换对依赖方是公开可观察的再加载触发。
- **服务替换**：仅拥有者 fiber 可 set，未 provide 即 set 抛错（reflect.ts:21-24、:248）。

## 2. Cordis 处置与 reload/unload 时序（两层语义分写）

- **单 effect 内部（逆序串行）**：fiber.ts:479-506 单个 effect 自己的 disposables 以 `splice(0).reverse()` 逆序、异步 disposer 经 `task.then` 链式串行，`disposing` 卫兵防重入。
- **fiber 级（并发）**：fiber.ts:788 `await Promise.all(this._disposables.clear().map(...))`——fiber 的多个 disposables **并发**执行，各自 composeError 包装，失败仅 `ctx.logger.error` 不上抛。两层不可混同。
- **失败清理**：fiber.ts:560-575 同步 setup 失败与 owner unload 竞态：失败 effect 不对外返回，内部调用经 `inFlight` 等待 rollback。
- **_reload/_unload**：fiber.ts:739-768 `_reload`：committed 拷贝、对外来 impl 加 dependents、让拍、epoch 未变才 `_execute`；失败仅 log，epoch 未变才置 `_error`+INACTIVE（被取代的 load 不失败新目标）；随后经 `_updateState` 转 `_unload`（:760-815：让拍→过渡后 abort→等 dependents 离开 provisions→`allSettled(execution.tasks)`→并发 disposables→release providers→epoch≠INACTIVE 转 `_reload`）。
- **失败语义（R2 修正表述）**：加载失败**仍走清理**（disposables、dependents 等待、provider 释放照跑）；**不保证自动恢复上一可用实例**——「部分清理完成」与「恢复到旧版本」是两回事，源码无后者承诺（缺证②）。

## 3. DSH 自身如何组合（讲 DSH，不以 VoidSH 代替）

- **标准循环**：`@deepseek-ai/dsh-agent-loop/README.md:12`——创建/恢复会话；turn = 模型请求 + 流式响应 + 工具执行 + 持久历史；`ctx.agents` 编程式 API；工具执行器拥有 dispatch/并发/取消/日志；取消保留已交付文本。
- **模型适配层**：`@deepseek-ai/dsh-llm-pi-ai/README.md:12`——路由到 pi-ai providers / OpenAI 兼容网关 / 自托管；每请求解析凭据免重启。**Pi AI（目录/协议适配）与 Pi Agent Core（循环语义）不混同**；VoidSH engine-pi 与 DSH agent-loop 接线未验证（缺证③）。
- **Host 插件**：`host-plugin.md:3-27`——bundle = `dsh.bundle.patch` YAML insert。
- **UI 插件**：`ui-plugin.md:3-13`——`dsh.client` + slots；**templates/decoration 是插件作者指引，非 DSH 内部强制要求**。
- **预设**：`compositions.md:3-9`——bundle patch 携带，不就地编辑；出厂 standard/ptc/minimal/cordis。
- **公开 vs 私有**：README/docs/skills/patch 声明 = 公开接口；包内 src 内部 = 私有。

## 4. 三层边界

| 层 | 归属 | 证据 |
|---|---|---|
| Cordis 生命周期（§1-2） | Cordis 公开契约（MIT） | cordis src 行号 |
| agent-loop/pi-ai/bundle/preset/UI slot | DSH 公开接口 | README + references 行号 |
| 授权记账/运行注册/会话存储/工具分发/网关 | VoidSH 自研 | runtime.ts:1-9、packages/core、policy、model-gateway |

## 5. 停机 vs 卸载（VoidSH）

- **停机**：`main.ts:157-164` `runtime.dispose()` → `server.close()` → `ctx.fiber.dispose()` → `exit(0)`；:134-147 单请求异常只回类别。
- **dispose 收口（非 cancel）**：`runtime.ts:275-292` 在途待授权按 denied 入账 + revokeAll → `markUnfinishedInterrupted` → 逐 run abort → 释放记账；「宿主已不存在，没有 finally 可等」——finally 不是 cancel。
- **插件级卸载**：cordis fiber 语义已证；VoidSH 未实现 fiber 级挂钩与授权回收联动（缺证④）。
- **网关错误路径**：`model-gateway/src/index.ts:232` 失败码透传、:274-279 分类 TIMEOUT/UNAVAILABLE、:303 onFailure、:394-395 兜底。

## 6. 门闩反证设计（仅公开可观察行为，未运行）

1. **fiber 级并发**：一 fiber 挂 E1/E2/E3，disposer 记录 start/end 并 await 共享门闩（三者皆 start 才放行，**finally 强制放开防死锁**）；并发完成 = 反证串行；若超时未齐 = 并发不成立。只观察 disposer 回调时序，不读私有字段。
2. **单 effect 内逆序**：用真实允许的形状（单 effect 注册两个 disposer）记录顺序，断言逆序。
3. **失败隔离**：一个 disposer 抛错，断言其余完成、无 unhandled rejection。
4. **_reload 失败**：第二次执行抛错，断言清理完成（disposers 跑过）且依赖方被通知；**只断言清理与通知，不断言恢复旧实例**；被取代 epoch 不置错。
5. **provide 重复**：同名二次 provide 断言抛 `has been registered at`。

## 7. 缺证清单

1. cordis 4.1.0（安装）与 4.3.0（快照）符号差异未验证。
2. _reload 失败后是否/如何恢复上一可用实例：无承诺、未验证。
3. VoidSH engine-pi 与 DSH agent-loop/pi-ai 接线未验证。
4. 插件级卸载与 VoidSH 授权回收联动未实现未验证。
5. §2/§6 均为源码观察与设计，未运行验证。

## 8. 证据边界

行号以 2026-12-30 盘上快照与安装锚点为准（ASAR 内一律 read 实读）；未运行代码。备份：`.tmp/u2-r2-backup-m3p9/`（PROGRESS 4775bde47af0d74c60a06be10b02f13171c7ba11d93be22bf2dd183814a8a6bc、U2 前版 4e7d65b0b1360ad430239b28a34432f214b2b0fdb41bf016b8690c47dbb09260，64 位清单在内）。