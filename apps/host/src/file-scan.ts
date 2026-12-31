/**
 * 只读目录扫描辅助（apps/host 侧，仅被 file-tools.ts 的 file.list / file.search 使用）。
 *
 * 职责边界：
 * - 本模块【不做】根边界裁决：调用方（FileTools.guarded）先把起点解析到允许根内，
 *   这里收到的目录都是已裁决过的绝对路径；遍历中对每个新路径回调调用方的逐项守卫
 *   （凭据判定、符号链接拒绝、越界拒绝），守卫抛错就跳过该条目并计数，绝不吞成通过。
 * - 输出口径一律【相对起点的相对路径】（'/' 分隔，含子目录，可直接喂给 file.read），
 *   绝不回传绝对路径。
 * - 限量五道：深度、总条目（跳过项也计入）、总读字节（二进制也占预算）、结果条数、
 *   输出字节；任一触顶都在返回值里留截断提示，调用方原样呈现给模型。
 * - 取消：每读一个条目、每开一个目录都查 AbortSignal，取消即抛 ScanCancelled。
 * - 条目类型判定一律 lstat：stat 会跟随符号链接，链接目标可能在根外。
 */
import path from "node:path";
import { lstat, opendir, open } from "node:fs/promises";

export interface ScanLimits {
  /** 最大递归深度（起点为 0）。 */
  maxDepth: number;
  /** 最多访问的条目数（目录条目与文件条目、含被跳过者都计）。 */
  maxEntries: number;
  /** 最多读取的正文总字节数（含二进制：读过的字节都占预算）。 */
  maxTotalBytes: number;
  /** 单文件读取上限（调用方传入更小的 FileTools.maxReadBytes 时以它为准）。 */
  maxFileBytes: number;
  /** 最多输出的匹配条数（search 用）。 */
  maxMatches: number;
  /** 输出总字节预算（UTF-8 字节，含尾部提示）。 */
  maxOutputBytes: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  maxDepth: 8,
  maxEntries: 2000,
  maxTotalBytes: 2 * 1024 * 1024,
  maxFileBytes: 64 * 1024,
  maxMatches: 50,
  maxOutputBytes: 16 * 1024,
};

export class ScanCancelled extends Error {
  constructor() {
    super("扫描已取消");
    this.name = "ScanCancelled";
  }
}

/** P105：目录源打开失败/首条前失败的哨兵——调用方映射为固定 VSH_E_TOOL_FAILED，不携带任何底层原文。 */
export class DirectorySourceError extends Error {
  constructor() {
    super("目录读取失败");
    this.name = "DirectorySourceError";
  }
}

export interface SkipCounts {
  hidden: number;
  nodeModules: number;
  symlink: number;
  binary: number;
  credential: number;
  backup: number;
  oversized: number;
  unreadable: number;
  changed: number;
  tooDeep: number;
  denied: number;
}

export function newSkipCounts(): SkipCounts {
  return { hidden: 0, nodeModules: 0, symlink: 0, binary: 0, credential: 0, backup: 0, oversized: 0, unreadable: 0, changed: 0, tooDeep: 0, denied: 0 };
}

const HIDDEN_RE = /^\./;
/** 备份形态：~ 结尾、常见备份后缀，以及写入路径的暂存名 name.vsh-new-xxx / name.vsh-tmp-xxx（中段，非前缀）。 */
const BACKUP_RE = /(?:~$|\.(?:bak|backup|old|orig|rej)$|\.vsh-(?:new|tmp)-[^/\\]*$)/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "dist", "build", "coverage", ".cache", ".venv", "venv", "target"]);

/** 条目级过滤：返回跳过类别，null 表示可进入。判定只看名字，绝不回传绝对路径。 */
export function entrySkipKind(name: string): keyof SkipCounts | null {
  if (name === "node_modules") return "nodeModules";
  if (HIDDEN_RE.test(name)) return "hidden";
  if (BACKUP_RE.test(name)) return "backup";
  return null;
}

/** 目录名整体跳过（node_modules、构建产物等）。 */
function dirSkipKind(name: string): keyof SkipCounts | null {
  if (SKIP_DIRS.has(name)) return "nodeModules";
  return null;
}

