import { lstat, open } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import type { CallId, RunId } from "@voidsh/contracts";
import { FileGuardError } from "@voidsh/policy";
import { fail, isErrno, sameIdentity, type FileCall } from "./file-common.ts";
import type { FileLedger } from "./file-ledger.ts";

/**
 * P055：授权申请到达时预取的目标版本快照（在发布 authorization_required 之前取好）。
 * 按 (runId, callId) 绑定到实际请求；只存 lstat 身份快照，不存 args 引用。
 */
export interface ApprovalVersion {
  /** readChanged：P061——本次 run 内最近一次成功读取记录的摘要与当前全文摘要不符（读取后、批准前被外部改动）。 */
  state: "captured" | "missing" | "unreadable" | "oversized" | "readChanged";
  /** 取快照时的身份（state==="captured" 必有）：执行时与原复核链的 before 用 sameIdentity 比对。 */
  stats?: Stats;
  /** state==="captured" 必有：≤maxReadBytes 的有界内容 SHA256。只用于执行复核，绝不在预览/事件中外显。 */
  digest?: string;
  reason?: string;
}

/** 授权预览用的批准版本一句话展示：只谈存在性/冲突，不含正文。 */
export function approvalVersionSummary(version: ApprovalVersion): string {
  if (version.state === "missing") return "批准时目标不存在：执行将被拒（新建文件请改用新建操作）";
  if (version.state === "readChanged") return "目标在最近一次成功读取后被外部改动，请重新读取 → 执行将被拒";
  if (version.state === "unreadable") return `批准时目标不可读（${version.reason ?? "未知"}）→ 执行将被拒`;
  if (version.state === "oversized") return `批准时目标${version.reason ?? "超出上限"}：无法绑定批准版本 → 执行将被拒`;
  const s = version.stats!;
  return `已捕获批准版本：size ${s.size} 字节、mtimeMs ${s.mtimeMs}、ino ${s.ino}（执行前被外部改动即按冲突拒绝）`;
}

export class FileApprovals {
  private readonly ledger: FileLedger;
  private readonly guarded: (raw: string, approvedTarget?: string) => Promise<string>;

  constructor(ledger: FileLedger, guarded: (raw: string, approvedTarget?: string) => Promise<string>) {
    this.ledger = ledger;
    this.guarded = guarded;
  }

  /** P055：(runId, callId) → 批准版本快照。预取时写入、执行在复核链入口消费；绝不进事件/日志。 */
  private readonly approvalVersions = new Map<string, ApprovalVersion>();

