# WebUI 整体重写接入指南

2027-01-01 · 基于 `4350a32` 的实际接口。本文只交接现有能力，不预设新版视觉、前端框架或新增后端功能。先看 [交接首页](SESSION-HANDOFF.md)。

## 1. 在隔离环境看到改动

仓库根目录，Node ≥24、pnpm，首次安装 `pnpm.cmd install --frozen-lockfile`。以下 PowerShell 示例只修改本终端，端口占用时换一个。不要指向日用数据目录。

```powershell
$env:VSH_PORT = '38671'
$env:VSH_WORKSPACE_ROOT = Join-Path $env:TEMP ('void-ui-' + [guid]::NewGuid())
$env:VSH_STORE_DIR = Join-Path $env:VSH_WORKSPACE_ROOT '.vsh-store'
$env:VSH_BASH = '0'
Remove-Item Env:VSH_TEST_FIXTURES -ErrorAction SilentlyContinue
node apps/host/src/main.ts
```

打开 `http://127.0.0.1:38671/`。这是源码宿主，修改已有静态文件后刷新，改 TS 路由需重启。先检查无模型空态。要跑合成聊天，另一终端从仓库根运行 `pnpm.cmd mock-model`，确认监听默认 8788，再在设置中添加 `http://127.0.0.1:8788/v1`，选 `openai-completions`，**不要勾免鉴权**，输入本地测试占位值 `demo`（模拟聊天检查 Bearer 头，列表接口不检查），手动添加 `mock/stream` 并保存。无需真实密钥。临时工作根隔离数据库，不隔离同一用户的主密钥或系统权限。

交付时另跑 `pnpm.cmd host`，它构建或复用已核验的裁剪产物，不是源码热更新。不要直接编辑 dist、双击 HTML、另起纯静态服务器或把开发代理当成最终宿主。默认日用端口 8787 不用于上述试验。

## 2. 推荐改动边界

```text
同源 HTTP / SSE ⇄ app.js（会话、请求、恢复、页面外壳）
                    ⇅ actions / notify
                  store.js（内存状态、事件归并、分槽快照）
                    ⇅ read / watch
                  ui-plugins.js → 五个 views/*/index.js
```

**整体重写优先换布局、样式与五个视图，保留协调逻辑。** 新界面缺字段时先扩展快照和动作，确认宿主确实没有数据再动契约。不要为每个组件新开一套请求、事件流或全局状态。视图是可信同源脚本，不是第三方代码沙箱。

| 入口 | 接入要求 |
|---|---|
| [页面骨架](../apps/web/public/index.html) | 普通脚本顺序为 `ui-plugins.js` → `store.js` → 各视图 → `app.js`。保留 `名称Slot` 外壳、`名称View` 内置根以及成对的 `<!-- view:名称 -->` / `<!-- /view:名称 -->`，包括脚本区。宿主缺视图脚本时按标记裁掉对应 HTML。 |
| [外壳与动作](../apps/web/public/app.js) | `app.js` 仍直接访问侧栏、主题、抽屉、连接信息、工作目录、配置档、审计、重载与工作区模态框（`#wsModal`）等节点。先查 `getElementById` 和 `querySelector` 再改 ID。`manageModels()` 通过 `#settingsOpen` 点击进入；替换设置入口要连同这个桥一起处理，不能只藏掉旧按钮。 |
| [样式](../apps/web/public/styles.css) | 设置和模型浮层另见 [settings.css](../apps/web/public/settings.css)、[picker.css](../apps/web/public/picker.css)。检查 `[hidden]`、弹窗顶层、窄屏抽屉、暗色主题、长路径和代码块溢出。 |
| [静态路由](../apps/host/src/http.ts) + [裁剪构建](../scripts/build-core.mjs) | 新增资源同时登记 `STATIC` 和构建静态清单，再在页面引用。新视图名还需同步两处视图名单、根节点、快照和动作。当前 MIME 仅区分 HTML/CSS/JS；图片、字体等要补正确类型和 CSP 设计。禁止放宽为任意路径读取。 |

