import { createHash } from "node:crypto";
import type { RunId } from "@voidsh/contracts";
import { fail } from "./file-common.ts";

/** P061：每个 run 的读取摘要记录上限；满后新文件拒读，不静默淘汰。 */
const READ_DIGEST_LIMIT = 128;
// task-7 G01：大文件显式分页的累计输出预算——同 run 同路径全部分页输出字节合计 ≤ 4×maxReadBytes，
// 随终态清理；有界路径（≤maxReadBytes）行为不变，不扩大全文或写入上限。
const PAGE_BUDGET_MULTIPLE = 4;
// task-8：大页扫描总上限——同一次流式读取最多扫 8×maxReadBytes 字节，防跨块超长行无限 pending。
export const PAGE_SCAN_MULTIPLE = 8;

/** P117：额度拒绝固定文案（入口预检与最终记录点共用，去重）。 */
export const READ_DIGEST_QUOTA_MESSAGE = `本运行已记录 ${READ_DIGEST_LIMIT} 个不同文件的读取摘要（审批快照模式），拒绝读取新文件；run 终态清理后额度释放`;
/** T1：写前预占的在途占位——永不等于任何 sha256 hex，P116/P127 护栏据此按版本不符处理（保守冲突）。 */
const DIGEST_RESERVED = "\u0000reserved";

/** 每个 FileTools 实例独有，分页和定位共用配额。 */
export class FileLedger {
  readonly requireApprovalSnapshots: boolean;
  readonly maxReadBytes: number;
  readonly pageBudget: number;

  constructor(maxReadBytes: number, requireApprovalSnapshots: boolean) {
    this.maxReadBytes = maxReadBytes;
    this.requireApprovalSnapshots = requireApprovalSnapshots;
    this.pageBudget = PAGE_BUDGET_MULTIPLE * maxReadBytes;
  }

  /**
   * P061：(runId, 守卫规范路径) → 最近一次成功读取（含分页）的完整内容 SHA256。
   * 仅 requireApprovalSnapshots 模式记录；只存摘要不存正文。每 run 至多 128 个目标，
   * 满后新文件拒读（不静默淘汰）；自身成功写入后同步刷新；discardApprovalVersions 一并清理。
   */
  readonly readDigests = new Map<string, Map<string, string>>();
  /** task-4：预占归属表（runId → abs → 调用令牌）——同路径并发预占归同一槽、只允许归属者释放。 */
  private readonly ownedReservations = new Map<string, Map<string, string>>();
  /** task-6 F10：摘要表的代次身份——与 readDigests 成对创建/销毁；旧代次的迟到提交（预占绑定、
   * 延迟释放、迟到的读取记录）遇到同 ID 新代次表时整体跳过。discardApprovalVersions 同步清理，
   * 不引入无界终态集合。 */
  private readonly digestEpochs = new Map<RunId, object>();

  /** task-7 G01：大文件分页累计输出预算（runId → abs → 已输出字节）；终态清理成对删除，迟到累加按代次守卫跳过。 */
  readonly pageBudgets = new Map<RunId, Map<string, number>>();

  // 同步取得入口代次；终态清理后迟到的调用不能复活旧表。
  begin(runId: RunId): object | undefined {
    if (!this.requireApprovalSnapshots) return undefined;
    if (!this.digestEpochs.has(runId)) this.digestEpochs.set(runId, {});
    return this.digestEpochs.get(runId);
  }

  discard(runId: RunId): void {
    // P061：读取摘要额度随 run 终态一并释放（清理后可重新记录新文件）。
    this.readDigests.delete(runId);
    this.ownedReservations.delete(runId); // task-4：终态清理同时移除预占归属，迟到清理不会误删
    this.digestEpochs.delete(runId); // task-6 F10：代次身份随终态清理成对销毁，不引入无界终态集合
    this.pageBudgets.delete(runId); // task-7 G01：分页累计预算随终态清理成对删除，不引入无界终态集合
  }

  recorded(runId: RunId, abs: string) {
    return this.readDigests.get(runId)?.get(abs);
  }

  full(runId: RunId, abs: string): boolean {
    const map = this.readDigests.get(runId);
    return !!(this.requireApprovalSnapshots && runId && map && !map.has(abs) && map.size >= READ_DIGEST_LIMIT);
  }

  budgetError() {
    return fail("VSH_E_TOOL_FAILED", `该文件分页累计输出超过预算（${this.pageBudget} 字节），请缩小 limit 只读所需行`);
  }

  exhausted(runId: RunId, abs: string): boolean {
    const used = this.requireApprovalSnapshots && runId ? this.pageBudgets.get(runId)?.get(abs) ?? 0 : 0;
    return used >= this.pageBudget;
  }

  /** 取消、版本复核后同步提交。先查预算，再记摘要；失败不计费，跨代跳过。 */
  commitPage(runId: RunId, abs: string, epoch: object | undefined, digest: string, bytes: number) {
    if (!this.requireApprovalSnapshots || !runId || this.digestEpochs.get(runId) !== epoch) return;
    let budgets = this.pageBudgets.get(runId);
    const used = budgets?.get(abs) ?? 0;
    if (used + bytes > this.pageBudget) return this.budgetError();
    if (this.recorded(runId, abs) === undefined && !this.recordReadDigestHash(runId, abs, digest, epoch)) {
      return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
    }
    if (!budgets) {
      budgets = new Map();
      this.pageBudgets.set(runId, budgets);
    }
    budgets.set(abs, used + bytes);
  }

