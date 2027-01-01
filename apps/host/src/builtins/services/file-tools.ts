/**
 * 受限文件服务（apps/host 侧：规划 §2 规定 core 不直接调 fs，文件系统能力只在这里落地）。
 *
 * 工作区内默认免批读取；外部目标仅在本次批准后访问，不扩展全局根。
 *
 * 写入语义（B2 加固，逐条对应工单）：
 * - file.read：先 open + 句柄 stat 判类型与大小，再【有界读】（只读上限 +1 字节）。
 *   上限发生在读满之前，不会因为文件很大而先把整篇搬进内存；非普通文件（目录、设备）直接拒。
 * - file.write.new：内容先落到独占暂存名（"wx"），再用 link(temp, abs) 发布。link 在目标已存在时
 *   必然 EEXIST，因此「不覆盖」由内核保证，不给先查再写留窗口；取消或失败只清【自己建的】暂存，
 *   绝不 unlink 目标路径。文件系统不支持硬链接时按失败收口，不回落到会覆盖的 rename。
 * - file.edit：只作用于【已存在】的文件（目标不存在 → VSH_E_FS_VERSION_CONFLICT，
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
import { lstat, realpath } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import type { ToolDispatcher } from "@voidsh/core";
import { FileGuardError, FilePolicy } from "@voidsh/policy";
import type { AuthorizationRequest, CallId, RunId, ToolDescriptor } from "@voidsh/contracts";
import { fail, hasLoneSurrogate, isErrno, safeDiag, type FileCall, type FileResult } from "./file-common.ts";
import { buildAuthorizationPreview, definitions } from "./file-definitions.ts";
import { FileLedger } from "./file-ledger.ts";
import { FileApprovals, approvalVersionSummary, type ApprovalVersion } from "./file-approval.ts";
import { FileWriter, type FileChangeNotice } from "./file-write.ts";
import { FileDiscovery } from "./file-discovery.ts";
import { readFileText } from "./file-read.ts";

export { approvalVersionSummary, type ApprovalVersion, type FileChangeNotice };

export interface FileToolConfig {
  /** 允许访问的目录绝对路径。M0 默认只有 workspace 内的一个 scratch 目录。 */
  roots: string[];
  protectedDirs?: string[];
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

export class FileTools {
  register(dispatcher: ToolDispatcher<AuthorizationRequest>, readOnly = false, mode: "legacy" | "pi" | "pi-discovery" = "pi"): void {
    dispatcher.onRelease((id) => this.discardApprovalVersions(id));
    for (const descriptor of definitions(mode)) {
      const name = descriptor.name;
      if (readOnly && name !== "file.read") continue;
      const editing = name === "file.edit" || name === "write";
      const publicName = mode === "legacy" ? name : name.replace(/^file[.]/, "");
      dispatcher.register({
        ...descriptor, name: publicName,
        resolveTarget: this.resolveTarget,
        prepareTarget: target => this.realTarget(target),
        bindingError: { code: "VSH_E_FS_OUT_OF_ROOTS", reason: "无法确认真实路径或目标已变化，请核对路径和访问权限后重新申请" },
        isExternal: target => !this.policy.root(target),
        validate: args => {
          const reason = descriptor.validate(args);
          if (reason) return reason.replace(name, publicName);
          try { this.resolveTarget(args); }
          catch (error) { return error instanceof FileGuardError ? error.message : "请提供有效的本机路径"; }
          return undefined;
        },
        execute: async (args, ctx) => {
          const result = await this.execute(name, { ...args, path: ctx.target }, {
            ...ctx, shortNames: mode !== "legacy", ...(ctx.externalTarget !== undefined ? { approvedTarget: ctx.externalTarget } : {}),
          });
          if (mode === "legacy" || result.ok) return result;
          const message = result.content.replaceAll("file.write.new", "write").replaceAll("file.edit", "edit").replaceAll("file.read", "read").replaceAll("file.search", "search").replaceAll("file.list", "list");
          return { ...result, content: message, summary: message };
        },
        ...(editing ? { beforeIntercept: async ({ runId, callId, signal, target }) => {
          if (target && this.policy.root(target)) await this.captureApprovalVersion(runId, callId, { path: target });
          if (signal.aborted) this.discardApprovalVersions(runId);
        } } : {}),
        preview: (request, args) => {
          const version = editing ? this.peekApprovalVersion(request.runId, request.callId) : undefined;
          const operation = name === "write" && version?.state === "missing" ? "file.write.new" : name;
          const preview = buildAuthorizationPreview({ ...request, operation }, args, version && approvalVersionSummary(version));
          return this.policy.root(request.normalizedTarget) ? preview : `【工作区外 · 仅本次】结果可能发送给当前模型。\n${preview}`;
        },
      });
    }
  }

