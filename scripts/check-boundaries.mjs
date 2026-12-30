// 架构边界检查（MAINTENANCE.md §3「每次变更必跑」项之一）。
// 规则来源：DEVELOPMENT.md §2 包职责表 + §3 安全模型；判定核心在 scripts/boundary-rules.mjs
// （规则表、依赖矩阵、豁免理由、AST 收集与单文件判定），本文件只负责扫描工作区并汇总输出。
// 判定口径：命中即非零退出；违规带规则编号（R-EXT/R-DIR/R-REL/R-NODE/R-EGRESS/R-URL/R-LISTEN/R-NEVER），
// 每条规则的正反例在 tests/check-boundaries.test.ts，失败须命中预期规则编号。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AREA_CONFIG, EGRESS_EXEMPT, analyzeSource } from "./boundary-rules.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listSources(dir, out = []) {
  const full = path.join(root, dir);
  if (!existsSync(full)) return out;
  for (const entry of readdirSync(full)) {
    const p = path.join(full, entry);
    if (statSync(p).isDirectory()) {
      if (entry === "node_modules") continue;
      listSources(dir + "/" + entry, out);
    } else if (/\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/.test(entry)) {
      out.push(p);
    }
  }
  return out;
}

const violations = [];
for (const area of Object.keys(AREA_CONFIG)) {
  for (const file of listSources(area)) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    violations.push(...analyzeSource({ area, relFile: rel, text, root: root.replace(/\\/g, "/") }));
  }
}

if (violations.length) {
  console.log("✗ 架构边界检查未通过：");
  for (const v of violations) console.log(`  [${v.rule}] ${v.file}: ${v.found} —— ${v.why}`);
  process.exit(1);
}
console.log(`✓ 架构边界检查通过（覆盖 ${Object.keys(AREA_CONFIG).join(", ")}；出网豁免：${Object.entries(EGRESS_EXEMPT).map(([d, r]) => `${d}（${r}）`).join("、")}）`);