// A2-01：把真正用到的运行时闭包物理裁剪成独立可运行的产物（dist/voidsh-core）。
// 规则：只复制闭包内的真实文件（不建软链、不整包复制）；Pi 侧对少数带遥测的文件做符号级摘取；
// 缺导出、缺包、出现禁项文件一律失败退出。许可证按安装包里的事实字段写，不按上游锁文件的记载写。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync as fsRealpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const LOCK = "upstreams.lock.json";
// 我们代码实际引用的上游入口（packages/engine-pi/src/index.ts 的两条 import）。
// 第三条是真实宿主入口：从 @voidsh/host 出发，cordis、自有包、model-gateway 全被 import 图拉进来，
// 产物因此不只是「能跑的 Pi 核心」，而是一套可启动的裁剪宿主。
const SEEDS = [
  { pkg: "@earendil-works/pi-agent-core", subpath: "." },
  { pkg: "@earendil-works/pi-ai", subpath: "api/openai-completions" },
  { pkg: "@voidsh/host", subpath: "." },
];
// 不进 import 图但运行必需的仓库文件：宿主伺服的界面静态资源，与 e2e/宿主用的本机 mock 节点。
// engine-e2e 测试逐字复制进产物的 tests/ 下：产物必须能自己证明原测试可跑，
// 所以钩子不再对产物之外的 tests/、scratch/ 开口（外跑会被判成「加载越出产物」）。
const EXTRA_LOCAL = [
  "tools/mock-model-server.mjs",
  "apps/web/public/index.html",
  "apps/web/public/settings.css",
  "apps/web/public/picker.css",
  "apps/web/public/ui-plugins.js",
  "apps/web/public/store.js",
  "apps/web/public/client.js",
  "apps/web/public/policy-panel.js",
  "apps/web/public/plugin-panel.js",
  "apps/web/public/history-actions.js",
  "apps/web/public/diagnostic-panel.js",
  "apps/web/public/usage-panel.js",
  "apps/web/public/pi-form.js",
  "apps/web/public/tool-details.js",
  "apps/web/public/theme.js",
  ...["workspace", "sessions", "chat", "approval", "settings"]
    .map(name => `apps/web/public/views/${name}/index.js`)
    .filter(file => existsSync(path.join(root, file))),
  "apps/web/public/app.js",
  "apps/web/public/styles.css",
  "apps/web/public/agent-panels.css",
  "tests/engine-e2e.test.ts",
];
// 真实宿主入口在产物内的相对路径（模块级：--host 模式要在 main 之外用它）。
const HOST_ENTRY = "apps/host/src/main.ts";
// 符号级摘取：这些文件不整体复制，只保留白名单符号及其在文件内的依赖声明。
// models.js 是遥测进闭包的唯一入口（dist/models.js:6 import observeModelRequest from "./telemetry.js"），
// 摘取它同时切断 pi-telemetry。
const EXTRACTS = [
  {
    pkg: "@earendil-works/pi-ai",
    rel: "dist/models.js",
    symbols: ["calculateCost", "EXTENDED_THINKING_LEVELS", "getSupportedThinkingLevels", "clampThinkingLevel"],
  },
];
// 出现即失败：产物里不该有 Pi 的遥测实现、假模块或无关 provider 链。
const FORBIDDEN_FILES = [/[\\/]pi-ai[\\/]dist[\\/]telemetry\.js$/, /[\\/]pi-ai[\\/]dist[\\/]providers[\\/]faux\.js$/, /[\\/]node_modules[\\/]@earendil-works[\\/]pi-telemetry[\\/]/];

// 属性级摘除：上游把调用方的遥测接口原样透传进请求选项（pi-ai dist/api/simple-options.js:38 的
// `telemetry: options?.telemetry`）。它本身不是采集器，但产物里的可执行代码没理由留着这个口子。
// 用 AST 精确摘这一行；锁定的形状（函数名/属性名/初值）对不上就拒构建，免得上游改版后静默漏掉。
// 注释与审计清单照旧保留，不抹。
const STRIPS = [
  {
    pkg: "@earendil-works/pi-ai",
    rel: "dist/api/simple-options.js",
    fn: "buildBaseOptions",
    property: "telemetry",
    initializer: "options?.telemetry",
  },
];

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
// 不给 --out 时用 mkdtempSync 抢一个唯一新目录：本脚本只写全新目录，任何已存在的目录都不读不删。
ensureDir(path.join(root, ".tmp"));
const fromMkdtemp = outIndex < 0;
let outDir; // 只在缓存未命中时分配新目录
const probeMissing = args.includes("--probe-missing");
// --host：构建完成后从这份产物启动宿主（pnpm host 的正确姿势）。没有「产物不存在就改用开发源码」这条路。
const hostMode = args.includes("--host");
// --probe-strip-shape：只给测试用，把摘除计划锁定的初值故意改错，证明形状对不上时构建会拒。
const probeShape = args.includes("--probe-strip-shape");