  /** P061：成功读取（含分页）后记录完整摘要。只在全部校验通过的成功路径调用——失败读取绝不刷新已有摘要。
   * P117：同步写入前再判一次同 run 新路径容量（并发读可全部通过入口预检），超额返回 false，
   * 不记录、不淘汰；同路径重读、无快照模式行为不变。 */
  recordReadDigest(runId: RunId | undefined, abs: string, bytes: Buffer, epochAtRead?: object): boolean {
    if (!this.requireApprovalSnapshots || !runId) return true;
    // task-6 F10：读取开始时的代次身份与当前不符（期间发生终态清理/同 ID 新代次建表）则跳过记录——
    // 迟到的读取记录不污染新代次表；两端都无代次（从未建表）时保持旧行为。
    if (this.digestEpochs.get(runId) !== epochAtRead) return true;
    return this.recordReadDigestHash(runId, abs, createHash("sha256").update(bytes).digest("hex"), epochAtRead);
  }

  /** task-7 G01：recordReadDigest 的分流式变体——整文件摘要已在流中逐块算好；同额度/同代次口径
   * （满则拒记、代次不符跳过），只记录不淘汰。 */
  private recordReadDigestHash(runId: RunId | undefined, abs: string, hex: string, epochAtRead?: object): boolean {
    if (!this.requireApprovalSnapshots || !runId) return true;
    if (this.digestEpochs.get(runId) !== epochAtRead) return true;
    let map = this.readDigests.get(runId);
    if (!map) {
      map = new Map();
      this.readDigests.set(runId, map);
    } else if (!map.has(abs) && map.size >= READ_DIGEST_LIMIT) {
      return false;
    }
    map.set(abs, hex);
    return true;
  }

  /** T1（P061 泛化）+task-4+task-6 F09/F10：提交前预占摘要额度——同步判定+置位（判定与置位之间无 await，无并发窗口）。
   * 预占与读取摘要共享 READ_DIGEST_LIMIT 总额：表缺失时按入口代次建表（空 run 并发首写不能绕过上限）；
   * 已有真实摘要或本调用自己的预占返 outcome "bound"（提交后就地更新，不占新额度）；同路径已有他人预占返 "busy"
   * ——在途写不得借用随时可能被持有者失败释放的名额，调用方在任何副作用前明确拒绝；额度满返 "full"。
   * 返回值携带本次代次身份 epoch：绑定/延迟释放须与当前代次一致才生效，旧代次提交不污染同 ID 新代次表。
   * 哨兵只是额度占位，绝不当作真实摘要。owner 为本次调用令牌；非快照模式无额度语义，恒 { outcome:"bound", epoch:undefined }。 */
  reserveDigestSlot(runId: RunId | undefined, abs: string, owner: string, entryEpoch: object | undefined): { outcome: "bound" | "full" | "busy"; epoch: object | undefined } {
    if (!this.requireApprovalSnapshots || !runId) return { outcome: "bound", epoch: undefined };
    // task-15：预占沿用入口代次——终态清理后不重建表、不触碰新代次（迟到预占按已清理处理）。
    const epoch = entryEpoch;
    let map = this.readDigests.get(runId);
    if (!map) {
      if (this.digestEpochs.get(runId) !== epoch) return { outcome: "bound", epoch };
      map = new Map();
      this.readDigests.set(runId, map);
    }
    const existing = map.get(abs);
    if (existing !== undefined && existing !== DIGEST_RESERVED) return { outcome: "bound", epoch };
    if (existing === DIGEST_RESERVED) {
      // task-6 F09：他人（或归属缺失）的同路径在途预占——明确拒绝，不放行借用；
      // 本调用自己的预占（异常重入）按已占槽处理。
      const ownedBy = this.ownedReservations.get(runId)?.get(abs);
      return { outcome: ownedBy === owner ? "bound" : "busy", epoch };
    }
    if (map.size >= READ_DIGEST_LIMIT) return { outcome: "full", epoch };
    map.set(abs, DIGEST_RESERVED);
    let owned = this.ownedReservations.get(runId);
    if (!owned) {
      owned = new Map();
      this.ownedReservations.set(runId, owned);
    }
    owned.set(abs, owner);
    return { outcome: "bound", epoch };
  }

  /** T1+task-4+task-6 F10：释放预占——代次身份不符（已发生终态清理）整体跳过，延迟释放不触碰新代次表；
   * 只删本调用置位且仍为哨兵的条目，绝不动真实摘要（并发提交可能已就地覆盖），也绝不动他人预占（归属令牌不符即跳过）。 */
  releaseDigestSlot(runId: RunId | undefined, abs: string, owner: string, epoch: object | undefined): void {
    if (!runId) return;
    if (this.digestEpochs.get(runId) !== epoch) return;
    const map = this.readDigests.get(runId);
    if (!map || map.get(abs) !== DIGEST_RESERVED) return;
    const owned = this.ownedReservations.get(runId);
    if (owned?.get(abs) !== owner) return;
    map.delete(abs);
    owned.delete(abs);
  }

  /** P061+T1+task-4+task-6 F10：自身写入成功后同步把摘要绑定到新内容——代次身份不符（同 ID 已建立新代次表）
   * 或表已被 discardApprovalVersions 清理时静默跳过，绝不重建——绑定只属原运行代次，不复活已清理状态、
   * 不污染新代次表。绑定永不失败，不误报落盘失败（已落盘成功回执保留）。 */
  bindWrittenDigest(runId: RunId | undefined, abs: string, content: string, owner: string, epoch: object | undefined): void {
    if (!this.requireApprovalSnapshots || !runId) return;
    if (this.digestEpochs.get(runId) !== epoch) return;
    const map = this.readDigests.get(runId);
    if (!map) return;
    map.set(abs, createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex"));
    this.ownedReservations.get(runId)?.delete(abs);
  }
}
