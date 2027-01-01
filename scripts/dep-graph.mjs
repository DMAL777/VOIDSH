// 可达依赖图（DEVELOPMENT.md §5 M0 交付物）。
// 目的不是画个好看的图，而是回答两个具体问题：
//   1. 本仓库的代码实际引用了哪些外部包与子入口；
//   2. 顺着这些入口，上游包内部把哪些文件拉了进来 —— 特别是 pi-ai 的
//      radius 网关默认值（providers/radius-config.js）与 OAuth 路径是否可达。
// 判定口径：以「可达」为准，不以「我们没写」为准；命中禁项就非零退出，不静默通过。
//
// 用法：node scripts/dep-graph.mjs [--json out.json]
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 源码里出现即算引用的说明符形态：static import / export / 动态 import / require。 */
const SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|export\s+\*\s+from\s+)["']([^"']+)["']/g;

const INTERNAL_PACKAGES = new Set(
  ["packages", "apps"]
    .flatMap((dir) => readdirSync(path.join(root, dir)).map((name) => `${dir}/${name}`))
    .filter((p) => existsSync(path.join(root, p, "package.json"))),
);

function listSources(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) listSources(full, out);
    else if (/\.(ts|mjs|js)$/.test(entry)) out.push(full);
  }
  return out;
}

const workspaceSources = ["packages", "apps", "tools"]
  .flatMap((dir) => listSources(path.join(root, dir)))
  .filter((f) => !f.includes(`${path.sep}node_modules${path.sep}`));

/** 内部源码边：workspace 文件之间的引用。 */
const internalEdges = new Map();
/** 外部引用：说明符 → 引用它的工作区文件集合。 */
const externalRefs = new Map();

for (const file of workspaceSources) {
  const text = readFileSync(file, "utf8");
  const edges = [];
  for (const match of text.matchAll(SPECIFIER)) {
    const spec = match[1];
    if (spec.startsWith("node:")) continue;
    if (spec.startsWith(".")) {
      edges.push(spec);
      continue;
    }
    if (spec.startsWith("@voidsh/")) {
      edges.push(spec);
      continue;
    }
    if (!externalRefs.has(spec)) externalRefs.set(spec, new Set());
    externalRefs.get(spec).add(path.relative(root, file));
  }
  internalEdges.set(path.relative(root, file), edges);
}

// ---- 上游内部图：从被引用的子入口出发，在 node_modules 里顺着相对 import 遍历 ----