/**
 * P065 路径级准入（single 单文件模式专用）：按允许根相对路径逐段检查 entrySkipKind ?? dirSkipKind，
 * 任何一段命中即跳过——模型直接点名 `node_modules/x.js`、`dist/a.ts`、`.hidden/b.ts` 时不得因
 * 跳过目录枚举而放开。Windows 大小写归一（FS 不区分大小写，NODE_MODULES 同样拦截）。
 * 只看名字段，绝不回传路径；不做根边界裁决（那是 guarded 的职责，且已 realpath 化——
 * 根内 junction 解析后的落点路径段在这里检查，绕过不了）。
 */
export function pathSkipKind(relPath: string): keyof SkipCounts | null {
  for (const seg of relPath.split(/[\\/]/)) {
    if (seg === "" || seg === ".") continue;
    const kind = entrySkipKind(seg) ?? dirSkipKind(seg);
    if (kind) return kind;
    if (process.platform === "win32") {
      const lower = seg.toLowerCase();
      const kindCi = entrySkipKind(lower) ?? dirSkipKind(lower);
      if (kindCi) return kindCi;
    }
  }
  return null;
}

function normalizeCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** 子树判定：走 path.resolve/relative，混斜杠与 Windows 盘符都可靠；大小写按平台归一。P066 起导出，供 file-tools 显式目录入口的备份目录判定复用。 */
export function withinDir(candidate: string, dir: string): boolean {
  const rel = path.relative(path.resolve(normalizeCase(dir)), path.resolve(normalizeCase(candidate)));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export interface ListEntry {
  /** 相对起点的相对路径（单层名称，'/' 分隔口径）。 */
  rel: string;
  isDir: boolean;
  size: number;
}

export interface ListResult {
  entries: ListEntry[];
  truncated: boolean;
  skipped: SkipCounts;
  /** P105：遍历中发生目录读取失败（中途/子目录）——保留已得结果；与上限截断独立成态。 */
  dirFailed?: boolean;
}

export interface SearchResult {
  hits: { rel: string; line: number; text: string }[];
  scannedFiles: number;
  totalBytes: number;
  truncated: boolean;
  skipped: SkipCounts;
  /** P105：遍历中发生目录读取失败（中途/子目录）——保留已得结果；与上限截断独立成态。 */
  dirFailed?: boolean;
  /** P106：目录源故障次数（已计入 skipped.unreadable；调用方用 unreadable - dirFailures 得条目级不可读）。 */
  dirFailures?: number;
}

interface ScanCtx {
  guard: (abs: string) => Promise<string>;
  signal?: AbortSignal | undefined;
  limits: ScanLimits;
  skipped: SkipCounts;
  backupDir?: string | undefined;
  entriesSeen: number;
  /** P105：目录读取失败标记（中途/子目录 opendir 或迭代失败）。 */
  dirFailed?: boolean;
  /** P106：目录源故障次数——与条目级 unreadable 分开计数，调用方据此剥离目录故障、不误报文件故障。 */
  dirFailures?: number;
}

function checkAbort(ctx: ScanCtx): void {
  if (ctx.signal?.aborted === true) throw new ScanCancelled();
}

/** P086：与 file-tools 的 sameIdentity 同口径身份判定（dev/ino/mtimeMs/ctimeMs/size）。
 * file-tools 未导出且本轮仅改本文件，故本地同口径实现——两处判定必须保持一致。 */
function sameIdentity(a: import("node:fs").Stats, b: import("node:fs").Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

/**
 * 统一遍历：list 与 search 共用这一套条目准入（跳过分类 → lstat → 守卫 → 备份目录排除），
 * 差别只在消费方式——list 取一层，search 递归并对文件做字面匹配。
 */
/** P105：目录源独立生成器——catch 只盖 opendir 与目录自身迭代（目录源故障）：
 * 根目录打开失败/产出首条前失败上抛 DirectorySourceError（调用方映射固定错误，不假报空）；
 * 中途/子目录失败记 unreadable 与 dirFailed 后正常结束（已得结果保留、父级继续扫同级），for-await 自动关闭迭代器。
 * 业务准入（跳过分类/lstat/守卫/深度）留在外层 iterEntries——item.name 之类业务抛错不被吞。 */
async function* iterDirSource(rootAbs: string, ctx: ScanCtx, depth: number): AsyncGenerator<import("node:fs").Dirent> {
  checkAbort(ctx);
  let dir;
  try {
    dir = await opendir(rootAbs);
  } catch {
    checkAbort(ctx); // 取消优先：已取消则按 ScanCancelled 上抛，不当目录故障。
    if (depth === 0) throw new DirectorySourceError();
    ctx.skipped.unreadable += 1;
    ctx.dirFailures = (ctx.dirFailures ?? 0) + 1; // P106：目录故障单独计数，条目级不可读可据此剥离
    ctx.dirFailed = true;
    return;
  }
  let seenAny = false;
  try {
    for await (const item of dir) {
      checkAbort(ctx);
      seenAny = true;
      yield item;
    }
  } catch (error) {
    if (error instanceof ScanCancelled) throw error;
    checkAbort(ctx); // 取消优先：迭代中取消按 ScanCancelled 上抛。
    if (!seenAny && depth === 0) throw new DirectorySourceError();
    ctx.skipped.unreadable += 1;
    ctx.dirFailures = (ctx.dirFailures ?? 0) + 1; // P106：目录故障单独计数，条目级不可读可据此剥离
    ctx.dirFailed = true;
  }
}

async function* iterEntries(rootAbs: string, ctx: ScanCtx, depth: number): AsyncGenerator<{ abs: string; rel: string; info: import("node:fs").Stats }> {
  // P105：目录源故障（哨兵/取消/dirFailed 语义）由 iterDirSource 负责；此处无 catch，业务错误照旧上抛。
  for await (const item of iterDirSource(rootAbs, ctx, depth)) {
    checkAbort(ctx);
    ctx.entriesSeen += 1;
    if (ctx.entriesSeen > ctx.limits.maxEntries) return;
    const name = item.name;
    const abs = `${rootAbs}/${name}`;
    const kind = pathSkipKind(name); // P066：单段等价于逐段判定，且自带 Windows 大小写归一（NODE_MODULES 变体同口径拦下）
    if (kind) {
      ctx.skipped[kind] += 1;
      continue;
    }
    if (ctx.backupDir && withinDir(abs, ctx.backupDir)) {
      ctx.skipped.backup += 1;
      continue;
    }
    let info;
    try {
      info = await lstat(abs); // lstat：stat 会跟随符号链接，链接目标可能在根外
    } catch {
      ctx.skipped.unreadable += 1;
      continue;
    }
    if (info.isSymbolicLink()) {
      ctx.skipped.symlink += 1;
      continue;
    }
    try {
      await ctx.guard(abs);
    } catch {
      ctx.skipped.credential += 1;
      continue;
    }
    if (info.isDirectory() && depth + 1 >= ctx.limits.maxDepth) {
      // 深层目录：不再下钻，计数提示（单层 list 不受影响，深度判定只对递归生效）。
      ctx.skipped.tooDeep += 1;
      continue;
    }
    yield { abs, rel: name, info };
  }
}

/** 单层列目录：跳过项也占总条目预算；展示条数上限 maxList。 */
export async function scanList(
  rootAbs: string,
  opts: { guard: (abs: string) => Promise<string>; signal?: AbortSignal | undefined; maxListEntries?: number; limits?: Partial<ScanLimits>; backupDir?: string | undefined },
): Promise<ListResult> {
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...opts.limits };
  const maxList = opts.maxListEntries ?? 500;
  const ctx: ScanCtx = { guard: opts.guard, signal: opts.signal, limits, skipped: newSkipCounts(), backupDir: opts.backupDir, entriesSeen: 0 };
  const entries: ListEntry[] = [];
  let truncated = false;
  for await (const { abs, rel, info } of iterEntries(rootAbs, ctx, 0)) {
    if (entries.length >= maxList) {
      truncated = true;
      break;
    }
    entries.push({ rel, isDir: info.isDirectory(), size: info.size });
  }
  if (ctx.entriesSeen > limits.maxEntries) truncated = true;
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.rel.localeCompare(b.rel));
  // P105：目录读取失败与上限截断独立成态，随结果返回。
  return { entries, truncated, skipped: ctx.skipped, dirFailed: ctx.dirFailed === true };
}