// 抛错而不是直接 process.exit：只有走异常路径，顶层才能在失败时清掉自己留下的半成品目录。
function fail(message) {
  throw new Error(message);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ---- 上游定位：按锁文件的 name+version 在 pnpm 布局里找安装目录，并核对 integrity ----

const lock = JSON.parse(readFileSync(path.join(root, LOCK), "utf8"));
const wanted = new Map(lock.upstreams.map((u) => [u.package, u]));

function pnpmDirs() {
  const base = path.join(root, "node_modules", ".pnpm");
  if (!existsSync(base)) fail("node_modules/.pnpm 不存在，先跑 pnpm install --frozen-lockfile");
  return readdirSync(base);
}

function locateInstalled(name) {
  const expected = wanted.get(name);
  const hits = [];
  for (const entry of pnpmDirs()) {
    const candidate = path.join(root, "node_modules", ".pnpm", entry, "node_modules", name);
    if (!existsSync(path.join(candidate, "package.json"))) continue;
    const manifest = JSON.parse(readFileSync(path.join(candidate, "package.json"), "utf8"));
    if (manifest.name !== name) continue;
    hits.push({ dir: candidate, manifest });
  }
  if (!hits.length) return null;
  if (!expected) return { ...hits[0], untracked: true };
  const match = hits.find((h) => h.manifest.version === expected.version);
  if (!match) fail(`已安装的 ${name} 版本与 ${LOCK} 不一致（锁：${expected.version}，实装：${hits.map((h) => h.manifest.version).join(",")}）`);
  return match;
}

function pkgRootOf(file) {
  let dir = path.dirname(realpathOrSelf(file));
  while (dir.length > root.length && !existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return dir;
}

// 自有包按 workspace 布局解析（apps/ 与 packages/），不依赖 node_modules 软链：
// pnpm 只把被依赖的 workspace 包链进 node_modules，apps/host 没被链，裸名会解析失败。
const workspacePackages = new Map();

function scanWorkspacePackages() {
  for (const group of ["packages", "apps"]) {
    const dir = path.join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(dir, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.name) workspacePackages.set(manifest.name, path.resolve(dir, entry.name));
    }
  }
}

function locatePackage(name, fromDir) {
  if (name.startsWith("@voidsh/") && workspacePackages.has(name)) return workspacePackages.get(name);
  let dir = fromDir;
  while (dir.length >= root.length) {
    const candidate = path.join(dir, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    dir = path.dirname(dir);
  }
  const byName = locateInstalled(name);
  return byName ? byName.dir : null;
}

function pickImport(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = pickImport(item);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const key of ["node", "import", "default"]) {
      if (key in value) {
        const hit = pickImport(value[key]);
        if (hit) return hit;
      }
    }
    if ("." in value) {
      const hit = pickImport(value["."]);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveBare(spec, fromFile) {
  const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  const subpath = spec.slice(name.length).replace(/^\//, "") || ".";
  const dir = locatePackage(name, path.dirname(fromFile));
  if (!dir) return { error: `找不到包 ${name}（被 ${path.relative(root, fromFile)} 引用）` };
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  let target = null;
  if (subpath === ".") target = manifest.exports ? pickImport(manifest.exports["."] ?? (typeof manifest.exports === "string" ? manifest.exports : null)) : manifest.main;
  else if (manifest.exports && typeof manifest.exports === "object") {
    if (manifest.exports["./" + subpath]) target = pickImport(manifest.exports["./" + subpath]);
    else {
      const patterns = Object.keys(manifest.exports).filter((k) => k.includes("*")).sort((a, b) => b.length - a.length);
      for (const pattern of patterns) {
        const [prefix, suffix] = pattern.split("*");
        if (subpath.startsWith(prefix.slice(2)) && (!suffix || subpath.endsWith(suffix.slice(1)))) {
          const captured = subpath.slice(prefix.length - 2, subpath.length - (suffix ? suffix.length - 1 : 0));
          const picked = pickImport(manifest.exports[pattern]);
          if (picked) {
            target = picked.replace("*", captured);
            break;
          }
        }
      }
    }
  } else if (manifest.exports && typeof manifest.exports === "string" && subpath === ".") target = manifest.exports;
  if (!target && subpath !== ".") target = subpath.endsWith(".js") ? subpath : `${subpath}.js`;
  if (!target) return { error: `${name} 的 exports 解析不出 ${spec}` };
  const abs = path.resolve(dir, target);
  if (!existsSync(abs)) return { error: `${spec} 解析到不存在的 ${path.relative(root, abs)}` };
  return { file: abs, pkgDir: dir };
}

// ---- 闭包遍历：只顺 ESM 的 import / export-from / 动态 import ----

// 用 AST 而不是正则：openai/client.mjs:1896 在错误文案的模板字符串里写着
// `import { fetch, ProxyAgent } from 'undici'`，正则会把这句假 import 当成真依赖，
// 于是构建去解析一个根本没装的包。真依赖只认 import/export 声明与 import() 调用。
function importsOf(file) {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ESNext, true);
  const out = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly) return; // 纯类型 import 在 strip-types 后不存在，不必把实现拉进闭包
      const names = [];
      const clause = node.importClause;
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
      out.push({ spec: node.moduleSpecifier.text, names, sideEffectOnly: !clause });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.isTypeOnly) return;
      const names = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        // ExportSpecifier 上是 propertyName（源里的名字）而不是 moduleProperty。
        for (const element of node.exportClause.elements) if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
      out.push({ spec: node.moduleSpecifier.text, names, sideEffectOnly: names.length === 0 });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length && ts.isStringLiteral(node.arguments[0])) {
      out.push({ spec: node.arguments[0].text, names: [], sideEffectOnly: true });
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length && ts.isStringLiteral(node.arguments[0])) {
      // partial-json 发布的是 CJS（dist/index.js 里 `require("./options")`），闭包必须顺 require 走，否则产物少文件。
      out.push({ spec: node.arguments[0].text, names: [], sideEffectOnly: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const extractByKey = new Map(EXTRACTS.map((e) => [`${e.pkg}::${e.rel}`, e]));

function extractKeyFor(file) {
  const pkgDir = pkgRootOf(file);
  const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const rel = path.relative(pkgDir, file).split(path.sep).join("/");
  const key = `${manifest.name}::${rel}`;
  return extractByKey.has(key) ? key : null;
}

// 入口瘦身：主入口是 `export * from "./…"` 的再导出清单（含 providers/faux.js）。
// 上游 agent-loop.js:5 从主入口取 8 个符号，照抄清单会把 faux 与整条 provider 链牵进产物，
// 所以这里把清单换成「只再导出闭包真正引用的符号」，按名字定位定义模块。
const ENTRY_SHRINK = [{ pkg: "@earendil-works/pi-ai", rel: "dist/index.js" }];

const exportStarCache = new Map();
const nameCache = new Map();

/** 绑定模式里真正生效的名字：openai 的 x509-transport-state.mjs:7 用 `export const { a, b } = …`。 */
function bindNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
  else if (ts.isObjectBindingPattern(nameNode)) {
    // 绑定名才是导出名：`export const { a: b } = …` 导出的是 b。
    for (const element of nameNode.elements) bindNames(element.name, out);
  } else if (ts.isArrayBindingPattern(nameNode)) {
    for (const element of nameNode.elements) if (ts.isBindingElement(element)) bindNames(element.name, out);
  }
}

/** 一个文件顶层的导出名（含 `export * from` 的递归展开）。 */
function exportsOf(file) {
  if (nameCache.has(file)) return nameCache.get(file);
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ESNext, true);
  const out = new Set();
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (!statement.moduleSpecifier) continue;
      const named = statement.exportClause;
      if (named && ts.isNamedExports(named)) for (const e of named.elements) out.add(e.name.text);
      else {
        const target = path.resolve(path.dirname(file), statement.moduleSpecifier.text);
        if (existsSync(target)) for (const n of exportsOf(target)) out.add(n);
      }
    } else if (ts.isExportAssignment(statement)) {
      out.add("default");
    } else if (ts.isFunctionDeclaration(statement) && statement.name) out.add(statement.name.text);
    else if (ts.isClassDeclaration(statement) && statement.name) out.add(statement.name.text);
    else if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) bindNames(d.name, out);
  }
  nameCache.set(file, out);
  return out;
}

