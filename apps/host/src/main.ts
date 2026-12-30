/**
 * 宿主入口：Cordis 组合根 + 回环 HTTP。
 *
 * 启动顺序有意为之：先注册连接（网关会立即校验目标是否合规，非回环明文在这里就失败），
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
const mockPort = Number(process.env.VSH_MOCK_PORT ?? 8788);
const credentialRef = process.env.VSH_CREDENTIAL_REF ?? "VSH_MODEL_KEY";

if (!process.env[credentialRef]) {
  // 占位密钥只对本机 mock 节点有效；真实连接必须显式提供凭据，缺失时网关会拒绝而不是静默回退。
  process.env[credentialRef] = "local-mock-key";
  console.warn(`[host] 凭据引用 ${credentialRef} 未设置，已用本机 mock 占位值（生产环境必须接凭据库）`);
}

const connection: ModelConnectionSpec = {
  id: process.env.VSH_CONNECTION_ID ?? "local-mock",
  adapter: "openai-compatible",
  baseUrl: process.env.VSH_MODEL_BASE_URL ?? `http://127.0.0.1:${mockPort}/v1`,
  modelId: process.env.VSH_MODEL_ID ?? "mock/stream",
  credentialRef,
  connectTimeoutMs: Number(process.env.VSH_CONNECT_TIMEOUT_MS ?? 5000),
  streamIdleTimeoutMs: Number(process.env.VSH_STREAM_IDLE_MS ?? 20000),
};

// mock 场景连接：同端点、不同 model 名选择节点行为，用于验证网关的四条负路径。
// 设 VSH_MOCK_SCENARIOS=0 可关闭（真实部署不会带这些连接）。
const scenarios =
  process.env.VSH_MOCK_SCENARIOS === "0"
    ? []
    : ["tool", "redirect", "interrupt", "unauthorized", "idle-timeout"].map((name) => ({
        ...connection,
        id: `local-mock-${name}`,
        modelId: `mock/${name}`,
      }));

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

const ctx = new Context();
let runtime: VshRuntime | undefined;
await ctx.plugin((nested: Context) => {
  runtime = new VshRuntime(nested, {
    connection,
    extraConnections: scenarios,
    fileRoots: [scratch],
    backupDir,
  });
});
if (!runtime) throw new Error("运行时服务未注册");

const http = new HostHttp(runtime, { host, port, webRoot: path.join(appRoot, "apps", "web", "public") });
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
  console.log(`[host] http://${host}:${port}  (模型连接 ${connection.id} → ${connection.baseUrl})`);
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
