/**
 * 宿主入口：Cordis 组合根 + 回环 HTTP。
 *
 * 启动顺序有意为之：先注册连接（网关校验 HTTP/HTTPS 基础地址，不限制主机网段），
 * 再建运行时，最后才开始监听 —— 避免暴露一个没有模型出口的界面。
 *
 * M0 配置全走环境变量（默认零外联：模型指向本机 mock 节点）。生产形态改成配置文件 +
 * 系统凭据库，见 docs/PROGRESS.md §5 未测项。
 */
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { HostHttp } from "./http.ts";
import { preloadedPiExtensions } from './adapters/pi-events.ts';
import { VshRuntime } from "./runtime.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// 应用根：界面静态文件与包内资源的位置，随产物走。只读，绝不放用户数据。
const appRoot = path.resolve(here, "..", "..", "..");

/**
 * 工作根：scratch 与 .vsh-backup 的落点。不能从 main.ts 自己的位置硬算 —— 裁剪产物每次构建换一个
 * `.tmp/voidsh-core-<rand>` 目录，工作根就跟着漂，上一次留下的文件看起来凭空消失（2026-12-30 主审实证）。
 * 规则：显式 `VSH_WORKSPACE_ROOT` 必须是绝对路径、不是文件系统根或盘符根、不含 NUL；没给就用主目录下的
 * `.voidsh/m0-workspace`。校验不通过一律拒启动，不回退默认根 —— 回退会让人以为数据在 A、实际写进了 B。
 */
function describeInvalidRoot(value: string): string | null {
  if (value.trim() === "") return "值为空";
  if (value.includes("\0")) return "值含 NUL 字符";
  if (process.platform === "win32") {
    // path.isAbsolute 在 Windows 上会把下面三类也判成绝对路径，但它们都不允许当工作根：
    // \\server\share（UNC，可能触发网络访问）、\\?\ 与 \\.\ （设备命名空间）、
    // /foo（无盘符，会被解析到当前盘符根）。全部用字符串判定，发生在任何文件操作之前。
    if (value.startsWith("\\\\")) {
      return `是 Windows 网络路径或设备命名空间（${value}），M0 只允许带盘符的本地绝对路径`;
    }
    if (!/^[A-Za-z]:[\\/]/.test(value)) {
      return `在 Windows 上不是带盘符的本地绝对路径（${value}）：无盘符路径会被解释到当前盘符根下，M0 一律拒绝`;
    }
  }
  if (!path.isAbsolute(value)) return `不是绝对路径（会被解释成 ${path.resolve(value)}）`;
  const resolved = path.resolve(value);
  if (path.parse(resolved).root === resolved) return "是文件系统根或盘符根，等于把用户数据摊到整块盘上";
  return null;
}

function resolveWorkspaceRoot(): { root: string; source: string } {
  const configured = process.env.VSH_WORKSPACE_ROOT;
  if (configured !== undefined) {
    const reason = describeInvalidRoot(configured);
    if (reason) {
      console.error(`[host] 拒绝启动：VSH_WORKSPACE_ROOT ${reason}。改对再启动，宿主不会回退到别的工作根。`);
      process.exit(1);
    }
    return { root: path.resolve(configured), source: "显式 VSH_WORKSPACE_ROOT" };
  }
  const home = os.homedir();
  // 默认根走同一套判定：Windows 上主目录若是 UNC / 无盘符路径，宁可拒启动也不去碰网络位置
  const homeReason = home.trim() === "" ? "用户主目录为空" : describeInvalidRoot(home);
  if (homeReason) {
    console.error(
      `[host] 拒绝启动：用户主目录不可用（${home || "空"}，${homeReason}），默认工作根无从落下。请显式设置 VSH_WORKSPACE_ROOT。`,
    );
    process.exit(1);
  }
  return { root: path.join(home, ".voidsh", "m0-workspace"), source: "默认（用户主目录下）" };
}