  private readonly roots: string[];
  private readonly policy: FilePolicy;
  private readonly ledger: FileLedger;
  private readonly approvals: FileApprovals;
  private readonly writer: FileWriter;
  private readonly discovery: FileDiscovery;

  // 保留终态清理测试观察点；存储只由 ledger 管理。
  private get readDigests() { return this.ledger.readDigests; }
  private get pageBudgets() { return this.ledger.pageBudgets; }

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(config: FileToolConfig, onFileChange: (notice: FileChangeNotice) => void) {
    this.roots = config.roots.map((root) => path.resolve(root));
    this.policy = new FilePolicy(this.roots, [config.backupDir, ...config.protectedDirs ?? []].map(dir => path.resolve(dir)));
    this.ledger = new FileLedger(config.maxReadBytes ?? 64 * 1024, config.requireApprovalSnapshots ?? false);
    const guard = (raw: string, approvedTarget?: string) => this.guarded(raw, approvedTarget);
    this.approvals = new FileApprovals(this.ledger, guard);
    this.writer = new FileWriter(this.ledger, this.approvals, config.backupDir, (abs, expected) => this.checkParent(abs, expected), onFileChange);
    this.discovery = new FileDiscovery(this.policy, this.ledger, config.backupDir, guard);
  }

  captureApprovalVersion(runId: RunId, callId: CallId, args: Record<string, unknown>, approvedTarget?: string): Promise<ApprovalVersion> {
    return this.approvals.captureApprovalVersion(runId, callId, args, approvedTarget);
  }

  peekApprovalVersion(runId: RunId, callId: CallId): ApprovalVersion | undefined {
    return this.approvals.peekApprovalVersion(runId, callId);
  }

  discardApprovalVersions(runId: RunId): void {
    this.approvals.discardApprovalVersions(runId);
    this.ledger.discard(runId);
  }

  /** 直接调用 execute 的内部操作描述，模型清单由 register 生成。 */
  descriptors(): ToolDescriptor[] {
    return definitions().map(({ validate, ...descriptor }) => descriptor);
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
    ctx: FileCall,
  ): Promise<FileResult> {
    const cancelled = () => ctx.signal?.aborted === true;
    // task-14：快照运行在第一个 await 前建立唯一代次身份（含只读首轮）——修复「未初始化 epoch 与
    // 清理后 epoch 同为 undefined 无法区分」导致的迟到提交复活摘要/预算表。清理后同 ID 新操作
    // 重建干净新代表；不留永久墓碑（对象身份即代次，不记录死亡代次集合）。
    const runEpoch = this.ledger.begin(ctx.runId);
    // P069：path 一次取入局部（await 前取值，此后只复用 rawPath）、必须是自有字符串——
    // String(args.path ?? "") 曾让数字 path:42 误读真实文件 '42'。取值与校验都在既有 try 内：
    // args.path 属性 getter 抛出也走 P059 兜底（固定文案、不透传原生错误）；非法值按
    // FileGuardError 拒绝，保持原路径错误码 VSH_E_FS_OUT_OF_ROOTS（回归 coding-tools.test.ts:281）。
    // 空串仍是 string，既有空路径语义不变。
    let abs = "";
    try {
      const rp: unknown = Object.hasOwn(args, "path") ? args.path : undefined;
      if (typeof rp !== "string") throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "path 缺失或非字符串");
      abs = await this.guarded(rp, ctx.approvedTarget);
      if (ctx.approvedTarget && (name === "file.edit" || name === "write") && !cancelled()) {
        await this.captureApprovalVersion(ctx.runId, ctx.callId, args, ctx.approvedTarget);
        if (cancelled()) this.discardApprovalVersions(ctx.runId);
      }
    } catch (error) {
      // P059：只有 FileGuardError 的文案是自有固定中文；其他任何错误一律固定兜底，
      // 不透传原生 message（可能含绝对路径）。错误码语义不变。
      const code = error instanceof FileGuardError ? error.code : "VSH_E_FS_OUT_OF_ROOTS";
      return fail(code, error instanceof FileGuardError ? error.message : "路径校验失败");
    }

