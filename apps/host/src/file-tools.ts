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
import type { Stats } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { CallId, RunId, ToolDescriptor, VshErrorCode } from "@voidsh/contracts";

export interface FileToolConfig {
  /** 允许访问的目录绝对路径。M0 默认只有 workspace 内的一个 scratch 目录。 */
  roots: string[];
  /** 覆盖写之前的可恢复副本目录（在 roots 之外，避免被自己读到）。 */
  backupDir: string;
  /** 单次读取上限，防止把整篇正文塞进事件与上下文。 */
  maxReadBytes?: number;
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

export class FileTools {
  private readonly roots: string[];
  private readonly maxReadBytes: number;

  private readonly config: FileToolConfig;
  private readonly onFileChange: (notice: FileChangeNotice) => void;

  // 约定：本仓库不用 TS 参数属性（Node 的 --experimental-strip-types 是 strip-only，不支持），见 docs/PROGRESS.md §3 D5。
  constructor(config: FileToolConfig, onFileChange: (notice: FileChangeNotice) => void) {
    this.config = config;
    this.onFileChange = onFileChange;
    this.roots = config.roots.map((root) => path.resolve(root));
    this.maxReadBytes = config.maxReadBytes ?? 64 * 1024;
  }

  descriptors(): ToolDescriptor[] {
    const pathParam = { type: "string", description: "目标路径（相对路径按允许根解析）" };
    const contentParam = { type: "string", description: "文本内容" };
    const schema = (required: string[]) => ({ type: "object", properties: { path: pathParam, content: contentParam }, required, additionalProperties: false });
    return [
      { name: "file.read", description: "读取允许根内的文本文件", parameters: schema(["path"]), capability: "file.read" },
      { name: "file.write.new", description: "创建新文本文件，目标已存在则失败", parameters: schema(["path", "content"]), capability: "file.write.new" },
      { name: "file.write.overwrite", description: "覆盖已有文本文件，覆盖前保留可恢复副本", parameters: schema(["path", "content"]), capability: "file.write.overwrite" },
    ];
  }

  /** 授权摘要用的目标解析器：与执行时同一口径，否则参数摘要会漂移。 */
  resolveTarget = (args: Record<string, unknown>): string => this.absolute(String(args.path ?? ""));

