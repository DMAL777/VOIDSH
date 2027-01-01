import { constants, copyFile, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { CallId, RunId } from "@voidsh/contracts";
import { fail, hasLoneSurrogate, isErrno, sameIdentity, type FileCall, type FileResult } from "./file-common.ts";
import { READ_DIGEST_QUOTA_MESSAGE, type FileLedger } from "./file-ledger.ts";
import type { FileApprovals } from "./file-approval.ts";
import { prepareEdit } from "./file-edit.ts";

export interface FileChangeNotice {
  runId: RunId;
  callId: CallId;
  kind: "created" | "replaced";
  target: string;
  bytes: number;
  recoverable: boolean;
}

export class FileWriter {
  private readonly ledger: FileLedger;
  private readonly approvals: FileApprovals;
  private readonly backupDir: string;
  private readonly checkParent: (abs: string, expected?: BigIntStats) => Promise<BigIntStats>;
  private readonly onFileChange: (notice: FileChangeNotice) => void;

  constructor(ledger: FileLedger, approvals: FileApprovals, backupDir: string,
    checkParent: (abs: string, expected?: BigIntStats) => Promise<BigIntStats>, onFileChange: (notice: FileChangeNotice) => void) {
    this.ledger = ledger;
    this.approvals = approvals;
    this.backupDir = backupDir;
    this.checkParent = checkParent;
    this.onFileChange = onFileChange;
  }

  async create(abs: string, args: Record<string, unknown>, ctx: FileCall, runEpoch: object | undefined): Promise<FileResult> {
    const cancelled = () => ctx.signal?.aborted === true;
    // P068：content 必须显式在场且为字符串，不强转——原 String(args.content ?? "") 会把缺失/
    // null 当空串，独立直调即可凭空建空文件。继承属性不算在场；显式空串合法。固定文案不回显。
    // P080：自有字段仅读一次入局部——原校验与取值两次触发 getter，两次返回值不同时
    // 可出现「校验过 A、落盘 B」。校验与写入用同一值。
    const rawContent = Object.hasOwn(args, "content") ? args.content : undefined;
    if (typeof rawContent !== "string") {
      return fail("VSH_E_TOOL_FAILED", "content 必填且必须是字符串（显式空串合法）：缺失、继承或非字符串一律拒绝");
    }
    const content = rawContent;
    // P062：content 不得含 NUL——文本工具不能生成自己读不回的文件。
    if (content.includes("\u0000")) return fail("VSH_E_TOOL_FAILED", "content 不得含 NUL 字符");
    // P062：孤立代理项没有合法 UTF-8 编码——写进去会被静默替换成 U+FFFD，直接拒绝。
    if (hasLoneSurrogate(content)) {
      return fail("VSH_E_TOOL_FAILED", "content 含孤立代理项（未配对的字符或 emoji 半体），拒绝写入：不做静默替换、不拆半");
    }
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未写入");
    // P108：最终内容（含 BOM 与换行）UTF-8 字节超回读上限即拒、恰满放行——不产出读不回的文件；置于 mkdir 前，拒绝零副作用。
    const newBytes = Buffer.byteLength(content);
    if (newBytes > this.ledger.maxReadBytes) {
      return fail("VSH_E_TOOL_FAILED", `写入结果 ${newBytes} 字节，超过 ${this.ledger.maxReadBytes} 字节回读上限，未写入`);
    }
    // task-4：mkdir 前预占——额度满时在提交前失败且零副作用（不留孤儿目录、不静默漏记）；
    // 与读取摘要共享 READ_DIGEST_LIMIT 总额，空 run 并发首写不能绕过上限。
    const slot = this.ledger.reserveDigestSlot(ctx.runId, abs, ctx.callId, runEpoch); // task-6 F10+task-15：预占沿用入口代次，随绑定/释放传递
    if (slot.outcome === "full") return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
    if (slot.outcome === "busy") return fail("VSH_E_TOOL_FAILED", "同一文件已有写入正在进行，请待其结束后重试"); // task-6 F09
    let bound = false;
    try {
      await mkdir(path.dirname(abs), { recursive: true });
      // P089：mkdir 成功后若已取消，直接返回——不再开 wx（temp 未建，无需清理）。
      if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未写入");
      const parent = await this.checkParent(abs);
      if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未写入");
      // 先把内容落到独占的暂存名，再用 link(temp, abs) 发布：
      // link 在目标已存在时必然 EEXIST，既不覆盖别人，也不给「先查再写」留竞态窗口；
      // 取消或失败时只清【自己建的】暂存，绝不 unlink 目标路径。
      const temp = `${abs}.vsh-new-${token()}`;
      let staged = false;
      try {
        const stage = await open(temp, "wx");
        staged = true; // 只有这一行之后，temp 才归我们所有
        // P090：共用关闭段——写成功则关闭失败必须抛到外层清理 + 安全诊断；取消未写时仍关闭，原取消分支清理。
        await stageWriteAndClose(stage, content, cancelled);
        if (cancelled()) {
          await unlinkOwn(temp);
          return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未写入");
        }
        await this.checkParent(abs, parent);
        if (cancelled()) {
          await unlinkOwn(temp);
          return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未提交");
        }
        try {
          await link(temp, abs);
        } catch (error) {
          await unlinkOwn(temp); // 这个暂存是我们建的，发布失败也要收回
          if (isErrno(error, "EEXIST")) {
            return fail("VSH_E_FS_EXISTS", "目标已存在，创建新文件的请求不覆盖");
          }
          // 不支持硬链接的卷（FAT/exFAT 等）就在这里停：回落到 rename 会覆盖别人的同名文件。
          return fail("VSH_E_TOOL_FAILED", "该文件系统不支持硬链接发布，已按失败收口（不回落到会覆盖的改名）");
        }
      } catch (error) {
        if (staged) await unlinkOwn(temp);
        throw error;
      }
      // P130：发布成功后的暂存清理移出暂存异常 catch——删 temp 失败（EPERM/同步抛错）不再
      // 触发重复删与误报失败，只经 notifyAfterCommit 给固定警告；不泄漏临时名、不重试。
      const cleaned = await unlinkOwn(temp);
      this.ledger.bindWrittenDigest(ctx.runId, abs, content, ctx.callId, slot.epoch); // P061+T1+P129+F10：提交成功后按预占代次绑定摘要，再发变更通知
      bound = true;
      return this.notifyAfterCommit(
        { runId: ctx.runId, callId: ctx.callId, kind: "created", target: abs, bytes: Buffer.byteLength(content), recoverable: false },
        `已创建 ${abs}`,
        `创建 ${path.basename(abs)}`,
        !cleaned, // P130：暂存硬链接未删净
      );
    } finally {
      // task-4：取消/失败/异常的全部出口统一释放预占（含 mkdir 之后任何一步）；
      // 绑定成功后不释放（真实摘要已归属，releaseDigestSlot 也绝不删真实摘要）。
      if (!bound) this.ledger.releaseDigestSlot(ctx.runId, abs, ctx.callId, slot.epoch);
    }
  }

  async replace(name: "write" | "file.edit", abs: string, args: Record<string, unknown>, ctx: FileCall, runEpoch: object | undefined): Promise<FileResult> {
    const cancelled = () => ctx.signal?.aborted === true;
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖");
    // 起点身份取【路径】的 lstat，不取句柄的 stat：句柄锁的是旧 inode，
    // 目标在暂存期间被换成另一个文件（或就地改写）时，旧句柄看不出来。
    let before;
    try {
      before = await lstat(abs);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "目标不存在：file.edit 只作用于已存在的文件，新建请用 file.write.new");
      }
      throw error;
    }
    if (!before.isFile()) {
      return fail("VSH_E_TOOL_FAILED", `目标不是普通文件（目录或设备），拒绝编辑`);
    }
    const conflict = await this.approvals.verify(ctx, abs, before);
    if (conflict) return conflict;
    const edit = await prepareEdit(name, args, abs, before, cancelled, this.ledger.maxReadBytes);
    if (!edit.ok) return edit;
    if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
    const { content } = edit;
    // P108：最终内容（含 BOM 与换行）UTF-8 字节超回读上限即拒、恰满放行——置于建备份前，拒绝零副作用；审批快照/取消/原校验优先级不变。
    const finalBytes = Buffer.byteLength(content);
    if (finalBytes > this.ledger.maxReadBytes) {
      return fail("VSH_E_TOOL_FAILED", `写入结果 ${finalBytes} 字节，超过 ${this.ledger.maxReadBytes} 字节回读上限，未写入`);
    }
    // T1+task-4：写入成功必须绑定版本——建备份前预占额度（同步判定+置位，无并发窗口，与读取摘要共享总额）；
    // 额度满则提交前失败（不静默漏记、不提交后误报）；含备份抛错在内的全部失败出口由 finally 统一释放。
    const slot = this.ledger.reserveDigestSlot(ctx.runId, abs, ctx.callId, runEpoch); // task-6 F10+task-15：预占沿用入口代次，随绑定/释放传递
    if (slot.outcome === "full") return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
    if (slot.outcome === "busy") return fail("VSH_E_TOOL_FAILED", "同一文件已有写入正在进行，请待其结束后重试"); // task-6 F09
    // 先落可恢复副本（复制而非整读；副本名独占唯一），再替换：中途失败时原内容仍在。
    let bound = false;
    try {
      const parent = await this.checkParent(abs);
      await this.createBackup(abs, ctx.runId);
      if (cancelled()) {
        return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖（副本已保留）");
      }
      const temp = `${abs}.vsh-tmp-${token()}`;
      let staged = false;
      try {
        const stage = await open(temp, "wx");
        staged = true; // wx 失败（含撞名 EEXIST）时 temp 不是我们建的，后面一律不 unlink
        // P090：共用关闭段——写成功则关闭失败必须抛到外层清理 + 安全诊断；取消未写时仍关闭，原取消分支清理。
        await stageWriteAndClose(stage, content, cancelled);
        if (cancelled()) {
          await unlinkOwn(temp);
          return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖（副本已保留）");
        }
        await this.checkParent(abs, parent);
        // 提交前的最后一道：重新按【路径】核验目标还是不是【覆盖执行开始时】那一份。
        // （审批前的源版本已在分支入口按 approvalVersions 绑定校验——P055。）
        let now;
        try {
          now = await lstat(abs);
        } catch (error) {
          if (isErrno(error, "ENOENT")) {
            await unlinkOwn(temp);
            return fail("VSH_E_FS_VERSION_CONFLICT", "目标在暂存期间被删除，未提交覆盖（副本已保留）");
          }
          throw error;
        }
        if (!sameIdentity(before, now)) {
          await unlinkOwn(temp);
          return fail("VSH_E_FS_VERSION_CONFLICT", "暂存期间目标被改动（dev/ino/mtime/ctime/size 有出入），未提交覆盖：外部更新已原样保留");
        }
        // rename 之前必须再同步确认一次未取消：上面那次 lstat 是 await，
        // 取消可能刚好落在它返回之前；漏掉这一步就会把已取消的写入提交出去。
        if (cancelled()) {
          await unlinkOwn(temp);
          return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未提交覆盖（副本已保留）");
        }
        await rename(temp, abs);
      } catch (error) {
        if (staged) await unlinkOwn(temp);
        throw error;
      }
      this.ledger.bindWrittenDigest(ctx.runId, abs, content, ctx.callId, slot.epoch); // P061+T1+P129+F10：提交成功后按预占代次绑定摘要，再发变更通知（连续编辑不被自己的写入阻塞）
      bound = true;
      return this.notifyAfterCommit(
        { runId: ctx.runId, callId: ctx.callId, kind: "replaced", target: abs, bytes: Buffer.byteLength(content), recoverable: true },
        `已写入 ${abs}`,
        `${name === "write" ? "覆盖" : "编辑"} ${path.basename(abs)}（副本已保留）`,
      );
    } finally {
      // task-4：提交前全部失败出口（含 createBackup 抛错/同步异常）统一释放预占；
      // 绑定成功后不释放，迟到清理也不会误删真实摘要。
      if (!bound) this.ledger.releaseDigestSlot(ctx.runId, abs, ctx.callId, slot.epoch);
    }
  }

  /** P129：提交成功后的变更通知包装——仅捕获 onFileChange 的同步异常：文件已落盘，不得误报失败；
   * 异常时仍返回 ok:true 并在 content/summary 后追加固定警告，不回显异常、不重试、不引入异步等待。
   * P130：暂存清理失败（stageLeft）时追加残留警告；两类异常合并时「请勿重复写入」只出现一次。 */
  private notifyAfterCommit(
    notice: FileChangeNotice,
    okContent: string,
    okSummary: string,
    stageLeft = false,
  ): { ok: true; content: string; summary: string } {
    let notifyThrew = false;
    try {
      this.onFileChange(notice);
    } catch {
      notifyThrew = true;
    }
    const warn =
      notifyThrew && stageLeft
        ? "。已提交，变更通知异常，暂存硬链接可能残留，请勿重复写入"
        : notifyThrew
          ? "。已提交，变更通知异常，请勿重复写入"
          : stageLeft
            ? "。已提交，暂存硬链接可能残留，请勿重复写入"
            : "";
    return warn === ""
      ? { ok: true, content: okContent, summary: okSummary }
      : { ok: true, content: `${okContent}${warn}`, summary: `${okSummary}${warn}` };
  }

  /** 覆盖前的可恢复副本：复制而不整读，名字独占唯一，失败不留下我们的半成品。 */
  private async createBackup(abs: string, runId: RunId): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = path.join(this.backupDir, runId);
    await mkdir(dir, { recursive: true });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = path.join(dir, `${stamp}-${path.basename(abs)}-${token()}`);
      try {
        await copyFile(abs, candidate, constants.COPYFILE_EXCL);
        return candidate;
      } catch (error) {
        if (isErrno(error, "EEXIST")) continue; // 同名换一次，副本各自独立；撞名的那份不是我们建的，不动
        await unlinkOwn(candidate);
        throw error;
      }
    }
    throw new Error("备份副本连续撞名");
  }
}

