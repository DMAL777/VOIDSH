// B2：受限文件服务（apps/host/src/file-tools.ts）的四类硬约束。
// 全部用 .tmp 下的临时合成文件，离线、不碰真实用户目录、不联网。
// 覆盖：读取上限的生效【时机】与有界读、新建原子不覆盖、取消在提交前收口、
// 覆盖只作用于已存在文件且备份独立唯一、凭据名边界（含 Windows 别名与 ADS）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { FileTools } from "../apps/host/src/file-tools.ts";
import type { FileChangeNotice } from "../apps/host/src/file-tools.ts";

const SOURCE_FILE = fileURLToPath(new URL("../apps/host/src/file-tools.ts", import.meta.url));
const source = readFileSync(SOURCE_FILE, "utf8");

/** 取某个 case 分支的源码文本，用于「实现是否真的按预期口径写」的形状断言。 */
function caseBlock(name: string): string {
  const start = source.indexOf(`case "${name}"`);
  assert.notEqual(start, -1, `实现里找不到 ${name} 分支`);
  const rest = source.slice(start + name.length + 7);
  const next = rest.search(/\n {8}case |\n {8}default:/);
  return next === -1 ? rest : rest.slice(0, next);
}

interface Kit {
  files: FileTools;
  scratch: string;
  backupDir: string;
  base: string;
  notices: FileChangeNotice[];
}

let kitSeq = 0;

async function kit(options: { maxReadBytes?: number } = {}): Promise<Kit> {
  await mkdir(path.join(process.cwd(), ".tmp"), { recursive: true });
  const base = await mkdtemp(path.join(process.cwd(), ".tmp", `b2-kit-${process.pid}-${kitSeq++}-`));
  const scratch = path.join(base, "scratch");
  const backupDir = path.join(base, "backups");
  await mkdir(scratch, { recursive: true });
  const notices: FileChangeNotice[] = [];
  const files = new FileTools({ roots: [scratch], backupDir, ...options }, (notice) => notices.push(notice));
  return { files, scratch, backupDir, base, notices };
}

async function dispose(kitValue: Kit): Promise<void> {
  await rm(kitValue.base, { recursive: true, force: true, maxRetries: 4 });
}

function callId(name: string) {
  return { runId: "run-1", callId: name };
}

test("读取上限：正好到上限的文件必须读成功（不误拒）", async () => {
  const k = await kit({ maxReadBytes: 64 });
  try {
    const text = "a".repeat(64);
    await writeFile(path.join(k.scratch, "exact.txt"), text);
    const result = await k.files.execute("file.read", { path: "exact.txt" }, callId("call-exact"));
    assert.equal(result.ok, true, `正好上限被拒：${result.content}`);
    assert.equal(result.content, text);
  } finally {
    await dispose(k);
  }
});

