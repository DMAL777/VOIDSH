/**
 * 受限文件服务（apps/host 侧：规划 §2 规定 core 不直接调 fs，文件系统能力只在这里落地）。
 *
 * 权限模型：
 * - 只暴露白名单根；根之外一律 VSH_E_FS_OUT_OF_ROOTS；
 * - 不跟随 symlink 出根：对已存在的最近祖先做 realpath，再对目标本身 lstat；
 * - file.read 免人工批准；两个写能力必须逐次批准（由 ToolDispatcher 与 policy 完成）；
 * - 凭据类文件名无论是否在根内都拒绝读写（纵深防御，规划要求不读凭据）。判定按【路径段】做，
 *   段名先剥掉 Windows 的流别名（name:$DATA）与尾随的点/空格，再做大小写归一；
 *   把 .ssh、.npmrc 之类当目录用时，里面的文件同样拒。
 *
 * 写入语义（B2 加固，逐条对应工单）：
 * - file.read：先 open + 句柄 stat 判类型与大小，再【有界读】（只读上限 +1 字节）。
 *   上限发生在读满之前，不会因为文件很大而先把整篇搬进内存；非普通文件（目录、设备）直接拒。
 * - file.write.new：内容先落到独占暂存名（"wx"），再用 link(temp, abs) 发布。link 在目标已存在时
 *   必然 EEXIST，因此「不覆盖」由内核保证，不给先查再写留窗口；取消或失败只清【自己建的】暂存，
 *   绝不 unlink 目标路径。文件系统不支持硬链接时按失败收口，不回落到会覆盖的 rename。
 * - file.write.overwrite：只作用于【已存在】的文件（目标不存在 → VSH_E_FS_VERSION_CONFLICT，
 *   不会退化成新建）。替换前先做可恢复副本：副本用 copyFile + COPYFILE_EXCL（不把原文件整读进内存，
 *   副本名独占唯一，撞名换名）；副本写失败就不提交替换。提交前【重新按路径 lstat】，与起点比对
 *   dev / ino / mtimeMs / ctimeMs / size，任一项变了就拒（VSH_E_FS_VERSION_CONFLICT）：
 *   句柄的 stat 锁的是旧 inode，看不出目标在暂存期间被就地改写或被换成另一个文件。
 * - 暂存名的 wx 打开失败（含撞名）时不删那个名字：它不是我们建的。
 * - Windows 别名形态在路径解析处就拒（不只是凭据判定）：交替数据流 a.txt:test、尾随点 a.txt.、
 *   尾随空格名都会被系统归一成别的文件，接受它们等于允许绕过边界。
 * - 取消：两个写在每个异步步骤之后、真正提交之前都查 AbortSignal；已取消的调用不落盘。
 *
 * 边界说明（勿当成已消除）：rename 的替换是无条件的，所以最后一次 lstat 与 rename 之间仍有窄窗口
 * （TOCTOU），要彻底消掉需要文件锁或版本令牌（M1）。本模块保证的是「外部更新被无声盖掉」的概率
 * 压到一次系统调用之间，而不是数学上的不可能。
 */
