import { lstat, open } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fail, sameIdentity, type FileCall, type FileResult } from "./file-common.ts";
import { PAGE_SCAN_MULTIPLE, type FileLedger } from "./file-ledger.ts";

export async function locate(abs: string, info: Stats, relRoot: string, query: string, ctx: FileCall,
  ledger: FileLedger, epochAtRead: object | undefined): Promise<FileResult> {
  const cancelled = () => ctx.signal?.aborted === true;
  if (ledger.exhausted(ctx.runId, abs)) return ledger.budgetError();
  const q = query.toLowerCase();
  const maxScan = PAGE_SCAN_MULTIPLE * ledger.maxReadBytes;
  const CHUNK = ledger.maxReadBytes;
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const MAX_HITS = 200;
  const hits: { line: number; oversized: boolean }[] = [];
  let truncatedHits = false;
  let pending = "";
  let totalLines = 0;
  let pos = 0;
  let locateFail: string | null = null;
  const handle = await open(abs, "r").catch(() => null);
  if (handle === null) return fail("VSH_E_TOOL_FAILED", "路径不存在");
  try {
    while (pos < info.size && locateFail === null) {
      if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, info.size - pos));
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      if (bytesRead === 0) break;
      pos += bytesRead;
      if (pos > maxScan) {
        locateFail = `目标超过定位扫描上限（${maxScan} 字节），拒绝继续定位`;
        break;
      }
      const seg = buf.subarray(0, bytesRead);
      if (seg.includes(0)) {
        locateFail = "目标含 NUL 字符（二进制），拒绝定位";
        break;
      }
      hash.update(seg);
      let text: string;
      try {
        text = decoder.decode(seg, { stream: pos < info.size });
      } catch {
        locateFail = "目标不是合法 UTF-8 文本，拒绝定位：请核对文件编码并转换为 UTF-8 后重试";
        break;
      }
      pending += text;
      if (Buffer.byteLength(pending) > maxScan) {
        locateFail = `目标含超长行（单行超过定位扫描上限 ${maxScan} 字节），拒绝定位`;
        break;
      }
      for (;;) {
        const nl = pending.indexOf("\n");
        const cr = pending.indexOf("\r");
        if (nl === -1 && cr === -1) break;
        let lineEnd: number;
        if (nl !== -1 && (cr === -1 || nl < cr)) lineEnd = nl + 1;
        else if (cr + 1 < pending.length) lineEnd = pending[cr + 1] === "\n" ? cr + 2 : cr + 1;
        else if (pos >= info.size) lineEnd = cr + 1;
        else break; // 末尾 \r 未定 \r\n，等下一块
        const line = pending.slice(0, lineEnd);
        pending = pending.slice(lineEnd);
        totalLines += 1;
        if (line.toLowerCase().includes(q)) {
          if (hits.length < MAX_HITS) hits.push({ line: totalLines, oversized: Buffer.byteLength(line) > ledger.maxReadBytes });
          else truncatedHits = true;
        }
      }
    }
    if (locateFail === null && pos !== info.size) {
      locateFail = "文件在读取期间长度发生变动，请重新读取后再试";
    }
    if (locateFail === null && pending !== "" && pos >= info.size) {
      // 末尾无换行残行同样计数与匹配。
      totalLines += 1;
      if (pending.toLowerCase().includes(q)) {
        if (hits.length < MAX_HITS) hits.push({ line: totalLines, oversized: Buffer.byteLength(pending) > ledger.maxReadBytes });
        else truncatedHits = true;
      }
    }
  } finally {
    await handle.close();
  }
  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
  if (locateFail !== null) return fail("VSH_E_TOOL_FAILED", locateFail);
  // 换版保护：扫描后身份复核；整文件摘要绑定（同 run 同路径——后续分页读取可据此发现外部换版）。
  let after: Stats | null = null;
  try {
    after = await lstat(abs);
  } catch {
    after = null;
  }
  if (after === null || !sameIdentity(info, after)) {
    return fail("VSH_E_FS_VERSION_CONFLICT", "文件在读取期间已被外部改动，请重新读取后再试");
  }
  const name = relRoot === "" ? path.basename(abs) : relRoot;
  const out: string[] = [];
  if (hits.length === 0) {
    out.push(`定位 ${name}：共 ${totalLines} 行，无匹配（已扫描整个文件）`);
  } else {
    out.push(`定位 ${name}：共 ${totalLines} 行，匹配 ${hits.length} 处${truncatedHits ? `（仅列前 ${MAX_HITS} 处）` : ""}`);
    out.push(`匹配行号：${hits.slice(0, MAX_HITS).map((h) => h.line).join(",")}`);
    out.push(`分页读取：${hits.slice(0, 5).map((h) => `${ctx.shortNames ? "read" : "file.read"} offset=${h.line} limit=1`).join("；")}${hits.length > 5 ? "；其余按行号 offset 读取" : ""}`);
    const oversized = hits.filter((h) => h.oversized).map((h) => h.line);
    if (oversized.length > 0) {
      out.push(`第 ${oversized.slice(0, 20).join(",")}${oversized.length > 20 ? ",…" : ""} 行超过回读上限，无法整行分页读取`);
    }
  }
  const content = out.join("\n");
  // task-13：结果组装后、最后 await（身份复核）之后同步复核——取消、运行代次、当前已用+本次
  // UTF8 长度≤预算、已有摘要与额度，再无 await 一起提交摘要和预算；拒绝无副作用（先预算后摘要），
  // 跨代不提交，首读也计费；与分页共用同一预算与代次口径。
  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
  const digestHex = hash.digest("hex");
  if (ctx.runId) {
    const recorded = ledger.recorded(ctx.runId, abs);
    if (recorded !== undefined && recorded !== digestHex) {
      return fail("VSH_E_FS_VERSION_CONFLICT", "定位期间文件已变化，请重新定位或先读取全文核对");
    }
    const error = ledger.commitPage(ctx.runId, abs, epochAtRead, digestHex, Buffer.byteLength(content));
    if (error) return error;
  }
  return { ok: true, content, summary: `定位 ${path.basename(abs)}（匹配 ${hits.length} 处）` };
}