interface BoundedRead {
  text: string | null;
  bytes: number;
  changed: boolean;
  binary: boolean;
  openFailed: boolean;
}

/** 有界读：句柄 stat 按 sameIdentity 同口径复核身份未变；读不满/读超长（total≠size）拒读；全段含 NUL 即二进制；打不开计 openFailed。
 * P083：传入扫描 ctx——open 成功后在 try 内、stat 后与每轮 read 后立即查取消；
 * ScanCancelled 穿透 catch 不被吞成 openFailed，finally 照常关句柄一次。
 * P086：第二参改传原始 Stats——读前身份不符即「读前已被外部改动」：changed、0 字节。 */
async function readBounded(abs: string, before: import("node:fs").Stats, ctx: ScanCtx): Promise<BoundedRead> {
  let handle;
  try {
    handle = await open(abs, "r");
  } catch {
    return { text: null, bytes: 0, changed: false, binary: false, openFailed: true };
  }
  try {
    checkAbort(ctx);
    const info = await handle.stat();
    checkAbort(ctx);
    if (!info.isFile()) return { text: null, bytes: 0, changed: false, binary: false, openFailed: false };
    if (!sameIdentity(before, info)) return { text: null, bytes: 0, changed: true, binary: false, openFailed: false }; // P086：读前身份变动：拒读，changed 0 字节
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      checkAbort(ctx);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total !== info.size) return { text: null, bytes: total, changed: true, binary: false, openFailed: false }; // 读期间长度变动：拒读
    const buf = buffer.subarray(0, total);
    if (buf.includes(0)) return { text: null, bytes: total, changed: false, binary: true, openFailed: false }; // 全段扫 NUL，不做 8KB 采样
    // P062：非法 UTF-8 不再静默替换成 U+FFFD——按不可读处理（计入 unreadable），显式跳过。
    if (!isUtf8Bytes(buf)) return { text: null, bytes: total, changed: false, binary: false, openFailed: false };
    return { text: buf.toString("utf8"), bytes: total, changed: false, binary: false, openFailed: false };
  } catch (error) {
    if (error instanceof ScanCancelled) throw error; // P083：取消穿透，不冒充 openFailed
    return { text: null, bytes: 0, changed: false, binary: false, openFailed: true };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * P060 统一分行：\r\n、单 \r、\n 都算行结束符；行数组 join("") 恒等于原文。
 * file.read 分页与 file.search 行号共用这一个实现，保证两处行号一致。
 * 空文本是 0 行。
 */
/** P062：严格 UTF-8 校验（往返编码比对，不依赖 node:buffer——边界规则只准入组合根入站）：
 * 非法字节会被 toString 替换成 U+FFFD，再编码必然对不上原字节；合法 U+FFFD、BOM、空文件往返一致不误拒。 */
export function isUtf8Bytes(buf: Buffer): boolean {
  return Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

export function splitLinesKeepEndings(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n") {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === "\r") {
      if (i + 1 < text.length && text[i + 1] === "\n") {
        lines.push(text.slice(start, i + 2));
        i += 1;
      } else {
        lines.push(text.slice(start, i + 1));
      }
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** P074：词尾 sigma 折叠——toLowerCase 后 ς（U+03C2）与 σ（U+03C3）等长互换，
 * 让「Σ」查得到 ΑΣ（小写 ας）、「ΟΣ」查得到 ΟΣΑ。搜索正文与 query 必须走同一函数，
 * 等长替换不影响 İ 映射、indexOf 下标与片段切片。 */
function foldFinalSigma(s: string): string {
  return s.replace(/ς/g, "σ");
}

/** P070：把小写空间的命中边界折算回原文 UTF-16 偏移。按码点走原文并累计小写长度——
 * 特殊 casing 只有 İ 类会变长度（词尾 sigma 等等长替换），累计与整行 toLowerCase 长度一致；
 * 边界落在某码点展开内部时整码点归位（start 归头、end 归尾），不出现半字符。 */
function mapLowerToOriginal(line: string, lowerIdx: number, round: "start" | "end"): number {
  let lowerAcc = 0;
  let oi = 0;
  while (oi < line.length) {
    // P070 退修：lowerIdx 恰等于累计长度 ⇒ 边界正好落在本码点起点，直接归位；
    // 若继续算 cp 会因 lowerLen>0 误入本码点区间，end 错归到下一个码点尾。
    if (lowerIdx === lowerAcc) return oi;
    const cp = line.codePointAt(oi)!;
    const step = cp > 0xffff ? 2 : 1;
    const lowerLen = String.fromCodePoint(cp).toLowerCase().length;
    if (lowerAcc + lowerLen > lowerIdx) return round === "start" ? oi : oi + step;
    lowerAcc += lowerLen;
    oi += step;
  }
  return line.length;
}

/** 长行片段：命中位置两侧取样，保证命中词在片段里；短行原样。
 * P070：idx 由调用方一次 indexOf 得到（lower 空间），切片前折回原文下标（İ 小写展开
 * 1→2 个 UTF-16 单元，直接用 lower 下标切原文会错位丢命中）；两串等长时免映射。
 * 窗口恒 ≤240：命中 ≤240 时 start 右移到 oEnd-240 让命中完整入窗（优先保留命中前 80），
 * >240 时 start=oStart 保留命中开头、省略号示截断；切口代理对修正沿用 P062。 */
function clipLine(line: string, lower: string, needleLower: string, idx: number): string {
  if (line.length <= 240) return line;
  const fast = lower.length === line.length; // 等长 ⇒ 逐码点小写等长 ⇒ 下标天然对齐
  const oStart = fast ? idx : mapLowerToOriginal(line, idx, "start");
  const oEnd = fast ? idx + needleLower.length : mapLowerToOriginal(line, idx + needleLower.length, "end");
  let start = Math.max(0, oStart - 80, Math.min(oStart, oEnd - 240));
  let end = Math.min(line.length, start + 240);
  // P062：切口落在代理对内部时把边界向外扩一位，别让片段 ends 在孤立代理项上
  //（内容是合法 UTF-8，代理项必成对出现，扩一位即可完整包住一对）。
  if (start > 0 && line.charCodeAt(start)! >= 0xdc00 && line.charCodeAt(start)! <= 0xdfff) start -= 1;
  if (end < line.length && line.charCodeAt(end - 1)! >= 0xd800 && line.charCodeAt(end - 1)! <= 0xdbff) end += 1;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/**
 * 递归字面搜索：query 为字面子串（大小写不敏感），逐行匹配，输出含子目录的相对路径。
 * P065：opts.single 给定时只搜那一个普通文件——守卫（跳过分类/备份目录/lstat/符号链接/凭据）、
 * 有界读取、逐行匹配、输出预算与取消全部复用同一套代码路径，不另起循环。
 */
export async function scanSearch(
  rootAbs: string,
  query: string,
  opts: { guard: (abs: string) => Promise<string>; signal?: AbortSignal | undefined; limits?: Partial<ScanLimits>; backupDir?: string | undefined; single?: { abs: string; rel: string } | undefined },
): Promise<SearchResult> {
  const needle = foldFinalSigma(query.toLowerCase());
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...opts.limits };
  const hits: SearchResult["hits"] = [];
  const ctx: ScanCtx = { guard: opts.guard, signal: opts.signal, limits, skipped: newSkipCounts(), backupDir: opts.backupDir, entriesSeen: 0 };
  let scannedFiles = 0;
  let totalBytes = 0;
  let outBytes = 0;
  let truncated = false;

  /** 单文件匹配体：超大/预算/有界读/二进制/编码/分行/片段/预算全在这一个闭包里，walk 与 single 共用。 */
  async function scanFile(abs: string, info: import("node:fs").Stats, relFull: string): Promise<boolean> {
    if (info.size > limits.maxFileBytes) {
      ctx.skipped.oversized += 1; // 超大：显式提示，不静默
      return true;
    }
    // 总读字节闸门（读前判）：预算装不下这个文件就整体截断，不再读任何文件。
    if (totalBytes + info.size > limits.maxTotalBytes) {
      truncated = true;
      return false;
    }
    // P083：读前与读后各复查一次取消——读后那次覆盖 open/stat/read/close 全程窗口，
    // 取消即抛 ScanCancelled 向上穿透（walk/single 就此止步），命中不再被返回。
    checkAbort(ctx);
    const read = await readBounded(abs, info, ctx); // P086：传原始 Stats，读前按身份复核
    checkAbort(ctx);
    totalBytes += read.bytes; // 二进制也占预算：读过的字节都算
    if (read.openFailed) {
      ctx.skipped.unreadable += 1;
      return true;
    }
    if (read.changed) {
      ctx.skipped.changed += 1;
      return true;
    }
    if (read.binary) {
      ctx.skipped.binary += 1;
      return true;
    }
    if (read.text === null) {
      ctx.skipped.unreadable += 1;
      return true;
    }
    // P086：文本读成功且句柄已关闭（readBounded finally）、匹配之前，lstat 原路径复核身份——
    // 异常或与 iterEntries/入口 lstat 的 info 不符计 changed（读期间被外部改写，命中不可信）；
    // 实际字节预算已在上方 totalBytes += read.bytes 计入；取消复核优先于失败映射。
    let after: import("node:fs").Stats | null = null;
    try {
      after = await lstat(abs);
    } catch {
      after = null;
    }
    checkAbort(ctx);
    if (after === null || !sameIdentity(info, after)) {
      ctx.skipped.changed += 1;
      return true;
    }
    scannedFiles += 1;
    // P060：与 file.read 分页同一套分行（CRLF/单 CR/LF），行号两处一致。
    const lines = splitLinesKeepEndings(read.text);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.replace(/\r\n$|\r$|\n$/, ""); // 片段里不带行结束符
      // P070：整行小写一次、indexOf 一次，命中判定与片段定位复用同一下标（匹配行为不变）。
      const lower = foldFinalSigma(line.toLowerCase());
      const idx = lower.indexOf(needle);
      if (idx < 0) continue;
      if (hits.length >= limits.maxMatches) {
        truncated = true;
        return false;
      }
      const clipped = clipLine(line, lower, needle, idx);
      outBytes += Buffer.byteLength(clipped, "utf8") + 24; // rel:line 前缀按固定小开销计
      if (outBytes > limits.maxOutputBytes) {
        truncated = true;
        return false;
      }
      hits.push({ rel: relFull, line: i + 1, text: clipped });
    }
    return true;
  }

  if (opts.single !== undefined) {
    // 单文件模式：与 iterEntries 同口径过一遍守卫（跳过分类 → lstat → 符号链接 → 备份目录 → 凭据），
    // 任一守卫拦下都计入 skipped 并显式回报，绝不静默当「无命中」。
    checkAbort(ctx);
    ctx.entriesSeen += 1;
    const { abs, rel } = opts.single;
    let info;
    try {
      info = await lstat(abs);
    } catch {
      ctx.skipped.unreadable += 1;
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    if (info.isSymbolicLink()) {
      ctx.skipped.symlink += 1;
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    // P065 主审：按允许根相对路径逐段拦（node_modules/dist/.hidden/备份形态等），不只看末段名。
    const kind = pathSkipKind(rel);
    if (kind) {
      ctx.skipped[kind] += 1;
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    if (ctx.backupDir && withinDir(abs, ctx.backupDir)) {
      ctx.skipped.backup += 1;
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    if (!info.isFile()) {
      ctx.skipped.unreadable += 1; // 目录/设备/链接等非常规文件不搜
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    try {
      await ctx.guard(abs);
    } catch {
      ctx.skipped.credential += 1;
      return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
    }
    checkAbort(ctx);
    await scanFile(abs, info, rel);
    return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped };
  }

  async function walk(dirAbs: string, depth: number, prefix: string): Promise<boolean> {
    for await (const { abs, rel, info } of iterEntries(dirAbs, ctx, depth)) {
      const relFull = prefix === "" ? rel : `${prefix}/${rel}`;
      if (info.isDirectory()) {
        const cont = await walk(abs, depth + 1, relFull);
        if (!cont) return false;
        continue;
      }
      if (!info.isFile()) continue;
      const cont = await scanFile(abs, info, relFull);
      if (!cont) return false;
    }
    return true;
  }

  await walk(rootAbs, 0, "");
  if (ctx.entriesSeen > limits.maxEntries) truncated = true;
  // P104：递归搜索触及深度上限（tooDeep>0）说明存在未扫的深层目录——纳入 truncated，零命中不再假报全局完整；
  // walk 本身照常扫完同级文件，深度限制与跳过规则均未改动。
  if (ctx.skipped.tooDeep > 0) truncated = true;
  // P105：目录读取失败与上限截断独立成态，随结果返回（单文件分支的早退不涉目录读取，缺省即 false）。
  // P106：dirFailures 同步返回，供调用方剥离目录故障与条目级不可读。
  return { hits, scannedFiles, totalBytes, truncated, skipped: ctx.skipped, dirFailed: ctx.dirFailed === true, dirFailures: ctx.dirFailures ?? 0 };
}