## 3. 五个槽位怎么接

准确字段看 [store.snapshots](../apps/web/public/store.js#L42-L59)，动作入口看 [createUiPlugins 的第二个参数](../apps/web/public/app.js#L1437-L1477)。快照按槽分发，不是全局对象，`Map`、`Set` 不能当普通 JSON 字典使用。

| 槽位 / 参考实现 | 读取 | 用户动作 |
|---|---|---|
| [workspace](../apps/web/public/views/workspace/index.js) | `workspaces, selected, defaultCwd, title, path, managing, note, failed, ready, search, searchOpen, sortBy, filterBy, highlightWorkspace, hasSessions` | `select(id)`、`edit({title,path})`、`manage(action,fields)`、`createSession(workspaceId?)`、`pickAndCreate()`、`promptAdd(prefill)`、`setSearchOpen(bool)`、`search(value)`、`setSort(mode)`、`setFilter(mode)`；选择目录只影响新会话。 |
| [sessions](../apps/web/public/views/sessions/index.js) | `session, sessionIds, names:Map, sessionDates:Map, sessionUpdated:Map, sessionGroups:Map, runningSessions:Set, pendingSessions:Set, search, sortBy, filterBy, highlightWorkspace, managing, ready, workspaces` | `open(id)`、`search(value)`、`createSession(workspaceId?)`、`pickAndCreate()`、`manageWorkspace(action,fields)`、`manageSession(action,id,fields)`、`promptRenameWorkspace(w)`、`promptRemoveWorkspace(w)`、`promptRenameSession(id,name)`、`promptDeleteSession(id,name)`；运行和待审标记可同时存在。上下文菜单挂载于视图自身 `root` 内，随卸载销毁。 |
| [chat](../apps/web/public/views/chat/index.js) | `session, messages, draft, busy, status, follow, focus, queue*, connections, connection, defaultId, commandOutput, readOnlyDemo` | `edit(text)` 后 `submit('steer'或'followUp')`，不是 `submit(text)`；另有 `stop()`、`follow(bool)`、`connect(id)`、`manageModels()`、`commands()`、`choices(name)`、`dismiss()`、`extractDraft(text)`。 |
| [approval](../apps/web/public/views/approval/index.js) | 快照本身就是审批行数组；按请求 ID 绑定预览、状态、按钮 | `decide(id,'approved'或'denied')`。保留预览、失败和重复点击保护；以宿主结果为准，不按列表位置决定。 |
| [settings](../apps/web/public/views/settings/index.js) | `ready, readOnlyDemo, connection, defaultId`，不含密钥和供应商草稿 | `providers()` 读取、`discover(fields)` 测试或发现、`change(fields)` 保存或删除、`describeError(error)`。设置弹窗及草稿由该视图管理。 |

### 内置改写与外部替换二选一

直接改内置实现时沿用 `builtinViews.set('chat', { mount(...) { ... } })`，与对应 HTML 一起改。做可撤销原型时，在 `app.js` **之后**加载已登记的同源 JS。以下只演示会话切换，不是完整会话栏：

```js
const restoreSessions = window.VoidSH.register({
  slot: 'sessions', id: 'prototype.sessions',
  mount({ root, read, watch, listen, actions }) {
    const select = document.createElement('select');
    root.append(select);
    function render(s) {
      select.replaceChildren(...s.sessionIds.map(id => new Option(s.names.get(id) || id, id)));
      select.value = s.session;
    }
    render(read());
    watch(render);
    listen(select, 'change', () => actions.open(select.value));
  },
});
// 退出原型时调用 restoreSessions()，恢复上一层实现。
```

[槽位管理器](../apps/web/public/ui-plugins.js)要求同步 mount。候选先在离屏根挂载，成功后才替换旧视图；挂载期间调用动作不会执行。首帧自己 `read()`，`watch` 只收后续通知；`listen`、`watch` 自动解绑，定时器和观察器交 `cleanup(fn)` 或返回清理函数。卸载后不要让异步结果再写 DOM。替代视图只在 `root` 内找元素，旧内置 DOM 仍可能隐藏在页面中。`window.VoidSH.list()` 可查当前激活项。

- **仅加设置分类**：检测 `window.VoidSH.registerSettingsPage` 后调用，传 `{id,title,mount({root,read,actions}){…}}`。`models` 保留；同步返回清理函数或 `{dispose,canLeave}`，`canLeave` 可异步返回 false 阻止切换或关闭。子页没有槽位的 `watch/listen`，自行清理；整套替换设置时也要接管分类导航。此接口不自动增加后端存储。
- **仅加网页命令**：`window.VoidSH.registerCommand('name',{description,handler(args,{session,connection}){…}})`；名称小写开头，不带 `/`，不能重名。保留 `//` 文本转义、`/compact` 和 `/compact undo`。网页命令不同于 [Pi 扩展](PI-COMPAT.md) 的宿主命令。注册函数均返回注销函数。

## 4. 重写时不能丢的状态链

1. **启动与权限**：首页下发 HttpOnly Cookie；`GET /api/bootstrap` 返回写令牌与资源。复用 `api()` 写入 `x-vsh-token`。令牌不放地址、日志或持久存储，浏览器不直接访问模型端点。对照 [HTTP 路由](../apps/host/src/http.ts) 与 [共享契约](../packages/contracts/src/index.ts)。模型文本、工具结果、路径和预览按不可信文本处理，不直接注入 HTML。
2. **流式与恢复**：`POST /api/runs` → `GET /api/runs/:id/events?since=序号`。按运行和 `seq` 去重；断线从最新游标续接，不重新提交。刷新由 `GET /api/runs/:id` 恢复；切会话走 `GET /api/sessions/:id/snapshot`，恢复消息、待审预览、队列和活动运行。不要把宿主重启理解为自动重做工具。停止走 `POST /api/runs/:id/cancel`，等终态。
3. **后台并行**：切换会话只切换前台订阅，不取消原任务。`sessionStorage` 保存标签页的会话与恢复游标，内存 Map 保留切换草稿，不保证刷新恢复草稿。旧请求迟到不得覆盖当前输入、审批或队列。流式更新不要反复重建输入框、重置选区或强制滚到底。
4. **追加消息**：忙时 Enter 引导、Alt+Enter 跟进，Shift+Enter 换行，输入法组合期间不提交。`changeQueue('edit',{id,revision,text})` 或 `changeQueue('remove',{id,revision})` 仅针对 pending 项。等成功且输入版本未变再清空，冲突重新读取，不能改成第二次启动运行。
5. **模型与审批**：按稳定连接 ID 选择，不用模型名作键。默认只影响新会话；当前选择失效需显式重选。保存用 revision，失败保留草稿；见 [模型设置](MODEL-SETTINGS.md)。审批需区分原生与 Pi 扩展请求，不合并批准。大输出可能只有首尾和重读提示；[运行计量](CONTEXT-WORKSPACE.md)是给模型的请求附注，不是前端计费接口。不要伪造缓存率、费用或上下文统计。

## 5. 分批验收

1. 先跑 `node --test tests/web-ui.test.ts` 建基线。现有测试按 HTML 脚本顺序在 Node VM 假 DOM 中接真实本地宿主；改选择器、模块形式或 DOM API 时同步维护测试夹具，不能靠删除断言过关。
2. 每次只替换一块，验证可卸载、恢复和空槽。接口有改动再跑 `node --test tests/host-http.test.ts tests/settings-storage.test.ts tests/settings-gateway.test.ts`。最后跑 `pnpm.cmd check:full`，核对裁剪产物中新增资源无 404。
3. 用真实浏览器分别验桌面、窄屏、亮暗主题和键盘焦点。至少走通：空配置→新增→发送；A 运行切 B→再回 A 审批；双标签刷新不串会话；断线恢复不重复提交；追加编辑撤回；删除当前模型不自动外发；设置脏态关闭和保存失败；长输出、停止、只读模式。未实测项单列，假 DOM 通过不等于视觉验收。