  async execute(
    name: string,
    args: Record<string, unknown>,
    // signal 由 ToolDispatcher 透传（core/tools.ts 已经带上），取消必须在提交之前起效。
    ctx: { runId: RunId; callId: CallId; signal?: AbortSignal },
  ): Promise<{ ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode }> {
    const fail = (code: VshErrorCode, message: string) => ({ ok: false as const, content: message, summary: message, errorCode: code });
    const cancelled = () => ctx.signal?.aborted === true;
    let abs: string;
    try {
      abs = await this.guarded(String(args.path ?? ""));
    } catch (error) {
      const code = error instanceof FileGuardError ? error.code : "VSH_E_FS_OUT_OF_ROOTS";
      return fail(code, error instanceof Error ? error.message : "路径校验失败");
    }

    try {
      switch (name) {
        case "file.read": {
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消");
          const handle = await open(abs, "r");
          try {
            const info = await handle.stat();
            if (!info.isFile()) {
              return fail("VSH_E_TOOL_FAILED", "目标不是普通文件（目录或设备），拒绝读取");
            }
            if (info.size > this.maxReadBytes) {
              return fail("VSH_E_TOOL_FAILED", `文件 ${info.size} 字节，超过 ${this.maxReadBytes} 字节读取上限`);
            }
            // 有界读：最多取上限 +1 字节，多出来的那一字节用来抓「stat 之后文件被长大」。
            const buffer = Buffer.alloc(this.maxReadBytes + 1);
            let total = 0;
            while (total < buffer.length) {
              const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
              if (bytesRead === 0) break;
              total += bytesRead;
            }
            if (total > this.maxReadBytes) {
              return fail("VSH_E_TOOL_FAILED", `文件读取超过 ${this.maxReadBytes} 字节读取上限`);
            }
            const text = buffer.subarray(0, total).toString("utf8");
            return { ok: true, content: text, summary: `读取 ${path.basename(abs)}（${total} 字节）` };
          } finally {
            await handle.close().catch(() => undefined);
          }
        }
        case "file.write.new": {
          const content = String(args.content ?? "");
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未写入");
          await mkdir(path.dirname(abs), { recursive: true });
          // 先把内容落到独占的暂存名，再用 link(temp, abs) 发布：
          // link 在目标已存在时必然 EEXIST，既不覆盖别人，也不给「先查再写」留竞态窗口；
          // 取消或失败时只清【自己建的】暂存，绝不 unlink 目标路径。
          const temp = `${abs}.vsh-new-${token()}`;
          let staged = false;
          try {
            const stage = await open(temp, "wx");
            staged = true; // 只有这一行之后，temp 才归我们所有
            try {
              await stage.writeFile(content, "utf8");
            } finally {
              await stage.close().catch(() => undefined);
            }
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
            await unlinkOwn(temp); // 发布成功，暂存清掉，目标已就位
          } catch (error) {
            if (staged) await unlinkOwn(temp);
            throw error;
          }
          this.onFileChange({ runId: ctx.runId, callId: ctx.callId, kind: "created", target: abs, bytes: Buffer.byteLength(content), recoverable: false });
          return { ok: true, content: `已创建 ${abs}`, summary: `创建 ${path.basename(abs)}` };
        }
        case "file.write.overwrite": {
          const content = String(args.content ?? "");
          if (cancelled()) return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖");
          // 起点身份取【路径】的 lstat，不取句柄的 stat：句柄锁的是旧 inode，
          // 目标在暂存期间被换成另一个文件（或就地改写）时，旧句柄看不出来。
          let before;
          try {
            before = await lstat(abs);
          } catch (error) {
            if (isErrno(error, "ENOENT")) {
              return fail("VSH_E_FS_VERSION_CONFLICT", "覆盖写只作用于已存在的文件：目标不存在，请改用新建");
            }
            throw error;
          }
          if (!before.isFile()) {
            return fail("VSH_E_TOOL_FAILED", "目标不是普通文件（目录或设备），拒绝覆盖");
          }
          // 先落可恢复副本（复制而非整读；副本名独占唯一），再替换：中途失败时原内容仍在。
          const backup = await this.createBackup(abs, ctx.runId);
          if (cancelled()) {
            return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖（副本已保留）");
          }
          const temp = `${abs}.vsh-tmp-${token()}`;
          let staged = false;
          try {
            const stage = await open(temp, "wx");
            staged = true; // wx 失败（含撞名 EEXIST）时 temp 不是我们建的，后面一律不 unlink
            try {
              await stage.writeFile(content, "utf8");
            } finally {
              await stage.close().catch(() => undefined);
            }
            if (cancelled()) {
              await unlinkOwn(temp);
              return fail("VSH_E_ENGINE_CANCELLED", "调用已取消，未覆盖（副本已保留）");
            }
            // 提交前的最后一道：重新按【路径】核验目标还是不是【覆盖执行开始时】那一份。
            // 注意：起点身份是进入本分支时才取的，目前未绑定「等待审批之前」的源版本。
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
          this.onFileChange({ runId: ctx.runId, callId: ctx.callId, kind: "replaced", target: abs, bytes: Buffer.byteLength(content), recoverable: true });
          return { ok: true, content: `已写入 ${abs}`, summary: `覆盖 ${path.basename(abs)}（副本已保留）` };
        }
        default:
          return fail("VSH_E_TOOL_UNKNOWN", "未注册的文件工具");
      }
    } catch (error) {
      // 只回传错误类别与文件名，不把完整路径写进事件正文之外的字段。
      return fail("VSH_E_TOOL_FAILED", `文件操作失败：${error instanceof Error ? error.name : "unknown"}`);
    }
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

/** 只删我们自己独占创建的那个名字；删除失败不改变调用结果。 */
async function unlinkOwn(ownPath: string): Promise<void> {
  await unlink(ownPath).catch(() => undefined);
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

function token(): string {
  return randomBytes(8).toString("hex");
}
