// A2-01：物理裁剪构建（scripts/build-core.mjs）的行为断言。
// 关注四件事：产物能独立跑（加载不回源）、Pi 遥测与 faux 不在产物里、摘取符号行为与上游一致、
// 构建器绝不写也不删任何已存在的目录（旧产物必须原样留着）。
// 一次构建、多处复用：sharedOut 只构建一次，其余断言读同一份产物。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import module from "node:module";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const legacyOut = path.join(root, "dist", "voidsh-core"); // 首版产物，本测试绝不删它

function uniqueOut(tag: string): string {
  // 只生成名字，不创建目录：构建器对新目录负责创建，对已存在目录必须拒绝。
  for (let i = 0; i < 20; i++) {
    const candidate = path.join(root, ".tmp", `core-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error("无法生成唯一测试输出目录名");
}

function runBuild(out: string, extraArgs: string[] = []) {
  const stdout = execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", out, ...extraArgs], {
    encoding: "utf8",
  });
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".js") || e.name.endsWith(".mjs")) files.push(full);
    }
  };
  walk(out);
  const stat = JSON.parse(stdout.trim().split("\n").at(-1)!);
  return { stdout, files, stat, outDir: out, entryFile: path.join(out, "index.js") };
}

const sharedOut = uniqueOut("shared");
let shared: ReturnType<typeof runBuild> | null = null;
function buildShared() {
  if (!shared) shared = runBuild(sharedOut);
  return shared;
}

function snapshot(dir: string) {
  let files = 0;
  let bytes = 0;
  let newest = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const st = statSync(full);
        files++;
        bytes += st.size;
        newest = Math.max(newest, st.mtimeMs);
      }
    }
  };
  walk(dir);
  return { files, bytes, newest };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1_000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      if (done()) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

test("一次构建产出可导入入口、清单与文件统计", () => {
  const built = buildShared();
  assert.ok(existsSync(built.entryFile), "产物入口 index.js 不存在");
  assert.ok(built.stat.files > 50, `产物文件太少：${built.stat.files}`);
  assert.equal(built.files.length, built.stat.files, "统计的 .js/.mjs 数与磁盘不一致");
  assert.ok(path.isAbsolute(built.stat.outDir) ? true : existsSync(path.join(root, built.stat.outDir)), "统计里的 outDir 不可用");
  assert.ok(existsSync(path.join(built.outDir, "node_modules", "@earendil-works", "pi-ai", "package.json")), "vendored 包缺清单，产物不可解析");
  assert.ok(existsSync(path.join(built.outDir, "NOTICE.md")), "缺来源说明 NOTICE.md");
  assert.ok(existsSync(path.join(built.outDir, "BUILD-MANIFEST.json")), "缺构建清单 BUILD-MANIFEST.json");
  // 复用证明：第二个断言组不应再跑一次构建器（比对目录 mtime 不现实，这里用 files 数组同一性）。
  assert.equal(buildShared(), built, "同一目录被重复构建，测试没复用产物");
});

test("构建器只写全新目录：已存在的目录一律拒绝，且旧产物分毫不动", () => {
  // ① 已存在的目录（哪怕只有一个外来文件）必须被拒绝，内容分毫不动。
  const foreignDir = uniqueOut("foreign");
  const foreignFile = path.join(foreignDir, "keep-me.txt");
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(foreignFile, "foreign\n");
  let rejected2 = false;
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", foreignDir], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    rejected2 = true;
    assert.match(String((error as Error).message), /只写全新目录|refusing to overwrite/);
  }
  assert.equal(rejected2, true, "目标目录已存在时必须拒绝");
  assert.ok(existsSync(foreignFile), "外来文件被动了");
  const foreignSnapshot = snapshot(foreignDir);
  assert.deepEqual({ files: foreignSnapshot.files, bytes: foreignSnapshot.bytes }, { files: 1, bytes: 8 }, "已存在目录的内容被改动");
  // 这个目录与文件都是测试自己造的，清掉它们不触碰任何产物。
  rmSync(foreignDir, { recursive: true, force: true });

  // ② 首版旧产物（若存在）被显式指定时也必须拒绝，且内容完全不变。
  if (existsSync(legacyOut)) {
    const beforeLegacy = snapshot(legacyOut);
    let rejectedLegacy = false;
    try {
      execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", legacyOut], { encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      rejectedLegacy = true;
      assert.match(String((error as Error).message), /只写全新目录|refusing to overwrite/);
    }
    assert.equal(rejectedLegacy, true, "旧产物目录必须被拒绝，不能被覆盖");
    const afterLegacy = snapshot(legacyOut);
    assert.deepEqual(afterLegacy, beforeLegacy, `旧产物被改动：before=${JSON.stringify(beforeLegacy)} after=${JSON.stringify(afterLegacy)}`);
  }

  // ③ 不给 --out 时用 mkdtemp 唯一新目录，两次调用互不相同。
  const first = execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs")], { encoding: "utf8" });
  const second = execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs")], { encoding: "utf8" });
  const dirOf = (text: string) => JSON.parse(text.trim().split("\n").at(-1)!).outDir as string;
  assert.notEqual(dirOf(first), dirOf(second), "默认输出目录不唯一，存在互相覆盖风险");
  assert.match(dirOf(first), /[\\/]voidsh-core-/, "默认输出没走唯一目录前缀");
});

test("产物内的模块加载全部落在产物目录内，且能跑一次模拟推理", async () => {
  const built = buildShared();
  const loaded: string[] = [];
  const hooks = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (resolved.url.startsWith("file://")) loaded.push(resolved.url);
      return resolved;
    },
  });
  try {
    const smoke = await import(pathToFileURL(path.join(built.outDir, "smoke", "inference.mjs")).href);
    const result = await smoke.runSmokeInference();
    assert.equal(result.text, "mocked answer", "模拟推理的回复文本不对");
    assert.ok(result.cost.total > 0, "calculateCost 没在产物里生效");
    assert.ok(result.modelUsed.includes("openai-completions"), "没走 vendored 的 openai-completions 入口");
    assert.ok(loaded.length > 20, `加载的模块太少，说明没真正跑起来：${loaded.length}`);
    const outside = loaded.filter((url) => !url.startsWith(pathToFileURL(built.outDir).href));
    assert.deepEqual(outside.slice(0, 3), [], `产物加载回源到目录外：${outside.length} 个`);
    assert.equal(loaded.some((url) => url.includes("/node_modules/.pnpm/")), false, "产物引用了原始安装目录");
  } finally {
    const dispose = (hooks as { [Symbol.asyncDispose]?: () => void })[Symbol.asyncDispose];
    dispose?.call(hooks);
  }
});

test("产物不含 Pi 遥测、NOOP 与 faux；缺依赖时构建必须失败", () => {
  const built = buildShared();
  const piTree = built.files.filter((f) => f.includes(path.join("node_modules", "@earendil-works")));
  assert.ok(piTree.length > 5, "vendored 的 Pi 文件太少");
  for (const file of piTree) {
    const src = readFileSync(file, "utf8");
    for (const banned of ["pi-telemetry", "observeModelRequest", "getTelemetry", "faux"]) {
      assert.equal(src.includes(banned), false, `${path.relative(built.outDir, file)} 里出现了 ${banned}`);
    }
  }
  assert.equal(existsSync(path.join(built.outDir, "node_modules", "@earendil-works", "pi-telemetry")), false, "产物里不应有 pi-telemetry 包");
  assert.equal(existsSync(path.join(built.outDir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "faux.js")), false, "产物里不应有 faux.js");

  // 产物内的每个 package.json 都不得再声明遥测（或任何没 vendored 的包）为依赖：
  // 声明留着，后续的校验器或 pnpm install 就会把遥测链牵回来。被删掉的项只允许出现在 voidsh.trimmedDependencies 审计字段里。
  const nodeModules = path.join(built.outDir, "node_modules");
  const seenManifests = new Set<string>();
  const walkManifests = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkManifests(full);
      else if (entry.name === "package.json") seenManifests.add(full);
    }
  };
  if (existsSync(nodeModules)) walkManifests(nodeModules);
  assert.ok(seenManifests.size >= 5, `产物里的包清单太少：${seenManifests.size}`);
  for (const file of seenManifests) {
    const j = JSON.parse(readFileSync(file, "utf8"));
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]) {
      const names = Object.keys(j[field] ?? {});
      assert.equal(names.some((n) => n.includes("pi-telemetry")), false, `${path.relative(built.outDir, file)} 的 ${field} 仍声明遥测`);
    }
  }
  const piAiManifest = JSON.parse(readFileSync(path.join(nodeModules, "@earendil-works", "pi-ai", "package.json"), "utf8"));
  assert.ok(
    (piAiManifest.voidsh?.trimmedDependencies?.dependencies ?? []).some((d: string) => d.startsWith("@earendil-works/pi-telemetry@")),
    "裁剪记录里没留下被删掉的遥测依赖（审计线索要保住）",
  );

  // 上游模型表被摘空后，缺符号的 import 必须让构建失败（--probe-missing 注入一个不存在的符号）。
  const probeOut = uniqueOut("probe");
  let failed = false;
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", probeOut, "--probe-missing"], {
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    failed = true;
    assert.match(String((error as Error).message), /缺少导出|missing export/);
  }
  assert.equal(failed, true, "缺依赖时构建没有失败");
  // 失败留下的残缺目录是这次构建自己新建的，由脚本自己清掉；测试只确认它不再存在。
  assert.equal(existsSync(probeOut), false, "失败后的残缺目录没被脚本清掉");
});

test("摘取的 thinking 与成本符号行为正确，并带版本与哈希锁", () => {
  const built = buildShared();
  const vendored = readFileSync(path.join(built.outDir, "node_modules", "@earendil-works", "pi-ai", "dist", "models.js"), "utf8");
  assert.match(vendored, /摘取自 @earendil-works\/pi-ai@1\.12\.0 dist\/models\.js:711-\d+/);
  assert.match(vendored, /sha256 [0-9a-f]{12}/);
  assert.equal(readFileSync(built.entryFile, "utf8").includes("faux"), false, "入口再导出里还带 faux");
  const mod = readFileSync(path.join(built.outDir, "core", "thinking.js"), "utf8");
  assert.ok(mod.includes("calculateCost") && mod.includes("clampThinkingLevel"));
  // P1 回归：引用判定走 AST，注释与字符串里的同名词不该把用不到的顶层声明拽进正文。
  const manifest = JSON.parse(readFileSync(path.join(built.outDir, "BUILD-MANIFEST.json"), "utf8"));
  const extract = manifest.extracted[0];
  assert.deepEqual(extract.symbols, ["calculateCost", "EXTENDED_THINKING_LEVELS", "getSupportedThinkingLevels", "clampThinkingLevel"]);
  assert.ok(extract.lines.length >= 4 && extract.lines.length <= 8, `摘取正文扩出的声明数异常：${JSON.stringify(extract.lines)}`);
});

test("产物内的真实宿主能启动并伺服自己的界面，加载来源全在产物内", async () => {
  const built = buildShared();
  const entry = path.join(built.outDir, "apps", "host", "src", "main.ts");
  assert.ok(existsSync(entry), "产物里没有宿主入口");
  const traceFile = path.join(built.outDir, "load-trace-host.txt");
  // 工作根必须显式隔离到本次独占的临时目录：不这么做，宿主测试会往真实用户主目录写 scratch 与备份根。
  const hostWs = mkdtempSync(path.join(root, ".tmp", "a302-ws-"));
  const port = await freePort();
  const mockPort = await freePort();
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--import", "./resolve-hooks.mjs", path.join("apps", "host", "src", "main.ts")],
    {
      cwd: built.outDir,
      env: { ...process.env, VSH_PORT: String(port), VSH_MOCK_PORT: String(mockPort), VSH_TEST_FIXTURES: "0", VSH_MOCK_SCENARIOS: "1", VSH_MODEL_BASE_URL: "http://127.0.0.1:1/v1", VSH_LOAD_TRACE: traceFile, VSH_WORKSPACE_ROOT: hostWs },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const log: string[] = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  try {
    const ready = await waitUntil(() => log.join("").includes(`http://127.0.0.1:${port}`), 30000);
    assert.ok(ready, `宿主没在产物内启动：${log.join("")}`);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200, "宿主首页没应答");
    const html = await res.text();
    const ownHtml = readFileSync(path.join(built.outDir, "apps", "web", "public", "index.html"), "utf8");
    assert.equal(html, ownHtml, "宿主原样提供静态首页");
    assert.doesNotMatch(html, /__VSH_|vsh-token/);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const init = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers: { cookie } });
    const bootstrap = await init.json() as {token:string;connections:unknown[]};
    assert.equal(bootstrap.token, cookie.split("=")[1]);
    assert.deepEqual(bootstrap.connections, [], '普通启动不注入环境变量连接或模拟模型');
    const blocked = await fetch(`http://127.0.0.1:${port}/api/runs`, {method:'POST',headers:{cookie,'x-vsh-token':bootstrap.token,'content-type':'application/json'},body:JSON.stringify({prompt:'未配置模型'})});
    assert.equal(blocked.status,400);
    assert.equal((await blocked.json() as {error:string}).error,'VSH_E_MODEL_REQUIRED');
    const loaded = readFileSync(traceFile, "utf8").trim().split("\n");
    const outHref = pathToFileURL(built.outDir).href;
    const outside = loaded.filter((url) => url.startsWith("file://") && !url.startsWith(outHref));
    assert.deepEqual(outside, [], `宿主加载越出产物：${outside.slice(0, 3).join(", ")}`);
    assert.ok(loaded.length > 30, `加载记录太少，钩子可能没生效：${loaded.length}`);
    assert.equal(loaded.some((url) => url.includes("/.pnpm/") || url.includes("pi-telemetry")), false, "宿主从开发安装目录或遥测加载");
  } finally {
    child.kill();
  }
});

