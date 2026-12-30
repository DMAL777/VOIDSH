// 隐私扫描（规划 §2：正文与凭据不进日志与事件；WebUI 不加载任何外部资源）。
// 口径与凭据扫描一致：宁可多报，每条豁免必须写明理由。这里覆盖三类可静态判定的隐私风险：
//   R1 WebUI 引用外部资源（浏览器会向第三方泄露本地使用行为）
//   R2 日志语句插值正文（正文落日志）
//   R3 事件构造里携带正文字段（正文落事件流与导出）
// 覆盖不到的（例如运行时真的把正文写进文件、上游节点留正文）需要人工核查，见 docs/PROGRESS.md §5 的未测项。
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", ".git", ".upstream-audit", ".tmp", "dist", "scratch"]);
const SCAN_EXT = /\.(ts|mjs|js|html|css)$/;

/** 正文类标识符：出现在日志插值里就意味着正文可能离开受控边界。 */
const BODY_IDENT = /\b(?:text|content|body|prompt|delta|messages?|transcript)\b/;
/** 但计数与长度是安全的诊断信息。 */
const COUNTISH = /\b(?:length|size|count|bytes|seq|status|type|code|id|path|host|port|name|outcome)\b/;

/** R3 允许携带正文的事件：流式文本本身就是正文增量（规划 §2 已界定其只在本地事件流内）。 */
const DELTA_EVENTS = new Set(["text_delta", "thinking_delta"]);

/**
 * R3 只看 VshEvent 的事件类型（contracts VSH_EVENT_TYPES）。必须枚举而非泛匹配 `type:` ——
 * 内容块的 `type: "text"` / `type: "object"` 也写成 type，早先版本把它们当成事件类型，误报 7 条。
 */
const KNOWN_EVENT_TYPES = new Set([
  "run_started", "run_status", "message_start", "text_delta", "thinking_delta", "message_end",
  "tool_requested", "authorization_required", "authorization_decided", "tool_finished",
  "file_change", "notice", "run_finished",
]);

/**
 * R2 只约束运行时产品代码。scripts/ 下的检查工具要打印命中行才便于人工核查（credential-scan 就是这样），
 * 它们不进交付进程；若也受约束，反而会把诊断能力削掉。
 */
const R2_SCOPE = /^(?:apps|packages)\//;

/**
 * 豁免目录：夹具与测试要构造假的 SSE 载荷与假正文，本身不构成宿主的隐私面。
 * 理由：tools/mock-model-server.mjs 模拟的是上游协议（content 字段属于 OpenAI 载荷格式），
 * tests/ 里的正文是几条固定短句，不参与真实运行叙述。
 */
const R3_EXEMPT_DIRS = ["tools/", "tests/"];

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

function isLoopbackUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(url);
}

for (const file of walk(root)) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  if (rel.startsWith("scripts/privacy-scan")) continue; // 本文件自带这些正则与关键字
  const text = readFileSync(file, "utf8");
  scanned += 1;
  const lines = text.split("\n");

  lines.forEach((line, index) => {
    const at = (kind, why) => findings.push({ file: rel, line: index + 1, kind, why, text: line.trim().slice(0, 140) });

    // R1：WebUI 的外部资源引用
    if (rel.startsWith("apps/web/")) {
      for (const m of line.matchAll(/(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)/g)) {
        if (!isLoopbackUrl(m[1])) at("R1 外部资源", `浏览器会向 ${new URL(m[1]).host} 发起请求`);
      }
      for (const m of line.matchAll(/@import\s+url\(\s*["']?(https?:\/\/[^)'"]+)/g)) {
        if (!isLoopbackUrl(m[1])) at("R1 外部样式", `CSS 引入了 ${new URL(m[1]).host}`);
      }
      // 运行时代码里的绝对外链（字体、CDN、埋点）
      for (const m of line.matchAll(/["'`](https?:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}[^"'`]*)["'`]/g)) {
        if (!isLoopbackUrl(m[1])) at("R1 硬编码外链", m[1].slice(0, 60));
      }
    }

    // R2：日志插值正文。允许「只报计数/类别」的形式。
    if (R2_SCOPE.test(rel) && /(?:logger|console)\s*\.\s*(?:log|info|warn|error|debug)\s*\(/.test(line)) {
      for (const m of line.matchAll(/\$\{([^{}]*)\}/g)) {
        if (BODY_IDENT.test(m[1]) && !COUNTISH.test(m[1])) {
          at("R2 正文入日志", `插值里出现正文标识符：${m[1].trim().slice(0, 60)}`);
        }
      }
    }

    // R3：事件对象携带正文字段。事件叙述必须能被审计而不含正文本体。
    if (!R3_EXEMPT_DIRS.some((d) => rel.startsWith(d))) {
      const eventType = /type:\s*"([a-z_]+)"/.exec(line)?.[1];
      if (eventType && KNOWN_EVENT_TYPES.has(eventType)) {
        for (const key of ["content", "body", "text", "prompt"]) {
          const re = new RegExp(`\\b${key}\\s*:`, "");
          if (re.test(line) && !(DELTA_EVENTS.has(eventType) && key === "delta")) {
            at("R3 事件带正文", `事件 ${eventType} 里出现字段 ${key}`);
          }
        }
        if (/\bdelta\s*:/.test(line) && !DELTA_EVENTS.has(eventType)) {
          at("R3 事件带正文", `事件 ${eventType} 里出现 delta`);
        }
      }
    }
  });
}

if (findings.length) {
  console.log("✗ 隐私扫描发现问题：");
  for (const f of findings) console.log(`  ${f.file}:${f.line}  ${f.kind}  →  ${f.why}`);
  console.log("\n处置：正文只留在本地会话与事件流内；日志改记计数或类别；WebUI 不得引用外部资源。");
  process.exit(1);
}
console.log(`✓ 隐私扫描通过（已扫 ${scanned} 个文件；R1 外部资源 / R2 正文入日志 / R3 事件带正文）`);