const packageCache = new Map();
// 解析必须走 ESM 的 exports 映射，并且要以「引用它的包」为起点：
// pnpm 不把依赖提升到根 node_modules，用根目录做 parent 会解析不到，
// 而解析不到的后果是把这个包当成「没有可达文件」——那是假通过。
function pkgRootOf(relFile) {
  let dir = path.dirname(path.resolve(root, relFile));
  while (dir.length > root.length && !existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return dir;
}

/** 从引用文件所在包向上找 node_modules/<name>，兼容 pnpm 的非提升布局。 */
function locatePackage(name, fromDir) {
  let dir = fromDir;
  while (dir.length >= root.length) {
    const candidate = path.join(dir, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * 按 package.json 的 exports 解析入口文件。
 * 不用 import.meta.resolve：本机 Node 24 在该调用里忽略了 parentURL 参数
 * （报错回显 "imported from H:\Voidsh\[eval1]"），解析起点会落到仓库根，
 * 而 pnpm 的依赖不在根 node_modules，结果就是假「找不到」。
 */
function resolvePackageEntry(spec, fromRelFile) {
  const parts = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  const rawSubpath = spec.slice(parts.length);
  const subpath = rawSubpath ? `.${rawSubpath}` : ".";
  const pkgDir = locatePackage(parts, pkgRootOf(fromRelFile));
  if (!pkgDir) return null;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  } catch {
    return null;
  }
  const pickImport = (value) => {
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
    }
    return null;
  };
  let target = null;
  const exports = manifest.exports;
  if (typeof exports === "string") target = subpath === "." ? exports : null;
  else if (exports && typeof exports === "object") {
    if (exports[subpath]) target = pickImport(exports[subpath]);
    else {
      // 通配模式：取匹配最长的一条
      const patterns = Object.keys(exports).filter((k) => k.includes("*"));
      patterns.sort((a, b) => b.length - a.length);
      for (const pattern of patterns) {
        const [prefix, suffix] = pattern.split("*");
        if (subpath.startsWith(prefix) && (!suffix || subpath.endsWith(suffix))) {
          const captured = subpath.slice(prefix.length, subpath.length - (suffix ? suffix.length : 0));
          const picked = pickImport(exports[pattern]);
          if (picked) {
            target = picked.replace("*", captured);
            break;
          }
        }
      }
    }
  }
  if (!target) target = subpath === "." ? (manifest.main ?? manifest.module) : null;
  if (!target) return null;
  const file = path.resolve(pkgDir, target.replace(/^\.\//, ""));
  return existsSync(file) ? file : null;
}

const URL_LITERAL = /https?:\/\/[A-Za-z0-9.\-_~:/?#\[\]@!$&'()*+,;=%]+/g;

/** 顺着相对 import 在上游包内遍历，返回可达文件与该集合里出现的外部 URL 字面量。 */
function walkUpstream(entryFile) {
  const seen = new Set();
  const codeUrls = new Set();
  const docUrls = new Set();
  /** 闭包内出现的外部说明符（非相对、非 node: 内置）——用来看上游可达代码到底拉了哪些包。 */
  const closureSpecs = new Set();
  /** 闭包内出现 fetch( 的文件：出网能力即使没被调用，也要逐条处置，不能静默放行。 */
  const fetchSites = new Set();
  const queue = [entryFile];
  while (queue.length) {
    const file = path.resolve(queue.shift());
    if (seen.has(file)) continue;
    seen.add(file);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const match of text.matchAll(SPECIFIER)) {
      const spec = match[1];
      if (!spec.startsWith(".")) {
        // 只接受形状合法的说明符：SPECIFIER 正则会从压缩代码里捞到「);」这类噪声。
        if (!spec.startsWith("node:") && /^[A-Za-z@~][A-Za-z0-9@/._~-]*$/.test(spec)) closureSpecs.add(spec);
        continue;
      }
      const target = path.resolve(path.dirname(file), spec);
      const candidates = [target, `${target}.js`, `${target}.mjs`, path.join(target, "index.js")];
      const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile());
      if (hit) queue.push(hit);
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      const isDoc = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
      for (const match of line.matchAll(URL_LITERAL)) {
        const url = match[0].replace(/[.,;)]+$/, "");
        (isDoc ? docUrls : codeUrls).add(`${url}  ← ${path.basename(file)}`);
      }
      if (!isDoc && /(?<![\w.$])fetch\s*\(/.test(line)) fetchSites.add(path.basename(file));
    }
  }
  return { files: seen, codeUrls, docUrls, closureSpecs, fetchSites };
}

const upstreamReachable = new Map();
for (const spec of externalRefs.keys()) {
  if (spec.startsWith("@voidsh/")) continue;
  const referencingFile = [...externalRefs.get(spec)][0];
  const entry = resolvePackageEntry(spec, referencingFile);
  if (!entry) {
    upstreamReachable.set(spec, null);
    continue;
  }
  packageCache.set(spec, entry);
  upstreamReachable.set(spec, walkUpstream(entry));
}

// ---- 禁项断言 ----
// 依据：docs/PROGRESS.md §1 与规划 §2「模型出口只能经由 model-gateway，不得自动发现服务」。
const FORBIDDEN = [
  { match: /providers[/\\]radius-config\.js$/, why: "pi-ai 内置 radius.pi.dev 网关默认值" },
  { match: /providers[/\\]preferred\.js$/, why: "provider 自动发现路径" },
  { match: /auth[/\\]oauth[/\\]/, why: "OAuth 会向外部端点发请求" },
  { match: /anthropic|google-genai|aws|bedrock|proxy-agent/i, why: "本原型不用的供应商与代理实现" },
];

/**
 * 已处置的外部 URL：必须写清依据，否则这条 allowlist 就是自我放行。
 * - pi.dev：来自 utils/identity.js 的 PI_ATTRIBUTION 常量，上游用它决定是否给
 *   自家服务附加归因头；本原型的 Agent 构造传 `identity: { attribution: null }`
 *   （packages/engine-pi/src/index.ts:153），且模型请求只由网关按固定端点白名单发出。
 */
const ALLOWED_URLS = [
  { spec: 'saxes', pattern: /^http:\/\/www\.w3\.org\/(XML\/1998\/namespace|2000\/xmlns\/)  ← saxes\.js$/, why: 'XML 和 xmlns 固定命名空间，仅比较字符串' },
  { spec: '@e965/xlsx', pattern: /^http:\/\/(?:schemas\.(?:openxmlformats|microsoft)\.(?:org|com)|purl\.(?:org|oclc\.org)|www\.w3\.org|docs\.oasis-open\.org|openoffice\.org|sheetjs\.openxmlformats\.org)\/[^ ]+  ← xlsx\.mjs$/, why: '0.20.3 工作簿 XML 命名空间与关系类型常量；只解析本地字节，不解析外部链接' },
  { spec: '@e965/xlsx', pattern: /^(?:http:\/\/macVmlSchemaUri'|https:\/\/sheetjs\.com\/)  ← xlsx\.mjs$/, why: 'SheetJS 格式标记及产品链接，闭包无网络调用' },
  { spec: '@earendil-works/pi-ai/api/openai-responses', pattern: /^https:\/\/chatgpt\.com\/settings\/usage  ← openai-responses\.js$/, why: 'openai-responses.js:18,182 仅拼入错误提示，不发请求' },
  { spec: '@earendil-works/pi-ai/api/openai-responses', pattern: /^https:\/\/api\.openai\.com\/v1  ← openai-responses\.js$/, why: 'openai-responses.js:28 仅比较模型地址，:237-239 使用传入的 baseUrl 与受控 fetch' },
  { pattern: /^https:\/\/pi\.dev/, why: "上游归因常量，已用 identity.attribution=null 关闭；网关只向白名单端点发请求" },
];

/**
 * 闭包内不得出现这些外部说明符：pi-ai 的 package.json 声明了 10 个依赖，其中大部分是
 * 供应商 SDK 与代理实现。分类处置（依据都是实测代码行，不是推断）：
 *
 * 硬禁项（可达即失败，2026-12-29 实测：我们的两个入口闭包内均未出现）：
 *   openai 之外的 provider SDK、代理实现、OAuth、WebSocket、遥测之外的网络栈。
 * 已处置项（闭包内确实出现，但已核实其出网路径受控）：
 *   openai —— openai-completions.js:125 把 options.fetch 传进 createClient，
 *     :472-502 `new OpenAI({ baseURL: model.baseUrl, fetch })`：SDK 的出网走我们注入的
 *     受控 fetch（白名单 + 审计 + 拒 redirect），baseURL 来自 connection 白名单；
 *     :134 处 `maxRetries: 0` 关掉 SDK 自带重试；pi-ai 自己还有一层
 *     retryProviderRequest(:136-140)，取 options.maxRetries，由网关传 0 关闭。只关一层不够。
 *   @earendil-works/pi-telemetry —— package.json 依赖为空，dist 里没有 fetch/http/socket，
 *     默认实现是 noop.js 的 NOOP_TELEMETRY_METRICS；本原型不注册 exporter。
 *     运行时是否真的零上报，由出口监听断言兜底（docs/PROGRESS.md §5 未测项）。
 */
const DENY_SPECS = [
  { match: /^openai$/, why: "OpenAI 官方 SDK，自带出网与重试", disposition: "出网经网关注入的受控 fetch（openai-completions.js:125→:498-502，openai-responses.js:139→:237-239）；重试有两层，SDK 层在 :134 硬编码 maxRetries:0，pi-ai 层 retryProviderRequest(:136-140) 取 options.maxRetries，网关传 0（apps/model-gateway/src/index.ts:288）——实测不可达端口只有 1 条 egress 记录" },
  { match: /^@anthropic-ai\/sdk$/, why: "Anthropic SDK（本原型不用）" },
  { match: /^@google\/genai$/, why: "Google GenAI SDK" },
  { match: /^@aws-sdk\//, why: "AWS Bedrock 运行时与凭据链" },
  { match: /^@smithy\//, why: "AWS 底层 HTTP/签名栈" },
  { match: /-proxy-agent$/, why: "HTTP(S) 代理支持，会改写出口路径" },
  { match: /^google-auth-library$/, why: "OAuth 凭据换取" },
  { match: /^ws$/, why: "WebSocket 客户端" },
  { match: /pi-telemetry$/, why: "上游遥测", disposition: "零依赖、dist 无网络调用、默认 NOOP（noop.js:8）；本原型不注册 exporter" },
  { match: /^partial-json$/, why: "流式 JSON 补齐（无网络能力）", disposition: "纯字符串处理，无出网能力" },
];

/**
 * 可达集合里的 fetch 调用点必须逐条说明为什么不构成出口，否则就是自我放行。
 * 逐条依据（2026-12-29 实测）：
 * - proxy.js（pi-agent-core）：上游 `streamProxy` 的实现，第 72 行 `fetch(`${options.proxyUrl}/api/stream`)`
 *   的端点来自调用方传入的 proxyUrl。本原型的 streamFn 由 apps/model-gateway 注入，从不引用 streamProxy
 *   （grep 全仓：0 处），因此这条 fetch 不会被执行。
 * - openai-completions.js：pi-ai 的 OpenAI 兼容实现，出网走 options.fetch —— 网关传入的是
 *   受控 fetch（白名单 + 出口审计 + 拒 redirect），端点来自 connection 白名单，不是默认值。
 */
const FETCH_DISPOSITIONS = new Map([
  ["proxy.js", "上游 streamProxy 能力，本原型 0 处引用；引擎只用网关注入的 streamFn"],
  ["openai-completions.js", "出网经网关传入的受控 fetch，端点来自白名单 connection"],
  ["faux.js", "上游测试用的假流实现，不发请求（http://localhost:0 是占位）"],
]);

const hits = [];
const disposed = [];
const allUrls = new Map();
const closureSpecByEntry = new Map();
const fetchSitesByEntry = new Map();
for (const [spec, entry] of upstreamReachable) {
  if (!entry) continue;
  for (const file of entry.files) {
    for (const rule of FORBIDDEN) {
      if (rule.match.test(file)) hits.push({ spec, found: path.relative(root, file), why: rule.why });
    }
  }
  for (const closureSpec of entry.closureSpecs) {
    for (const rule of DENY_SPECS) {
      if (!rule.match.test(closureSpec)) continue;
      if (rule.disposition) {
        disposed.push({ spec, closureSpec, why: rule.why, disposition: rule.disposition });
        continue;
      }
      hits.push({ spec, found: `说明符 ${closureSpec}`, why: rule.why });
    }
  }
  for (const site of entry.fetchSites) {
    if (!FETCH_DISPOSITIONS.has(site)) hits.push({ spec, found: `fetch 调用点 ${site}`, why: "可达出网能力未逐条处置" });
  }
  closureSpecByEntry.set(spec, [...entry.closureSpecs].sort());
  fetchSitesByEntry.set(spec, [...entry.fetchSites].sort());
  allUrls.set(spec, { code: [...entry.codeUrls], docs: [...entry.docUrls] });
  for (const url of entry.codeUrls) {
    const bare = url.trim();
    // 本地回环与占位地址（http://localhost:0）不算外部端点。
    if (/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)([:/]|$)/.test(bare)) continue;
    if (ALLOWED_URLS.some((rule) => (!rule.spec || rule.spec === spec) && rule.pattern.test(bare))) continue;
    hits.push({ spec, found: bare, why: "可达代码里出现未处置的非本地端点" });
  }
}

// ---- 报告 ----
const report = {
  generatedAt: new Date().toISOString(),
  workspaceFiles: workspaceSources.length,
  externalSpecifiers: [...externalRefs.entries()]
    .map(([spec, files]) => ({ spec, referencedBy: [...files], resolvedTo: packageCache.get(spec) ? path.relative(root, packageCache.get(spec)) : "UNRESOLVED" }))
    .sort((a, b) => a.spec.localeCompare(b.spec)),
  upstreamReachableCounts: [...upstreamReachable.entries()].map(([spec, entry]) => ({ spec, files: entry ? entry.files.size : 0 })),
  closureSpecifiers: closureSpecByEntry,
  disposedSpecifiers: disposed,
  fetchCallSites: fetchSitesByEntry,
  fetchDispositions: [...FETCH_DISPOSITIONS.entries()].map(([file, why]) => ({ file, why })),
  upstreamUrls: allUrls,
  forbiddenHits: hits,
};

const jsonIndex = process.argv.indexOf("--json");
if (jsonIndex > -1 && process.argv[jsonIndex + 1]) {
  const outPath = path.resolve(root, process.argv[jsonIndex + 1]);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`可达依赖图已写入 ${path.relative(root, outPath)}`);
}

console.log("外部引用：");
for (const row of report.externalSpecifiers) {
  console.log(`  ${row.spec}  ← ${row.referencedBy.join(", ") || "(无)"}   [${row.resolvedTo}]`);
}
console.log("\n上游内部可达文件数：");
for (const row of report.upstreamReachableCounts) console.log(`  ${row.spec}: ${row.files}`);
console.log("\n闭包内出现的外部说明符（provider SDK / 代理 / 遥测 应在其中缺席）：");
for (const [spec, specs] of closureSpecByEntry) console.log(`  ${spec}\n     ${specs.length ? specs.join(", ") : "(无)"}`);
console.log("\n闭包内的 fetch 调用点（每条都需处置）：");
for (const [spec, sites] of fetchSitesByEntry) {
  console.log(`  ${spec}: ${sites.length ? sites.join(", ") : "(无)"}`);
}
if (disposed.length) {
  console.log("\n闭包内出现、但已核实出网路径受控的说明符：");
  for (const d of disposed) console.log(`  ${d.spec} → ${d.closureSpec}\n     处置：${d.disposition}`);
}
console.log("\n可达集合内的 URL 字面量（code = 代码常量，docs = 注释里的链接）：");
for (const [spec, urls] of allUrls) {
  console.log(`  ${spec}`);
  for (const url of urls.code) console.log(`     [code] ${url}`);
  for (const url of urls.docs) console.log(`     [docs] ${url}`);
  if (!urls.code.length && !urls.docs.length) console.log("     (无)");
}
if (ALLOWED_URLS.length) {
  console.log("\n已处置的外部 URL（allowlist，含依据）：");
  for (const rule of ALLOWED_URLS) console.log(`  ${rule.pattern}  ${rule.why}`);
}

// 明细开关：VSH_DEPGRAPH_VERBOSE=1 打印每个上游入口的内部可达文件。
// 用途是人工核对「禁项不在集合内」是真结论还是解析失败造成的空集合。
if (process.env.VSH_DEPGRAPH_VERBOSE) {
  for (const [spec, entry] of upstreamReachable) {
    if (!entry) continue;
    console.log(`\n  [${spec}]`);
    for (const f of [...entry.files].sort()) console.log(`     ${path.relative(root, f)}`);
  }
}

if (hits.length) {
  console.log("\n禁项命中（可达，需要处置）：");
  for (const h of hits) console.log(`  ${h.spec} → ${h.found}  （${h.why}）`);
  console.log(`\n✗ 可达依赖图未通过：${hits.length} 处命中`);
  process.exit(1);
}
console.log("\n✓ 可达依赖图通过：禁项与非本地端点均不在可达集合内");
