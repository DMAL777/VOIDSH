import { lstat, open, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { VshErrorCode } from "@voidsh/contracts";
import { isUtf8Bytes, splitLinesKeepEndings } from "./file-scan.ts";
import { fail, sameIdentity, type FileCall, type FileResult } from "./file-common.ts";
import { PAGE_SCAN_MULTIPLE, READ_DIGEST_QUOTA_MESSAGE, type FileLedger } from "./file-ledger.ts";

type ReadOutcome =
  | { kind: "fail"; message: string; code?: VshErrorCode }
  | { kind: "ok"; bytes: Buffer; total: number; stats: Stats }
  | { kind: "ok-stream"; digest: string; page: string; pageBytes: number; totalLines: number; stats: Stats };

export async function readFileText(abs: string, args: Record<string, unknown>, ctx: FileCall,
  ledger: FileLedger, epochAtRead: object | undefined): Promise<FileResult> {
  const cancelled = () => ctx.signal?.aborted === true;
  if (ledger.full(ctx.runId, abs)) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
  // P056 严格参数 / P073 升级：offset/limit 给了就必须是正安全整数（Number.isSafeInteger，
  // 排除 '2'/true 被强转与大数失真），没给保持缺省语义。每个字段只读一次（防 getter 重入）。
  let offset: number | undefined;
  let limit: number | undefined;
  const rawOffset = args.offset;
  if (rawOffset !== undefined) {
    if (typeof rawOffset !== "number" || !Number.isSafeInteger(rawOffset) || rawOffset < 1) {
      return fail("VSH_E_TOOL_FAILED", "offset 必须是正安全整数行号（1 起始）");
    }
    offset = rawOffset;
  }
  const rawLimit = args.limit;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
      return fail("VSH_E_TOOL_FAILED", "limit 必须是正安全整数行数");
    }
    limit = rawLimit;
  }
  const paged = offset !== undefined || limit !== undefined;
  const handle = await open(abs, "r");
  // P082：读取段只产出原始字节或失败原因；open/stat/每轮 read 的异步之后都及时查取消，
  // 取消后不再补读。解码、分页与摘要记录全部移到 close 之后——关闭期间被取消
  // 不再返回正文、不刷新摘要。finally 只关一次、不含 return。
  let outcome: ReadOutcome;
  try {
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    const info = await handle.stat();
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    if (!info.isFile()) {
      outcome = { kind: "fail", message: "目标不是普通文件（目录或设备），拒绝读取" };
    } else if (info.size > ledger.maxReadBytes && !paged) {
      outcome = { kind: "fail", message: `文件 ${info.size} 字节，超过 ${ledger.maxReadBytes} 字节读取上限` };
    } else if (info.size > ledger.maxReadBytes) {
      // task-7 G01：大文件显式分页——单次有界流式读取：整文件逐块 SHA256（与全文摘要同口径），
      // 只累积请求行窗（每块 ≤maxReadBytes，页输出受累计预算约束），严格 UTF-8（TextDecoder
      // fatal+stream，跨块多字节安全），NUL 全段拒，换行逐字保留（\r\n / \r），逐块查取消，
      // close 后照旧身份复核；不扩大全文或写入上限。
      if (ledger.exhausted(ctx.runId, abs)) {
        outcome = { kind: "fail", message: ledger.budgetError().content };
      } else {
        outcome = await readStreamPage(handle, info, ledger.maxReadBytes, offset, limit, cancelled);
      }
    } else {
      outcome = await readBounded(handle, info, ledger.maxReadBytes, cancelled);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  // P082：关闭后再复核一次取消（含 close 期间的窗口），之后才允许失败文案或成功路径。
  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
  if (outcome.kind === "fail") return fail(outcome.code ?? "VSH_E_TOOL_FAILED", outcome.message);
  // P085：成功返回前复核——close 后 lstat 原路径，失败或身份不符一律版本冲突拒绝；
  // 新 await 的取消复核优先于失败映射；复核通过才允许记摘要与返回正文。
  let after: Stats | null = null;
  try {
    after = await lstat(abs);
  } catch {
    after = null;
  }
  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
  if (after === null || !sameIdentity(outcome.stats, after)) {
    return fail("VSH_E_FS_VERSION_CONFLICT", "文件在读取期间已被外部改动，请重新读取后再试");
  }
  if (outcome.kind === "ok-stream") {
    // task-7 G01：流式分页成功——先做参数范围校验（与有界路径同口径），再按 P116 护栏对账
    // 整文件摘要（不同→冲突拒绝、相同→跳过记录、无→按额度记录），最后累加本代次页预算。
    const startLine = offset ?? 1;
    if (startLine > outcome.totalLines) {
      return fail("VSH_E_TOOL_FAILED", `offset ${startLine} 超出文件范围（共 ${outcome.totalLines} 行）`);
    }
    if (ctx.runId) {
      const recorded = ledger.recorded(ctx.runId, abs);
      if (recorded !== undefined && recorded !== outcome.digest) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "分页期间文件已变化，请不带 offset 和 limit 重新读取全文后再操作");
      }
      // task-14：最后 await（身份复核 lstat）之后、提交摘要与预算之前同步复核取消——
      // lstat 返回期间 abort 也须报 VSH_E_ENGINE_CANCELLED，不提交。
      if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      const error = ledger.commitPage(ctx.runId, abs, epochAtRead, outcome.digest, outcome.pageBytes);
      if (error) return error;
    }
    const pageCount = limit ?? outcome.totalLines - startLine + 1;
    const endLine = Math.min(outcome.totalLines, startLine + pageCount - 1);
    const atEnd = endLine >= outcome.totalLines;
    const header = `第 ${startLine}-${endLine} 行 / 共 ${outcome.totalLines} 行，${atEnd ? "已到结尾" : `下一页 offset=${endLine + 1}`}\n`;
    return {
      ok: true,
      content: header + outcome.page,
      summary: `读取 ${path.basename(abs)}（${outcome.stats.size} 字节，第 ${startLine}-${endLine} 行 / 共 ${outcome.totalLines} 行）`,
    };
  }
  const bytes = outcome.bytes;
  const total = outcome.total;
  const text = bytes.toString("utf8");
  if (!paged) {
    if (!ledger.recordReadDigest(ctx.runId, abs, bytes, epochAtRead)) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P061+P117：成功才记录；超额拒绝且不返正文、不记录、不淘汰
    return { ok: true, content: text, summary: `读取 ${path.basename(abs)}（${total} 字节）` };
  }
  // P056 分页：仍走同一条有界读（≤maxReadBytes），只按行切片，绝不绕过字节硬上限；
  // 行内容按原文保留（含 \r\n / \n / \r 换行），拼接回去不丢字符。
  const lines = splitLinesKeepEndings(text);
  const startLine = offset ?? 1;
  if (startLine > lines.length) {
    return fail("VSH_E_TOOL_FAILED", `offset ${startLine} 超出文件范围（共 ${lines.length} 行）`);
  }
  // P116+退修：分页读冲突护栏——同 run 同 abs 已有摘要且整文件字节与之不同（分页期间被外部改动，
  // 本页可能未变）时拒绝：不返正文、不刷新摘要；摘要相同则跳过 recordReadDigest 避免二次散列，
  // 只有无摘要才记录。首读、跨 run、无分页全文与自写刷新均不受影响；复用本次已读字节哈希，不重读文件。
  let skipDigestRecord = false;
  if (ctx.runId) {
    const recorded = ledger.recorded(ctx.runId, abs);
    if (recorded !== undefined) {
      if (recorded !== createHash("sha256").update(bytes).digest("hex")) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "分页期间文件已变化，请不带 offset 和 limit 重新读取全文后再操作");
      }
      skipDigestRecord = true;
    }
  }
  const pageCount = limit ?? lines.length - startLine + 1;
  const endLine = Math.min(lines.length, startLine + pageCount - 1);
  const atEnd = endLine >= lines.length;
  if (!skipDigestRecord && !ledger.recordReadDigest(ctx.runId, abs, bytes, epochAtRead)) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P061+P116+P117：无摘要才记录，摘要相同跳过；超额拒绝且不返正文
  // 模型只看得到 content：行号范围与续读指引（下一页 offset=N 或已到结尾）放头一行，
  // 之后是原文原样（含换行），拼回去不丢字符；不附加任何模型不可见的自由字段。
  const header = `第 ${startLine}-${endLine} 行 / 共 ${lines.length} 行，${atEnd ? "已到结尾" : `下一页 offset=${endLine + 1}`}\n`;
  return {
    ok: true,
    content: header + lines.slice(startLine - 1, endLine).join(""),
    summary: `读取 ${path.basename(abs)}（${total} 字节，第 ${startLine}-${endLine} 行 / 共 ${lines.length} 行）`,
  };
}

