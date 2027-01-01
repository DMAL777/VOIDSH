import { lstat } from "node:fs/promises";
import path from "node:path";
import type { FilePolicy } from "@voidsh/policy";
import { DirectorySourceError, ScanCancelled, scanList, scanSearch, type SkipCounts } from "./file-scan.ts";
import { fail, type FileCall, type FileResult } from "./file-common.ts";
import type { FileLedger } from "./file-ledger.ts";
import { locate } from "./file-locate.ts";

export class FileDiscovery {
  private readonly policy: FilePolicy;
  private readonly ledger: FileLedger;
  private readonly backupDir: string;
  private readonly guarded: (raw: string, approvedTarget?: string) => Promise<string>;

  constructor(policy: FilePolicy, ledger: FileLedger, backupDir: string, guarded: (raw: string, approvedTarget?: string) => Promise<string>) {
    this.policy = policy;
    this.ledger = ledger;
    this.backupDir = backupDir;
    this.guarded = guarded;
  }

  async list(abs: string, ctx: FileCall): Promise<FileResult> {
    const cancelled = () => ctx.signal?.aborted === true;
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    let info;
    try {
      info = await lstat(abs);
    } catch {
      return fail("VSH_E_TOOL_FAILED", "路径不存在");
    }
    if (!info.isDirectory()) return fail("VSH_E_TOOL_FAILED", "file.list 只作用于目录");
    this.policy.assertScan(path.relative(this.policy.root(abs) ?? path.dirname(abs), abs));
    let res;
    try {
      res = await scanList(abs, { guard: (entry) => this.guarded(entry, ctx.approvedTarget), signal: ctx.signal, limits: { maxFileBytes: this.ledger.maxReadBytes }, backupDir: this.backupDir });
    } catch (error) {
      // P105：取消优先；根目录打开/首条前失败 → 固定目录错误（无原文、不假报空）；其余照旧上抛。
      if (cancelled() || error instanceof ScanCancelled) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      if (error instanceof DirectorySourceError) return fail("VSH_E_TOOL_FAILED", "目录读取失败，未读取到内容");
      throw error;
    }
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    const lines = res.entries.map((entry) => `${entry.rel}${entry.isDir ? "/" : ""}\t${entry.size} B`);
    const notes: string[] = [];
    // P105：目录故障与上限截断各自独立回报（混合故障两条都出；dirFailed 不强设 truncated）。
    if (res.dirFailed) notes.push("目录读取失败，结果不完整");
    if (res.truncated) notes.push("条目超过上限，已截断（最多 500 条）");
    const skipNote = summarizeSkips(res.skipped);
    if (skipNote) notes.push(skipNote);
    const text = lines.length > 0 ? lines.join("\n") : "（目录为空，或全部条目被跳过）";
    // P099/P100：notes 独立传入；结果不完整时 summary 附精确展示数（P105：目录故障同样进尾注）。
    const clipped = clipOutput(lines, text, notes);
    const tail = res.dirFailed || res.truncated || clipped.shown < lines.length ? `；已展示 ${clipped.shown} 条，结果不完整` : "";
    return { ok: true, content: clipped.content, summary: `列出目录 ${path.basename(abs)}（${res.entries.length} 项）${tail}` };
  }