/** P090：暂存写入的共用关闭段（file.write.new 与覆盖/编辑两处）——句柄恰关一次：
 * 写成功而关闭失败必须抛出（外层 catch 清理暂存 + P059 安全诊断，不再带伤 link/rename）；
 * 写失败叠加关闭失败时优先原写错误；取消未写时不写、仍关闭（关闭失败不掩盖原取消语义）。 */
async function stageWriteAndClose(stage: Awaited<ReturnType<typeof open>>, content: string, cancelled: () => boolean): Promise<void> {
  if (cancelled()) {
    await stage.close().catch(() => undefined);
    return;
  }
  let writeError: unknown;
  let hasWriteError = false;
  try {
    await stage.writeFile(content, "utf8");
  } catch (error) {
    hasWriteError = true;
    writeError = error;
  }
  try {
    await stage.close();
  } catch (error) {
    if (!hasWriteError) throw error; // 写成功 + 关闭失败：必须抛出，禁止继续提交
  }
  if (hasWriteError) throw writeError;
}

/** 只删我们自己独占创建的那个名字；删除失败不改变调用结果。
 * P130：返回是否删净——ENOENT（本就不存在）算成功；其余含 EPERM 与同步抛错均 false；其它调用点可忽略返回值。 */
async function unlinkOwn(ownPath: string): Promise<boolean> {
  try {
    await unlink(ownPath);
    return true;
  } catch (error) {
    return isErrno(error, "ENOENT");
  }
}

function token(): string {
  return randomBytes(8).toString("hex");
}