/** 为一个再导出清单建「符号 → 定义文件」索引（不写盘，只用于定位）。 */
function indexFor(entryFile) {
  if (exportStarCache.has(entryFile)) return exportStarCache.get(entryFile);
  const index = new Map();
  const seen = new Set();
  const queue = [entryFile];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    if (file !== entryFile) for (const name of exportsOf(file)) if (!index.has(name)) index.set(name, file);
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^export\s+\*\s+from\s*(["'])((?:[^"']+))\1/);
      if (m) queue.push(path.resolve(path.dirname(file), m[2]));
    }
  }
  exportStarCache.set(entryFile, index);
  return index;
}

function shrinkKeyFor(file) {
  const pkgDir = pkgRootOf(file);
  const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const rel = path.relative(pkgDir, file).split(path.sep).join("/");
  return ENTRY_SHRINK.some((e) => e.pkg === manifest.name && e.rel === rel) ? { pkg: manifest.name, rel, file } : null;
}

// 这个文件是否命中摘除计划（先按文件名粗筛，避免每个 vendored 文件都去读 package.json）。
function stripsFor(file) {
  const candidates = STRIPS.filter((s) => path.basename(file) === path.basename(s.rel));
  if (!candidates.length) return [];
  const pkgDir = pkgRootOf(file);
  const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const rel = path.relative(pkgDir, file).split(path.sep).join("/");
  return candidates.filter((s) => s.pkg === manifest.name && s.rel === rel);
}

// 按 AST 摘掉「某函数 return 的对象字面量里的某个属性」。定位不到、找到多个、初值不是锁定的那个，
// 都算上游形状变了：拒构建，不猜。摘完重新解析，语法报错或代码里还剩这个词也拒。
function stripProperty(file, text, plan) {
  const expectedInitializer = probeShape ? `${plan.initializer} /* drift */` : plan.initializer;
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const found = [];
  // ReturnStatement 是函数体 Block 的孩子，不是 FunctionDeclaration 的直接孩子，所以要往函数体里面找。
  const collectReturns = (node) => {
    if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression)) {
      for (const prop of node.expression.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(sourceFile) === plan.property) found.push(prop);
      }
    }
    node.forEachChild(collectReturns);
  };
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.name.text === plan.fn && node.body) collectReturns(node.body);
    node.forEachChild(visit);
  };
  visit(sourceFile);
  if (found.length !== 1) {
    fail(`形状变化：${plan.pkg} ${plan.rel} 的 ${plan.fn}() 返回对象里 ${plan.property} 属性找到 ${found.length} 个（预期恰好 1 个），拒构建`);
  }
  const prop = found[0];
  if (prop.initializer.getText(sourceFile) !== expectedInitializer) {
    fail(
      `形状变化：${plan.rel} 里 ${plan.fn}() 的 ${plan.property} 初值是 ${prop.initializer.getText(sourceFile)}，` +
        `与锁定的 ${expectedInitializer} 不符，拒构建`,
    );
  }
  // 整行摘掉：行首到属性结束，连带紧随的逗号与换行，其余字节不动。
  const line = text.slice(0, prop.getStart(sourceFile)).split("\n").length;
  const start = text.lastIndexOf("\n", prop.getStart(sourceFile) - 1) + 1;
  let end = prop.getEnd();
  if (text[end] === ",") end += 1;
  if (text[end] === "\r") end += 1;
  if (text[end] === "\n") end += 1;
  const out = text.slice(0, start) + text.slice(end);
  const reparsed = ts.createSourceFile(file, out, ts.ScriptTarget.ESNext, true);
  if ((reparsed.parseDiagnostics || []).length) fail(`${plan.rel} 摘掉 ${plan.property} 之后语法报错，拒构建`);
  if (new RegExp(`\\b${plan.property}\\b`).test(out)) fail(`${plan.rel} 摘掉 ${plan.property} 之后代码里仍出现 ${plan.property}，拒构建`);
  return { text: out, line };
}

// CJS 的 require 允许省略扩展名（partial-json/dist/index.js:1 `require("./options")`），解析时补全。
const RESOLVE_SUFFIXES = ["", ".js", ".mjs", ".cjs", ".json", "/index.js", "/index.mjs", "/index.cjs", "/index.json"];

function resolveRelative(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* 继续试下一个后缀 */
    }
  }
  return null;
}

function collectClosure() {
  scanWorkspacePackages();
  const files = new Map();
  const pending = [];
  const queue = [];
  for (const seed of SEEDS) {
    const resolved = resolveBare(seed.subpath === "." ? seed.pkg : `${seed.pkg}/${seed.subpath}`, path.join(root, "packages", "engine-pi", "src", "index.ts"));
    if (!resolved.file) fail(`入口解析失败：${resolved.error}`);
    // 闭包里的文件身份统一取 realpath：workspace 的 node_modules 条目是软链，
    // 用软链路径当身份会让摘取/瘦身键（按真实包目录算相对路径）失配，遥测链就会漏进来。
    queue.push(realpathOrSelf(resolved.file));
  }
  const expand = (file) => {
    if (files.has(file)) return;
    if (process.env.VSH_DEBUG_IMPORTS && file.includes(process.env.VSH_DEBUG_IMPORTS)) {
      console.error(`[debug] expand ${path.relative(root, file)} → ${JSON.stringify(importsOf(file))}`);
    }
    if (extractKeyFor(file)) {
      files.set(file, []);
      return;
    }
    files.set(file, importsOf(file));
    for (const entry of files.get(file)) {
      const { spec, names, sideEffectOnly } = entry;
      if (spec.startsWith("node:") || builtinModules.includes(spec)) continue; // 内置模块由运行它的 Node 提供，不进产物
      let target = null;
      if (spec.startsWith(".")) {
        target = resolveRelative(file, spec);
        if (!target) fail(`相对 import 解析不到：${spec}（来自 ${path.relative(root, file)}）`);
      } else {
        const resolved = resolveBare(spec, file);
        if (!resolved.file) fail(`裸 import 解析不到：${spec}（来自 ${path.relative(root, file)}）：${resolved.error}`);
        target = resolved.file;
      }
      target = realpathOrSelf(target); // 同上：软链与真实目录指向同一个文件身份
      const shrink = shrinkKeyFor(target);
      if (shrink) {
        if (!names.length && !sideEffectOnly) fail(`对再导出清单 ${shrink.rel} 的 import 既无命名符号也不是副作用导入：${spec}`);
        if (names.length) pending.push({ from: file, spec, names, entry: target });
        continue;
      }
      if (process.env.VSH_DEBUG_IMPORTS && spec.includes(process.env.VSH_DEBUG_IMPORTS)) {
        console.error(`[debug] edge ${path.relative(root, file)} --${spec}--> ${target ? path.relative(root, target) : "null"}`);
      }
      queue.push(target);
    }
  };
  const requiredExports = new Map();
  // queue 与 pending 必须一起排空：补链里的 expand(def) 会顺新依赖往 queue 里塞
  // （pi-ai/dist/utils/validation.js 就是这样牵进 @earendil-works/pi-schema 的），
  // 先排空 queue 再做补链会漏掉整条子链，产物缺包却在运行时才暴露。
  while (queue.length || pending.length) {
    if (queue.length) {
      expand(queue.shift());
      continue;
    }
    const p = pending.shift();
    const index = indexFor(p.entry);
    for (const name of p.names) {
      const def = index.get(name);
      if (!def) fail(`主入口 ${path.basename(p.entry)} 里找不到 ${p.from ? path.relative(root, p.from) : "?"} 需要的符号 ${name}`);
      if (!requiredExports.has(p.entry)) requiredExports.set(p.entry, new Set());
      requiredExports.get(p.entry).add(name);
      if (!files.has(p.entry)) files.set(p.entry, []);
      expand(def);
    }
  }
  return { files, requiredExports };
}