test("原 engine-e2e 逐字复制进产物后，在产物目录内跑通且加载来源全在产物内", async () => {
  const built = buildShared();
  const copied = path.join(built.outDir, "tests", "engine-e2e.test.ts");
  assert.ok(existsSync(copied), "产物里没有 engine-e2e 测试副本");
  assert.equal(
    readFileSync(copied, "utf8"),
    readFileSync(path.join(root, "tests", "engine-e2e.test.ts"), "utf8"),
    "产物里的 e2e 不是逐字复制（改过的测试就不算原测试）",
  );
  const traceFile = path.join(built.outDir, "load-trace-e2e.txt");
  const hooksHref = pathToFileURL(path.join(built.outDir, "resolve-hooks.mjs")).href;
  const child = spawn(process.execPath, ["--test", "--experimental-strip-types", "--test-timeout=120000", copied], {
    cwd: built.outDir,
    // NODE_TEST_CONTEXT 是从本测试进程继承来的；带着它再启一个 node --test 会被判定为递归而跳过跑文件。
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: `--import ${hooksHref}`, VSH_LOAD_TRACE: traceFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  child.stdout.on("data", (c) => chunks.push(String(c)));
  child.stderr.on("data", (c) => chunks.push(String(c)));
  // 等 close 而不是 exit：exit 触发时 stdout 管道可能还没排空，读到的输出会缺尾巴。
  const code = await new Promise<number>((resolve) => child.once("close", (c) => resolve(c ?? -1)));
  const out = chunks.join("");
  assert.equal(code, 0, `产物内的原 e2e 副本没通过：${out.slice(-2000)}`);
  const passed = Number(out.match(/pass (\d+)/)?.[1] ?? 0);
  const failed = Number(out.match(/fail (\d+)/)?.[1] ?? -1);
  assert.ok(passed >= 8, `e2e 通过数异常：${passed}\n--- child 输出（前 600）---\n${out.slice(0, 600)}\n--- 退出码 ${code} ---`);
  assert.equal(failed, 0, `e2e 有失败：${out.slice(-800)}`);
  const loaded = readFileSync(traceFile, "utf8").trim().split("\n");
  const outHref = pathToFileURL(built.outDir).href;
  const outside = loaded.filter((url) => url.startsWith("file://") && !url.startsWith(outHref));
  assert.deepEqual(outside, [], `e2e 副本的加载越出产物：${outside.slice(0, 3).join(", ")}`);
  assert.equal(loaded.some((url) => url.includes("/.pnpm/")), false, "e2e 从原始安装目录加载，裁剪没生效");
  assert.equal(loaded.some((url) => url.includes("pi-telemetry") || url.includes("pi-ai/dist/telemetry")), false, "e2e 链路里出现遥测");
  assert.ok(loaded.some((url) => url.includes("pi-ai/dist/api/openai-completions.js")), "e2e 没用产物内的 openai-completions 实现");
});

test("VSH_LOAD_TRACE 指向写不了的地点时，产物内的进程照常跑（诊断通道不许拖垮被测进程）", () => {
  // 钩子按产物目录解析相对 trace 路径；这里故意指到一个不存在的子目录，
  // 之前它会 ENOENT 把宿主直接搞崩。
  const out = buildShared().outDir;
  const badTrace = path.join(out, "no-such-dir", "trace.txt");
  const res = spawnSync(
    process.execPath,
    ["--test", "--import", pathToFileURL(path.join(out, "resolve-hooks.mjs")).href, path.join("smoke", "inference.mjs")],
    { cwd: out, env: { ...process.env, NODE_TEST_CONTEXT: undefined, VSH_LOAD_TRACE: badTrace }, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `诊断通道坏了却拖垮了进程：${String(res.stdout).slice(0, 600)}${String(res.stderr).slice(0, 600)}`);
  assert.ok(!existsSync(badTrace));
});

test("钩子不给产物之外的 tests/ 与 scratch/ 开口：从仓库目录跑原测试必须被拒", async () => {
  const built = buildShared();
  const hooksHref = pathToFileURL(path.join(built.outDir, "resolve-hooks.mjs")).href;
  const child = spawn(process.execPath, ["--test", "--experimental-strip-types", "--test-timeout=60000", path.join(root, "tests", "engine-e2e.test.ts")], {
    cwd: root,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: `--import ${hooksHref}`, VSH_LOAD_TRACE: path.join(built.outDir, "load-trace-refused.txt") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  child.stdout.on("data", (c) => chunks.push(String(c)));
  child.stderr.on("data", (c) => chunks.push(String(c)));
  const code = await new Promise<number>((resolve) => child.once("close", (c) => resolve(c ?? -1)));
  const out = chunks.join("");
  assert.notEqual(code, 0, `仓库里的开发源码被钩子放行了：${out.slice(-1200)}`);
  assert.match(out, /加载越出产物/, `拒绝理由不是「越出产物」：${out.slice(-600)}`);
});

test("pnpm host 必须启动产物里的宿主：命令走构建器，加载来源不含开发源码", async () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts.host, "node scripts/build-core.mjs --host", `pnpm host 还在直接启动开发源码：${pkg.scripts.host}`);

  const port = await freePort();
  const mockPort = await freePort();
  // 诊断文件放本次独占的 mkdtemp 目录：不占固定名字，也就不需要任何删除来腾地方。
  const traceFile = path.join(mkdtempSync(path.join(root, ".tmp", "r2-host-")), "trace.txt");
  const child = spawn(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--host"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      VSH_PORT: String(port),
      VSH_MOCK_PORT: String(mockPort),
      VSH_MOCK_SCENARIOS: "0",
      VSH_LOAD_TRACE: traceFile,
      // 同上：pnpm host 起的宿主也要隔离工作根，别写真实用户目录。
      VSH_WORKSPACE_ROOT: mkdtempSync(path.join(root, ".tmp", "a302-hostws-")),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log: string[] = [];
  child.stdout.on("data", (c) => log.push(String(c)));
  child.stderr.on("data", (c) => log.push(String(c)));
  try {
    // 构建（约 2s）+ 宿主启动都要在这段里发生：出现宿主监听行才算 pnpm host 真的把裁剪宿主拉起来了。
    const ready = await waitUntil(() => log.join("").includes(`http://127.0.0.1:${port}`), 90000);
    assert.ok(ready, `pnpm host 没启动产物内宿主：${log.join("").slice(-1500)}`);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200, "pnpm host 起的服务没应答首页");
    const loaded = readFileSync(traceFile, "utf8").trim().split("\n");
    const rootHref = pathToFileURL(root).href;
    // URL 里的分隔符永远是 "/"，不能用 path.sep 去过滤，否则产物内文件会被误判成开发源码。
    // 加载器本身（scripts/build-core.mjs）在仓库里是必需的；除此以外仓库内、产物外的源码都不得被加载。
    const devLoads = loaded.filter((url) => url.startsWith(rootHref) && !url.includes("/.tmp/") && !url.endsWith("build-core.mjs"));
    assert.deepEqual(devLoads.slice(0, 5), [], `pnpm host 加载了开发源码：${devLoads.slice(0, 3).join(", ")}`);
    assert.ok(loaded.some((url) => url.includes(`${rootHref}/.tmp/voidsh-core-`)), "pnpm host 没从裁剪产物加载宿主");
    assert.ok(
      loaded.some((url) => url.includes("/voidsh-core-") && url.endsWith("/apps/host/src/main.ts")),
      "pnpm host 没加载产物内的宿主主入口",
    );
  } finally {
    child.kill();
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  }
  // Windows 上 kill 只落到被 spawn 的那个进程：宿主若藏在另一层进程壳里，端口会一直挂着。
  let stillListening = true;
  const deadline = Date.now() + 15_000;
  while (stillListening && Date.now() < deadline) {
    stillListening = await portOpen(port);
    if (stillListening) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.equal(stillListening, false, "pnpm host 退出后宿主端口仍在监听：宿主活在另一层进程里");
});

test("清单与钩子不写死仓库根，也不给产物外的 tests/ 与 scratch/ 开口", () => {
  const built = buildShared();
  const manifest = JSON.parse(readFileSync(path.join(built.outDir, "BUILD-MANIFEST.json"), "utf8"));
  assert.equal("repoRoot" in manifest, false, "构建清单里写了绝对仓库根（换机即失效）");
  const hooks = readFileSync(path.join(built.outDir, "resolve-hooks.mjs"), "utf8");
  assert.equal(hooks.includes("repoRoot"), false, "钩子还在按仓库根判断回源");
  assert.equal(/["'`]tests\//.test(hooks), false, "钩子给产物外的 tests/ 放行");
  assert.equal(/["'`]scratch\//.test(hooks), false, "钩子给产物外的 scratch/ 放行");
});

test("输出目录的父路径不存在时也能构建（清洁仓库没有 .tmp 的情形）", () => {
  // 独占临时目录（时间戳 + 随机后缀）：不需要、也不允许用递归删除去「腾地方」，跑完也不回收。
  const base = uniqueOut("cleanbase");
  const deepOut = path.join(base, "nested", "deeper", "core");
  execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", deepOut], { encoding: "utf8", stdio: "pipe" });
  assert.ok(existsSync(path.join(deepOut, "index.js")), "深层不存在的输出目录没被自动创建");
  // 默认路径（不给 --out）会先确保 .tmp 存在再 mkdtemp：这条断言盯住那个 ensure 步骤不被删掉。
  const src = readFileSync(path.join(root, "scripts", "build-core.mjs"), "utf8");
  assert.match(src, /ensureDir\(path\.join\(root, "\.tmp"\)\)/, "默认输出前没确保 .tmp 存在，清洁仓库会 mkdtemp 失败");
});

test("产物里每个第三方包都必须在 upstreams.lock.json 里有顶层条目", () => {
  const built = buildShared();
  const manifest = JSON.parse(readFileSync(path.join(built.outDir, "BUILD-MANIFEST.json"), "utf8"));
  const rows: Array<[string, { inLock?: boolean }]> = manifest.packages;
  const unlocked = rows.filter(([, info]) => !info.inLock).map(([name]) => name);
  assert.deepEqual(unlocked, [], `这些 vendored 包没有锁里的顶层条目：${unlocked.join(", ")}`);
});

function upstreamPiAiFile(rel: string): string {
  // pi-ai 的 exports 不暴露 dist/ 子路径，require.resolve 走不通；直接按 pnpm 安装布局定位原件。
  const pnpmDir = path.join(root, "node_modules", ".pnpm");
  for (const dir of readdirSync(pnpmDir).filter((n) => n.startsWith("@earendil-works+pi-ai@"))) {
    const candidate = path.join(pnpmDir, dir, "node_modules", "@earendil-works", "pi-ai", rel);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`找不到上游原件：@earendil-works/pi-ai ${rel}`);
}

test("产物内 Pi 的可执行代码不留遥测接口：buildBaseOptions 的透传属性被精确摘掉", () => {
  const built = buildShared();
  const piFiles = built.files.filter((f) => f.includes(path.join("@earendil-works", "pi-ai")));
  assert.ok(piFiles.length > 5, `扫到的 pi-ai 文件太少：${piFiles.length}`);
  // 主审口径：注释与审计清单不必抹去，所以只看去掉整行注释后的代码。
  const offenders: string[] = [];
  for (const f of piFiles) {
    const hits = readFileSync(f, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => !line.startsWith("//") && !line.startsWith("*") && /\btelemetry\b/i.test(line));
    if (hits.length) offenders.push(`${path.relative(built.outDir, f).split(path.sep).join("/")}: ${hits.join(" | ")}`);
  }
  assert.deepEqual(offenders, [], `产物内 Pi 代码里仍有遥测接口引用：${offenders.join(" ;; ")}`);

  // 摘除必须是外科手术：与上游逐字比对，只允许少掉那一行透传。
  const rel = path.join("node_modules", "@earendil-works", "pi-ai", "dist", "api", "simple-options.js");
  const upstream = readFileSync(upstreamPiAiFile("dist/api/simple-options.js"), "utf8");
  const vendored = readFileSync(path.join(built.outDir, rel), "utf8");
  assert.match(upstream, /^\s*telemetry: options\?\.telemetry,$/m, "上游原件形状变了，本测试的前提不成立");
  assert.equal(
    vendored,
    upstream.replace(/^ *telemetry: options\?\.telemetry,\r?\n/m, ""),
    "simple-options.js 除了那一行遥测透传，别的字节也被改动了",
  );

  const manifest = JSON.parse(readFileSync(path.join(built.outDir, "BUILD-MANIFEST.json"), "utf8"));
  assert.deepEqual(
    manifest.stripped.map((s: { pkg: string; rel: string; fn: string; property: string; upstreamLine: number }) => [
      s.pkg,
      s.rel,
      s.fn,
      s.property,
      s.upstreamLine,
    ]),
    [["@earendil-works/pi-ai", "dist/api/simple-options.js", "buildBaseOptions", "telemetry", 38]],
    "摘除记录与预期不符（审计线索要保住）",
  );
  const notice = readFileSync(path.join(built.outDir, "NOTICE.md"), "utf8");
  assert.match(notice, /属性级摘除[\s\S]*buildBaseOptions\(\)[\s\S]*telemetry/, "NOTICE 里没记下这次属性级摘除");
});

test("上游形状对不上就拒构建：--probe-strip-shape 故意把锁定的初值改错", () => {
  const probeOut = uniqueOut("shape");
  let failed = false;
  let stderr = "";
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "build-core.mjs"), "--out", probeOut, "--probe-strip-shape"], {
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    failed = true;
    stderr = String((error as { stderr?: string }).stderr ?? String(error));
  }
  assert.equal(failed, true, "形状对不上时构建没有失败");
  assert.match(stderr, /形状变化[\s\S]*telemetry[\s\S]*拒构建/);
  assert.equal(existsSync(probeOut), false, "失败留下的残缺目录没被脚本清掉");
});

// ── A3-02：工作根与产物分离 ────────────────────────────────────────
// 主审实证（m01765）：两次 --host 指定同一个 VSH_WORKSPACE_ROOT，宿主仍打印不同的产物内 scratch，
// 因为工作根是从 main.ts 自己的位置硬算的（产物在 .tmp/voidsh-core-<rand>，每次重建都换目录）。
// 要求：默认根在用户主目录下的 .voidsh/m0-workspace；显式根必须是绝对路径；空/相对/盘符根/非法值
// 一律拒启动且不回退；scratch 与 .vsh-backup 同根；静态 UI 仍从产物读。
// 本组测试一律把 HOME/USERPROFILE 指到本次独占的临时目录，绝不写真实用户目录。

function spawnArtifactHost(outDir: string, env: Record<string, string>): {
  child: ReturnType<typeof spawn>;
  log: () => string;
} {
  const child = spawn(process.execPath, ["--experimental-strip-types", path.join(outDir, "apps", "host", "src", "main.ts")], {
    cwd: outDir,
    // 真实环境里的 VSH_* 全部由调用方覆盖，这里只继承跑 node 必需的变量。
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, VSH_MOCK_SCENARIOS: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  child.stdout?.on("data", (c) => chunks.push(String(c)));
  child.stderr?.on("data", (c) => chunks.push(String(c)));
  return { child, log: () => chunks.join("") };
}

async function exitCodeOf(child: ReturnType<typeof spawn>, ms = 25_000): Promise<number | null> {
  const exited = new Promise<{ code: number | null; timedOut: false }>((resolve) =>
    child.once("exit", (code) => resolve({ code, timedOut: false })),
  );
  const timeout = new Promise<{ code: null; timedOut: true }>((resolve) => setTimeout(() => resolve({ code: null, timedOut: true }), ms));
  const result = await Promise.race([exited, timeout]);
  if (result.timedOut) {
    child.kill();
    throw new Error(`宿主在 ${ms} ms 内没退出（这条断言的是「非法配置必须拒启动」）`);
  }
  return result.code;
}

async function stopHost(child: ReturnType<typeof spawn>, port: number): Promise<void> {
  child.kill();
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.equal(await portOpen(port), false, "宿主退出后端口仍在监听");
}

test("VSH_WORKSPACE_ROOT 给出非法值时，宿主拒启动且不回退到默认根", async () => {
  const built = buildShared();
  const driveRoot = path.parse(process.cwd()).root; // Windows 下形如 "H:\\"，POSIX 下 "/"
  const bad: Array<[string, string]> = [
    ["空串", ""],
    ["相对路径", "scratch-fake"],
    ["盘符根", driveRoot],
  ];
  if (process.platform === "win32") {
    // 这三类 path.isAbsolute 在 Windows 上都判 true，但都不许当工作根。
    // 全部是纯字符串判定，宿主在碰任何文件（包括网络路径）之前就会拒掉。
    bad.push(
      ["只有根斜杠、无盘符", "/voidsh-workspace"],
      ["UNC 网络路径", "\\\\127.0.0.1\\voidsh-nosuchshare\\workspace"],
      ["设备命名空间", `\\\\?\\${driveRoot}voidsh-workspace`],
    );
  }
  // 文件系统真的会拒的值，在 Windows 上是字符级的（<>?"|），但那种写法要在盘根上创建东西，
  // 会碰真实盘。改成「工作根路径上有个普通文件挡路」：mkdir 必然失败，同样必须拒启动。
  const blockerDir = mkdtempSync(path.join(root, ".tmp", "a302-block-"));
  const blocker = path.join(blockerDir, "placeholder");
  writeFileSync(blocker, "这是个普通文件，不是目录");
  bad.push(["工作根被普通文件占位", path.join(blocker, "workspace")]);

  for (const [label, value] of bad) {
    const port = await freePort();
    const { child, log } = spawnArtifactHost(built.outDir, { VSH_PORT: String(port), VSH_WORKSPACE_ROOT: value });
    const code = await exitCodeOf(child);
    assert.notEqual(code, 0, `非法工作根（${label}）竟然启动成功，退出码 ${code}`);
    assert.equal(await portOpen(port), false, `非法工作根（${label}）在拒启动之前已经开始监听`);
    const text = log();
    assert.match(text, /VSH_WORKSPACE_ROOT/, `非法工作根（${label}）没说明是哪个变量有问题：${text.slice(-300)}`);
    assert.match(text, /拒绝启动/, `非法工作根（${label}）没有明确的拒启动说明：${text.slice(-300)}`);
    assert.doesNotMatch(text, /http:\/\/127\.0\.0\.1:/, `非法工作根（${label}）还打印了监听成功行`);
  }

  if (process.platform === "win32") {
    // 默认根也要受同一条规矩管：主目录（USERPROFILE）指向 UNC 时必须拒启动，
    // 且拒绝发生在字符串判定阶段，不会去碰那个网络位置。
    const port = await freePort();
    const uncHome = "\\\\127.0.0.1\\voidsh-nosuchshare\\profile";
    const { child, log } = spawnArtifactHost(built.outDir, {
      VSH_PORT: String(port),
      USERPROFILE: uncHome,
      HOME: uncHome,
    });
    const code = await exitCodeOf(child);
    assert.notEqual(code, 0, "主目录是 UNC 路径时宿主竟然启动了");
    assert.equal(await portOpen(port), false, "主目录非法却在拒启动之前开始监听");
    const text = log();
    assert.match(text, /用户主目录/, `没说明是主目录的问题：${text.slice(-300)}`);
    assert.match(text, /拒绝启动/, `没有明确的拒启动说明：${text.slice(-300)}`);
  }
});

test("没给 VSH_WORKSPACE_ROOT 时，工作根是主目录下的 .voidsh/m0-workspace，scratch 与 .vsh-backup 同根", async () => {
  const built = buildShared();
  const fakeHome = mkdtempSync(path.join(root, ".tmp", "a302-home-"));
  const port = await freePort();
  const { child, log } = spawnArtifactHost(built.outDir, { VSH_PORT: String(port), HOME: fakeHome, USERPROFILE: fakeHome });
  try {
    // 监听地址与工作根可能分属不同 stdout 块，等到根路径整行结束再断言。
    const ready = await waitUntil(() => log().includes(`http://127.0.0.1:${port}`) && /允许的文件根：[^\r\n]+\r?\n/.test(log()), 45_000);
    assert.ok(ready, `宿主没起来：${log().slice(-800)}`);
    const declared = /允许的文件根：(.+)/.exec(log())?.[1]?.trim();
    assert.ok(declared, `日志里没有「允许的文件根」行：${log().slice(-400)}`);
    const expectedScratch = path.join(fakeHome, ".voidsh", "m0-workspace", "scratch");
    assert.equal(path.resolve(declared!), expectedScratch, `默认工作根不在临时主目录下（真实用户目录被写了）：${declared}`);
    assert.ok(existsSync(expectedScratch), "默认 scratch 没被创建");
    const wsRoot = path.dirname(expectedScratch);
    assert.ok(existsSync(path.join(wsRoot, ".vsh-backup")), "备份根不在工作根下（与 scratch 不同根）");
    assert.equal(path.dirname(path.resolve(declared!)), wsRoot, "scratch 与备份根不同根");
    assert.equal(declared!.startsWith(built.outDir), false, "工作根又落回产物目录里（重建即丢）");
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200, "工作根改到主目录后，静态界面读不到产物里的 web");
  } finally {
    await stopHost(child, port);
  }
});

test("显式绝对工作根：换一份产物重启，scratch 里的合成文件仍在，路径与权限不变", async () => {
  const wsRoot = mkdtempSync(path.join(root, ".tmp", "a302-ws-"));
  const sentinel = path.join(wsRoot, "scratch", "keep-across-restart.txt");
  const first = buildShared();
  const portA = await freePort();
  const hostA = spawnArtifactHost(first.outDir, { VSH_PORT: String(portA), VSH_WORKSPACE_ROOT: wsRoot });
  try {
    const ready = await waitUntil(() => hostA.log().includes(`http://127.0.0.1:${portA}`) && hostA.log().includes('工作根 ') && hostA.log().includes('允许的文件根：'), 45_000);
    assert.ok(ready, `第一次宿主没起来：${hostA.log().slice(-800)}`);
    const declaredA = /允许的文件根：(.+)/.exec(hostA.log())![1]!.trim();
    await stopHost(hostA.child, portA);
    // 宿主自己建的 scratch 目录里放一个合成文件，模拟「上次跑留下来的数据」。
    assert.equal(path.resolve(declaredA), path.join(wsRoot, "scratch"), "显式根没被照用");
    writeFileSync(sentinel, "synthetic-payload");
    const before = statSync(sentinel);
    // 第二份产物：另起一次构建，目录必然不同（这才叫「换产物重启」）。
    const secondOut = uniqueOut("a302b");
    runBuild(secondOut);
    const portB = await freePort();
    const hostB = spawnArtifactHost(secondOut, { VSH_PORT: String(portB), VSH_WORKSPACE_ROOT: wsRoot });
    let declaredB = "";
    try {
      const readyB = await waitUntil(() => hostB.log().includes(`http://127.0.0.1:${portB}`) && hostB.log().includes('工作根 ') && hostB.log().includes('允许的文件根：'), 45_000);
      assert.ok(readyB, `换产物后宿主没起来：${hostB.log().slice(-800)}`);
      declaredB = /允许的文件根：(.+)/.exec(hostB.log())![1]!.trim();
    } finally {
      await stopHost(hostB.child, portB);
    }
    assert.equal(path.resolve(declaredB), path.join(wsRoot, "scratch"), `换产物后工作根漂移：${declaredB}`);
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic-payload", "旧数据被清了或搬家了");
    const after = statSync(sentinel);
    assert.equal(after.mode, before.mode, "合成文件权限在重启后发生变化");
    const scratchMode = statSync(path.join(wsRoot, "scratch")).mode;
    if (process.platform !== "win32") {
      // POSIX 才谈得上位权限：工作根不该对同组/其他用户开放写入。
      assert.equal(scratchMode & 0o022, 0, `scratch 权限过宽：${(scratchMode & 0o777).toString(8)}`);
    }
    assert.equal(existsSync(path.join(wsRoot, ".vsh-backup")), true, "备份根没跟在同一工作根下");
  } finally {
    if (hostA.child.exitCode === null) hostA.child.kill();
    if (sentinel && existsSync(sentinel)) rmSync(sentinel);
  }
});