async function readBounded(handle: FileHandle, info: Stats, maxReadBytes: number, cancelled: () => boolean): Promise<ReadOutcome> {
  // 有界读：最多取上限 +1 字节，多出来的那一字节用来抓「stat 之后文件被长大」。
  const buffer = Buffer.alloc(maxReadBytes + 1);
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
    // P082 复核：read 返回后立即查取消（finally 自会关闭句柄）——
    // EOF/填满当轮取消也直接返，不再进入后续编码扫描。
    if (cancelled()) return { kind: "fail", code: "VSH_E_ENGINE_CANCELLED", message: "调用已取消" };
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > maxReadBytes) {
    return { kind: "fail", message: `文件读取超过 ${maxReadBytes} 字节读取上限` };
  } else if (total !== info.size) {
    // P085：超限诊断优先之后，提前 EOF/读期间长度变动＝没读全——旧逻辑把截断
    // 文本当成功返回全文/分页；现按版本冲突拒绝，固定安全提示重读。
    return { kind: "fail", code: "VSH_E_FS_VERSION_CONFLICT", message: "文件在读取期间长度发生变动，请重新读取后再试" };
  } else {
    // P062：全段 NUL（二进制）与非法 UTF-8 都在读取处明确拒绝——search/edit 同一口径，
    // NUL 检查在分页切片之前，页外含 NUL 同样拒绝；绝不静默替换成 U+FFFD。
    const bytes = buffer.subarray(0, total);
    if (bytes.includes(0)) {
      return { kind: "fail", message: "目标含 NUL 字符（二进制），拒绝读取" };
    } else if (!isUtf8Bytes(bytes)) {
      return { kind: "fail", message: "目标不是合法 UTF-8 文本，拒绝读取：请核对文件编码并转换为 UTF-8 后重试" };
    } else {
      return { kind: "ok", bytes, total, stats: info };
    }
  }
}