// ---- 摘取：按顶层声明切原文，并闭包化被引用的其它顶层声明 ----

function extractSymbols(file, symbols) {
  const source = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
  const declarations = new Map();
  const importStatements = [];
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      importStatements.push(statement);
      continue;
    }
    const names = [];
    if (ts.isFunctionDeclaration(statement) && statement.name) names.push(statement.name.text);
    if (ts.isClassDeclaration(statement) && statement.name) names.push(statement.name.text);
    if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
    for (const name of names) if (!declarations.has(name)) declarations.set(name, statement);
  }
  const missing = symbols.filter((s) => !declarations.has(s));
  if (missing.length) fail(`摘取清单里的符号在 ${path.relative(root, file)} 中不存在：${missing.join(", ")}`);
  // 引用关系走 AST，不用文本正则：注释与字符串里的同名词（典型是错误文案里的函数名）会造出假引用，
  // 把用不到的顶层声明拽进产物。属性访问名、import/export 别名源名、命名空间限定左值都不算引用。
  const referencedNames = (node) => {
    const out = new Set();
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const isProperty = p && ts.isPropertyAccessExpression(p) && p.name === n;
        const isAliasSource = p && (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName === n;
        const isQualifier = p && ts.isQualifiedName(p) && p.left === n;
        if (!isProperty && !isAliasSource && !isQualifier) out.add(n.text);
      }
      n.getChildren(sf).forEach(visit);
    };
    visit(node);
    return out;
  };
  const kept = new Set();
  const stack = [...symbols];
  while (stack.length) {
    const name = stack.pop();
    if (kept.has(name)) continue;
    const statement = declarations.get(name);
    if (!statement) continue;
    kept.add(name);
    for (const candidate of referencedNames(statement)) {
      if (candidate !== name && !kept.has(candidate) && declarations.has(candidate)) stack.push(candidate);
    }
  }
  const statements = [...kept].map((name) => declarations.get(name)).sort((a, b) => a.getStart(sf) - b.getStart(sf));
  const body = statements.map((s) => source.slice(s.getStart(sf), s.getEnd())).join("\n");
  const lines = statements.map((s) => {
    const from = sf.getLineAndCharacterOfPosition(s.getStart(sf)).line + 1;
    const to = sf.getLineAndCharacterOfPosition(s.getEnd()).line + 1;
    return `${from}-${to}`;
  });
  const usedByKept = new Set();
  for (const statement of statements) for (const name of referencedNames(statement)) usedByKept.add(name);
  // import 只保留摘取正文真正用到的绑定（其余丢掉，正是切断 ./telemetry.js 的地方），绑定名同样按 AST 取。
  const neededImports = importStatements
    .filter((statement) => {
      const clause = statement.importClause;
      if (!clause) return false;
      const bindings = [];
      if (clause.name) bindings.push(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) bindings.push(clause.namedBindings.name.text);
        else for (const element of clause.namedBindings.elements) bindings.push(element.name.text);
      }
      return bindings.some((name) => usedByKept.has(name));
    })
    .map((statement) => source.slice(statement.getStart(sf), statement.getEnd()));
  return { body, lines, neededImports, hash: sha256(source), exports: [...kept], source };
}

// ---- 产物写入 ----

function outPathOf(file) {
  const real = realpathOrSelf(file);
  const pkgDir = pkgRootOf(real);
  const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  // 自有 workspace 包保持仓库里的原相对路径（宿主的 workspaceRoot 按目录深度算，套进 node_modules 就错）；
  // 裸名解析靠产物里的 @voidsh/* 门面（见 writeVoidshFacades）。第三方包按 node_modules 布局 vendored。
  if (manifest.name.startsWith("@voidsh/")) return path.join(outDir, path.relative(root, real));
  return path.join(outDir, "node_modules", manifest.name, path.relative(pkgDir, real));
}

function realpathOrSelf(file) {
  try {
    return fsRealpathSync(file);
  } catch {
    return file;
  }
}

function readManifestName(pkgDir) {
  try {
    return JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).name ?? "";
  } catch {
    return "";
  }
}

// 自有包源码按原相对路径复制后，裸名 @voidsh/x 靠这里生成的一行门面指向产物内的副本。
function writeVoidshFacades(files) {
  const byName = new Map();
  for (const file of files) {
    const pkgDir = pkgRootOf(file);
    const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    if (!manifest.name.startsWith("@voidsh/")) continue;
    const exportsField = manifest.exports;
    const entryRel = (exportsField && typeof exportsField === "object" ? exportsField["."] : exportsField) ?? manifest.main;
    if (!entryRel) fail(`自有包 ${manifest.name} 没有可解析的入口`);
    byName.set(manifest.name, { pkgDir, manifest, entryAbs: path.resolve(pkgDir, entryRel) });
  }
  const facades = [];
  for (const [name, info] of byName) {
    const outEntry = outPathOf(info.entryAbs);
    if (!existsSync(outEntry)) fail(`门面失败：${name} 的入口在产物里不存在（${path.relative(outDir, outEntry)}）`);
    const facadeDir = path.join(outDir, "node_modules", name);
    ensureDir(facadeDir);
    const rel = "./" + path.relative(facadeDir, outEntry).split(path.sep).join("/");
    writeFileSync(path.join(facadeDir, "package.json"), `${JSON.stringify({ name, version: info.manifest.version, private: true, type: "module", exports: { ".": "./index.js" } }, null, 1)}\n`);
    writeFileSync(
      path.join(facadeDir, "index.js"),
      `// 由 scripts/build-core.mjs 生成：门面只把请求转给产物内的真实源码副本，不指向仓库。\nexport * from "${rel}";\n`,
    );
    facades.push({ name, target: path.relative(outDir, outEntry).split(path.sep).join("/") });
  }
  return facades;
}