  async search(abs: string, args: Record<string, unknown>, ctx: FileCall, runEpoch: object | undefined): Promise<FileResult> {
    const cancelled = () => ctx.signal?.aborted === true;
    // P071：query 一次取自有字符串——String(args.query ?? "") 曾把数字 42 强转成 '42' 照常命中。
    // 缺失/非串/空/NUL/孤立代理项一律固定文案拒绝（VSH_E_TOOL_FAILED，不回显内容）；
    // 含 CR/LF 固定提示单行契约（搜索按行匹配，跨行原文永远搜不到，不能假报「无匹配」）。
    // 纯空格、数字字符串、合法 emoji（成对代理项）都是合法查询，照常放行。
    const rawQuery = Object.hasOwn(args, "query") ? args.query : undefined;
    if (typeof rawQuery !== "string") return fail("VSH_E_TOOL_FAILED", "query 必填且必须是字符串");
    if (rawQuery === "") return fail("VSH_E_TOOL_FAILED", "query 不能为空");
    if (rawQuery.includes("\0")) return fail("VSH_E_TOOL_FAILED", "query 不能包含 NUL");
    if (rawQuery.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "").search(/[\uD800-\uDFFF]/) >= 0) {
      return fail("VSH_E_TOOL_FAILED", "query 不能包含孤立代理项");
    }
    if (/[\r\n]/.test(rawQuery)) {
      return fail("VSH_E_TOOL_FAILED", "query 仅支持单行：请先搜一行，再用 file.read offset/limit 核实上下文");
    }
    const query = rawQuery;
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    let info;
    try {
      info = await lstat(abs);
    } catch {
      return fail("VSH_E_TOOL_FAILED", "路径不存在");
    }
    // 命中路径按允许根显示（而非搜索起点）：在子目录里搜也能直接看到根相对路径。
    const rootOf = this.policy.root(abs) ?? path.dirname(abs);
    const relRoot = path.relative(rootOf, abs).split(path.sep).join("/");
    // P065：目录照旧递归；单个普通文件只搜它自己——scanSearch 的 single 分支沿用同一套
    // 守卫（跳过分类/备份目录/符号链接/凭据）、有界读取、逐行匹配、输出预算与取消。
    // rel 传「允许根相对全路径」：single 守卫按此逐段查祖先（node_modules/dist/.hidden/备份形态），
    // 不只看文件名。
    const single = info.isFile() ? { abs, rel: relRoot === "" ? path.basename(abs) : relRoot } : undefined;
    if (!single && !info.isDirectory()) return fail("VSH_E_TOOL_FAILED", "file.search 只作用于目录或普通文件");
    if (info.isDirectory()) this.policy.assertScan(relRoot);
    // task-11：显式单文件按需定位模式——不放宽任何默认限额、不递归扩大扫描；沿用大页扫描
    // 硬上限（PAGE_SCAN_MULTIPLE）、run 摘要/代次与配额；只给匹配行号、必要截断提示与分页参数，
    // 不回显行内容；全文 UTF-8 fatal/NUL/取消/换版（扫描中身份复核+摘要绑定）保护。
    if (args.locate === true) {
      if (!info.isFile()) return fail("VSH_E_TOOL_FAILED", "定位模式只支持单个普通文件（path 必须是文件）");
      this.policy.assertScan(relRoot || path.basename(abs), true);
      return locate(abs, info, relRoot, query, ctx, this.ledger, runEpoch);
    }
    let res;
    try {
      res = await scanSearch(abs, query, { guard: (entry) => this.guarded(entry, ctx.approvedTarget), signal: ctx.signal, limits: { maxFileBytes: this.ledger.maxReadBytes }, backupDir: this.backupDir, single });
    } catch (error) {
      // P105：取消优先；根目录打开/首条前失败 → 固定目录错误（无原文、不假报空）；其余照旧上抛。
      if (cancelled() || error instanceof ScanCancelled) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      if (error instanceof DirectorySourceError) return fail("VSH_E_TOOL_FAILED", "目录读取失败，未读取到内容");
      throw error;
    }
    // P083：返回后复核取消（覆盖 scanSearch 收尾窗口），与 list 分支同口径。
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    const skipNote = summarizeSkips(res.skipped);
    // 单文件模式没扫成（守卫跳过/超大/二进制/编码/变动）时不得报「无匹配」——那是没搜，不是搜了没有。
    // 目录模式维持原语义：空结果就是「无匹配（扫描 0 个文件…）」。跳过提示只出现一次。
    const notScanned = single !== undefined && res.scannedFiles === 0;
    const notes: string[] = [];
    // P105：目录故障与上限截断各自独立回报（混合故障两条都出；dirFailed 不强设 truncated）。
    if (res.dirFailed) notes.push("目录读取失败，结果不完整");
    if (res.truncated) notes.push("达到深度/条目/字节/结果上限，结果不完整");
    // P104：触及深度上限（tooDeep>0）时给出逐层定位与二次搜索的路径。
    if (res.skipped.tooDeep > 0) notes.push(ctx.shortNames ? "可用 list 逐层定位，再对目标子目录调用 search" : "可用 file.list 逐层定位，再对目标子目录调用 file.search");
    // P106：目录模式下文件级未扫描（changed/oversized/条目级不可读，含无效 UTF8 与 lstat 异常）明确回报；
    // 目录源故障已单独计入 dirFailures，从 unreadable 剥离——不因目录故障误报文件故障，混合时两者都报。
    const entryUnreadable = res.skipped.unreadable - (res.dirFailures ?? 0);
    const partial = single === undefined && (res.skipped.changed > 0 || res.skipped.oversized > 0 || entryUnreadable > 0);
    if (partial) notes.push("部分文件未扫描，结果不完整");
    if (skipNote !== "" && !notScanned) notes.push(skipNote);
    // 单文件模式：relRoot 已是「目录/文件名」全相对路径，直接作前缀，文件名不重复；
    // 目录模式：起点相对根的前缀 + 每条命中自带的子目录相对路径。
    const prefixOf = (hitRel: string): string => (single === undefined ? `${relRoot === "" ? "" : `${relRoot}/`}${hitRel}` : relRoot);
    const hitLines = res.hits.map((hit) => `${prefixOf(hit.rel)}:${hit.line}: ${hit.text}`);
    let text = hitLines.join("\n");
    if (res.hits.length === 0) {
      // P104/P105/P106：截断、目录故障或部分文件未扫描时零命中限定「已扫描范围内」，不做全局断言；单文件路径不变。
      text = notScanned
        ? `目标文件未扫描${skipNote === "" ? "" : `（${skipNote}）`}`
        : `${res.truncated || res.dirFailed || partial ? "已扫描范围内" : ""}无匹配（扫描 ${res.scannedFiles} 个文件、${res.totalBytes} 字节）`;
    }
    // P099/P100：notes 独立传入；结果不完整时 summary 附精确展示数（P105/P106：目录故障与文件级未扫描同样进尾注）。
    const clipped = clipOutput(hitLines, text, notes);
    const tail = res.dirFailed || res.truncated || partial || clipped.shown < hitLines.length ? `；已展示 ${clipped.shown} 条，结果不完整` : "";
    return { ok: true, content: clipped.content, summary: `搜索 ${path.basename(abs)}（${res.hits.length} 条匹配 / 扫描 ${res.scannedFiles} 个文件）${tail}` };
  }
}