const workspace = resolveWorkspaceRoot();
const workspaceRoot = workspace.root;

const host = "127.0.0.1";
const port = Number(process.env.VSH_PORT ?? 8787);
// 普通启动只从设置中心加载模型。独立验收程序显式注入测试夹具。
function fixtureConnections() {
  const mockPort = Number(process.env.VSH_MOCK_PORT ?? 8788);
  const credentialRef = process.env.VSH_CREDENTIAL_REF ?? "VSH_MODEL_KEY";

  // 模拟场景仅在 VSH_MOCK_SCENARIOS=1 时显式开启；自定义目标（显式 VSH_MODEL_BASE_URL）
  // 绝不借模拟取得占位值。非模拟连接缺凭据/全空白时不注入占位：首页仍可启动，
  // 模型调用由网关在请求前拒绝（零请求），不默认模拟、不降级。
  const mockExplicit = process.env.VSH_MOCK_SCENARIOS === "1";
  const customBaseUrl = (process.env.VSH_MODEL_BASE_URL ?? "").trim() !== "";
  const credentialValue = (process.env[credentialRef] ?? "").trim();
  if (credentialValue === "") {
    if (mockExplicit && !customBaseUrl) {
      // 占位密钥只对显式的内建本机模拟节点有效；真实部署必须显式提供凭据。
      process.env[credentialRef] = "local-mock-key";
      console.warn(`[host] 显式本机模拟（VSH_MOCK_SCENARIOS=1），凭据引用 ${credentialRef} 用本机占位值（生产环境必须接凭据库）`);
    } else {
      // 全空白原值必须连同变量本身移除：网关按真值解析 process.env，留着一个「三个空格」
      // 会让自定义回环照常发请求（QA 实测 succeeded + 对端 1 次）。删除后网关解析不到凭据，
      // 在请求前拒绝（零请求）。只动这一个凭据变量，不碰其他环境变量。
      delete process.env[credentialRef];
      console.error(
        `[host] 凭据引用 ${credentialRef} 缺失或全空白：非模拟/自定义目标不注入占位值，模型调用将在请求前被拒绝（零请求）。首页仍可用。`,
      );
    }
  }

  const connection: ModelConnectionSpec = {
    id: process.env.VSH_CONNECTION_ID ?? "local-mock",
    adapter: "openai-compatible",
    baseUrl: process.env.VSH_MODEL_BASE_URL ?? `http://127.0.0.1:${mockPort}/v1`,
    modelId: process.env.VSH_MODEL_ID ?? "mock/stream",
    credentialRef,
    ...(process.env.VSH_CONTEXT_WINDOW !== undefined ? { contextWindow: Number(process.env.VSH_CONTEXT_WINDOW) } : {}),
    connectTimeoutMs: Number(process.env.VSH_CONNECT_TIMEOUT_MS ?? 5000),
    streamIdleTimeoutMs: Number(process.env.VSH_STREAM_IDLE_MS ?? 20000),
  };

  // mock 场景连接：同端点、不同 model 名选择节点行为，用于验证网关的四条负路径。
  // 仅显式 VSH_MOCK_SCENARIOS=1 且内建本机模拟（无自定义 baseUrl）时注册；真实部署不带这些连接。
  const scenarios =
    mockExplicit && !customBaseUrl
      ? ["tool", "redirect", "interrupt", "unauthorized", "idle-timeout"].map((name) => ({
          ...connection,
          id: `local-mock-${name}`,
          modelId: `mock/${name}`,
        }))
      : [];

  return [connection, ...scenarios];
}
const [connection, ...scenarios] = process.env.VSH_TEST_FIXTURES === '1' ? fixtureConnections() : [];

// S04（task-31）：显式只读演示模式——仅注册 file.read、不显示模拟故障连接。未设即原行为。
const demoReadonly = process.env.VSH_DEMO_READONLY === "1";