// 不参与 import 图、但运行时必需的仓库文件（界面静态资源、本机 mock 节点）。
function copyExtraLocal() {
  const copied = [];
  for (const rel of EXTRA_LOCAL) {
    const src = path.join(root, rel);
    if (!existsSync(src)) fail(`静态资源缺失：${rel}`);
    const dst = path.join(outDir, rel);
    ensureDir(path.dirname(dst));
    writeFileSync(dst, readFileSync(src));
    copied.push(rel);
  }
  return copied;
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

let ownsOutDir = false;

function guardOutputDir() {
  if (fromMkdtemp) {
    ownsOutDir = true; // mkdtempSync 刚抢到的空目录，必然属于这次构建
    return;
  }
  if (!existsSync(outDir)) {
    ensureDir(outDir);
    ownsOutDir = true; // 目录由这次构建新建，失败时可以整体清掉
    return;
  }
  // 已存在的目录一律不写：不覆盖旧产物，也不清空「上次自己产出的」目录（旧产物要留着对比）。
  fail(`refusing to overwrite：${path.relative(root, outDir)} 已存在；本脚本只写全新目录（不给 --out 时自动用 .tmp 下的唯一目录）`);
}

function main() {
  guardOutputDir();
  const { files: closure, requiredExports } = collectClosure();
  const files = [...closure.keys()];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    for (const pattern of FORBIDDEN_FILES) {
      if (pattern.test(file)) fail(`闭包里出现禁项文件：${rel}`);
    }
  }
  // 摘取文件按 EXTRACTS 生成，其余原样复制。
  const extracted = [];
  const shrunkEntries = [];
  const stripped = [];
  const copied = [];
  const vendoredExports = new Map();
  for (const [file, imports] of closure) {
    const key = extractKeyFor(file);
    const target = outPathOf(file);
    ensureDir(path.dirname(target));
    const sk = shrinkKeyFor(file);
    if (sk) {
      // 生成瘦身后的主入口：只再导出闭包真正引用的符号，faux 与未用到的 provider 链不进产物。
      const names = [...(requiredExports.get(file) || [])];
      if (!names.length) fail(`入口 ${sk.rel} 被纳入闭包但没有需要的符号，检查引用点`);
      const lines = names
        .map((n) => {
          const def = indexFor(file).get(n);
          if (!def) fail(`入口再导出失败：${sk.rel} 里定位不到 ${n}`);
          if (!exportsOf(def).has(n)) fail(`缺少导出：入口 ${sk.rel} 要再导出 ${n}，但 ${path.relative(root, def)} 不导出它`);
          const relTarget = "./" + path.relative(path.dirname(file), def).split(path.sep).join("/");
          return `export { ${n} } from "${relTarget}";`;
        })
        .sort();
      const entryManifest = JSON.parse(readFileSync(path.join(pkgRootOf(file), "package.json"), "utf8"));
      const header = [
        `// 入口瘦身：原 ${sk.pkg}@${entryManifest.version} 的 ${sk.rel} 是 \`export * from "./…"\` 全量清单，`,
        `// 照抄会把整条未用到的 provider 桩实现牵进产物。这里只再导出 vendored 闭包实际引用的符号。`,
        `// 生成物，勿手改；重建：node scripts/build-core.mjs`,
      ].join("\n");
      writeFileSync(target, `${header}\n${lines.join("\n")}\n`);
      vendoredExports.set(target, new Set(names));
      shrunkEntries.push({ pkg: sk.pkg, rel: sk.rel, symbols: names.sort() });
      continue;
    }
    if (key) {
      const plan = extractByKey.get(key);
      const symbols = probeMissing ? plan.symbols.filter((s) => s !== "clampThinkingLevel") : plan.symbols;
      const result = extractSymbols(file, symbols);
      const manifest = JSON.parse(readFileSync(path.join(pkgRootOf(file), "package.json"), "utf8"));
      const header = [
        `// 摘取自 ${manifest.name}@${manifest.version} ${plan.rel}:${result.lines.join(",")}（sha256 ${result.hash.slice(0, 12)}）`,
        `// 只保留 ${plan.symbols.join(", ")} 及其在该文件内的依赖声明；其余（含 ./telemetry.js 的引用）不进入产物。`,
        `// 生成物，勿手改；重建：node scripts/build-core.mjs`,
      ].join("\n");
      const text = `${result.neededImports.join("\n")}\n${header}\n${result.body}\n`;
      writeFileSync(target, text);
      vendoredExports.set(target, new Set(result.exports));
      extracted.push({ pkg: manifest.name, rel: plan.rel, lines: result.lines, hash: result.hash.slice(0, 12), symbols: plan.symbols });
    } else {
      let text = readFileSync(file, "utf8");
      for (const plan of stripsFor(file)) {
        const result = stripProperty(file, text, plan);
        text = result.text;
        stripped.push({ pkg: plan.pkg, rel: plan.rel, fn: plan.fn, property: plan.property, upstreamLine: result.line });
      }
      writeFileSync(target, text);
      const star = /\bexport\s*\*/.test(text);
      // 用 AST 取导出名：openai 的 core/uploads.mjs 这类文件只写 `export { toFile } from "…"`，正则抓不到。
      vendoredExports.set(target, star ? null : exportsOf(file));
      copied.push(file);
    }
  }
  // 缺依赖即失败：命名 import 的每个符号必须在目标 vendored 文件的导出里出现。
  for (const [file, imports] of closure) {
    for (const { spec, names } of imports) {
      if (!names.length) continue;
      const targetFile = spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : resolveBare(spec, file).file;
      if (!targetFile) continue;
      const target = outPathOf(targetFile);
      const exports = vendoredExports.get(target);
      if (!exports) continue;
      for (const name of names) {
        if (!exports.has(name)) fail(`缺少导出：${path.basename(targetFile)} 没有 ${name}（被 ${path.relative(root, file)} 引用）`);
      }
    }
  }
  // 许可证与清单：按安装包里的事实字段复制，缺 LICENSE 就记下来。自有 @voidsh/* 包不参与（无第三方许可证问题）。
  // 清单里的 dependencies 只保留产物里真有的包：上游 pi-ai 还声明 @earendil-works/pi-telemetry，
  // 留在产物清单里等于让后续校验器（或 pnpm install）把遥测链牵回来。
  const vendoredNames = new Set();
  for (const file of files) vendoredNames.add(readManifestName(pkgRootOf(file)));
  const packages = new Map();
  const ownPackages = new Set();
  for (const file of files) {
    const pkgDir = pkgRootOf(file);
    const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    if (manifest.name.startsWith("@voidsh/")) {
      ownPackages.add(manifest.name);
      continue;
    }
    if (!packages.has(manifest.name)) {
      const dst = path.join(outDir, "node_modules", manifest.name);
      ensureDir(dst);
      const trimmed = {};
      for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]) {
        if (!manifest[field]) continue;
        const kept = {};
        for (const [dep, range] of Object.entries(manifest[field])) {
          if (vendoredNames.has(dep)) kept[dep] = range;
          else (trimmed[field] ??= []).push(`${dep}@${range}`);
        }
        if (Object.keys(kept).length) manifest[field] = kept;
        else delete manifest[field];
      }
      if (Object.keys(trimmed).length) manifest.voidsh = { trimmedDependencies: trimmed };
      writeFileSync(path.join(dst, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      const licenseFiles = readdirSync(pkgDir).filter((f) => /^(LICENSE|COPYING|NOTICE)/i.test(f));
      const licenseTexts = [];
      for (const lf of licenseFiles) {
        writeFileSync(path.join(dst, lf), readFileSync(path.join(pkgDir, lf)));
        licenseTexts.push(lf);
      }
      packages.set(manifest.name, {
        version: manifest.version,
        licenseInPackage: manifest.license ?? null,
        licenseFiles: licenseTexts,
        integrity: wanted.get(manifest.name)?.integrity ?? null,
        lockLicense: wanted.get(manifest.name)?.license ?? null,
        sourceCommit: wanted.get(manifest.name)?.sourceCommit ?? null,
        inLock: wanted.has(manifest.name),
        trimmedDependencies: Object.values(trimmed).flat(),
      });
    }
  }
  // ---- 裁剪宿主装配：@voidsh 门面、界面与 mock 节点、外跑测试用的重定向钩子 ----
  const facades = writeVoidshFacades(files);
  const extraLocal = copyExtraLocal();
  const localFiles = [
    ...new Set([
      ...files.filter((f) => pkgRootOf(f) !== root && readManifestName(pkgRootOf(f)).startsWith("@voidsh/")).map((f) => path.relative(root, realpathOrSelf(f)).split(path.sep).join("/")),
      ...extraLocal,
    ]),
  ].sort();
  writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify({ name: "voidsh-core-host", version: "0.0.1", private: true, type: "module" }, null, 1)}\n`,
  );
  writeFileSync(path.join(outDir, "resolve-hooks.mjs"), HOOKS_SOURCE);

  // 产物入口与冒烟：入口只再导出用到的能力，不带 faux 与整包导出。
  const hostEntry = HOST_ENTRY; // NOTICE 也要引用，故在写文件之前就声明
  const coreDir = path.join(outDir, "core");
  ensureDir(coreDir);
  writeFileSync(
    path.join(coreDir, "thinking.js"),
    `// 由 scripts/build-core.mjs 生成：把摘取出的 thinking/成本符号集中到一个入口。\nexport { calculateCost, getSupportedThinkingLevels, clampThinkingLevel, EXTENDED_THINKING_LEVELS } from "@earendil-works/pi-ai/models";\n`,
  );
  writeFileSync(
    path.join(outDir, "index.js"),
    [
      "// 由 scripts/build-core.mjs 生成。产物自足：node_modules 里是闭包内的真实文件副本。",
      "// 不 re-export 未用到的 provider 桩实现与遥测；需要的能力在这里显式列出。",
      'export { Agent, runAgentLoop, resolveTools } from "@earendil-works/pi-agent-core";',
      'export { streamSimple, stream } from "@earendil-works/pi-ai/api/openai-completions";',
      'export { calculateCost, getSupportedThinkingLevels, clampThinkingLevel } from "./core/thinking.js";',
      "",
    ].join("\n"),
  );
  ensureDir(path.join(outDir, "smoke"));
  writeFileSync(path.join(outDir, "smoke", "inference.mjs"), SMOKE_SOURCE);
  writeFileSync(
    path.join(outDir, "NOTICE.md"),
    [
      "# vendored 核心产物（构建生成，勿提交）",
      "",
      `构建时间：${new Date().toISOString()}`,
      `Node：${process.version}；来源锁：${LOCK}（schemaVersion ${lock.schemaVersion}）`,
      "",
      "## 包来源（许可证按安装包的实际字段记录）",
      "",
      "| 包 | 版本 | 包内 license | 锁文件 license | LICENSE 文件 | integrity | 上游 commit |",
      "|---|---|---|---|---|---|---|",
      ...[...packages].map(([name, p]) => `| ${name} | ${p.version} | ${p.licenseInPackage ?? "无"} | ${p.lockLicense ?? "无"} | ${p.licenseFiles.join(", ") || "缺"} | ${p.integrity ? p.integrity.slice(0, 20) + "…" : "无"} | ${p.sourceCommit ?? "无"} |`),
      "",
      "## 符号级摘取",
      "",
      ...extracted.map((e) => `- ${e.pkg} ${e.rel}:${e.lines.join(",")}（sha256 ${e.hash}）保留 ${e.symbols.join(", ")}`),
      "",
      "## 入口瘦身（去掉 faux 等无用再导出）",
      "",
      ...shrunkEntries.map((e) => `- ${e.pkg} ${e.rel}：只再导出 ${e.symbols.length} 个符号 —— ${e.symbols.join(", ")}`),
      "",
      "## 属性级摘除（可执行代码里的遥测接口透传）",
      "",
      ...stripped.map((e) => `- ${e.pkg} ${e.rel}（上游原 :${e.upstreamLine}）：从 ${e.fn}() 返回的对象里摘掉 ${e.property} 属性；形状对不上即拒构建`),
      "",
      "## 未登记在锁文件白名单的闭包依赖",
      "",
      ...[...packages.values()].filter((p) => !p.inLock).map((p) => `- ${p.name}@${p.version}（包内 license：${p.licenseInPackage ?? "无"}）：闭包引用它，但 ${LOCK} 的 upstreams 里没有这一条`),
      ...([]),
      "",
      "摘取的目的是切断 Pi 遥测：上游 `dist/models.js:6` 引用 `./telemetry.js`，`dist/telemetry.js:1` 引用 `@earendil-works/pi-telemetry`。",
      "",
      "## 裁剪宿主（产物内可直接启动）",
      "",
      `- 宿主入口：${hostEntry}（启动：node --experimental-strip-types <产物>/${hostEntry}）`,
      `- 自有包（源码按原相对路径复制，裸名靠 node_modules 门面解析）：${[...ownPackages].sort().join(", ")}`,
      ...facades.map((f) => `  - 门面 ${f.name} → ${f.target}`),
      `- 界面、本机 mock 节点与随产物携带的原测试逐字副本：${extraLocal.join(", ")}`,
      `- 启动这份裁剪宿主（pnpm host 走的就是它，没有回退开发源码的路径）：node scripts/build-core.mjs --host`,
      `- 产物内自证：在产物目录里跑 NODE_OPTIONS="--import ./resolve-hooks.mjs" node --test --experimental-strip-types tests/engine-e2e.test.ts`,
      "  钩子只允许落在产物目录内的 file:// 加载；产物外的 tests/、scratch/ 一律判为「加载越出产物」，所以测试用产物内那份逐字副本。",
      "",
      "## 复制规模",
      "",
      `闭包文件 ${files.length} 个（其中摘取 ${extracted.length} 个、属性级摘除 ${stripped.length} 个、原样复制 ${copied.length} 个），涉及包 ${packages.size} 个。`,
      "",
    ].join("\n"),
  );
  const bytes = files.reduce((sum, f) => sum + statSync(f).size, 0);
  if (!existsSync(path.join(outDir, hostEntry))) fail(`产物里没有宿主入口：${hostEntry}`);
  const manifest = {
    builtAt: new Date().toISOString(),
    node: process.version,
    outDir: path.relative(root, outDir),
    files: files.length,
    bytes,
    extracted,
    stripped,
    packages: [...packages],
    ownPackages: [...ownPackages].sort(),
    local: localFiles,
    facades,
    hostEntry,
  };
  writeFileSync(path.join(outDir, "BUILD-MANIFEST.json"), JSON.stringify(manifest, null, 1));
  const jsFiles = [];
  let totalFiles = 0;
  const countWalk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) countWalk(full);
      else {
        totalFiles += 1;
        if (/\.m?js$/.test(entry.name)) jsFiles.push(full);
      }
    }
  };
  countWalk(outDir);
  console.log(JSON.stringify({ outDir: path.relative(root, outDir), files: jsFiles.length, vendored: files.length, bytes, packages: packages.size, extracted: extracted.length }));
}

