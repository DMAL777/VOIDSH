import { lstat, open } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { VshErrorCode } from "@voidsh/contracts";
import { fail, hasLoneSurrogate, sameIdentity } from "./file-common.ts";
import { isUtf8Bytes, splitLinesKeepEndings } from "./file-scan.ts";

/** 校验原文并生成待提交文本，不在此处写盘。 */
export async function prepareEdit(name: "write" | "file.edit", args: Record<string, unknown>, abs: string,
  before: Stats, cancelled: () => boolean, maxReadBytes: number) {
  let content: string;
  if (name === "write") {
    if (typeof args.content !== "string" || args.content.includes("\u0000") || hasLoneSurrogate(args.content)) {
      return fail("VSH_E_TOOL_FAILED", "content 必须是有效的非二进制文本");
    }
    const source = await readTextBounded(maxReadBytes, abs, before, "编辑", cancelled);
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    if (!source.ok) return fail(source.code, source.message);
    content = args.content;
  } else {
    // content 明确拒绝：新内容只能来自 oldText→newText 的字面替换，杜绝借编辑口注入任意正文。
    if (Object.hasOwn(args, "content")) return fail("VSH_E_TOOL_FAILED", "file.edit 不接受 content 参数：新内容只能来自 oldText→newText 替换");
    // P080：只取自有字段且各读一次——原直访会让原型链继承的 oldText/newText
    // 冒充在场；入局部后全部校验与替换共用同一值，继承字段不再被访问。
    const oldText = Object.hasOwn(args, "oldText") ? args.oldText : undefined;
    const newText = Object.hasOwn(args, "newText") ? args.newText : undefined;
    if (typeof oldText !== "string" || typeof newText !== "string") return fail("VSH_E_TOOL_FAILED", "oldText 与 newText 必填（字符串）");
    if (oldText.includes("\u0000") || newText.includes("\u0000")) return fail("VSH_E_TOOL_FAILED", "参数不得含 NUL 字符");
    // P062：孤立代理项没有合法 UTF-8 编码——写进去会被静默替换成 U+FFFD，直接拒绝。
    if (hasLoneSurrogate(oldText) || hasLoneSurrogate(newText)) {
      return fail("VSH_E_TOOL_FAILED", "参数含孤立代理项（未配对的字符或 emoji 半体），拒绝编辑：不做静默替换、不拆半");
    }
    if (oldText === "") return fail("VSH_E_TOOL_FAILED", "oldText 不能为空串（新建文件请用 file.write.new）");
    if (oldText === newText) return fail("VSH_E_TOOL_FAILED", "无变化：newText 与 oldText 相同");
    // 有界读取（句柄身份与 before 比对）→ 唯一字面计数（含重叠）→ 函数化替换
    // （newText 的 $& $1 按字面保留；BOM 在读取方法里手动剥离、这里拼回）。
    const read = await readTextBounded(maxReadBytes, abs, before, "编辑", cancelled);
    // P087：调用点 await 之后取消优先于失败映射——取消即返，不再进入备份/替换。
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    if (!read.ok) return fail(read.code, read.message);
    // P114：BOM 歧义——file.read 第一页保留 BOM，oldText 带头部 BOM 且其正文与文件开头相同时，
    // 无法区分指文件头还是内部同文；在任何匹配前拒绝，不回显、不自动剥 BOM。内部目标（正文与开头不匹配）仍可编辑。
    if (read.hasBom && oldText.startsWith("\uFEFF") && read.text.startsWith(oldText.slice(1))) {
      return fail("VSH_E_TOOL_FAILED", "oldText 以文件头 BOM 开头且正文与文件开头相同，无法判定指文件头还是内部同文，未做修改；请用 file.read offset=1 核实位置：编辑文件开头时 oldText/newText 不要带文件头 BOM，目标是内部同文时请扩展上下文使其唯一后重试（重试需重新批准）");
    }
    // P060：字面计数含重叠（"aa" 在 "aaa" 里算 2 处），仍严格唯一才放行。
    // 0 处/多处都拒；多处只回最早两处的起始行号（分行与 file.read 分页同一实现），
    // 不含任何正文。
    const hitOffsets: number[] = [];
    for (let idx = read.text.indexOf(oldText); idx !== -1; idx = read.text.indexOf(oldText, idx + 1)) {
      hitOffsets.push(idx);
      if (hitOffsets.length === 2) break;
    }
    if (hitOffsets.length === 0) {
      // P067：零命中且 oldText 含换行——只做换行符归一诊断，不自动改写、不影响精确命中路径：
      // 归一后恰好一处候选时，仅回行号坐标（不含正文），提示可能只差换行符，并给出
      // file.read offset/limit 覆盖候选起始至末行；无唯一候选（0 或多处，含重叠）保持原错误。
      // 长度先限：归一只缩不增（每处 CRLF/CR 归一为一个 \n），oldText 超原文 2 倍长必无归一匹配。
      if (/[\r\n]/.test(oldText) && oldText.length <= 2 * read.text.length) {
        const normText = read.text.replace(/\r\n?/g, "\n");
        const normOld = oldText.replace(/\r\n?/g, "\n");
        const first = normText.indexOf(normOld);
        if (first !== -1 && normText.indexOf(normOld, first + 1) === -1) {
          // 首末行复用 jsonEolLineColumn（CR/LF/CRLF 单循环换算，无行首数组）：末字符偏移取
          // first+normOld.length-1，候选以换行收尾时该 \n 在偏移之后、不计入——尾换行不多算一行。
          const startLine = jsonEolLineColumn(normText, first).line;
          const lastLine = jsonEolLineColumn(normText, first + normOld.length - 1).line;
          return fail("VSH_E_TOOL_FAILED", `oldText 未在文件中命中，未做修改：按换行符归一（CRLF/CR→LF）后恰好一处候选（第 ${startLine}–${lastLine} 行），可能仅换行符不同；请用 file.read offset=${startLine} limit=${lastLine - startLine + 1} 核对原文，按原样重试（重试需重新批准）`);
        }
      }
      return fail("VSH_E_TOOL_FAILED", "oldText 未在文件中命中，未做修改：请重新读取文件，核对换行符（CRLF/CR/LF）与空白字符后重试");
    }
    if (hitOffsets.length === 2) {
      const lineStarts: number[] = [];
      let off = 0;
      for (const ln of splitLinesKeepEndings(read.text)) {
        lineStarts.push(off);
        off += ln.length;
      }
      const lineOf = (target: number): number => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (lineStarts[mid]! <= target) lo = mid;
          else hi = mid - 1;
        }
        return lo + 1;
      };
      // P094：同一行内重复命中只报行号无法区分——改为「第 N 行第 A、B 列」并给单行读取
      // 坐标；列 = 起始偏移 - 行首偏移 + 1（UTF-16 码元、1 起始；read.text 已剥 BOM，不计文件头）。
      const l1 = lineOf(hitOffsets[0]!);
      const l2 = lineOf(hitOffsets[1]!);
      if (l1 === l2) {
        const colOf = (hit: number): number => hit - lineStarts[l1 - 1]! + 1;
        return fail("VSH_E_TOOL_FAILED", `oldText 命中多处（含重叠），未做修改：前两处位于第 ${l1} 行第 ${colOf(hitOffsets[0]!)}、${colOf(hitOffsets[1]!)} 列（UTF-16 码元，1 起始，不计文件头 BOM）；请用 file.read offset=${l1} limit=1 补充上下文使其唯一后重试（重试需重新批准）`);
      }
      // P113：前两处异行——保留「第 X、Y 行」并明示前两处；按两个 hit 分别给读取范围
      // （offset=命中起始行，limit=起始行到最后命中码元所在行的行数，按 lineOf(hit+oldText.length-1)），不合并跨距。
      const endOf1 = lineOf(hitOffsets[0]! + oldText.length - 1);
      const endOf2 = lineOf(hitOffsets[1]! + oldText.length - 1);
      return fail("VSH_E_TOOL_FAILED", `oldText 命中多处（含重叠），未做修改：前两处位于第 ${l1}、${l2} 行；请扩展上下文使其唯一，按命中分别读取：file.read offset=${l1} limit=${endOf1 - l1 + 1}，file.read offset=${l2} limit=${endOf2 - l2 + 1}（重试需重新批准）`);
    }
    content = `${read.hasBom ? "\uFEFF" : ""}${read.text.replace(oldText, () => newText)}`;

  }
  return { ok: true as const, content };
}