  /**
   * P055：在发布 authorization_required 之前取目标版本。守卫后先 lstat，再 open("r") 做句柄 stat 身份
   * 校验与有界读取、SHA256 内容摘要（摘要只存内存、绝不外显，兼作元数据相同的等长改写的穿透兜底）；
   * 不可读记录原因，供预览展示与执行拒绝。同一 (runId, callId) 的重复抓取复用第一次快照
   * （与 dispatcher 对重复申请复用首条请求的语义一致）。条目达上限淘汰最旧：被拒/过期调用不会堆积。
   */
  async captureApprovalVersion(runId: RunId, callId: CallId, args: Record<string, unknown>, approvedTarget?: string): Promise<ApprovalVersion> {
    const key = `${runId}\u0000${callId}`;
    const cached = this.approvalVersions.get(key);
    if (cached !== undefined) return cached;
    let version: ApprovalVersion;
    try {
      // P069：取值在 try 内（getter 抛出落入下方既有兜底，不泄露原生错误）；一次取入局部复用。
      // 必须是自有字符串才取快照——不强转（数字 path 曾 captured 成 '42' 的快照）；非法即拒：
      // 固定原因不回显、不进 guarded/读取，按既有 unreadable 分支入库以保留重复快照复用。
      const rawPath = Object.hasOwn(args, "path") ? args.path : undefined;
      if (typeof rawPath !== "string") {
        return this.storeApprovalVersion(key, { state: "unreadable", reason: "path 缺失或非字符串" });
      }
      const abs = await this.guarded(rawPath, approvedTarget);
      // P061：本 run 是否记录过该目标的成功读取摘要——记录过则在下面用本次快照自己算出的
      // digest 与之比对（不另开一次读取，避免两次打开之间的漂移窗口）；未读过沿用现有规则。
      const recorded = this.ledger.recorded(runId, abs);
      let stats: Stats;
      try {
        stats = await lstat(abs);
      } catch (error) {
        // 原生 error.message 不直接透传：里面带绝对路径，拒绝/预览原因不应暴露物理路径。
        version = isErrno(error, "ENOENT") ? { state: "missing" } : { state: "unreadable", reason: "lstat 失败" };
        return this.storeApprovalVersion(key, version);
      }
      if (!stats.isFile()) {
        version = { state: "unreadable", reason: "目标不是普通文件" };
        return this.storeApprovalVersion(key, version);
      }
      // P055：超过读取上限的目标无法做有界内容绑定——明确拒绝，不读取整份大文件。
      if (stats.size > this.ledger.maxReadBytes) {
        version = { state: "oversized", reason: `超出 ${this.ledger.maxReadBytes} 字节上限（当前 ${stats.size} 字节）` };
        return this.storeApprovalVersion(key, version);
      }
      let handle;
      try {
        handle = await open(abs, "r");
      } catch {
        version = { state: "unreadable", reason: "目标文件无法打开", stats };
        return this.storeApprovalVersion(key, version);
      }
      try {
        // 读前句柄身份校验：打开句柄的 stat 必须与上面 lstat 一致，不一致说明取快照前目标已被外部换掉。
        const handleStat = await handle.stat();
        if (!sameIdentity(stats, handleStat)) {
          version = { state: "unreadable", reason: "句柄与路径身份不一致", stats };
          return this.storeApprovalVersion(key, version);
        }
        const digest = await digestFromHandle(handle, stats.size);
        // P061：读取后、批准前被外部改动（含等长改写）——与已记录摘要不符即标冲突；
        // 预览展示拒绝原因、执行按 VSH_E_FS_VERSION_CONFLICT 拒绝，提示重新读取。
        version = digest.ok && recorded !== undefined && digest.digest !== recorded
          ? { state: "readChanged", reason: "目标已被外部改动，请重新读取" }
          : digest.ok
            ? { state: "captured", stats, digest: digest.digest }
            : { state: "unreadable", reason: digest.message, stats };
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch (error) {
      // 守卫拒绝（越界/凭据段等）：快照记为不可读，执行入口会按同一守卫再拒一次。
      version = { state: "unreadable", reason: error instanceof FileGuardError ? error.message : "路径校验失败" };
    }
    return this.storeApprovalVersion(key, version);
  }

  private storeApprovalVersion(key: string, version: ApprovalVersion): ApprovalVersion {
    if (this.approvalVersions.size >= 64) {
      const oldest = this.approvalVersions.keys().next().value;
      if (oldest !== undefined) this.approvalVersions.delete(oldest);
    }
    this.approvalVersions.set(key, version);
    return version;
  }

  /** P055：预览侧按 (runId, callId) 读取——与执行侧消费同源，不依赖 args 对象引用。 */
  peekApprovalVersion(runId: RunId, callId: CallId): ApprovalVersion | undefined {
    return this.approvalVersions.get(`${runId}\u0000${callId}`);
  }

  /** P055 终态清理：run 到达终态/被取消后，它名下的批准版本快照全部作废（防跨 run 复用与堆积）。 */
  discardApprovalVersions(runId: RunId): void {
    const prefix = `${runId}\u0000`;
    for (const key of [...this.approvalVersions.keys()]) {
      if (key.startsWith(prefix)) this.approvalVersions.delete(key);
    }
  }

  async verify(ctx: FileCall, abs: string, before: Stats) {
    // P055：批准版本绑定校验——原复核链入口。批准后目标被外部改动（哪怕 oldText 仍唯一命中）
    // 立即拒绝，绝不静默覆盖。requireApprovalSnapshots=true（宿主）时快照缺失即拒（fail-closed）；
    // 旧行为兼容仅限显式 false 的直接实例化（既有单测）。
    const approvalKey = `${ctx.runId}\u0000${ctx.callId}`;
    const approved = this.approvalVersions.get(approvalKey);
    this.approvalVersions.delete(approvalKey);
    if (approved === undefined) {
      if (this.ledger.requireApprovalSnapshots) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "批准版本快照缺失（未预取或已被清理）：拒绝覆盖，请重新发起调用");
      }
    } else if (approved.state !== "captured" || approved.stats === undefined || approved.digest === undefined) {
      return fail("VSH_E_FS_VERSION_CONFLICT", approved.state === "missing"
        ? "批准时目标不存在：未覆盖，请重新读取后再批准"
        : approved.state === "oversized"
          ? `批准时目标${approved.reason ?? "超出上限"}：无法绑定批准版本，未覆盖`
          : approved.state === "readChanged"
            ? "目标在最近一次成功读取后被外部改动，请重新读取后再批准：未覆盖"
            : `批准时目标不可读（${approved.reason ?? "未知"}）：未覆盖`);
    } else {
      if (!sameIdentity(approved.stats, before)) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "批准后目标被外部改动（dev/ino/mtime/ctime/size 有出入）：即使旧片段仍唯一命中也不覆盖，请重新读取并重新批准");
      }
      // 元数据穿透防护：等长改写 + 恢复 mtime 时 sameIdentity 可能放行，用批准时的有界摘要复核内容。
      const recheck = await this.digestForRecheck(abs, before);
      if (!recheck.ok) return fail("VSH_E_FS_VERSION_CONFLICT", `${recheck.message}：未覆盖`);
      if (recheck.digest !== approved.digest) {
        return fail("VSH_E_FS_VERSION_CONFLICT", "批准后目标内容已被改动（有界摘要复核不一致，元数据相同也拒）：未覆盖，请重新读取并重新批准");
      }
    }
  }

  /** P055：执行入口的有界内容复核——按 before.size 有界重读并算 SHA256；任何异常都按不可复核拒绝。 */
  private async digestForRecheck(abs: string, before: Stats): Promise<{ ok: true; digest: string } | { ok: false; message: string }> {
    if (before.size > this.ledger.maxReadBytes) {
      return { ok: false, message: `目标 ${before.size} 字节，超过 ${this.ledger.maxReadBytes} 字节复核上限，无法核验批准版本` };
    }
    try {
      const handle = await open(abs, "r");
      try {
        const digest = await digestFromHandle(handle, before.size);
        return digest.ok ? digest : { ok: false, message: `${digest.message}，未覆盖` };
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      // 原生 message 可能含绝对路径，只报类别。
      return { ok: false, message: "复核读取失败，未覆盖" };
    }
  }
}

/** P055：已打开句柄的有界读取与摘要——读满 expectedSize 才算数；失败原因不含路径。 */
async function digestFromHandle(handle: Awaited<ReturnType<typeof open>>, expectedSize: number): Promise<{ ok: true; digest: string } | { ok: false; message: string }> {
  const buffer = Buffer.alloc(expectedSize);
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total !== expectedSize) return { ok: false, message: "读取长度与 stat 不符" };
  return { ok: true, digest: createHash("sha256").update(buffer.subarray(0, total)).digest("hex") };
}