// 由构建器写进产物：把裸名与自有源码路径重定向到产物内，越界即失败（给产物外的测试用）。
const HOOKS_SOURCE = `// 由 scripts/build-core.mjs 生成：裸名只解析到产物内 node_modules，任何越出产物的 file:// 加载一律失败。
// 用法：在产物目录里 NODE_OPTIONS="--import ./resolve-hooks.mjs" node --test --experimental-strip-types tests/engine-e2e.test.ts
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const outDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(outDir, "BUILD-MANIFEST.json"), "utf8"));
const vendored = new Set(manifest.packages.map((row) => row[0]));
for (const facade of manifest.facades) vendored.add(facade.name);
// 诊断通道：相对路径按产物目录解析；写不动就自己停掉——它绝不能拖垮被诊断的进程。
const traceFile = process.env.VSH_LOAD_TRACE ? path.resolve(outDir, process.env.VSH_LOAD_TRACE) : null;
let traceBroken = false;

function toFile(target) {
  return { url: pathToFileURL(target).href, shortCircuit: true };
}

// 边界校验只此一份，两条解析分支的返回都值得过一遍：
// resolveBare 自己拼出来的 file URL 也不例外，否则「产物内」就只是别人的约束而不是自己的。
function assertInside(target) {
  const url = target?.url;
  if (!url || !url.startsWith("file:")) return;
  const abs = fileURLToPath(url);
  if (abs !== outDir && !abs.startsWith(outDir + path.sep)) {
    throw new Error(\`[resolve-hooks] 加载越出产物：\${abs}\`);
  }
}

function bareName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// exports 可能是字符串、{".": "..."} 或带条件的嵌套对象（cordis 是 {".": {types, default}}）。
function pickExportTarget(exp) {
  if (typeof exp === "string") return exp;
  if (!exp || typeof exp !== "object" || Array.isArray(exp)) return null;
  for (const key of [".", "default", "import", "require"]) {
    if (exp[key] !== undefined) {
      const inner = pickExportTarget(exp[key]);
      if (inner) return inner;
    }
  }
  return null;
}

// 裸名只解析到产物内 node_modules；命中不了就报错，绝不回落到仓库的开发依赖。
function resolveBare(specifier) {
  const name = bareName(specifier);
  const pkgDir = path.join(outDir, "node_modules", name);
  const pkgJson = path.join(pkgDir, "package.json");
  if (!existsSync(pkgJson)) return null;
  const subpath = specifier.length > name.length ? specifier.slice(name.length + 1) : "";
  const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
  if (!subpath) {
    const target = pickExportTarget(pkg.exports) ?? pkg.main ?? "index.js";
    return toFile(path.resolve(pkgDir, target.startsWith("./") ? target.slice(2) : target));
  }
  // 子路径先按包自己的 exports 映射（pi-schema 的 "./formats" → dist/formats/index.js），再退到文件后缀试探。
  const exp = pkg.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const direct = pickExportTarget(exp["./" + subpath]);
    if (direct) {
      const abs = path.resolve(pkgDir, direct.startsWith("./") ? direct.slice(2) : direct);
      if (existsSync(abs)) return toFile(abs);
    }
    // 通配映射：pi-ai 的 "./api/*" → "./dist/api/*"，不处理就会在产物里找不到。
    const patterns = Object.keys(exp).filter((k) => k.includes("*")).sort((a, b) => b.length - a.length);
    for (const pattern of patterns) {
      const [prefix, suffix] = pattern.split("*");
      if (subpath.startsWith(prefix.slice(2)) && (!suffix || subpath.endsWith(suffix.slice(1)))) {
        const captured = subpath.slice(prefix.length - 2, subpath.length - (suffix ? suffix.length - 1 : 0));
        const picked = pickExportTarget(exp[pattern]);
        if (!picked) continue;
        const abs = path.resolve(pkgDir, picked.replace("*", captured));
        if (existsSync(abs)) return toFile(abs);
      }
    }
  }
  const candidate = path.resolve(pkgDir, subpath);
  for (const suffix of ["", ".js", ".mjs", ".cjs", ".json", ".ts", "/index.js", "/index.mjs", "/index.ts"]) {
    if (existsSync(candidate + suffix)) return toFile(candidate + suffix);
  }
  return null;
}

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    const bare = !specifier.startsWith(".") && !path.isAbsolute(specifier) && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);
    let target;
    if (bare && module.isBuiltin(specifier)) {
      target = nextResolve('node:' + specifier, context);
    } else if (bare) {
      if (!vendored.has(bareName(specifier))) {
        throw new Error(\`[resolve-hooks] 不在裁剪产物清单里的裸名依赖：\${specifier}\`);
      }
      target = resolveBare(specifier);
      if (!target) throw new Error(\`[resolve-hooks] 产物里找不到 \${specifier}\`);
    } else {
      target = nextResolve(specifier, context);
    }
    // 一条规则，不留例外：非内置的 file:// 加载必须落在产物目录内。
    // 产物外的 tests/、scratch/ 不放行——要在产物里跑测试，就用产物内那份逐字副本。
    assertInside(target);
    if (traceFile && !traceBroken) {
      try {
        appendFileSync(traceFile, target.url + "\\n");
      } catch {
        traceBroken = true;
      }
    }
    return target;
  },
});
`;

