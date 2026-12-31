import type { VshErrorCode } from "@voidsh/contracts";

/** 段名本身就是凭据（文件或目录都算）：.env、.env.local、.npmrc、.ssh/ 一类。 */
const CREDENTIAL_NAMES: readonly RegExp[] = [
  /^\.env([.-].*)?$/,
  /^\.npmrc$/,
  /^\.gitconfig$/,
  /^\.fishtalk$/,
  /^\.ssh$/,
  /^\.aws$/,
  /^(?:\.dsh|\.gnupg|\.azure|\.kube|\.docker|\.git-credentials|\.netrc|\.vsh-store|\.vsh-backup)$/,
  /^(?:login data|local state|cookies(?:\.sqlite)?|logins\.json|key4\.db|credentials(?:\.json)?|id_rsa|id_ed25519)$/,
  /^(?:chrome|edge|brave-browser|firefox)$/,
];

/** 段名以凭据类后缀结尾：*.pem、*.p12、*.key。 */
const CREDENTIAL_SUFFIXES: readonly RegExp[] = [/\.(?:pem|p12|key)$/];

/** 段名里含独立凭据词（前边界是段首或下划线，后边界是分隔标点或段尾），避免误伤 keynote 这类词。 */
const CREDENTIAL_WORDS: readonly RegExp[] = [/(?:^|_)(?:api[_-]?key|access[_-]?token|password|secret)(?:[._ -]|$)/];

export class FileGuardError extends Error {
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
  return trimmed.toLowerCase();
}

function normalizeCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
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

// 仅处理宿主提供的绝对路径，不接触文件系统。
function inside(abs: string, root: string): boolean {
  const target = normalizeCase(abs);
  const base = normalizeCase(root);
  const sep = process.platform === "win32" ? "\\" : "/";
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

export class FilePolicy {
  private readonly roots: readonly string[];
  private readonly protectedDirs: readonly string[];

  constructor(roots: string[], protectedDirs: string[]) {
    this.roots = roots;
    this.protectedDirs = protectedDirs;
  }

  root(abs: string): string | undefined {
    return this.roots.find(root => inside(abs, root));
  }

  assertSafe(abs: string): void {
    if (/^[\\/]{2}|[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(abs)) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "仅支持本机路径，不能包含控制字符");
    }
    assertNoWindowsAlias(abs);
    if (abs.split(/[\\/]/).some(looksCredential) || this.protectedDirs.some(dir => inside(abs, dir))) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "凭据、密钥及内部数据不可访问");
    }
  }

  assertScan(relative: string, locate = false): void {
    if (pathSkipKind(relative)) throw new FileGuardError("VSH_E_TOOL_FAILED", locate
      ? "目标文件属默认跳过分类，定位模式仅豁免大小限制，拒绝定位"
      : "路径含跳过分类目录，拒绝访问");
  }

  assertBound(target: string, resolved: string): void {
    if (normalizeCase(target) !== normalizeCase(resolved)) {
      throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "路径指向已变化或含未解析链接，请重新申请");
    }
  }

  scope(abs: string, approvedTarget?: string): string {
    this.assertSafe(abs);
    const root = this.root(abs);
    if (!approvedTarget && root) return root;
    if (approvedTarget && inside(abs, approvedTarget)) return approvedTarget;
    throw new FileGuardError("VSH_E_FS_OUT_OF_ROOTS", "工作区外路径需单次批准");
  }
}

const HIDDEN_RE = /^\./;
/** 备份形态：~ 结尾、常见备份后缀，以及写入路径的暂存名 name.vsh-new-xxx / name.vsh-tmp-xxx（中段，非前缀）。 */
const BACKUP_RE = /(?:~$|\.(?:bak|backup|old|orig|rej)$|\.vsh-(?:new|tmp)-[^/\\]*$)/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "dist", "build", "coverage", ".cache", ".venv", "venv", "target"]);

/** 条目级过滤：返回跳过类别，null 表示可进入。判定只看名字，绝不回传绝对路径。 */
export function entrySkipKind(name: string): "hidden" | "nodeModules" | "backup" | null {
  if (name === "node_modules") return "nodeModules";
  if (HIDDEN_RE.test(name)) return "hidden";
  if (BACKUP_RE.test(name)) return "backup";
  return null;
}

/** 目录名整体跳过（node_modules、构建产物等）。 */
function dirSkipKind(name: string): "hidden" | "nodeModules" | "backup" | null {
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
export function pathSkipKind(relPath: string): "hidden" | "nodeModules" | "backup" | null {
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