test("读取上限：多一个字节就拒，并且上限必须在读之前就生效", async () => {
  const k = await kit({ maxReadBytes: 64 });
  try {
    await writeFile(path.join(k.scratch, "over.txt"), "a".repeat(65));
    const result = await k.files.execute("file.read", { path: "over.txt" }, callId("call-over"));
    assert.equal(result.ok, false, "超过上限的文件被放行");
    assert.match(result.content, /上限/);
    // 时机：不能先把整个文件读进内存再判长度（1 MiB 也照样整读）。
    const block = caseBlock("file.read");
    assert.doesNotMatch(block, /readFile\(/, "file.read 仍用 readFile 整读，上限只发生在读满之后");
    assert.match(block, /\.stat\(|\bstat\(/, "file.read 没有先取文件元数据（stat）");
    assert.match(block, /\.read\(|createReadStream|readSync/, "file.read 没有有界读取（只读上限附近字节）");
  } finally {
    await dispose(k);
  }
});

test("读取上限：一 MiB 合成文件在 64 字节上限下被拒", async () => {
  const k = await kit({ maxReadBytes: 64 });
  try {
    await writeFile(path.join(k.scratch, "big.txt"), Buffer.alloc(1024 * 1024, 0x61));
    const started = Date.now();
    const result = await k.files.execute("file.read", { path: "big.txt" }, callId("call-big"));
    assert.equal(result.ok, false, "1 MiB 文件在 64 字节上限下被放行");
    assert.ok(Date.now() - started < 10_000, "读取上限明显没起作用");
  } finally {
    await dispose(k);
  }
});

test("非普通文件（目录、设备）不得当成文本读", async () => {
  const k = await kit();
  try {
    await mkdir(path.join(k.scratch, "adir"));
    const result = await k.files.execute("file.read", { path: "adir" }, callId("call-dir"));
    assert.equal(result.ok, false, "目录被当作文件读取");
    assert.match(result.content, /非普通文件|不是普通文件/, `目录的拒绝理由不对：${result.content}`);
    const writeNew = await k.files.execute("file.write.new", { path: "adir", content: "x" }, callId("call-dir-new"));
    assert.equal(writeNew.ok, false, "目录被写成了文件");
  } finally {
    await dispose(k);
  }
});

test("新建：目标已存在一律拒，且不留下半截文件与临时残留", async () => {
  const k = await kit();
  try {
    await writeFile(path.join(k.scratch, "exists.txt"), "原内容");
    const result = await k.files.execute("file.write.new", { path: "exists.txt", content: "覆盖" }, callId("call-exists"));
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, "VSH_E_FS_EXISTS");
    assert.equal(await readFile(path.join(k.scratch, "exists.txt"), "utf8"), "原内容");
    assert.deepEqual(await readdir(k.scratch), ["exists.txt"], `残留了临时文件：${await readdir(k.scratch)}`);
  } finally {
    await dispose(k);
  }
});

test("新建：十二个并发同一目标，只能有一个成功，其余全拒且无残留", async () => {
  const k = await kit();
  try {
    const attempts = await Promise.all(
      Array.from({ length: 12 }, (_, i) => k.files.execute("file.write.new", { path: "racy.txt", content: `第${i}份` }, callId(`call-racy-${i}`))),
    );
    const ok = attempts.filter((a) => a.ok);
    assert.equal(ok.length, 1, `并发新建成功 ${ok.length} 个（原子不覆盖失效）：${attempts.map((a) => `${a.ok ? "OK" : a.errorCode}`).join(",")}`);
    const written = await readFile(path.join(k.scratch, "racy.txt"), "utf8");
    assert.match(written, /^第\d+份$/, "目标内容不是任何一次成功写入");
    assert.deepEqual(await readdir(k.scratch), ["racy.txt"], `并发留下残留：${await readdir(k.scratch)}`);
    assert.equal(k.notices.length, 1, "成功的写通知不止一条");
  } finally {
    await dispose(k);
  }
});

test("取消：已经取消的调用不得落盘（新建与覆盖都不写）", async () => {
  const k = await kit();
  try {
    await writeFile(path.join(k.scratch, "keep.txt"), "原内容");
    const controller = new AbortController();
    controller.abort();
    const created = await k.files.execute("file.write.new", { path: "never.txt", content: "x" }, { ...callId("call-cancel-1"), signal: controller.signal });
    assert.equal(created.ok, false, "已取消的调用仍然写入");
    assert.equal(created.errorCode, "VSH_E_ENGINE_CANCELLED", `取消的错误码不对：${created.errorCode}`);
    assert.equal(await readFile(path.join(k.scratch, "never.txt"), "utf8").catch(() => "missing"), "missing");
    const over = await k.files.execute("file.write.overwrite", { path: "keep.txt", content: "改掉" }, { ...callId("call-cancel-2"), signal: controller.signal });
    assert.equal(over.ok, false, "已取消的覆盖仍然写入");
    assert.equal(await readFile(path.join(k.scratch, "keep.txt"), "utf8"), "原内容");
    assert.deepEqual(await readdir(k.scratch), ["keep.txt"], `取消后残留：${await readdir(k.scratch)}`);
    assert.equal(k.notices.length, 0, "取消的调用发出了变更通知");
  } finally {
    await dispose(k);
  }
});

test("取消：调用启动之后同步取消，也不能提交写入", async () => {
  const k = await kit();
  try {
    const controller = new AbortController();
    const pending = k.files.execute("file.write.new", { path: "late.txt", content: "x" }, { ...callId("call-late"), signal: controller.signal });
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false, "启动后立刻取消仍然落盘");
    assert.equal(result.errorCode, "VSH_E_ENGINE_CANCELLED");
    await assert.rejects(stat(path.join(k.scratch, "late.txt")));
    assert.deepEqual(await readdir(k.scratch), [], `取消后残留：${await readdir(k.scratch)}`);
  } finally {
    await dispose(k);
  }
});

test("覆盖：目标不存在时必须拒，不得退化成新建", async () => {
  const k = await kit();
  try {
    const result = await k.files.execute("file.write.overwrite", { path: "ghost.txt", content: "x" }, callId("call-ghost"));
    assert.equal(result.ok, false, "不存在的目标被覆盖写创建出来了");
    await assert.rejects(stat(path.join(k.scratch, "ghost.txt")), "覆盖写悄悄新建了文件");
    await assert.rejects(readdir(k.backupDir), "为不存在的目标产生了备份");
    assert.equal(k.notices.length, 0, "失败的覆盖发出了变更通知");
  } finally {
    await dispose(k);
  }
});

test("覆盖：连续两次覆盖必须留下两份各自独立的副本", async () => {
  const k = await kit();
  try {
    const target = path.join(k.scratch, "note.txt");
    await writeFile(target, "第一版");
    const first = await k.files.execute("file.write.overwrite", { path: "note.txt", content: "第二版" }, callId("call-ov-1"));
    assert.equal(first.ok, true, first.content);
    const second = await k.files.execute("file.write.overwrite", { path: "note.txt", content: "第三版" }, callId("call-ov-2"));
    assert.equal(second.ok, true, second.content);
    const copies = await collectBackups(k.backupDir);
    assert.equal(copies.length, 2, `副本数量不对：${copies.join(",")}`);
    const bodies = (await Promise.all(copies.map((f) => readFile(f, "utf8")))).sort();
    assert.deepEqual(bodies, ["第一版", "第二版"], "副本没有各自独立（同名互相覆盖）");
    assert.equal(await readFile(target, "utf8"), "第三版");
  } finally {
    await dispose(k);
  }
});

test("覆盖：备份不得整读进内存，且必须落全量字节", async () => {
  const k = await kit();
  try {
    const target = path.join(k.scratch, "big.txt");
    await writeFile(target, Buffer.alloc(4 * 1024 * 1024, 0x62));
    const result = await k.files.execute("file.write.overwrite", { path: "big.txt", content: "小" }, callId("call-bigov"));
    assert.equal(result.ok, true, result.content);
    const copies = await collectBackups(k.backupDir);
    assert.equal(copies.length, 1);
    assert.equal((await stat(copies[0]!)).size, 4 * 1024 * 1024, "备份字节不完整");
    const block = caseBlock("file.write.overwrite");
    assert.doesNotMatch(block, /readFileOrNull\(|readFile\(/, "覆盖分支仍整读原文件");
    assert.match(source, /copyFile\([^)]*COPYFILE_EXCL/, "备份没有用独占复制（copyFile + COPYFILE_EXCL）");
    assert.match(source, /createBackup/, "备份逻辑不在覆盖分支可达路径上");
  } finally {
    await dispose(k);
  }
});

test("覆盖：备份写不进去就绝不提交替换", async () => {
  const k = await kit();
  try {
    const target = path.join(k.scratch, "keep.txt");
    await writeFile(target, "原内容");
    // 让备份路径无法建立：在 backups 的位置放一个普通文件占位。
    await rm(k.backupDir, { recursive: true, force: true });
    await writeFile(k.backupDir, "占位文件");
    const result = await k.files.execute("file.write.overwrite", { path: "keep.txt", content: "改掉" }, callId("call-badbackup"));
    assert.equal(result.ok, false, "备份失败却替换了目标");
    assert.equal(await readFile(target, "utf8"), "原内容");
    assert.deepEqual(await readdir(k.scratch), ["keep.txt"], `失败后残留：${await readdir(k.scratch)}`);
    assert.equal(k.notices.length, 0, "失败的覆盖发出了变更通知");
  } finally {
    await dispose(k);
  }
});

test("覆盖：提交前要核验源文件没被换过（版本绑定在实现里存在）", () => {
  const block = caseBlock("file.write.overwrite");
  assert.match(block, /VSH_E_FS_VERSION_CONFLICT/, "覆盖提交前没有版本冲突分支");
  assert.match(block, /mtimeMs|birthtimeMs|\.ino\b|size/, "覆盖提交前没有比对源文件元数据");
});

test("凭据名边界：目录形式的 .npmrc 与 .gitconfig 不得绕开规则", async () => {
  const k = await kit();
  try {
    for (const name of [".npmrc", ".gitconfig", ".env"]) {
      const nested = path.join(k.scratch, name, "inner.txt");
      await mkdir(path.dirname(nested), { recursive: true });
      await writeFile(nested, "topsecret");
      const read = await k.files.execute("file.read", { path: path.join(name, "inner.txt") }, callId(`call-cred-${name}`));
      assert.equal(read.ok, false, `${name}/ 作为目录时里面的文件被读走了`);
      const write = await k.files.execute("file.write.new", { path: path.join(name, "sub", "new.txt"), content: "x" }, callId(`call-credw-${name}`));
      assert.equal(write.ok, false, `${name}/ 作为目录时里面的文件被写入了`);
    }
  } finally {
    await dispose(k);
  }
});

test("凭据名边界：尾点、尾随空格与 Windows ADS 别名不得绕开规则", async () => {
  const k = await kit();
  try {
    const aliases = ["secret.txt.", "secret.txt ", "notes.key ", "notes.pem.", "id_ed25519.key", "secret.txt::$DATA", "server.pem::$DATA"];
    for (const alias of aliases) {
      const read = await k.files.execute("file.read", { path: alias }, callId(`call-alias-${alias.length}-${alias.charCodeAt(alias.length - 1)}`));
      assert.equal(read.ok, false, `凭据别名被放行：${JSON.stringify(alias)}`);
      const write = await k.files.execute("file.write.new", { path: alias, content: "x" }, callId(`call-aliasw-${alias.length}-${alias.charCodeAt(alias.length - 1)}`));
      assert.equal(write.ok, false, `凭据别名目标被写入：${JSON.stringify(alias)}`);
    }
  } finally {
    await dispose(k);
  }
});

test("凭据名边界：普通名字不得误拒（规则不能一把抓）", async () => {
  const k = await kit();
  try {
    await writeFile(path.join(k.scratch, "invoice-2026.txt"), "普通文本");
    const read = await k.files.execute("file.read", { path: "invoice-2026.txt" }, callId("call-normal"));
    assert.equal(read.ok, true, `普通文件被误拒：${read.content}`);
    const write = await k.files.execute("file.write.new", { path: "keynote.md", content: "x" }, callId("call-normal-write"));
    assert.equal(write.ok, true, `keynote.md 被误拒：${write.content}`);
  } finally {
    await dispose(k);
  }
});

test("链接重定向：根内指向根外的符号链接必须拒（能建链接的环境才测）", async (t) => {
  const k = await kit();
  try {
    const outside = path.join(k.base, "..", `b2-outside-${path.basename(k.base)}.txt`);
    await writeFile(outside, "根外内容");
    const link = path.join(k.scratch, "link.txt");
    try {
      await symlink(outside, link);
    } catch (error) {
      await rm(outside, { force: true });
      // 跳过必须显式：静默 return 会被 reportTestsAsText 记成通过。
      t.skip(`当前环境不允许创建符号链接：${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
      return;
    }
    const result = await k.files.execute("file.read", { path: "link.txt" }, callId("call-link"));
    assert.equal(result.ok, false, "符号链接被跟到根外");
    assert.equal(await readlink(link) !== undefined, true);
    await rm(outside, { force: true });
  } finally {
    await dispose(k);
  }
});

test("改名越界：把根外文件 rename 进根内后，读取仍按根与凭据规则判定", async () => {
  const k = await kit();
  try {
    const outside = path.join(k.base, "outside-secret.txt");
    await writeFile(outside, "根外秘密");
    await rename(outside, path.join(k.scratch, "secret.txt"));
    const result = await k.files.execute("file.read", { path: "secret.txt" }, callId("call-moved"));
    assert.equal(result.ok, false, "被搬进根内的凭据名文件仍可读");
  } finally {
    await dispose(k);
  }
});

async function collectBackups(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(next);
      else found.push(next);
    }
  };
  await walk(dir);
  return found;
}


/* ---------- M0-B2 退回单：注入式复现（不靠定时或并发碰运气） ---------- */

/**
 * 在隔离子进程里跑的注入程序：只在实现真正以 wx 建暂存的那一刻注入一次外部动作。
 * 这保证竞争点落在「暂存已写、尚未发布」的窗口里，而不是靠多进程抢时序。
 */
const INJECT_RUNNER = `
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import path from "node:path";

const base = process.env.INJ_BASE;
const mode = process.env.INJ_MODE;
const op = process.env.INJ_OP;
const scratch = path.join(base, "scratch");
const backupDir = path.join(base, "backups");
const target = path.join(scratch, "inj.txt");

const realOpen = fs.promises.open;
const realLink = fs.promises.link;
const realLstat = fs.promises.lstat;
let fired = 0;
let signal;

if (mode === "rewrite" || mode === "replace") {
  fs.promises.open = async (...args) => {
    if (args[1] === "wx" && String(args[0]).includes(".vsh-tmp-") && fired === 0) {
      fired += 1;
      if (mode === "rewrite") {
        fs.writeFileSync(target, "EXTERNAL UPDATE");
      } else {
        const foreign = path.join(base, "foreign.txt");
        fs.writeFileSync(foreign, "EXTERNAL UPDATE");
        fs.renameSync(foreign, target);
      }
    }
    return realOpen(...args);
  };
} else if (mode === "tempclash") {
  fs.promises.open = async (...args) => {
    if (args[1] === "wx" && String(args[0]).includes(".vsh-new-") && fired === 0) {
      fired += 1;
      fs.writeFileSync(String(args[0]), "FOREIGN NOT OURS"); // 这个名字被别人占了
      const error = new Error("EEXIST");
      error.code = "EEXIST";
      throw error; // 我们的独占创建失败
    }
    return realOpen(...args);
  };
} else if (mode === "cancel") {
  // 取消正好落在「提交前那次目标 lstat 发起」与「它返回」之间：先由 wx 暂存标记已提交在即，
  // 再在那次 lstat 真正发起前 abort。实现如果不在 rename 前再同步看一眼 cancelled，
  // 就会把已取消的写入提交出去（身份核验是过的，因为目标内容并没变）。
  const controller = new AbortController();
  signal = controller.signal;
  let staged = false;
  fs.promises.open = async (...args) => {
    if (args[1] === "wx" && String(args[0]).includes(".vsh-tmp-")) staged = true;
    return realOpen(...args);
  };
  fs.promises.lstat = async (...args) => {
    if (staged && fired === 0) {
      fired += 1;
      controller.abort(); // 就在这一次 lstat 返回之前取消
    }
    return realLstat(...args);
  };
} else if (mode === "nolink") {
  fs.promises.link = async () => {
    fired += 1;
    const error = new Error("EPERM");
    error.code = "EPERM";
    throw error;
  };
}
void realLink;
void realLstat;
syncBuiltinESMExports();

const mod = await import(process.env.INJ_MODULE);
const tools = new mod.FileTools({ roots: [scratch], backupDir }, () => undefined);
const result = await tools.execute(op, { path: "inj.txt", content: "MINE" }, { runId: "run-inj", callId: "call-inj", ...(signal ? { signal } : {}) });

const backupRunDir = path.join(backupDir, "run-inj");
console.log(JSON.stringify({
  fired,
  aborted: signal ? signal.aborted : false,
  ok: result.ok,
  code: result.errorCode ?? null,
  target: fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null,
  entries: fs.readdirSync(scratch),
  backups: fs.existsSync(backupRunDir) ? fs.readdirSync(backupRunDir) : [],
  backupContents: fs.existsSync(backupRunDir)
    ? fs.readdirSync(backupRunDir).map((f) => fs.readFileSync(path.join(backupRunDir, f), "utf8"))
    : [],
}));
`;

let injectSeq = 0;

interface InjectReport {
  fired: number;
  aborted: boolean;
  ok: boolean;
  code: string | null;
  target: string | null;
  entries: string[];
  backups: string[];
  backupContents: string[];
}

/** 起注入子进程：mode 决定在实现建暂存的那一刻发生什么。 */
async function inject(mode: string, op: "file.write.new" | "file.write.overwrite", seedTarget: boolean): Promise<{ base: string; report: InjectReport }> {
  await mkdir(path.join(process.cwd(), ".tmp"), { recursive: true });
  const base = await mkdtemp(path.join(process.cwd(), ".tmp", `b2-inject-${process.pid}-${injectSeq++}-`));
  const scratch = path.join(base, "scratch");
  await mkdir(scratch, { recursive: true });
  if (seedTarget) await writeFile(path.join(scratch, "inj.txt"), "ORIG ORIGINAL");
  const moduleUrl = pathToFileURL(SOURCE_FILE).href;
  const proc = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", INJECT_RUNNER],
    { env: { ...process.env, INJ_BASE: base, INJ_MODE: mode, INJ_OP: op, INJ_MODULE: moduleUrl }, encoding: "utf8", timeout: 30_000 },
  );
  if (proc.status !== 0) assert.fail(`注入子进程失败：${proc.stderr.slice(-500)}`);
  const last = proc.stdout.trim().split(String.fromCharCode(10)).pop() ?? "";
  return { base, report: JSON.parse(last) as InjectReport };
}

test("注入回归：暂存写完之后目标被外部就地改写，必须拒绝提交并保留外部更新", async () => {
  const { report } = await inject("rewrite", "file.write.overwrite", true);
  assert.equal(report.fired, 1, "注入没有落在实现的 wx 暂存上");
  assert.equal(report.ok, false, "外部更新被我们的覆盖吞掉了");
  assert.equal(report.code, "VSH_E_FS_VERSION_CONFLICT");
  assert.equal(report.target, "EXTERNAL UPDATE", "外部更新必须原样留在磁盘上");
  assert.deepEqual(report.entries, ["inj.txt"], "不许留下暂存残留");
  assert.equal(report.backups.length, 1, "原始版本应已备份");
  assert.ok((report.backups[0] ?? "").includes("inj.txt"), `备份名不含目标：${report.backups[0]}`);
  assert.deepEqual(report.backupContents, ["ORIG ORIGINAL"]);
});

test("注入回归：同名目标被换成另一个文件（旧句柄 stat 查不出来），必须拒绝提交", async () => {
  const { report } = await inject("replace", "file.write.overwrite", true);
  assert.equal(report.fired, 1);
  assert.equal(report.ok, false, "按旧句柄检查会漏掉换文件的竞争");
  assert.equal(report.code, "VSH_E_FS_VERSION_CONFLICT");
  assert.equal(report.target, "EXTERNAL UPDATE");
  assert.deepEqual(report.entries, ["inj.txt"]);
});

test("注入回归：暂存名已被别人占用时，独占创建失败也不得删掉那个文件", async () => {
  const { base, report } = await inject("tempclash", "file.write.new", false);
  assert.equal(report.fired, 1);
  assert.equal(report.ok, false);
  assert.equal(report.target, null, "没发布成功就不该出现目标");
  assert.equal(report.entries.length, 1, `暂存目录应当只剩别人的那一个文件：${report.entries.join(",")}`);
  const name = report.entries[0] ?? "";
  assert.ok(name.includes(".vsh-new-"), `暂存名不符合预期：${name}`);
  const foreign = path.join(base, "scratch", name);
  assert.equal(readFileSync(foreign, "utf8"), "FOREIGN NOT OURS", "别人的文件不得被我们清掉");
});

test("注入回归：文件系统不支持硬链接时，新建要明确失败，不回落到会覆盖的改名", async () => {
  const { report } = await inject("nolink", "file.write.new", false);
  assert.equal(report.fired, 1);
  assert.equal(report.ok, false);
  assert.equal(report.code, "VSH_E_TOOL_FAILED");
  assert.equal(report.target, null, "回落到 rename 就等于覆盖了别人的同名文件");
  assert.deepEqual(report.entries, [], "失败后不该留暂存");
});

test("注入回归：取消落在暂存之后、提交前那次 lstat 返回之前，不得把已取消的覆盖提交出去", async () => {
  const { report } = await inject("cancel", "file.write.overwrite", true);
  assert.equal(report.fired, 1, "注入没有落在实现的 wx 暂存上");
  assert.equal(report.aborted, true, "取消没能在目标 lstat 返回之前生效");
  assert.equal(report.ok, false, "已取消的调用仍然提交了");
  assert.equal(report.code, "VSH_E_ENGINE_CANCELLED");
  assert.equal(report.target, "ORIG ORIGINAL", "取消后目标内容必须还是原样");
  assert.deepEqual(report.entries, ["inj.txt"], "取消要清掉自有暂存，不留半成品");
  assert.equal(report.backups.length, 1, "取消前已落的副本保留，便于恢复");
  assert.deepEqual(report.backupContents, ["ORIG ORIGINAL"]);
});

test("Windows 名称别名不得越过根边界", async () => {
  const k = await kit();
  try {
    for (const alias of ["notes.txt:secret", "notes.txt.", "notes.txt "]) {
      assert.throws(
        () => k.files.resolveTarget({ path: alias }),
        (error: unknown) => (error as { code?: string }).code === "VSH_E_FS_OUT_OF_ROOTS",
        `别名被接受：${alias}`,
      );
      const result = await k.files.execute("file.read", { path: alias }, callId("call-alias"));
      assert.equal(result.ok, false, `别名读取未被拒：${alias}`);
      assert.equal(result.errorCode, "VSH_E_FS_OUT_OF_ROOTS");
    }
    // 普通名字不能被误拒：点号、空格、冒号以外的形式都要放行。
    for (const fine of ["notes.txt", "a..txt", "a b.txt", "a.txt.bak"]) {
      assert.equal(typeof k.files.resolveTarget({ path: fine }), "string", `正常名字被拒：${fine}`);
    }
  } finally {
    await dispose(k);
  }
});

test("Windows 联接（junction）不得绕过根边界（能建联接的环境才测）", async (t) => {
  if (process.platform !== "win32") {
    t.skip("联接是 Windows 的机制，其它平台没有");
    return;
  }
  const k = await kit();
  try {
    const outside = path.join(k.base, "junction-outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "根外联接内容");
    const junction = path.join(k.scratch, "jct");
    try {
      await symlink(outside, junction, "junction");
    } catch (error) {
      t.skip(`当前环境不允许创建联接：${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
      return;
    }
    const result = await k.files.execute("file.read", { path: "jct/secret.txt" }, callId("call-jct"));
    assert.equal(result.ok, false, "联接被跟到了根外");
    assert.equal(result.errorCode, "VSH_E_FS_OUT_OF_ROOTS");
  } finally {
    await dispose(k);
  }
});