// 冒烟：产物内的 vendored pi-ai 真跑一次流式推理，假节点在本地内存里。
const SMOKE_SOURCE = `// 冒烟：产物内的 vendored pi-ai 真跑一次流式推理，假节点在本地内存里。
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { calculateCost, clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";

const model = {
  id: "vendored-mock",
  name: "vendored-mock",
  provider: "openai",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 1.2 },
  contextWindow: 8192,
  maxTokens: 512,
  headers: {},
};

function sse(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(\`data: \${JSON.stringify(chunk)}\\n\\n\`));
      controller.enqueue(encoder.encode("data: [DONE]\\n\\n"));
      controller.close();
    },
  });
}

const fakeFetch = async () =>
  new Response(
    sse([
      { id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "mocked" } }] },
      { id: "2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: " answer" }, finish_reason: "stop" }] },
      { id: "3", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 2000, prompt_cache_hit_tokens: 500 } },
    ]),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

export async function runSmokeInference() {
  const stream = streamSimple(model, { messages: [{ role: "user", content: "hi" }] }, { apiKey: process.env.VSH_SMOKE_KEY ?? "unused", fetch: fakeFetch, maxRetries: 0 });
  let text = "";
  for await (const event of stream) {
    if (event.type === "text_delta") text += event.delta;
  }
  const message = await stream.result();
  const usage = message?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const cost = calculateCost({ ...model, cost: model.cost }, usage);
  return {
    text,
    stopReason: message?.stopReason ?? null,
    usage,
    cost,
    modelUsed: model.api,
    thinkingLevels: getSupportedThinkingLevels(model),
    clamped: clampThinkingLevel(model, "max"),
  };
}
`;