import { constants, copyFile, link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import type { Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { ToolDispatcher } from "@voidsh/core";
import type { AuthorizationRequest, CallId, RunId, ToolDescriptor, VshErrorCode } from "@voidsh/contracts";
import { DirectorySourceError, ScanCancelled, isUtf8Bytes, pathSkipKind, scanList, scanSearch, splitLinesKeepEndings, withinDir } from "./file-scan.ts";
import type { SkipCounts } from "./file-scan.ts";

export interface FileToolConfig {
  /** 允许访问的目录绝对路径。M0 默认只有 workspace 内的一个 scratch 目录。 */
  roots: string[];
  /** 覆盖写之前的可恢复副本目录（在 roots 之外，避免被自己读到）。 */
  backupDir: string;
  /** 单次读取上限，防止把整篇正文塞进事件与上下文。 */
  maxReadBytes?: number;
  /**
   * P055：true = 覆盖类调用必须在复核链入口找到批准版本快照，缺失（未预取/被淘汰/被清理）即拒——
   * fail-closed。宿主构造时显式打开；直接实例化 FileTools 的既有测试保持 false（旧行为）。
   */
  requireApprovalSnapshots?: boolean;
}

/** 段名本身就是凭据（文件或目录都算）：.env、.env.local、.npmrc、.ssh/ 一类。 */
const CREDENTIAL_NAMES: readonly RegExp[] = [
  /^\.env([.-].*)?$/,
  /^\.npmrc$/,
  /^\.gitconfig$/,
  /^\.fishtalk$/,
  /^\.ssh$/,
  /^\.aws$/,
];

/** 段名以凭据类后缀结尾：*.pem、*.p12、*.key。 */
const CREDENTIAL_SUFFIXES: readonly RegExp[] = [/\.(?:pem|p12|key)$/];

/** 段名里含独立凭据词（前边界是段首或下划线，后边界是分隔标点或段尾），避免误伤 keynote 这类词。 */
const CREDENTIAL_WORDS: readonly RegExp[] = [/(?:^|_)(?:api[_-]?key|access[_-]?token|password|secret)(?:[._ -]|$)/];

export interface FileChangeNotice {
  runId: RunId;
  callId: CallId;
  kind: "created" | "replaced";
  target: string;
  bytes: number;
  recoverable: boolean;
}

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

/** P061：每个 run 的读取摘要记录上限；满后新文件拒读，不静默淘汰。 */
const READ_DIGEST_LIMIT = 128;
// task-7 G01：大文件显式分页的累计输出预算——同 run 同路径全部分页输出字节合计 ≤ 4×maxReadBytes，
// 随终态清理；有界路径（≤maxReadBytes）行为不变，不扩大全文或写入上限。
const PAGE_BUDGET_MULTIPLE = 4;
// task-8：大页扫描总上限——同一次流式读取最多扫 8×maxReadBytes 字节，防跨块超长行无限 pending。
const PAGE_SCAN_MULTIPLE = 8;

/** P117：额度拒绝固定文案（入口预检与最终记录点共用，去重）。 */
const READ_DIGEST_QUOTA_MESSAGE = `本运行已记录 ${READ_DIGEST_LIMIT} 个不同文件的读取摘要（审批快照模式），拒绝读取新文件；run 终态清理后额度释放`;
/** T1：写前预占的在途占位——永不等于任何 sha256 hex，P116/P127 护栏据此按版本不符处理（保守冲突）。 */
const DIGEST_RESERVED = "\u0000reserved";

export class FileTools {
  register(dispatcher: ToolDispatcher, readOnly = false): void {
    dispatcher.onRelease((id) => this.discardApprovalVersions(id));
    for (const descriptor of this.descriptors()) {
      const name = descriptor.name;
      if (readOnly && name !== "file.read") continue;
      const overwrite = name === "file.edit" || name === "file.write.overwrite";
      dispatcher.register({
        ...descriptor,
        resolveTarget: this.resolveTarget,
        execute: (args, ctx) => this.execute(name, args, ctx),
        ...(overwrite ? { beforeApproval: async ({ runId, callId, signal }, args) => {
          await this.captureApprovalVersion(runId, callId, args);
          if (signal.aborted) this.discardApprovalVersions(runId);
        } } : {}),
        preview: (request, args) => {
          const version = overwrite ? this.peekApprovalVersion(request.runId, request.callId) : undefined;
          return buildAuthorizationPreview(request, args, version && approvalVersionSummary(version));
        },
      });
    }
  }

  private readonly roots: string[];
  private readonly maxReadBytes: number;

  private readonly config: FileToolConfig;
  private readonly onFileChange: (notice: FileChangeNotice) => void;
  private readonly requireApprovalSnapshots: boolean;

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(config: FileToolConfig, onFileChange: (notice: FileChangeNotice) => void) {
    this.config = config;
    this.onFileChange = onFileChange;
    this.roots = config.roots.map((root) => path.resolve(root));
    this.maxReadBytes = config.maxReadBytes ?? 64 * 1024;
    this.requireApprovalSnapshots = config.requireApprovalSnapshots ?? false;
  }

  /** P055：(runId, callId) → 批准版本快照。预取时写入、执行在复核链入口消费；绝不进事件/日志。 */
  private readonly approvalVersions = new Map<string, ApprovalVersion>();

  /**
   * P061：(runId, 守卫规范路径) → 最近一次成功读取（含分页）的完整内容 SHA256。
   * 仅 requireApprovalSnapshots 模式记录；只存摘要不存正文。每 run 至多 128 个目标，
   * 满后新文件拒读（不静默淘汰）；自身成功写入后同步刷新；discardApprovalVersions 一并清理。
   */
  private readonly readDigests = new Map<string, Map<string, string>>();
  /** task-4：预占归属表（runId → abs → 调用令牌）——同路径并发预占归同一槽、只允许归属者释放。 */
  private readonly ownedReservations = new Map<string, Map<string, string>>();
  /** task-6 F10：摘要表的代次身份——与 readDigests 成对创建/销毁；旧代次的迟到提交（预占绑定、
   * 延迟释放、迟到的读取记录）遇到同 ID 新代次表时整体跳过。discardApprovalVersions 同步清理，
   * 不引入无界终态集合。 */
  private readonly digestEpochs = new Map<RunId, object>();

  /** task-7 G01：大文件分页累计输出预算（runId → abs → 已输出字节）；终态清理成对删除，迟到累加按代次守卫跳过。 */
  private readonly pageBudgets = new Map<RunId, Map<string, number>>();

  /**
   * P055：在发布 authorization_required 之前取目标版本。守卫后先 lstat，再 open("r") 做句柄 stat 身份
   * 校验与有界读取、SHA256 内容摘要（摘要只存内存、绝不外显，兼作元数据相同的等长改写的穿透兜底）；
   * 不可读记录原因，供预览展示与执行拒绝。同一 (runId, callId) 的重复抓取复用第一次快照
   * （与 dispatcher 对重复申请复用首条请求的语义一致）。条目达上限淘汰最旧：被拒/过期调用不会堆积。
   */
  async captureApprovalVersion(runId: RunId, callId: CallId, args: Record<string, unknown>): Promise<ApprovalVersion> {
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
      const abs = await this.guarded(rawPath);
      // P061：本 run 是否记录过该目标的成功读取摘要——记录过则在下面用本次快照自己算出的
      // digest 与之比对（不另开一次读取，避免两次打开之间的漂移窗口）；未读过沿用现有规则。
      const recorded = this.readDigests.get(runId)?.get(abs);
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
      if (stats.size > this.maxReadBytes) {
        version = { state: "oversized", reason: `超出 ${this.maxReadBytes} 字节上限（当前 ${stats.size} 字节）` };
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

  /** P061：成功读取（含分页）后记录完整摘要。只在全部校验通过的成功路径调用——失败读取绝不刷新已有摘要。
   * P117：同步写入前再判一次同 run 新路径容量（并发读可全部通过入口预检），超额返回 false，
   * 不记录、不淘汰；同路径重读、无快照模式行为不变。 */
  private recordReadDigest(runId: RunId | undefined, abs: string, bytes: Buffer, epochAtRead?: object): boolean {
    if (!this.requireApprovalSnapshots || !runId) return true;
    // task-6 F10：读取开始时的代次身份与当前不符（期间发生终态清理/同 ID 新代次建表）则跳过记录——
    // 迟到的读取记录不污染新代次表；两端都无代次（从未建表）时保持旧行为。
    if (this.digestEpochs.get(runId) !== epochAtRead) return true;
    let map = this.readDigests.get(runId);
    if (!map) {
      map = new Map();
      this.readDigests.set(runId, map);
    } else if (!map.has(abs) && map.size >= READ_DIGEST_LIMIT) {
      return false;
    }
    map.set(abs, createHash("sha256").update(bytes).digest("hex"));
    return true;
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

  /** task-6 F10：取/建当前代次的摘要表与代次身份（同步成对，无 await 窗口）。 */
  private ensureDigestTable(runId: RunId): { digests: Map<string, string>; epoch: object } {
    let digests = this.readDigests.get(runId);
    if (!digests) {
      digests = new Map();
      this.readDigests.set(runId, digests);
    }
    let epoch = this.digestEpochs.get(runId);
    if (!epoch) {
      epoch = {};
      this.digestEpochs.set(runId, epoch);
    }
    return { digests, epoch };
  }

  /** T1（P061 泛化）+task-4+task-6 F09/F10：提交前预占摘要额度——同步判定+置位（判定与置位之间无 await，无并发窗口）。
   * 预占与读取摘要共享 READ_DIGEST_LIMIT 总额：表缺失时经 ensureDigestTable 成对新建（空 run 并发首写不能绕过上限）；
   * 已有真实摘要或本调用自己的预占返 outcome "bound"（提交后就地更新，不占新额度）；同路径已有他人预占返 "busy"
   * ——在途写不得借用随时可能被持有者失败释放的名额，调用方在任何副作用前明确拒绝；额度满返 "full"。
   * 返回值携带本次代次身份 epoch：绑定/延迟释放须与当前代次一致才生效，旧代次提交不污染同 ID 新代次表。
   * 哨兵只是额度占位，绝不当作真实摘要。owner 为本次调用令牌；非快照模式无额度语义，恒 { outcome:"bound", epoch:undefined }。 */
  private reserveDigestSlot(runId: RunId | undefined, abs: string, owner: string, entryEpoch: object | undefined): { outcome: "bound" | "full" | "busy"; epoch: object | undefined } {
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
  private releaseDigestSlot(runId: RunId | undefined, abs: string, owner: string, epoch: object | undefined): void {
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
  private bindWrittenDigest(runId: RunId | undefined, abs: string, content: string, owner: string, epoch: object | undefined): void {
    if (!this.requireApprovalSnapshots || !runId) return;
    if (this.digestEpochs.get(runId) !== epoch) return;
    const map = this.readDigests.get(runId);
    if (!map) return;
    map.set(abs, createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex"));
    this.ownedReservations.get(runId)?.delete(abs);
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

  /** P055 终态清理：run 到达终态/被取消后，它名下的批准版本快照全部作废（防跨 run 复用与堆积）。 */
  discardApprovalVersions(runId: RunId): void {
    const prefix = `${runId}\u0000`;
    for (const key of [...this.approvalVersions.keys()]) {
      if (key.startsWith(prefix)) this.approvalVersions.delete(key);
    }
    // P061：读取摘要额度随 run 终态一并释放（清理后可重新记录新文件）。
    this.readDigests.delete(runId);
    this.ownedReservations.delete(runId); // task-4：终态清理同时移除预占归属，迟到清理不会误删
    this.digestEpochs.delete(runId); // task-6 F10：代次身份随终态清理成对销毁，不引入无界终态集合
    this.pageBudgets.delete(runId); // task-7 G01：分页累计预算随终态清理成对删除，不引入无界终态集合
  }

  /** P055：执行入口的有界内容复核——按 before.size 有界重读并算 SHA256；任何异常都按不可复核拒绝。 */
  private async digestForRecheck(abs: string, before: Stats): Promise<{ ok: true; digest: string } | { ok: false; message: string }> {
    if (before.size > this.maxReadBytes) {
      return { ok: false, message: `目标 ${before.size} 字节，超过 ${this.maxReadBytes} 字节复核上限，无法核验批准版本` };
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

  descriptors(): ToolDescriptor[] {
    const pathParam = { type: "string", description: "目标路径（相对路径按允许根解析，'.' 为根）" };
    const contentParam = { type: "string", description: "文本内容" };
    const offsetParam = { type: "integer", description: "起始行号（1 起始，含该行；缺省为 1）" };
    const limitParam = { type: "integer", description: "最多读取的行数（正整数；缺省读到文件结尾）" };
    const queryParam = { type: "string", description: "要查找的字面文本（大小写不敏感，按行匹配，仅单行；缺失/非字符串/空/NUL/孤立代理项拒绝）" };
    const schema = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
    return [
      { name: "file.read", description: "读取允许根内的文本文件（可选 offset/limit 按行取页，页内保留原文与换行；不带参数返回全文；分页期间文件被外部改动会报版本冲突，须不带分页参数重读全文后再操作）", parameters: schema({ path: pathParam, content: contentParam, offset: offsetParam, limit: limitParam }, ["path"]), capability: "file.read" },
      { name: "file.write.new", description: "创建新文本文件，目标已存在则失败；最终文件须在回读上限内", parameters: schema({ path: pathParam, content: contentParam }, ["path", "content"]), capability: "file.write.new" },
      { name: "file.write.overwrite", description: "覆盖已有文本文件，覆盖前保留可恢复副本；最终文件须在回读上限内", parameters: schema({ path: pathParam, content: contentParam }, ["path", "content"]), capability: "file.write.overwrite" },
      { name: "file.list", description: "单层列出允许根内目录（相对路径；隐藏项、node_modules、符号链接、备份与凭据类默认跳过）", parameters: schema({ path: pathParam }, ["path"]), capability: "file.read" },
      { name: "file.search", description: "在允许根内按字面文本搜索（大小写不敏感，相对路径:行号:片段）：path 为目录时递归，为单个普通文件时只搜该文件；query 仅支持单行（含 CR/LF 拒绝，跨行内容先搜一行再用 file.read offset/limit 核实）；限深度与扫描量，跳过规则同 file.list；结果不完整时不能断言项目无匹配；超出深度时用 file.list 定位子目录，再缩小 path 重搜；locate=true 为显式单文件按需定位（path 必须是单个普通文件，超过默认跳过限额的大文件也可定位）：只返回匹配行号、必要截断提示与 file.read 分页参数，不回显行内容，不递归扩大扫描", parameters: schema({ path: pathParam, query: queryParam, locate: { type: "boolean", description: "显式单文件按需定位模式：只回匹配行号与分页参数，不回显内容，不放宽默认限额" } }, ["path", "query"]), capability: "file.read" },
      // file.edit 不暴露 content：新内容只能由 oldText→newText 的字面替换产生，杜绝借编辑口注入任意正文。
      { name: "file.edit", description: "对已有文本文件做精确字面替换（oldText 必须在文件中恰好出现一次，替换按原文逐字进行、保留原始换行与缩进；命中多处时按提示用 file.read offset/limit 重读并扩展上下文至唯一，再次编辑需重新批准，不得改用覆盖绕过；文件带文件头 BOM 时 oldText/newText 不要带 BOM，oldText 以 BOM 开头且与文件开头相同会被拒绝并要求用 file.read offset=1 核实；覆盖前保留可恢复副本；最终文件须在回读上限内）", parameters: schema({ path: pathParam, oldText: { type: "string", description: "要被替换的原文（字面、大小写敏感；须在文件中恰好出现一次，逐字保留原始换行与缩进；命中多处时按提示重读并扩展上下文至唯一，不得改用覆盖绕过）" }, newText: { type: "string", description: "替换后的新文（允许为空串＝删除）" } }, ["path", "oldText", "newText"]), capability: "file.write.overwrite" },
      { name: "file.check", description: "语法检查（支持 .ts/.mts/.cts 走 TypeScript 剥离解析、.json 走 JSON.parse，tsconfig/jsconfig 类文件另附「严格 JSON 不代表配置有效」说明；排除 TypeScript 声明文件 .d.ts/.d.mts/.d.cts；同 run 内文件自上读取后变化会报版本冲突，须重读全文后再检查；检查通过或出语法诊断时记录读取基线，与分页读取共享每 run 额度，满则拒绝；只验语法、不执行代码、不查类型；JSON 末尾错误如附 file.read offset/limit，按提示重读实际末行；分隔符/闭合符错误跨行时附前后两行的 file.read 核对指引，修改后复查；长文件 Expression expected 语法错误附经校验的单行核对提示）", parameters: schema({ path: pathParam }, ["path"]), capability: "file.read" },
    ];
  }

  /** 授权摘要用的目标解析器：与执行时同一口径，否则参数摘要会漂移。 */
  // P069：path 一次取入局部、必须是自有字符串，不强转——String(args.path ?? "") 曾让数字 path:42
  // 绑成真实文件 '42'。非法值与空路径同口径 throw FileGuardError（固定文案），绝不返回可能被
  // 当作相对路径的提示字符串；执行入口另有一拒（execute 开头）。
  resolveTarget = (args: Record<string, unknown>): string => {
    let rawPath: unknown;
    try {
      rawPath = Object.hasOwn(args, "path") ? args.path : undefined;
    } catch {
      // getter 抛出同样按固定文案拒绝，不透传原生错误。
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "path 缺失或非字符串");
    }
    if (typeof rawPath !== "string") throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "path 缺失或非字符串");
    return this.absolute(rawPath);
  };

  async execute(
    name: string,
    args: Record<string, unknown>,
    // signal 由 ToolDispatcher 透传（core/tools.ts 已经带上），取消必须在提交之前起效。
    ctx: { runId: RunId; callId: CallId; signal?: AbortSignal },
  ): Promise<{ ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode }> {
    const fail = (code: VshErrorCode, message: string) => ({ ok: false as const, content: message, summary: message, errorCode: code });
    const cancelled = () => ctx.signal?.aborted === true;
    // task-14：快照运行在第一个 await 前建立唯一代次身份（含只读首轮）——修复「未初始化 epoch 与
    // 清理后 epoch 同为 undefined 无法区分」导致的迟到提交复活摘要/预算表。清理后同 ID 新操作
    // 重建干净新代表；不留永久墓碑（对象身份即代次，不记录死亡代次集合）。
    if (this.requireApprovalSnapshots && !this.digestEpochs.has(ctx.runId)) {
      this.digestEpochs.set(ctx.runId, {});
    }
    // task-15：第一个 await 前把代次保存到局部常量——read/check/locate/写预占全部分支沿用这份入口
    // 快照，不在各分支重新捕获；终态清理不重建表、不触碰新代次。
    const runEpoch = this.requireApprovalSnapshots ? this.digestEpochs.get(ctx.runId) : undefined;
    // P069：path 一次取入局部（await 前取值，此后只复用 rawPath）、必须是自有字符串——
    // String(args.path ?? "") 曾让数字 path:42 误读真实文件 '42'。取值与校验都在既有 try 内：
    // args.path 属性 getter 抛出也走 P059 兜底（固定文案、不透传原生错误）；非法值按
    // FileGuardError 拒绝，保持原路径错误码 VSH_E_FS_OUT_OF_ROOTS（回归 coding-tools.test.ts:281）。
    // 空串仍是 string，既有空路径语义不变。
    let rawPath = "";
    let abs = "";
    try {
      const rp: unknown = Object.hasOwn(args, "path") ? args.path : undefined;
      if (typeof rp !== "string") throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "path 缺失或非字符串");
      rawPath = rp;
      abs = await this.guarded(rp);
    } catch (error) {
      // P059：只有 FileGuardError 的文案是自有固定中文；其他任何错误一律固定兜底，
      // 不透传原生 message（可能含绝对路径）。错误码语义不变。
      const code = error instanceof FileGuardError ? error.code : "VSH_E_FS_OUT_OF_ROOTS";
      return fail(code, error instanceof FileGuardError ? error.message : "路径校验失败");
    }

    try {
      switch (name) {
        case "file.read": {
          const epochAtRead = runEpoch; // task-15：沿用入口代次快照（task-6 F10：迟到记录不污染同 ID 新代次表）
          // P061：审批快照模式下每 run 的读取摘要额度（128 个不同目标）；满后拒读新文件，不静默淘汰。
          if (this.requireApprovalSnapshots && ctx.runId) {
            const recordedMap = this.readDigests.get(ctx.runId);
            if (recordedMap && !recordedMap.has(abs) && recordedMap.size >= READ_DIGEST_LIMIT) {
              return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P117：文案与最终记录点共用
            }
          }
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
          type ReadOutcome = { kind: "fail"; message: string; code?: VshErrorCode } | { kind: "ok"; bytes: Buffer; total: number; stats: Stats } | { kind: "ok-stream"; digest: string; page: string; pageBytes: number; totalLines: number; stats: Stats };
          let outcome: ReadOutcome = { kind: "fail", message: "调用已取消" };
          try {
            if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
            const info = await handle.stat();
            if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
            if (!info.isFile()) {
              outcome = { kind: "fail", message: "目标不是普通文件（目录或设备），拒绝读取" };
            } else if (info.size > this.maxReadBytes && !paged) {
              outcome = { kind: "fail", message: `文件 ${info.size} 字节，超过 ${this.maxReadBytes} 字节读取上限` };
            } else if (info.size > this.maxReadBytes) {
              // task-7 G01：大文件显式分页——单次有界流式读取：整文件逐块 SHA256（与全文摘要同口径），
              // 只累积请求行窗（每块 ≤maxReadBytes，页输出受累计预算约束），严格 UTF-8（TextDecoder
              // fatal+stream，跨块多字节安全），NUL 全段拒，换行逐字保留（\r\n / \r），逐块查取消，
              // close 后照旧身份复核；不扩大全文或写入上限。
              const budget = PAGE_BUDGET_MULTIPLE * this.maxReadBytes;
              const used = this.requireApprovalSnapshots && ctx.runId ? this.pageBudgets.get(ctx.runId)?.get(abs) ?? 0 : 0;
              const budgetMsg = `该文件分页累计输出超过预算（${budget} 字节），请缩小 limit 只读所需行`;
              if (used >= budget) {
                outcome = { kind: "fail", message: budgetMsg };
              } else {
                // task-9：页外行流式丢弃（不累积、不受页内超限影响——第一行 70000 字节也能量页读取
                // 第二行）；页内行进入 pending 并受单页正文上限约束，超限拒绝。整文件仍逐块校验
                // 摘要/编码/NUL，扫描总量封顶；单次正文 ≤ maxReadBytes。
                // task-15：单页上限不再按剩余预算钳制——剩余预算不足在提交阶段拒绝，与单页超限区分。
                const maxPageBytes = this.maxReadBytes;
                const maxScan = PAGE_SCAN_MULTIPLE * this.maxReadBytes;
                const CHUNK = this.maxReadBytes;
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
                  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
                  const buf = Buffer.allocUnsafe(Math.min(CHUNK, info.size - pos));
                  const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
                  if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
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
                if (failed !== null) outcome = { kind: "fail", message: failed };
                else outcome = { kind: "ok-stream", digest: hash.digest("hex"), page: pending, pageBytes, totalLines, stats: info };
              }
            } else {
              // 有界读：最多取上限 +1 字节，多出来的那一字节用来抓「stat 之后文件被长大」。
              const buffer = Buffer.alloc(this.maxReadBytes + 1);
              let total = 0;
              while (total < buffer.length) {
                const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
                // P082 复核：read 返回后立即查取消（finally 自会关闭句柄）——
                // EOF/填满当轮取消也直接返，不再进入后续编码扫描。
                if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
                if (bytesRead === 0) break;
                total += bytesRead;
              }
              if (total > this.maxReadBytes) {
                outcome = { kind: "fail", message: `文件读取超过 ${this.maxReadBytes} 字节读取上限` };
              } else if (total !== info.size) {
                // P085：超限诊断优先之后，提前 EOF/读期间长度变动＝没读全——旧逻辑把截断
                // 文本当成功返回全文/分页；现按版本冲突拒绝，固定安全提示重读。
                outcome = { kind: "fail", code: "VSH_E_FS_VERSION_CONFLICT", message: "文件在读取期间长度发生变动，请重新读取后再试" };
              } else {
                // P062：全段 NUL（二进制）与非法 UTF-8 都在读取处明确拒绝——search/edit/check 同一口径，
                // NUL 检查在分页切片之前，页外含 NUL 同样拒绝；绝不静默替换成 U+FFFD。
                const bytes = buffer.subarray(0, total);
                if (bytes.includes(0)) {
                  outcome = { kind: "fail", message: "目标含 NUL 字符（二进制），拒绝读取" };
                } else if (!isUtf8Bytes(bytes)) {
                  outcome = { kind: "fail", message: "目标不是合法 UTF-8 文本，拒绝读取：请核对文件编码并转换为 UTF-8 后重试" };
                } else {
                  outcome = { kind: "ok", bytes, total, stats: info };
                }
              }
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
              const recorded = this.readDigests.get(ctx.runId)?.get(abs);
              if (recorded !== undefined && recorded !== outcome.digest) {
                return fail("VSH_E_FS_VERSION_CONFLICT", "分页期间文件已变化，请不带 offset 和 limit 重新读取全文后再操作");
              }
              // task-14：最后 await（身份复核 lstat）之后、提交摘要与预算之前同步复核取消——
              // lstat 返回期间 abort 也须报 VSH_E_ENGINE_CANCELLED，不提交。
              if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
              // task-13：最后 await（身份复核）之后同步复核运行代次、当前已用+本次 UTF8 长度≤预算、
              // 已有摘要与额度，再无 await 一起提交摘要和预算；拒绝无副作用（先预算后摘要），
              // 跨代不提交，首读也计费。
              const epochOk = this.requireApprovalSnapshots && this.digestEpochs.get(ctx.runId) === epochAtRead;
              if (epochOk) {
                const limitNow = PAGE_BUDGET_MULTIPLE * this.maxReadBytes;
                let bm = this.pageBudgets.get(ctx.runId);
                const usedNow = bm?.get(abs) ?? 0;
                if (usedNow + outcome.pageBytes > limitNow) {
                  return fail("VSH_E_TOOL_FAILED", `该文件分页累计输出超过预算（${limitNow} 字节），请缩小 limit 只读所需行`);
                }
                if (recorded === undefined && !this.recordReadDigestHash(ctx.runId, abs, outcome.digest, epochAtRead)) {
                  return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
                }
                if (!bm) {
                  bm = new Map();
                  this.pageBudgets.set(ctx.runId, bm);
                }
                bm.set(abs, usedNow + outcome.pageBytes);
              }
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
            if (!this.recordReadDigest(ctx.runId, abs, bytes, epochAtRead)) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P061+P117：成功才记录；超额拒绝且不返正文、不记录、不淘汰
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
            const recorded = this.readDigests.get(ctx.runId)?.get(abs);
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
          if (!skipDigestRecord && !this.recordReadDigest(ctx.runId, abs, bytes, epochAtRead)) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P061+P116+P117：无摘要才记录，摘要相同跳过；超额拒绝且不返正文
          // 模型只看得到 content：行号范围与续读指引（下一页 offset=N 或已到结尾）放头一行，
          // 之后是原文原样（含换行），拼回去不丢字符；不附加任何模型不可见的自由字段。
          const header = `第 ${startLine}-${endLine} 行 / 共 ${lines.length} 行，${atEnd ? "已到结尾" : `下一页 offset=${endLine + 1}`}\n`;
          return {
            ok: true,
            content: header + lines.slice(startLine - 1, endLine).join(""),
            summary: `读取 ${path.basename(abs)}（${total} 字节，第 ${startLine}-${endLine} 行 / 共 ${lines.length} 行）`,
          };
        }
        case "file.write.new": {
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
          if (newBytes > this.maxReadBytes) {
            return fail("VSH_E_TOOL_FAILED", `写入结果 ${newBytes} 字节，超过 ${this.maxReadBytes} 字节回读上限，未写入`);
          }
          // task-4：mkdir 前预占——额度满时在提交前失败且零副作用（不留孤儿目录、不静默漏记）；
          // 与读取摘要共享 READ_DIGEST_LIMIT 总额，空 run 并发首写不能绕过上限。
          const slot = this.reserveDigestSlot(ctx.runId, abs, ctx.callId, runEpoch); // task-6 F10+task-15：预占沿用入口代次，随绑定/释放传递
          if (slot.outcome === "full") return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
          if (slot.outcome === "busy") return fail("VSH_E_TOOL_FAILED", "同一文件已有写入正在进行，请待其结束后重试"); // task-6 F09
          let bound = false;
          try {
            await mkdir(path.dirname(abs), { recursive: true });
            // P089：mkdir 成功后若已取消，直接返回——不再开 wx（temp 未建，无需清理）。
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
            this.bindWrittenDigest(ctx.runId, abs, content, ctx.callId, slot.epoch); // P061+T1+P129+F10：提交成功后按预占代次绑定摘要，再发变更通知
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
            if (!bound) this.releaseDigestSlot(ctx.runId, abs, ctx.callId, slot.epoch);
          }
        }
        // edit 与 overwrite 共享同一条完整写入路径：edit 先把 oldText→newText 的唯一
        // 字面替换算成 content，再落入同一个 before→备份→暂存→提交前复核→rename 流程。
        // 禁止递归 execute（那会在两次 execute 之间再开一个外部修改窗口）。
        case "file.edit":
        case "file.write.overwrite": {
          const isEdit = name === "file.edit";
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖");
          // 起点身份取【路径】的 lstat，不取句柄的 stat：句柄锁的是旧 inode，
          // 目标在暂存期间被换成另一个文件（或就地改写）时，旧句柄看不出来。
          let before;
          try {
            before = await lstat(abs);
          } catch (error) {
            if (isErrno(error, "ENOENT")) {
              return fail("VSH_E_FS_VERSION_CONFLICT", isEdit ? "目标不存在：file.edit 只作用于已存在的文件，新建请用 file.write.new" : "覆盖写只作用于已存在的文件：目标不存在，请改用新建");
            }
            throw error;
          }
          if (!before.isFile()) {
            return fail("VSH_E_TOOL_FAILED", `目标不是普通文件（目录或设备），拒绝${isEdit ? "编辑" : "覆盖"}`);
          }
          // P055：批准版本绑定校验——原复核链入口。批准后目标被外部改动（哪怕 oldText 仍唯一命中）
          // 立即拒绝，绝不静默覆盖。requireApprovalSnapshots=true（宿主）时快照缺失即拒（fail-closed）；
          // 旧行为兼容仅限显式 false 的直接实例化（既有单测）。
          const approvalKey = `${ctx.runId}\u0000${ctx.callId}`;
          const approved = this.approvalVersions.get(approvalKey);
          this.approvalVersions.delete(approvalKey);
          if (approved === undefined) {
            if (this.requireApprovalSnapshots) {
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
          let content: string;
          if (isEdit) {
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
            const read = await this.readTextBounded(abs, before, "编辑", cancelled);
            // P087：调用点 await 之后取消优先于失败映射——取消即返，不再进入备份/替换。
            if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
            if (!read.ok) return fail(read.code, read.message);
            // P114：BOM 歧义——file.read 第一页保留 BOM，oldText 带头部 BOM 且其正文与文件开头相同时，
            // 无法区分指文件头还是内部同文；在任何匹配前拒绝，不回显、不自动剥 BOM。内部目标（正文与开头不匹配）仍可编辑。
            if (read.hasBom && (oldText as string).startsWith("\uFEFF") && read.text.startsWith((oldText as string).slice(1))) {
              return fail("VSH_E_TOOL_FAILED", "oldText 以文件头 BOM 开头且正文与文件开头相同，无法判定指文件头还是内部同文，未做修改；请用 file.read offset=1 核实位置：编辑文件开头时 oldText/newText 不要带文件头 BOM，目标是内部同文时请扩展上下文使其唯一后重试（重试需重新批准）");
            }
            // P060：字面计数含重叠（"aa" 在 "aaa" 里算 2 处），仍严格唯一才放行。
            // 0 处/多处都拒；多处只回最早两处的起始行号（分行与 file.read 分页同一实现），
            // 不含任何正文。
            const hitOffsets: number[] = [];
            for (let idx = read.text.indexOf(oldText as string); idx !== -1; idx = read.text.indexOf(oldText as string, idx + 1)) {
              hitOffsets.push(idx);
              if (hitOffsets.length === 2) break;
            }
            if (hitOffsets.length === 0) {
              // P067：零命中且 oldText 含换行——只做换行符归一诊断，不自动改写、不影响精确命中路径：
              // 归一后恰好一处候选时，仅回行号坐标（不含正文），提示可能只差换行符，并给出
              // file.read offset/limit 覆盖候选起始至末行；无唯一候选（0 或多处，含重叠）保持原错误。
              // 长度先限：归一只缩不增（每处 CRLF/CR 归一为一个 \n），oldText 超原文 2 倍长必无归一匹配。
              if (/[\r\n]/.test(oldText as string) && (oldText as string).length <= 2 * read.text.length) {
                const normText = read.text.replace(/\r\n?/g, "\n");
                const normOld = (oldText as string).replace(/\r\n?/g, "\n");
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
              const endOf1 = lineOf(hitOffsets[0]! + (oldText as string).length - 1);
              const endOf2 = lineOf(hitOffsets[1]! + (oldText as string).length - 1);
              return fail("VSH_E_TOOL_FAILED", `oldText 命中多处（含重叠），未做修改：前两处位于第 ${l1}、${l2} 行；请扩展上下文使其唯一，按命中分别读取：file.read offset=${l1} limit=${endOf1 - l1 + 1}，file.read offset=${l2} limit=${endOf2 - l2 + 1}（重试需重新批准）`);
            }
            content = `${read.hasBom ? "\uFEFF" : ""}${read.text.replace(oldText as string, () => newText as string)}`;
          } else {
            // P068：覆盖写同样要求 content 显式在场且为字符串（与新建同口径，不强转）——
            // 缺失/继承/非字符串不得当空串清空目标。校验位于建备份之前，失败零写副作用；
            // 版本快照消费与权限顺序保持原状。
            // P080：自有字段仅读一次入局部（与新建同口径）——校验与落盘共用同一值。
            const rawContent = Object.hasOwn(args, "content") ? args.content : undefined;
            if (typeof rawContent !== "string") {
              return fail("VSH_E_TOOL_FAILED", "content 必填且必须是字符串（显式空串合法）：缺失、继承或非字符串一律拒绝");
            }
            content = rawContent;
            // P062：覆盖写的 content 同样拒绝 NUL 与孤立代理项（edit 分支的 oldText/newText 已在参数校验处拒绝）。
            if (content.includes("\u0000")) return fail("VSH_E_TOOL_FAILED", "content 不得含 NUL 字符");
            if (hasLoneSurrogate(content)) {
              return fail("VSH_E_TOOL_FAILED", "content 含孤立代理项（未配对的字符或 emoji 半体），拒绝写入：不做静默替换、不拆半");
            }
          }
          // P108：最终内容（含 BOM 与换行）UTF-8 字节超回读上限即拒、恰满放行——置于建备份前，拒绝零副作用；审批快照/取消/原校验优先级不变。
          const finalBytes = Buffer.byteLength(content);
          if (finalBytes > this.maxReadBytes) {
            return fail("VSH_E_TOOL_FAILED", `写入结果 ${finalBytes} 字节，超过 ${this.maxReadBytes} 字节回读上限，未写入`);
          }
          // T1+task-4：写入成功必须绑定版本——建备份前预占额度（同步判定+置位，无并发窗口，与读取摘要共享总额）；
          // 额度满则提交前失败（不静默漏记、不提交后误报）；含备份抛错在内的全部失败出口由 finally 统一释放。
          const slot = this.reserveDigestSlot(ctx.runId, abs, ctx.callId, runEpoch); // task-6 F10+task-15：预占沿用入口代次，随绑定/释放传递
          if (slot.outcome === "full") return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
          if (slot.outcome === "busy") return fail("VSH_E_TOOL_FAILED", "同一文件已有写入正在进行，请待其结束后重试"); // task-6 F09
          // 先落可恢复副本（复制而非整读；副本名独占唯一），再替换：中途失败时原内容仍在。
          let bound = false;
          try {
            const backup = await this.createBackup(abs, ctx.runId);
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
            this.bindWrittenDigest(ctx.runId, abs, content, ctx.callId, slot.epoch); // P061+T1+P129+F10：提交成功后按预占代次绑定摘要，再发变更通知（连续编辑不被自己的写入阻塞）
            bound = true;
            return this.notifyAfterCommit(
              { runId: ctx.runId, callId: ctx.callId, kind: "replaced", target: abs, bytes: Buffer.byteLength(content), recoverable: true },
              `已写入 ${abs}`,
              `${isEdit ? "编辑" : "覆盖"} ${path.basename(abs)}（副本已保留）`,
            );
          } finally {
            // task-4：提交前全部失败出口（含 createBackup 抛错/同步异常）统一释放预占；
            // 绑定成功后不释放，迟到清理也不会误删真实摘要。
            if (!bound) this.releaseDigestSlot(ctx.runId, abs, ctx.callId, slot.epoch);
          }
        }
        case "file.list": {
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
          let info;
          try {
            info = await lstat(abs);
          } catch {
            return fail("VSH_E_TOOL_FAILED", "路径不存在");
          }
          if (!info.isDirectory()) return fail("VSH_E_TOOL_FAILED", "file.list 只作用于目录");
          // P066：显式目录入口先过统一守卫（原始路径链接检查 + 跳过分类/备份目录 + realpath 排除项）再枚举。
          const gate = await this.entryGate(rawPath, abs, true, ctx.signal);
          if (gate !== null) return fail(gate.errorCode, gate.message);
          let res;
          try {
            res = await scanList(abs, { guard: (entry) => this.guarded(entry), signal: ctx.signal, limits: { maxFileBytes: this.maxReadBytes }, backupDir: this.config.backupDir });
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
        case "file.search": {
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
          // P065 退修：复用 matchingRoot（Windows 大小写归一；匹配不到 fail closed），
          // 不再用大小写敏感的 roots.find——否则 relRoot 为空会连累祖先检查。
          let rootOf: string;
          try {
            rootOf = this.matchingRoot(abs);
          } catch {
            return fail("VSH_E_FS_OUT_OF_ROOTS", "路径不在允许根内");
          }
          const relRoot = path.relative(rootOf, abs).split(path.sep).join("/");
          // P065：目录照旧递归；单个普通文件只搜它自己——scanSearch 的 single 分支沿用同一套
          // 守卫（跳过分类/备份目录/符号链接/凭据）、有界读取、逐行匹配、输出预算与取消。
          // rel 传「允许根相对全路径」：single 守卫按此逐段查祖先（node_modules/dist/.hidden/备份形态），
          // 不只看文件名。
          const single = info.isFile() ? { abs, rel: relRoot === "" ? path.basename(abs) : relRoot } : undefined;
          if (!single && !info.isDirectory()) return fail("VSH_E_TOOL_FAILED", "file.search 只作用于目录或普通文件");
          // P066：单文件与目录入口统一过 entryGate——原始路径逐级查链接（含取消）；
          // 目录再逐段与按 realpath 化 abs 全路径查跳过分类/备份目录（防 Windows 短名别名）；
          // 单文件的末段分类与备份目录拦截仍由 scanSearch single 分支承担，未扫描语义不变。
          const gate = await this.entryGate(rawPath, abs, info.isDirectory(), ctx.signal);
          if (gate !== null) return fail(gate.errorCode, gate.message);
          // task-11：显式单文件按需定位模式——不放宽任何默认限额、不递归扩大扫描；沿用大页扫描
          // 硬上限（PAGE_SCAN_MULTIPLE）、run 摘要/代次与配额；只给匹配行号、必要截断提示与分页参数，
          // 不回显行内容；全文 UTF-8 fatal/NUL/取消/换版（扫描中身份复核+摘要绑定）保护。
          if (args.locate === true) {
            if (!info.isFile()) return fail("VSH_E_TOOL_FAILED", "定位模式只支持单个普通文件（path 必须是文件）");
            // task-12：locate 仅豁免「超大」一项——其余跳过分类（隐藏/备份/dist/node_modules/凭据）
            // 与备份目录拦截沿用默认策略（scanSearch single 分支同口径 pathSkipKind/withinDir）。
            const relForSkip = relRoot === "" ? path.basename(abs) : relRoot;
            const skipKind = pathSkipKind(relForSkip);
            if (skipKind !== null && skipKind !== "oversized") {
              return fail("VSH_E_TOOL_FAILED", "目标文件属默认跳过分类，定位模式仅豁免大小限制，拒绝定位");
            }
            if (this.config.backupDir !== undefined && withinDir(abs, this.config.backupDir)) {
              return fail("VSH_E_TOOL_FAILED", "目标位于备份目录，定位模式不豁免，拒绝定位");
            }
            // 累计预算：locate 输出同样计入同 run+path 预算（与大页分页同口径，进入扫描前先核）。
            const locateBudget = PAGE_BUDGET_MULTIPLE * this.maxReadBytes;
            const usedBudget = this.requireApprovalSnapshots && ctx.runId ? this.pageBudgets.get(ctx.runId)?.get(abs) ?? 0 : 0;
            if (usedBudget >= locateBudget) {
              return fail("VSH_E_TOOL_FAILED", `该文件分页累计输出超过预算（${locateBudget} 字节），请缩小 limit 只读所需行`);
            }
            const epochAtRead = runEpoch; // task-15：沿用入口代次快照
            const q = query.toLowerCase();
            const maxScan = PAGE_SCAN_MULTIPLE * this.maxReadBytes;
            const CHUNK = this.maxReadBytes;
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
                    if (hits.length < MAX_HITS) hits.push({ line: totalLines, oversized: Buffer.byteLength(line) > this.maxReadBytes });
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
                  if (hits.length < MAX_HITS) hits.push({ line: totalLines, oversized: Buffer.byteLength(pending) > this.maxReadBytes });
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
              out.push(`分页读取：${hits.slice(0, 5).map((h) => `file.read offset=${h.line} limit=1`).join("；")}${hits.length > 5 ? "；其余按行号 offset 读取" : ""}`);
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
              const recorded = this.readDigests.get(ctx.runId)?.get(abs);
              if (recorded !== undefined && recorded !== digestHex) {
                return fail("VSH_E_FS_VERSION_CONFLICT", "定位期间文件已变化，请重新定位或先读取全文核对");
              }
              const epochOk = this.requireApprovalSnapshots && this.digestEpochs.get(ctx.runId) === epochAtRead;
              if (epochOk) {
                const usedNow = this.pageBudgets.get(ctx.runId)?.get(abs) ?? 0;
                if (usedNow + Buffer.byteLength(content) > locateBudget) {
                  return fail("VSH_E_TOOL_FAILED", `该文件分页累计输出超过预算（${locateBudget} 字节），请缩小 limit 只读所需行`);
                }
                if (recorded === undefined && !this.recordReadDigestHash(ctx.runId, abs, digestHex, epochAtRead)) {
                  return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE);
                }
                let bm = this.pageBudgets.get(ctx.runId);
                if (!bm) {
                  bm = new Map();
                  this.pageBudgets.set(ctx.runId, bm);
                }
                bm.set(abs, usedNow + Buffer.byteLength(content));
              }
            }
            return { ok: true, content, summary: `定位 ${path.basename(abs)}（匹配 ${hits.length} 处）` };
          }
          let res;
          try {
            res = await scanSearch(abs, query, { guard: (entry) => this.guarded(entry), signal: ctx.signal, limits: { maxFileBytes: this.maxReadBytes }, backupDir: this.config.backupDir, single });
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
          if (res.skipped.tooDeep > 0) notes.push("可用 file.list 逐层定位，再对目标子目录调用 file.search");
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
        case "file.check": {
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
          const ext = path.extname(abs).toLowerCase();
          // 只做这两类纯解析；其余扩展名一律不验——尤其不能把 TS 语法当 JS 验（没有安全的 JS 解析出口，也不引入依赖）。
          if (ext !== ".ts" && ext !== ".mts" && ext !== ".cts" && ext !== ".json") {
            return fail("VSH_E_TOOL_FAILED", "file.check 目前只支持 .ts/.mts/.cts（TypeScript 语法剥离）与 .json（JSON.parse）");
          }
          let info;
          try {
            info = await lstat(abs);
          } catch {
            return fail("VSH_E_TOOL_FAILED", "路径不存在");
          }
          if (!info.isFile()) return fail("VSH_E_TOOL_FAILED", "目标不是普通文件（目录或设备），拒绝检查");
          // 有界读取与 file.edit 共用同一方法（句柄身份对比 lstat 快照、上限+1 字节、全段 NUL 拒、BOM 手动剥离）。
          const epochAtCheck = runEpoch; // task-15：沿用入口代次快照（task-6 F10：检查基线迟到不污染）
          const read = await this.readTextBounded(abs, info, "检查", cancelled);
          // P087：调用点 await 之后取消优先于失败映射。
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
          if (!read.ok) return fail(read.code, read.message);
          // P112：声明文件（.d.ts/.d.mts/.d.cts）只有类型声明，transform 会当普通源码误判；固定文案拒绝，不进 transform。
          if (/\.d\.(ts|mts|cts)$/i.test(abs)) {
            return fail("VSH_E_TOOL_FAILED", "当前检查器不支持 TypeScript 声明文件，无法判定语法是否正确，不要据此改写文件");
          }
          // P127：同 run 同 abs 已有读取摘要时，解析前复核原字节（hasBom 补回 BOM + text 重编码）——
          // 读取后外部换版则旧判定失效；不同报版本冲突，不返正文、不刷新或新增摘要。
          // 未读过照常直接检查；自身写入后的摘要刷新与原权限不受影响。
          if (ctx.runId) {
            const recorded = this.readDigests.get(ctx.runId)?.get(abs);
            if (recorded !== undefined) {
              const original = read.hasBom ? `\uFEFF${read.text}` : read.text;
              if (createHash("sha256").update(Buffer.from(original, "utf8")).digest("hex") !== recorded) {
                return fail("VSH_E_FS_VERSION_CONFLICT", "文件自上次读取后已变化，请不带 offset 和 limit 重新读取全文后再检查");
              }
            }
          }
          // P128：检查基线——开启快照且同 run 同 abs 无摘要时，以含 BOM 原字节调用同步 recordReadDigest；
          // 仅在检查成功或确实 SyntaxError 生成诊断前记录（非 SyntaxError 检查器故障不新增摘要）。
          // 额度与 read 共享：满则返 false→失败无诊断、不淘汰；已有摘要不覆盖；声明文件/冲突等拒绝不占；
          // 非快照模式维持现状（recordReadDigest 内部亦短路）。
          const recordBaseline = (): boolean => {
            if (!this.requireApprovalSnapshots || !ctx.runId) return true;
            if (this.readDigests.get(ctx.runId)?.has(abs)) return true;
            const bytes = Buffer.from(read.hasBom ? `\uFEFF${read.text}` : read.text, "utf8");
            return this.recordReadDigest(ctx.runId, abs, bytes, epochAtCheck);
          };
          if (ext === ".json") {
            // task-6 G03：tsconfig/jsconfig 类文件允许行注释等扩展——严格 JSON 通过不代表配置有效，
            // JSON 报错也不代表配置无效；只附固定说明，不放宽普通 JSON 的解析。
            const configNote = /^(tsconfig|jsconfig).*\.json$/i.test(path.basename(abs))
              ? "该文件属 tsconfig/jsconfig 类配置，允许行注释等扩展；严格 JSON 结果不代表配置有效，勿据此改写"
              : "";
            try {
              JSON.parse(read.text);
            } catch (error) {
              // P124：仅 SyntaxError 走原 syntaxDiag；其他故障（如 RangeError）固定文案，不改写文件。
              if (!(error instanceof SyntaxError)) return fail("VSH_E_TOOL_FAILED", "JSON 检查器异常，无法判定语法，不要据此改写文件"); // P128：检查器故障不占基线
              if (!recordBaseline()) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P128：满则失败无诊断
              const msg = syntaxDiag("JSON 语法错误", error, read.text);
              return fail("VSH_E_TOOL_FAILED", configNote === "" ? msg : `${msg}；${configNote}`);
            }
            if (!recordBaseline()) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P128：成功也建立基线
            return { ok: true, content: `${path.basename(abs)}：JSON 语法有效。注意：只验语法，不代表结构符合任何约定。${configNote}`, summary: `检查 ${path.basename(abs)}（JSON 语法通过）` };
          }
          // transform 模式做纯剥离/转译，不执行被检代码、不解析依赖。
          try {
            stripTypeScriptTypes(read.text, { mode: "transform" });
          } catch (error) {
            // P124：仅 SyntaxError 走原 syntaxDiag；其他故障（如 RangeError）固定文案，不改写文件。
            // P125：白名单 Expression expected 且严格校验通过时，追加固定单行核对提示（不回显栈/列号）。
            if (!(error instanceof SyntaxError)) return fail("VSH_E_TOOL_FAILED", "TypeScript 检查器异常，无法判定语法，不要据此改写文件"); // P128：检查器故障不占基线
            if (!recordBaseline()) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P128：满则失败无诊断
            return fail("VSH_E_TOOL_FAILED", syntaxDiag("TypeScript 语法错误", error) + (tsSyntaxLineHint(error, read.text) ?? ""));
          }
          if (!recordBaseline()) return fail("VSH_E_TOOL_FAILED", READ_DIGEST_QUOTA_MESSAGE); // P128：成功也建立基线
          return { ok: true, content: `${path.basename(abs)}：TypeScript 语法检查通过。注意：只验语法（类型剥离解析），不查类型、不解析依赖、不执行代码。`, summary: `检查 ${path.basename(abs)}（TS 语法通过）` };
        }
        default:
          return fail("VSH_E_TOOL_UNKNOWN", "未注册的文件工具");
      }
    } catch (error) {
      // P088：file.read 抛错（open/stat/read 异常，含异常后关闭期间取消）且已取消——取消优先返
      // VSH_E_ENGINE_CANCELLED；仅限只读工具，写操作与其他工具不受影响，原安全诊断保留。
      if (name === "file.read" && cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      // P059：只回传 errno 白名单映射出的固定中文安全诊断；原生路径、error.name/message/stack
      // 与白名单外的 code 一律不透传（守卫拒绝有上面的专用分支，不落到这里）。
      return fail("VSH_E_TOOL_FAILED", safeDiag(error));
    }
  }

  /**
   * 有界读文本（file.edit 与 file.check 共用）：调用方先按【路径】lstat 得 before，
   * 这里开句柄后先比对身份（lstat→open 之间被换掉/改写就拒），再上限+1 字节抓增长；
   * 全段 NUL 即拒二进制；严格 UTF-8 校验（isUtf8Bytes）、非法 UTF-8 拒；BOM 只手动剥第一个，
   * 后续 BOM 用 Buffer.toString 解码原样保留（P062，编辑逐字节保真）。verb 只用于失败文案。
   */
  private async readTextBounded(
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
      } else if (info.size > this.maxReadBytes) {
        result = { ok: false, code: "VSH_E_TOOL_FAILED", message: `文件 ${info.size} 字节，超过 ${this.maxReadBytes} 字节上限` };
      } else {
        const buffer = Buffer.alloc(this.maxReadBytes + 1);
        let total = 0;
        while (total < buffer.length) {
          const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
          if (cancelled()) return failCancelled(); // 每轮 read 后立即查：取消当轮即返，不再补读
          if (bytesRead === 0) break;
          total += bytesRead;
        }
        // 超限诊断保持优先。
        if (total > this.maxReadBytes) {
          result = { ok: false, code: "VSH_E_TOOL_FAILED", message: `文件读取超过 ${this.maxReadBytes} 字节上限` };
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

  /** 覆盖前的可恢复副本：复制而不整读，名字独占唯一，失败不留下我们的半成品。 */
  private async createBackup(abs: string, runId: RunId): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = path.join(this.config.backupDir, runId);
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

  private absolute(raw: string): string {
    if (!raw) throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "路径为空");
    const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.join(this.roots[0]!, path.normalize(raw));
    assertNoWindowsAlias(abs);
    this.assertNotCredential(abs);
    return abs;
  }

  private assertNotCredential(abs: string): void {
    if (abs.split(/[\\/]/).some((segment) => segment !== "" && looksCredential(segment))) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "凭据与密钥类路径不可访问");
    }
  }

  private async guarded(raw: string): Promise<string> {
    // P062：路径里的孤立代理项会被文件系统映射成 U+FFFD、可能误选别的文件——入口处先拒。
    // 读取/写入/列表/搜索与审批快照（captureApprovalVersion）都经这里，单点全覆盖。
    if (hasLoneSurrogate(raw)) {
      throw new FileGuardError("VSH_E_TOOL_FAILED", "路径含孤立代理项（未配对的字符或 emoji 半体），拒绝访问：请修正路径");
    }
    const abs = this.absolute(raw);
    const root = this.matchingRoot(abs);
    // 逐级确认：已存在的最近祖先经 realpath 后仍在根内，且目标本身不是 symlink。
    const anchor = await nearestExisting(abs);
    const resolvedAnchor = await realpath(anchor);
    const resolvedRoot = await realpath(root);
    if (!within(resolvedAnchor, resolvedRoot)) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "路径经符号链接解析后超出允许根");
    }
    try {
      const info = await lstat(abs);
      if (info.isSymbolicLink()) throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "不跟随符号链接");
    } catch (error) {
      if (error instanceof FileGuardError) throw error;
    }
    const resolved = path.join(resolvedAnchor, path.relative(anchor, abs));
    // 解析后的真实路径再过一遍凭据判定：别名与短名在归一之后才被看见。
    this.assertNotCredential(resolved);
    return resolved;
  }

  /**
   * P066：file.list / file.search 显式入口的统一守卫（原始路径 + realpath 双轨，单文件与目录共用）。
   * guarded 返回 realpath 化落点：junction 与 Windows 短名段都被解析掉，单看 resolved
   * 查不出链接祖先、也看不到别名的真实名字。因此：
   * - 单文件与目录都按【原始路径】在允许根以下逐级 lstat，任一段是链接即拒绝（逐级查取消）；
   * - 目录段再逐段过 pathSkipKind（Windows 大小写归一）与备份目录判定；
   *   单文件的末段与分类拦截仍交 scanSearch 的 single 分支（未扫描语义不变）；
   * - 目录再按 realpath 化 abs 相对允许根的全路径过一遍 pathSkipKind 与备份目录判定
   *   （短名别名解析后才现出真实名字，raw 段名可能骗过逐段检查）；
   * - 允许根本身豁免（rel 为空直接放行，'.' 必须能过）；只看段名与链接属性，绝不把路径回传进文案。
   */
  private async entryGate(raw: string, abs: string, isDirectory: boolean, signal?: AbortSignal | undefined): Promise<{ errorCode: VshErrorCode; message: string } | null> {
    const rawAbs = this.absolute(raw);
    const rawRoot = this.matchingRoot(rawAbs); // guarded 已过同一路径，这里匹配不到只能 fail closed
    const rawRel = path.relative(rawRoot, rawAbs);
    if (rawRel !== "") {
      const segs = rawRel.split(path.sep);
      const limit = isDirectory ? segs.length : segs.length - 1; // 单文件的末段（文件本身）交 scanSearch single 分支
      let cur = rawRoot;
      for (let i = 0; i < limit; i++) {
        const seg = segs[i]!;
        if (seg === "" || seg === ".") continue;
        if (signal?.aborted === true) return { errorCode: "VSH_E_ENGINE_CANCELLED", message: "调用已取消" };
        let st;
        try {
          cur = path.join(cur, seg);
          st = await lstat(cur);
        } catch {
          return { errorCode: "VSH_E_TOOL_FAILED", message: "路径不存在" };
        }
        if (st.isSymbolicLink()) return { errorCode: "VSH_E_TOOL_FAILED", message: "路径含链接祖先，拒绝访问" };
        if (!isDirectory) continue; // 文件只查链接祖先，分类与备份目录仍由 scanSearch single 分支判定
        if (pathSkipKind(seg) !== null) return { errorCode: "VSH_E_TOOL_FAILED", message: "路径含跳过分类目录，拒绝访问" };
        if (withinDir(cur, this.config.backupDir)) {
          return { errorCode: "VSH_E_TOOL_FAILED", message: "路径在备份目录内，拒绝访问" };
        }
      }
    }
    if (isDirectory && rawRel !== "") {
      let rootOf: string;
      try {
        rootOf = this.matchingRoot(abs);
      } catch {
        return { errorCode: "VSH_E_FS_OUT_OF_ROOTS", message: "路径不在允许根内" };
      }
      const relResolved = path.relative(rootOf, abs);
      const inside = relResolved !== "" && relResolved !== ".." && !relResolved.startsWith(`..${path.sep}`) && !path.isAbsolute(relResolved);
      if (inside) {
        if (pathSkipKind(relResolved) !== null) return { errorCode: "VSH_E_TOOL_FAILED", message: "路径含跳过分类目录，拒绝访问" };
        if (withinDir(abs, this.config.backupDir)) {
          return { errorCode: "VSH_E_TOOL_FAILED", message: "路径在备份目录内，拒绝访问" };
        }
      }
    }
    return null;
  }

  private matchingRoot(abs: string): string {
    const normalized = normalizeCase(abs);
    for (const root of this.roots) {
      if (normalized === normalizeCase(root) || normalized.startsWith(normalizeCase(root) + path.sep)) return root;
    }
    throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", `路径不在允许根内（共 ${this.roots.length} 个根）`);
  }
}

class FileGuardError extends Error {
  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  readonly code: VshErrorCode;

  constructor(code: VshErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "FileGuardError";
  }
}

function looksCredential(segment: string): boolean {
  const key = segmentKey(segment);
  return (
    CREDENTIAL_NAMES.some((pattern) => pattern.test(key)) ||
    CREDENTIAL_SUFFIXES.some((pattern) => pattern.test(key)) ||
    CREDENTIAL_WORDS.some((pattern) => pattern.test(key))
  );
}

/** Windows 的别名形态在这里先归一：流（name:$DATA）、尾随的点与空格、大小写。 */
function segmentKey(segment: string): string {
  const withoutStream = segment.split(":")[0] ?? "";
  const trimmed = withoutStream.replace(/[ .]+$/g, "");
  return normalizeCase(trimmed);
}

function normalizeCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function within(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

async function nearestExisting(abs: string): Promise<string> {
  let current = abs;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/** 两份 lstat 是否指同一份内容身份：任何一项变了都说明目标被换过或改过。 */
function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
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

/**
 * Windows 会把这三类名字归一成别的文件，所以「a.txt:test」（交替数据流）、
 * 「a.txt.」「a.txt␣」（尾随点/空格）必须在这里就拒，而不是只当凭据别名处理。
 * 盘符段（H:）除外；POSIX 下带冒号的段同样拒，保持跨平台一个口径。
 */
function assertNoWindowsAlias(abs: string): void {
  const segments = abs.split(/[\\/]/);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === "") continue;
    if (i === 0 && /^[A-Za-z]:$/.test(segment)) continue;
    if (segment.includes(":")) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", `路径段 ${JSON.stringify(segment)} 含冒号（Windows 交替数据流别名），拒绝`);
    }
    if (/[. ]$/.test(segment)) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "路径段以点或空格结尾（Windows 会归一成另一个名字），拒绝");
    }
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === code;
}

/**
 * P062：是否含孤立代理项（代理对未配对的一半）。这种文本没有合法 UTF-8 编码：
 * 写入会被静默替换成 U+FFFD（内容损坏），路径会被文件系统映射成 U+FFFD（误选别的文件）。
 * 成对代理项（合法 emoji 等）不受影响。
 */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1; // 成对：跳过低代理位
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true; // 孤立低代理
    }
  }
  return false;
}

/**
 * P059 末端通用捕获的安全诊断：只按 errno 白名单映射固定文案，永不拼接原生
 * path/name/message/stack，白名单外的 code 不回显（固定兜底）。
 */
function safeDiag(error: unknown): string {
  if (isErrno(error, "ENOENT")) return "文件操作失败：目标不存在，请核对路径后重试";
  if (isErrno(error, "ENOTDIR")) return "文件操作失败：路径中有路径段不是目录，请核对路径";
  if (isErrno(error, "EISDIR")) return "文件操作失败：目标是一个目录，此操作需要普通文件";
  if (isErrno(error, "EACCES") || isErrno(error, "EPERM")) return "文件操作失败：权限不足，未绕过";
  if (isErrno(error, "EBUSY")) return "文件操作失败：资源被占用，请稍后重试";
  if (isErrno(error, "ENOSPC")) return "文件操作失败：磁盘空间不足";
  if (isErrno(error, "EEXIST")) return "文件操作失败：目标已存在";
  return "文件操作失败：未知错误";
}

/** 跳过项的人话摘要：只报非零类别，类别名不暴露内部枚举名。 */
function summarizeSkips(skipped: SkipCounts): string {
  const labels: Partial<Record<keyof SkipCounts, string>> = { hidden: "隐藏项", nodeModules: "node_modules/构建目录", symlink: "符号链接", binary: "二进制文件", credential: "凭据类", backup: "备份文件", oversized: "超大文件", unreadable: "不可读", changed: "读取期间文件变动或无法复核", tooDeep: "超出深度", denied: "守卫拒绝" };
  const labelOf = (key: string): string => (labels as Record<string, string>)[key] ?? key;
  const parts = Object.entries(skipped).filter(([, count]) => count > 0).map(([key, count]) => `${labelOf(key)} ${count}`);
  return parts.length > 0 ? `默认跳过：${parts.join("、")}` : "";
}

/**
 * 语法失败诊断（P064）：恒为「类别 + 可选位置」，绝不拼任何原生解析器消息——TS/V8 报错常带
 * 源片段回显（含注入文本），旧版「任意抽数字对」会让正文里的伪造坐标（如 `x 12345:6789`）穿透。
 * TS 类别：只出固定类别，不取坐标。
 * JSON 类别：只接受 Node 24 固定模板白名单（前缀精确、锚定全串、无回显），从
 * `at position N (line X column Y)` 提取 N/X/Y，再按剥首 BOM 后源文本的实际 UTF-16 偏移与
 * CR/LF/CRLF 行结束符复算行列——N、X、Y 全部吻合才输出「JSON 语法错误（位置 X:Y）」；
 * `Unexpected end of JSON input` 按 EOF（源文本末尾）计算位置。白名单外、复算不符、无源文本
 * 一律只出类别。不模拟解析器、不引依赖。
 */
const JSON_POSITIVE_TEMPLATES = [
  "Expected property name or '}' in JSON",
  "Expected ':' after property name in JSON",
  "Expected double-quoted property name in JSON",
  "Expected ',' or ']' after array element in JSON",
  "Expected ',' or '}' after property value in JSON",
  "Unexpected non-whitespace character after JSON",
  "Unexpected number in JSON",
  "No number after minus sign in JSON",
  // P081：Node 24 实测六个无回显固定前缀——机制不变：仅白名单比对 startsWith(`${t} at position `)，
  // 原生 message 绝不进输出，位置仍由完整锚定复算换算成行列。
  "Unterminated string in JSON",
  "Bad control character in string literal in JSON",
  "Bad escaped character in JSON",
  "Bad Unicode escape in JSON",
  "Unterminated fractional number in JSON",
  "Exponent part is missing a number in JSON",
] as const;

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

/** P096：Node24 类型剥离的 TS 语法错误无结构化位置——仅「label=TypeScript 语法错误 + Error +
 * code=ERR_INVALID_TYPESCRIPT_SYNTAX + message 全串相同」时映射为固定中文括号；白名单外、
 * 非白名单错误一律只出原 label，绝不回显源码、原始错误或猜测行列。 */
const TS_SYNTAX_WHITELIST: ReadonlyMap<string, string> = new Map([
  ["Expression expected", "缺少表达式"],
  ["Unterminated string constant", "字符串未闭合"],
  ["Unterminated block comment", "块注释未闭合"],
  ["Unterminated template", "模板字符串未闭合"],
  ["Unterminated regexp literal", "正则表达式未闭合"],
  ["Expected a semicolon", "缺少分号"],
]);

/** P097：仅已验证的 EOF 类错误补一行读取指引——末字符为 CR/LF 时 X:Y 落在下一空行头
 * （尾换行导致「只可读 N-1 行却报 N:1」），追加 file.read offset=X-1 核对末行；
 * 空源（含剥 BOM 后）注明无可读行。非 EOF、末字符非换行一律保持原前缀，不回显原文。 */
/** P125：ERR_INVALID_TYPESCRIPT_SYNTAX 且白名单「Expression expected」——Node24 真实 stack 形如
 * `:行号\n前一行\n错误行\n  ^\n`；严格校验（开头 :正十进制行号+LF、数字安全且 ≥2 在文件内、前一行与
 * 当前行与源码对应两行精确一致、当前行非空且紧跟空格+单 ^ 行）通过后返回固定单行核对提示；任何条件
 * 不满足返回 undefined（保持原分类）。源码仅 LF/CRLF——孤 CR 或 U+2028/2029 放弃；不足 100 实际行
 * （短文件）不改；读取栈异常安全降级；绝不回显原文栈或列号。 */
function tsSyntaxLineHint(error: unknown, source: string): string | undefined {
  try {
    if (!(error instanceof Error)) return undefined;
    const e = error as { code?: unknown; stack?: unknown };
    if (e.code !== "ERR_INVALID_TYPESCRIPT_SYNTAX" || error.message !== "Expression expected") return undefined;
    if (typeof e.stack !== "string") return undefined;
    const stack = e.stack; // P125 退修：单次快照复用，不重复读取栈属性。
    if (source.includes("\u2028") || source.includes("\u2029")) return undefined;
    if (source.replace(/\r\n/g, "").includes("\r")) return undefined; // 孤 CR 放弃
    // P125 退修：行号禁止前导零（:0121 之类伪造形态直接放弃）。
    const m = /^:([1-9]\d*)\n/.exec(stack);
    if (m === null) return undefined;
    const lines = source.split(/\r?\n/);
    const actual = source.endsWith("\n") ? lines.length - 1 : lines.length;
    if (actual < 100) return undefined; // 短文件不做定位
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n < 2 || n > actual) return undefined;
    const rest = stack.slice(m[0].length).split("\n", 3); // 退修：限 3 项，够用即止。
    if (rest.length < 3) return undefined;
    if (rest[0] !== lines[n - 2] || rest[1] !== lines[n - 1]) return undefined; // 前两行与源码精确一致
    if (rest[1] === "" || !/^ +\^$/.test(rest[2]!)) return undefined; // 当前行非空且紧跟空格+单 ^ 行
    return `；请用 file.read offset=${n} limit=1 核对报错行`;
  } catch {
    return undefined;
  }
}

function jsonEofNote(label: string, x: number, y: number, source: string, isEof: boolean): string {
  const base = `${label}（位置 ${x}:${y}）`;
  if (!isEof) return base;
  if (source === "") return `${base}；文件为空，无可读行`;
  const last = source.charCodeAt(source.length - 1);
  if (last === 13 || last === 10) return `${base}；已到文件末尾，请用 file.read offset=${x - 1} limit=1 核对末行`;
  return base;
}

/** P118：仅「Expected ',' or ']' after array element」与「Expected ',' or '}' after property value」
 * 两个分隔符模板，坐标已验证且非 EOF 时，从 n 前跳过 JSON 四种空白（空格/Tab/CR/LF）找前非空白
 * 字符；其所在行低于报错行（跨行）才保留原位置前缀并追加固定两行核对指引（X=前值末行，Y=当前
 * 报错行）。不推断一定缺逗号、不回显原文；同行、EOF、其他模板一律保持原前缀。 */
function jsonDelimiterNote(label: string, template: string, x: number, y: number, n: number, source: string): string {
  const base = `${label}（位置 ${x}:${y}）`;
  if (template !== "Expected ',' or ']' after array element in JSON" && template !== "Expected ',' or '}' after property value in JSON") return base;
  if (n === source.length) return base; // EOF 指引仍由 jsonEofNote 负责
  let j = n - 1;
  while (j >= 0) {
    const c = source.charCodeAt(j);
    if (c === 32 || c === 9 || c === 13 || c === 10) j -= 1;
    else break;
  }
  if (j < 0) return base; // 前面没有非空白字符
  const prevLine = jsonEolLineColumn(source, j).line;
  if (prevLine >= x) return base; // 前值与报错同一行（或更低行，不满足跨行）不追加
  return `${base}；请用 file.read offset=${prevLine} limit=1 和 file.read offset=${x} limit=1 核对分隔符或闭合符`;
}

function syntaxDiag(label: string, error: unknown, jsonSource?: string): string {
  if (jsonSource === undefined) {
    // TS 及其他类别：只出固定类别（P096 白名单命中时附固定中文括号，仍不含位置）。
    if (
      label === "TypeScript 语法错误" &&
      error instanceof Error &&
      (error as { code?: unknown }).code === "ERR_INVALID_TYPESCRIPT_SYNTAX"
    ) {
      const hint = TS_SYNTAX_WHITELIST.get(error.message);
      if (hint !== undefined) return `${label}（${hint}）`;
    }
    return label;
  }
  // 原生 message 只用于白名单比对，绝不进输出。
  const raw = error instanceof Error ? error.message : "";
  if (raw === "Unexpected end of JSON input") {
    const eof = jsonEolLineColumn(jsonSource, jsonSource.length);
    return jsonEofNote(label, eof.line, eof.column, jsonSource, true);
  }
  for (const t of JSON_POSITIVE_TEMPLATES) {
    const head = `${t} at position `;
    if (!raw.startsWith(head)) continue;
    const m = /^(\d+) \(line (\d+) column (\d+)\)$/.exec(raw.slice(head.length)); // 锚定全串
    if (m === null) continue;
    const n = Number(m[1]);
    const x = Number(m[2]);
    const y = Number(m[3]);
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return label;
    if (n < 0 || n > jsonSource.length || x < 1 || y < 1) return label;
    const p = jsonEolLineColumn(jsonSource, n);
    // 已验证 EOF（n 恰为源末尾）才允许追加 EOF 指引；坐标复算不符仍只出类别。
    // P118：已验证且非 EOF 时两个分隔符模板再尝试追加跨行核对指引，不满足则保持原前缀。
    if (p.line !== x || p.column !== y) return label;
    return n === jsonSource.length ? jsonEofNote(label, x, y, jsonSource, true) : jsonDelimiterNote(label, t, x, y, n, jsonSource);
  }
  return label; // 白名单外（含一切回显型消息）：只出类别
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

function token(): string {
  return randomBytes(8).toString("hex");
}

const PREVIEW_FIELD_LIMIT = 400;

function clipPreviewField(text: string): string {
  if (text.length <= PREVIEW_FIELD_LIMIT) return text;
  // P109：过长改首尾各 200 单元；切点落在代理对中间时向内收一位，不拆半。
  let headEnd = PREVIEW_FIELD_LIMIT / 2;
  let tailStart = text.length - PREVIEW_FIELD_LIMIT / 2;
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[headEnd] ?? "")) headEnd -= 1;
  if (/[\uD800-\uDBFF]/.test(text[tailStart - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[tailStart] ?? "")) tailStart += 1;
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const omitted = text.length - headEnd - tail.length;
  return `${head}\n已截断，全文共 ${text.length} 个 UTF-16 代码单元，中间省略 ${omitted} 个\n${tail}`;
}

/** P110：每字段只读一次；仅 own 属性且为字符串才算有值，缺失/非字符串/继承值一律 undefined，不当空串。 */
function previewField(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

/** P110 退修：显式空串 → 内容区留空（语义标注挪到首行标题，避免正文伪装标题）；非空且 trim 为空 →「仅含空白，N 字节」（UTF8）+ 原有界预览。 */
function fieldPreview(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  if (value.trim() === "") return `仅含空白，${Buffer.byteLength(value)} 字节\n${clipPreviewField(value)}`;
  return clipPreviewField(value);
}

/** 最小审批预览：edit 展示原文与替换文本，write.new/overwrite 展示拟写内容；明确覆盖语义与截断。 */
function buildAuthorizationPreview(request: AuthorizationRequest, args: Record<string, unknown>, versionLine?: string): string {
  const target = request.normalizedTarget;
  const withVersion = (base: string): string => (versionLine === undefined ? base : `${base}\n批准版本：${versionLine}`);
  switch (request.operation) {
    // P110 退修：空串语义标注放在首行标题（路径之前），内容区保持空。
    case "file.edit": {
      const oldText = previewField(args, "oldText");
      const newText = previewField(args, "newText");
      const mark = newText === "" ? "【将删除匹配原文】" : "";
      return withVersion(`编辑预览${mark} ${target}\n将做唯一字面替换（其余内容不变，覆盖前会保留可恢复副本）：\n--- 原文 ---\n${fieldPreview(oldText)}\n--- 替换后 ---\n${fieldPreview(newText)}`);
    }
    case "file.write.overwrite": {
      const content = previewField(args, "content");
      const mark = content === "" ? "【将清空整个文件】" : "";
      return withVersion(`覆盖预览${mark} ${target}\n整个文件将被以下内容替换（覆盖前会保留可恢复副本）：\n${fieldPreview(content)}`);
    }
    case "file.write.new": {
      const content = previewField(args, "content");
      const mark = content === "" ? "【创建空文件】" : "";
      return `新建预览${mark} ${target}\n将写入以下内容（文件已存在则拒绝，不会覆盖）：\n${fieldPreview(content)}`;
    }
    default:
      return `授权申请 ${request.operation}（${request.capability}）\n目标：${target}\n（此类操作暂无内容预览）`;
  }
}