const scratch = path.join(workspaceRoot, "scratch");
const backupDir = path.join(workspaceRoot, ".vsh-backup");
// 两个根都在工作根下：换产物、换端口都不影响它们的位置。宿主只创建缺失的目录，
// 不迁移、不清空、不覆盖已有内容（旧数据的处置属于 M1 的显式迁移步骤）。
try {
  await mkdir(scratch, { recursive: true });
  await mkdir(backupDir, { recursive: true });
} catch (error) {
  // 校验只挡得住形状不对的值，挡不住文件系统层面的拒绝（只读盘、非法字符、权限不足）。
  // 创建失败同样按拒启动处理：宁可不起，也不要悄悄换个根继续跑。
  const reason = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : "unknown";
  console.error(`[host] 拒绝启动：VSH_WORKSPACE_ROOT 指向的工作根无法创建（${reason}）：${workspaceRoot}`);
  process.exit(1);
}

import { officialPlugins } from './builtins/plugin-catalog.ts';
import { builtinPolicyPlugin } from './builtins/policy-plugin.ts';
const ctx = new Context();
const storeDir=process.env.VSH_STORE_DIR || path.join(workspaceRoot, '.vsh-store');
let runtime: VshRuntime | undefined;
await ctx.plugin((nested: Context) => {
  runtime = new VshRuntime(nested, {
    piExtensions: preloadedPiExtensions(),
    contextWorkspace: process.env.VSH_CONTEXT_WORKSPACE === '1',
    runtimeMeter: process.env.VSH_RUNTIME_METER !== '0',
    ...(process.env.VSH_AUTO_COMPACT === '0' ? {autoCompact:false} : {}),
    budget: {
      ...(process.env.VSH_MAX_TOKENS ? {maxTokens:Number(process.env.VSH_MAX_TOKENS)} : {}),
      ...(process.env.VSH_MAX_STEPS ? {maxSteps:Number(process.env.VSH_MAX_STEPS)} : {}),
      ...(process.env.VSH_RUN_TIMEOUT_MS ? {timeoutMs:Number(process.env.VSH_RUN_TIMEOUT_MS)} : {}),
    },
    ...(connection ? {connection} : {}),
    extraConnections: demoReadonly ? [] : scenarios,
    readOnlyDemo: demoReadonly,
    fileDiscovery: process.env.VSH_FILE_DISCOVERY === "1",
    bash: process.env.VSH_BASH === '0' ? false : (process.env.VSH_BASH_PATH ?? true),
    ...(!demoReadonly ? {managedPolicy:builtinPolicyPlugin} : {}),
    plugins: officialPlugins(nested, storeDir, process.env.VSH_PROFILE || 'default', demoReadonly),
    fileRoots: [scratch],
    backupDir,
    // S03（task-30）：本地会话存储在显式工作根下、工具 fileRoots（scratch）之外。
    storeDir,
  });
});
if (!runtime) throw new Error("运行时服务未注册");

await runtime.ready;
const http = new HostHttp(runtime, { host, port, ...(!demoReadonly && runtime.pluginAdmin ? {pluginAdmin:runtime.pluginAdmin} : {}), webRoot: path.join(appRoot, "apps", "web", "public") });
const server = createServer((req, res) => {
  http.handle(req, res).catch((error: unknown) => {
    // 单个请求异常不该拖垮宿主；只回类别，不把堆栈与路径写进响应。
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "VSH_E_ENGINE_UNAVAILABLE" }));
    } else {
      res.end();
    }
    console.error(`[host] request failed: ${error instanceof Error ? error.name : "unknown"}`);
  });
});

// 只绑回环：规划要求本机界面不经公网，端口也不监听在 0.0.0.0。
server.listen(port, host, () => {
  console.log(`[host] http://${host}:${port}`);
  console.log(`[host] 允许的文件根：${scratch}`);
  console.log(`[host] 工作根 ${workspaceRoot}（${workspace.source}）`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`[host] ${signal}，正在停止`);
  runtime?.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await ctx.fiber.dispose();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
