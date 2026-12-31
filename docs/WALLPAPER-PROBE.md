# Wallpaper Engine 1.5.2 适配实验｜2026-12-31

基线：1E `07144b1`，Node 24.19.0。结论：可复用宿主注册和卸载机制，尚不能在 VoidSH 界面直接使用。没有修改插件源码、生产宿主或引擎。

## 复现

在项目根目录执行 `node scripts/probe-wallpaper.mjs <已信任的桌面配置目录下的node_modules>`。仅支持本次版本的清单格式；手工运行，不随构建、启动或 CI 加载。脚本直接运行第三方代码，临时数据目录和模块登记用的 vm 均不是权限沙箱。每次运行使用系统临时目录下独立的 `voidsh-we-*` 目录，不复用真实壁纸设置。

## 测了什么

- 从 VoidSH 的宿主包解析 Cordis，创建独立 Context，补一个内存中的 `webServer.register` 服务。按插件清单加载 9 个实际宿主模块，两轮均注册 54 条路由，逆序卸载后注册表归零、跨包服务撤销。
- 每轮用独立随机回环端口只开放 `GET /wallpaper-engine/settings`，均返回 200、空设置和适配器信息。没把任何路由接到生产 HostHttp，不能据此认定其余 53 条可用。未验证媒体子进程及缓存清理。
- 7 个客户端入口向最小 `window.__ModuleLoader__` 登记成功。未执行工厂或渲染。主包声明依赖 `@deepseek-ai/dsh-client-runtime`，源码使用 `settings.section`、`sidebar.right.pane.tab` 等插槽和 DSH 专属 DOM。当前 Web 壳没有对应运行时，登记成功不代表面板、玻璃或壁纸生效。

## 下一步建议

独立测试页验证客户端工厂、设置插槽、一张合成静态背景和卸载后样式恢复。先不接媒体桥、Steam 库或 Web 壁纸；不要把 54 条路由整体转发到会话同源。若必须重建大部分 DSH 页面结构，再比较专用适配与原生背景组件的成本。

## 第二轮：前端主包（2026-12-31）

第一轮建议的最小验证已通过。使用独立无头 Edge，加载 VoidSH 原始 HTML 与 CSS，移除应用脚本，不连真实服务。加载原版主包客户端工厂，提供 React、ReactDOM、生命周期清理及 `settings.section`。按钮与弹窗是探针提供的，面板内容与壁纸图层由插件自己创建。

从项目根目录运行（需要本机 npm 已缓存相应依赖、Edge 或 VSH_BROWSER_EXE）：

```sh
npm install --prefix .tmp/we-ui --offline --ignore-scripts --no-audit --no-fund react@19.2.8 react-dom@19.2.8
node scripts/probe-wallpaper-ui.mjs "<可信桌面 profile 的 node_modules 目录>"
```

- 固定合成设置和清单，静态项需 `playable: true`、`contentrating: 'Everyone'`（全小写键）。仅允许夹具 GET，写入、诊断和其他路由不提供实现。未改变真实设置。
- 面板显示 1 个可用项，1400×900 SVG 解码后在中央聊天区可见。隐藏图层后截图变化；恢复图层再卸载，图片层、遮罩、按钮消失，前后 PNG 字节一致。截图位于 `.tmp/we-ui/`，不入库。
- 未加载六个客户端子包；没有验证设置持久化、真实运行中的聊天、动态媒体、玻璃子包效果或长时间资源回收。原有两侧栏仍不透明，深色背景上文字对比度不足，测试按钮与右上角控件重叠。不能作为生产界面启用。
- 建议下一步在模拟聊天运行时接入正式设置入口，验证背景可读性与卸载，再单独评估媒体权限。不要为此把 React 放入默认核心产物。
