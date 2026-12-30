// 凭据扫描（MAINTENANCE.md §3 必跑项；规划 §2 要求密钥只以本地引用出现，不写入仓库/导出包）。
// 只扫本仓库自有的源码与配置，不扫 node_modules（上游内容另由 dep-graph 覆盖）。
// 口径：宁可多报，让人看一眼再放行；每条豁免都必须写清理由。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", ".git", ".upstream-audit", ".tmp", "dist", "scratch"]);
const SCAN_EXT = /\.(ts|mjs|js|json|md|html|css|yaml|yml|ps1|cmd|env)$/;

const PATTERNS = [
  { name: "OpenAI 风格密钥", match: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "AWS 风格密钥 id", match: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Bearer 字面量", match: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/ },
  { name: "密钥赋值字面量", match: /\b(?:api[_-]?key|apikey|client[_-]?secret|access[_-]?token|auth[_-]?token|password)\b\s*[:=]\s*["'][^"']{8,}["']/i },
  { name: "私钥块", match: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "连接串内嵌口令", match: /[:][/][^/\s@]{4,}:[^/\s@]{6,}@/ },
];

/** 豁免：环境变量引用与文档里的占位符不算泄漏。 */
const EXEMPT = [
  { match: /process\.env\.[A-Z0-9_]+/, why: "环境变量引用，非密钥值" },
  { match: /\bVSH_[A-Z0-9_]*TOKEN\b\s*[:=]\s*["']?(change|placeholder|your|example)/i, why: "显式占位符" },
  { match: /Bearer <[^>]+>/, why: "文档里的尖括号占位" },
];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (SCAN_EXT.test(entry)) yield full;
  }
}

const findings = [];
let scanned = 0;
for (const file of walk(root)) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  if (rel.startsWith("scripts/credential-scan")) continue; // 本文件自带这些正则
  const text = readFileSync(file, "utf8");
  scanned += 1;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const pattern of PATTERNS) {
      if (!pattern.match.test(line)) continue;
      if (EXEMPT.some((rule) => rule.match.test(line))) continue;
      findings.push({ file: rel, line: index + 1, kind: pattern.name, text: line.trim().slice(0, 120) });
    }
  });
}

if (findings.length) {
  console.log("✗ 凭据扫描发现问题：");
  for (const f of findings) console.log(`  ${f.file}:${f.line}  ${f.kind}  →  ${f.text}`);
  console.log("\n处置：把值移出仓库，改为环境变量引用或系统凭据库引用（规划 §2）。");
  process.exit(1);
}
console.log(`✓ 凭据扫描通过（已扫 ${scanned} 个文件）`);