/**
 * 有界读文本（file.edit）：调用方先按【路径】lstat 得 before，
 * 这里开句柄后先比对身份（lstat→open 之间被换掉/改写就拒），再上限+1 字节抓增长；
 * 全段 NUL 即拒二进制；严格 UTF-8 校验（isUtf8Bytes）、非法 UTF-8 拒；BOM 只手动剥第一个，
 * 后续 BOM 用 Buffer.toString 解码原样保留（P062，编辑逐字节保真）。verb 只用于失败文案。
 */
async function readTextBounded(
  maxReadBytes: number,
  abs: string,
  before: Stats,
  verb: string,
  cancelled: () => boolean,
): Promise<{ ok: true; text: string; hasBom: boolean } | { ok: false; code: VshErrorCode; message: string }> {
  // P087：取消回调贯穿全程——open 前、stat 后、每轮 read 后、close 后、复核 lstat 后，
  // 成败两侧都取消优先（VSH_E_ENGINE_CANCELLED）；取消后不继续读、不复核、调用方不再备份。
  // 异常与取消同时发生时取消优先；finally 恰关一次（try 内取消直返，close 照常执行）。
  const failCancelled = (): { ok: false; code: VshErrorCode; message: string } => ({ ok: false, code: "VSH_E_ENGINE_CANCELLED", message: "调用已取消" });
  let handle;
  if (cancelled()) return failCancelled();
  try {
    handle = await open(abs, "r");
  } catch {
    if (cancelled()) return failCancelled(); // 打开失败叠加取消：取消优先
    return { ok: false, code: "VSH_E_TOOL_FAILED", message: `无法打开目标，${verb}未执行` };
  }
  // P084：读取段只产出内容或失败原因；finally 关闭之后、成功返回之前再 lstat 原路径
  // 复核身份——close 期间文件被改写不再冒充「语法通过」，编辑也不再产生无用备份。
  let result: { ok: true; text: string; hasBom: boolean } | { ok: false; code: VshErrorCode; message: string };
  let thrown: unknown;
  let hasThrown = false;
  try {
    if (cancelled()) return failCancelled();
    const info = await handle.stat();
    if (cancelled()) return failCancelled();
    if (!sameIdentity(before, info)) {
      result = { ok: false, code: "VSH_E_FS_VERSION_CONFLICT", message: `文件在读取前已被外部改动，${verb}未执行，请重新读取后再试` };
    } else if (info.size > maxReadBytes) {
      result = { ok: false, code: "VSH_E_TOOL_FAILED", message: `文件 ${info.size} 字节，超过 ${maxReadBytes} 字节上限` };
    } else {
      const buffer = Buffer.alloc(maxReadBytes + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (cancelled()) return failCancelled(); // 每轮 read 后立即查：取消当轮即返，不再补读
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      // 超限诊断保持优先。
      if (total > maxReadBytes) {
        result = { ok: false, code: "VSH_E_TOOL_FAILED", message: `文件读取超过 ${maxReadBytes} 字节上限` };
      } else if (total !== before.size) {
        // P084：提前 EOF＝没读全——旧逻辑把截断文本当成功返回，编辑写入残缺正文、
        // 检查误报通过；现按版本冲突同码拒绝，固定安全提示重读。
        result = { ok: false, code: "VSH_E_FS_VERSION_CONFLICT", message: `文件在读取期间长度发生变动，${verb}未执行，请重新读取后再试` };
      } else {
        const buf = buffer.subarray(0, total);
        if (buf.includes(0)) {
          result = { ok: false, code: "VSH_E_TOOL_FAILED", message: "目标含 NUL 字符（二进制），拒绝" };
        } else if (!isUtf8Bytes(buf)) {
          // P062：严格 UTF-8 校验（isUtf8Bytes）+ Buffer 解码——Buffer.toString 不吃 BOM：
          // 只手动剥第一个 BOM，其后的 BOM 按 U+FEFF 原样保留，编辑逐字节保真；
          // 合法 U+FFFD（EF BF BD）不被误拒。
          result = { ok: false, code: "VSH_E_TOOL_FAILED", message: "目标不是合法 UTF-8，拒绝" };
        } else {
          const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
          result = { ok: true, text: (hasBom ? buf.subarray(3) : buf).toString("utf8"), hasBom };
        }
      }
    }
  } catch (error) {
    // P087 修正：stat/read 抛错不再穿过 finally 跳过后续取消判断——先捕获，
    // finally 关句柄恰一次，try/catch/finally 之后再查取消。
    // 占位 result 不会被返回：hasThrown 分支必 return 或 rethrow。
    thrown = error;
    hasThrown = true;
    result = { ok: false, code: "VSH_E_TOOL_FAILED", message: "" };
  } finally {
    await handle.close().catch(() => undefined);
  }
  if (hasThrown) {
    // 关闭期间或更早发生取消：取消优先（VSH_E_ENGINE_CANCELLED）；不取消则原样抛出，不改写其他异常。
    if (cancelled()) return failCancelled();
    throw thrown;
  }
  if (cancelled()) return failCancelled(); // close 后：取消优先于一切失败映射与复核
  if (result.ok) {
    // P084：关闭后复核原路径身份——lstat 失败或与 before 不符一律同码拒绝；
    // 固定安全中文提示重读，不透出原生错误与物理路径。
    let after: Stats;
    try {
      after = await lstat(abs);
    } catch {
      if (cancelled()) return failCancelled(); // 复核异常叠加取消：取消优先
      return { ok: false, code: "VSH_E_FS_VERSION_CONFLICT", message: `文件在关闭后已无法复核，${verb}未执行，请重新读取后再试` };
    }
    if (cancelled()) return failCancelled(); // 复核成败均取消优先
    if (!sameIdentity(before, after)) {
      return { ok: false, code: "VSH_E_FS_VERSION_CONFLICT", message: `文件在读取期间已被外部改动，${verb}未执行，请重新读取后再试` };
    }
  }
  return result;
}

/** 按 CR/LF/CRLF 行结束符把 UTF-16 偏移换算成 1 基行列（column = offset − 行起始 + 1）。 */
function jsonEolLineColumn(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset; i += 1) {
    const c = source.charCodeAt(i);
    if (c === 10) {
      line += 1;
      lineStart = i + 1;
    } else if (c === 13) {
      line += 1;
      const skip = source.charCodeAt(i + 1) === 10 ? 1 : 0; // CRLF 只算一个换行
      lineStart = i + 1 + skip;
      i += skip;
    }
  }
  return { line, column: offset - lineStart + 1 };
}