async function readStreamPage(handle: FileHandle, info: Stats, maxReadBytes: number,
  offset: number | undefined, limit: number | undefined, cancelled: () => boolean): Promise<ReadOutcome> {
  // task-9：页外行流式丢弃（不累积、不受页内超限影响——第一行 70000 字节也能分页读取
  // 第二行）；页内行进入 pending 并受单页正文上限约束，超限拒绝。整文件仍逐块校验
  // 摘要/编码/NUL，扫描总量封顶；单次正文 ≤ maxReadBytes。
  // task-15：单页上限不再按剩余预算钳制——剩余预算不足在提交阶段拒绝，与单页超限区分。
  const maxPageBytes = maxReadBytes;
  const maxScan = PAGE_SCAN_MULTIPLE * maxReadBytes;
  const CHUNK = maxReadBytes;
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const startLine = offset ?? 1;
  const pageCount = limit ?? Number.MAX_SAFE_INTEGER;
  let phase: "before" | "in" | "after" = startLine <= 1 ? "in" : "before";
  let pending = ""; // 仅页内：当前未完成行与已完成的页内行字节
  let pageBytesRun = 0; // task-15：页窗累计字节（区分单行超长与整页超限）
  let carry = ""; // 页外/页内共用的末尾 \r 保持位（至多 1 字节）
  let incompleteTail = false; // 末段无换行残行（页外已流式丢弃、页内已入 pending）——EOF 一律补计 1 行
  let totalLines = 0;
  let pos = 0;
  let failed: string | null = null;
  while (pos < info.size && failed === null) {
    if (cancelled()) return { kind: "fail", code: "VSH_E_ENGINE_CANCELLED", message: "调用已取消" };
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, info.size - pos));
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
    if (cancelled()) return { kind: "fail", code: "VSH_E_ENGINE_CANCELLED", message: "调用已取消" };
    if (bytesRead === 0) break;
    pos += bytesRead;
    if (pos > maxScan) {
      failed = `目标超过分页扫描上限（${maxScan} 字节），拒绝继续分页`;
      break;
    }
    const seg = buf.subarray(0, bytesRead);
    if (seg.includes(0)) {
      failed = "目标含 NUL 字符（二进制），拒绝读取";
      break;
    }
    hash.update(seg);
    let text: string;
    try {
      text = decoder.decode(seg, { stream: pos < info.size });
    } catch {
      failed = "目标不是合法 UTF-8 文本，拒绝读取：请核对文件编码并转换为 UTF-8 后重试";
      break;
    }
    let work = carry + text;
    carry = "";
    let idx = 0;
    while (idx < work.length && failed === null) {
      // 当前行（1 起始）是否落在页窗口内——行起始时判定，跨块保持。
      const curLine = totalLines + 1;
      if (phase === "before" && curLine >= startLine) phase = "in";
      if (phase === "in" && curLine - startLine >= pageCount) phase = "after";
      const nl = work.indexOf("\n", idx);
      const cr = work.indexOf("\r", idx);
      if (nl === -1 && cr === -1) {
        // 无完整行：残段 EOF 时计一行（页外也计数）；页内累积受上限，页外流式丢弃。
        incompleteTail = true;
        if (phase === "in") {
          pending += work.slice(idx);
          if (Buffer.byteLength(pending) > maxPageBytes) {
            // 无换行残段即当前未完成单行——单行超长（整页拒绝不截断）。
            failed = `单行过长（${Buffer.byteLength(pending)} 字节，超过单页上限 ${maxPageBytes} 字节），整页拒绝不截断`;
          }
        }
        break;
      }
      let lineEnd: number;
      if (nl !== -1 && (cr === -1 || nl < cr)) lineEnd = nl + 1;
      else if (cr + 1 < work.length) lineEnd = work[cr + 1] === "\n" ? cr + 2 : cr + 1;
      else if (pos >= info.size) lineEnd = cr + 1; // 末尾孤立 \r 且已到 EOF
      else { carry = "\r"; break; } // 末尾 \r 未定 \r\n，等下一块
      const lineIn = phase === "in";
      totalLines += 1;
      incompleteTail = false;
      if (lineIn) {
        const seg2 = work.slice(idx, lineEnd);
        const lb = Buffer.byteLength(seg2);
        if (lb > maxPageBytes) {
          // task-15：单行超长与整页超限分别报（均整页拒绝不截断）。
          failed = `单行过长（${lb} 字节，超过单页上限 ${maxPageBytes} 字节），整页拒绝不截断`;
          break;
        }
        if (pageBytesRun + lb > maxPageBytes) {
          failed = `本页请求总输出超过单页上限（${maxPageBytes} 字节），整页拒绝不截断`;
          break;
        }
        pending += seg2;
        pageBytesRun += lb;
      }
      idx = lineEnd;
    }
  }
  if (failed === null && pos !== info.size) {
    // 提前 EOF＝stat 之后文件被改小/换短——没读全，按版本冲突拒绝。
    failed = "文件在读取期间长度发生变动，请重新读取后再试";
  }
  if (failed === null && pos >= info.size && incompleteTail) {
    // 末尾无换行残段计为最后一行——页外流式丢弃的残段同样计数（task-10：
    // first+LF+70000 个 a 无末尾换行，offset=1 limit=1 应报「共 2 行，下一页 offset=2」）。
    totalLines += 1;
  }
  const pageBytes = Buffer.byteLength(pending);
  if (failed !== null) return { kind: "fail", message: failed };
  return { kind: "ok-stream", digest: hash.digest("hex"), page: pending, pageBytes, totalLines, stats: info };
}