// pnpm host 只启动本次构建或已核对内容的裁剪产物。起不来就非零退出，
// 绝不留「产物不可用就改用 apps/host 开发源码」这种兜底路径。
// 必须在 main() 之后调用：那时产物目录、清单与 resolve-hooks.mjs 都已就位。
// 进程内起宿主而不再 spawn 一层：进程壳会让 kill 只杀掉外壳，把宿主留在端口上（Windows 尤其如此）。
async function launchHost() {
  await import(pathToFileURL(path.join(outDir, "resolve-hooks.mjs")).href); // 先注册「只准产物内加载」的策略
  process.chdir(outDir); // 宿主的相对路径与工作区写根都落在产物内
  await import(pathToFileURL(path.join(outDir, HOST_ENTRY)).href);
}

// 仅普通 host 启动共享最近一次成功构建；显式输出、探针和测试始终独立构建。
function fingerprint(base, paths) {
  const hash = createHash("sha256");
  function visit(rel) {
    const file = path.join(base, rel);
    if (statSync(file).isDirectory()) {
      for (const entry of readdirSync(file, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) fail(`缓存目录不接受链接：${entry.name}`);
        visit(path.join(rel, entry.name));
      }
    } else {
      hash.update(JSON.stringify([rel, sha256(readFileSync(file))]));
    }
  }
  paths.forEach(visit);
  return hash.digest("hex");
}

function buildForHost() {
  const cache = path.join(root, ".tmp", "host-cache.json");
  const inputs = [LOCK, "pnpm-lock.yaml", "package.json", "scripts/build-core.mjs", ...EXTRA_LOCAL];
  for (const group of ["apps", "packages"]) {
    for (const name of readdirSync(path.join(root, group)).sort()) {
      for (const item of ["package.json", "src"]) {
        const rel = path.join(group, name, item);
        if (existsSync(path.join(root, rel))) inputs.push(rel);
      }
    }
  }
  const key = fingerprint(root, inputs);
  try {
    const saved = JSON.parse(readFileSync(cache, "utf8"));
    if (process.env.VSH_FORCE_REBUILD !== '1' && saved.key === key && typeof saved.dir === "string" && /^voidsh-core-[a-zA-Z0-9]{6}$/.test(saved.dir)) {
      const dir = path.join(root, ".tmp", saved.dir);
      if (fsRealpathSync(dir) === dir && fingerprint(dir, ["."]) === saved.output) {
        outDir = dir;
        console.log(`[build-core] 复用 ${saved.dir}`);
        return;
      }
    }
  } catch { /* 首次启动、目录已清理或索引损坏：重新构建。 */ }
  outDir = mkdtempSync(path.join(root, ".tmp", "voidsh-core-"));
  main();
  const output = fingerprint(outDir, ["."]);
  writeFileSync(cache, JSON.stringify({ key, dir: path.basename(outDir), output }));
}

try {
  if (hostMode && args.length === 1) buildForHost();
  else {
    outDir = fromMkdtemp ? mkdtempSync(path.join(root, ".tmp", "voidsh-core-")) : path.resolve(root, args[outIndex + 1]);
    main();
  }
  if (hostMode) await launchHost();
} catch (error) {
  // 失败留下的半成品会让下次构建被 refusing to overwrite 挡住在门外，这里把本次自己拥有的目录清掉。
  if (ownsOutDir && !existsSync(path.join(outDir, "BUILD-MANIFEST.json"))) {
    rmSync(outDir, { recursive: true, force: true });
    console.error(`[build-core] 已清掉本次留下的残缺产物目录：${path.relative(root, outDir)}`);
  }
  console.error(`[build-core] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
