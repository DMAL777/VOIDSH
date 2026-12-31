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