/** 跳过项的人话摘要：只报非零类别，类别名不暴露内部枚举名。 */
function summarizeSkips(skipped: SkipCounts): string {
  const labels: Partial<Record<keyof SkipCounts, string>> = { hidden: "隐藏项", nodeModules: "node_modules/构建目录", symlink: "符号链接", binary: "二进制文件", credential: "凭据类", backup: "备份文件", oversized: "超大文件", unreadable: "不可读", changed: "读取期间文件变动或无法复核", tooDeep: "超出深度", denied: "守卫拒绝" };
  const labelOf = (key: string): string => (labels as Record<string, string>)[key] ?? key;
  const parts = Object.entries(skipped).filter(([, count]) => count > 0).map(([key, count]) => `${labelOf(key)} ${count}`);
  return parts.length > 0 ? `默认跳过：${parts.join("、")}` : "";
}

/** 输出兜底限量：16KiB 按 UTF-8 字节裁（含尾部提示本身），防止列目录/搜索把上下文撑爆。
 * P099：notes 由调用方独立传入（不从文本反推）——未超限按原格式拼接返回；超限先为完整
 * notes 后缀与原尾注预留字节，仅正文按整行截断，总长 ≤16384。 */
function clipOutput(records: string[], text: string, notes: string[] = []): { content: string; shown: number } {
  const budget = 16 * 1024;
  const noteSuffix = notes.length > 0 ? `\n提示：${notes.join("；")}` : "";
  if (Buffer.byteLength(text + noteSuffix, "utf8") <= budget) return { content: text + noteSuffix, shown: records.length };
  const hint = "\n提示：输出超过 16KB，已截断";
  const room = budget - Buffer.byteLength(noteSuffix + hint, "utf8");
  // P100：按逻辑记录增量累计（含行间 \n），返回实际展示的完整记录数；records 与 text 同源（join），
  // 空记录集时不进入循环、保留占位原文（shown=0，占位不算记录）。
  let out = "";
  let used = 0;
  let shown = 0;
  for (const rec of records) {
    const add = (shown === 0 ? 0 : 1) + Buffer.byteLength(rec, "utf8");
    if (used + add > room) break;
    out = out === "" ? rec : `${out}\n${rec}`;
    used += add;
    shown += 1;
  }
  return { content: `${out}${noteSuffix}${hint}`, shown };
}