    try {
      // 只根据该调用的快照选择新建或覆盖，提交时绝不因目标变化而切换分支。
      if (name === "write") {
        const snapshot = this.peekApprovalVersion(ctx.runId, ctx.callId);
        if (!snapshot) return fail("VSH_E_FS_VERSION_CONFLICT", "缺少写入前版本快照，请重新申请");
        if (snapshot.state === "missing") name = "file.write.new";
      }
      switch (name) {
        // 必须 await：所有异步异常统一经过下方安全诊断，不能透传原生错误。
        case "file.read": return await readFileText(abs, args, ctx, this.ledger, runEpoch);
        case "file.write.new": return await this.writer.create(abs, args, ctx, runEpoch);
        case "write":
        case "file.edit": return await this.writer.replace(name, abs, args, ctx, runEpoch);
        case "file.list": return await this.discovery.list(abs, ctx);
        case "file.search": return await this.discovery.search(abs, args, ctx, runEpoch);
        default:
          return fail("VSH_E_TOOL_UNKNOWN", "未注册的文件工具");
      }
    } catch (error) {
      // P088：file.read 抛错（open/stat/read 异常，含异常后关闭期间取消）且已取消——取消优先返
      // VSH_E_ENGINE_CANCELLED；仅限只读工具，写操作与其他工具不受影响，原安全诊断保留。
      if (name === "file.read" && cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
      // P059：只回传 errno 白名单映射出的固定中文安全诊断；原生路径、error.name/message/stack
      // 与白名单外的 code 一律不透传（守卫拒绝有上面的专用分支，不落到这里）。
      if (error instanceof FileGuardError) return fail(error.code, error.message);
      return fail("VSH_E_TOOL_FAILED", safeDiag(error));
    }
  }

  private absolute(raw: string): string {
    if (!raw) throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "路径为空");
    const abs = path.resolve(this.roots[0]!, raw);
    this.policy.assertSafe(abs);
    return abs;
  }

  private async guarded(raw: string, approvedTarget?: string): Promise<string> {
    // P062：路径里的孤立代理项会被文件系统映射成 U+FFFD、可能误选别的文件——入口处先拒。
    // 读取/写入/列表/搜索与审批快照（captureApprovalVersion）都经这里，单点全覆盖。
    if (hasLoneSurrogate(raw)) {
      throw new FileGuardError("VSH_E_TOOL_FAILED", "路径含孤立代理项（未配对的字符或 emoji 半体），拒绝访问：请修正路径");
    }
    const abs = this.absolute(raw);
    // 只复核已绑定的路径，绝不改用解析出的另一目标。
    this.policy.scope(abs, approvedTarget);
    const resolved = await this.realTarget(abs);
    this.policy.assertBound(abs, resolved);
    // 同一文件在 Windows 上可能有不同的大小写写法，版本记录统一使用磁盘上的名称。
    return resolved;
  }

  // 暂存会改变目录时间戳，只比较目录设备号和文件编号。无法替代操作系统级原子绑定。
  private async checkParent(abs: string, expected?: BigIntStats): Promise<BigIntStats> {
    const dir = path.dirname(abs);
    this.policy.assertBound(dir, await realpath(dir));
    const current = await lstat(dir, { bigint: true });
    if (!current.isDirectory() || (expected && (expected.dev !== current.dev || expected.ino !== current.ino))) {
      throw new FileGuardError("VSH_E_FS_VERSION_CONFLICT", "父目录身份发生变化，未提交写入");
    }
    return current;
  }

  private async realTarget(abs: string): Promise<string> {
    if (hasLoneSurrogate(abs)) throw new FileGuardError("VSH_E_TOOL_FAILED", "路径含孤立代理项");
    const anchor = await nearestExisting(abs);
    const resolved = path.join(await realpath(anchor), path.relative(anchor, abs));
    this.policy.assertSafe(resolved);
    return resolved;
  }
}

async function nearestExisting(abs: string): Promise<string> {
  let current = abs;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}
