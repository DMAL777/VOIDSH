import { SQLiteStore } from "../../apps/host/src/builtins/services/session-store.ts";
// task-8 可运行回归（node --test）：合成写入、中断恢复、路径隔离与新增功能用例。
// 全部离线：临时目录合成数据 + 直连 FileTools/VshRuntime 构造，不执行真实故障注入、
// 不接触真实模型或密钥、不触真实用户数据。系统级隔离与真实写入仍未授权，不在本文件范围。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { FileTools } from "../../apps/host/src/builtins/services/file-tools.ts";
import { VshRuntime } from "../../apps/host/src/runtime.ts";
import { checkSynthetic, syntheticWriteCases } from "./fixtures.ts";
import type { ModelConnectionSpec } from "@voidsh/contracts";
import { RunRegistry, ToolDispatcher } from "@voidsh/core";
import { AuthorizationBroker, createBuiltinPolicy } from "@voidsh/policy";

// cordis 只装在 apps/host 下（与 runtime-lifecycle.test.ts 同款解析办法）。
const rootDir = join(import.meta.dirname, "..", "..");
const requireFromHost = createRequire(join(rootDir, "apps", "host", "package.json"));
const { Context } = requireFromHost("@deepseek-ai/cordis") as { Context: new () => { plugin(fn: (nested: unknown) => void | Promise<void>): Promise<unknown>; fiber: { dispose(): Promise<unknown> } } };

async function tmpRoot(prefix: string): Promise<{ base: string; root: string; cleanup: () => Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const root = join(base, "root");
  await mkdir(root, { recursive: true });
  return { base, root, cleanup: async () => { if (dirname(base) === tmpdir() && base.startsWith(join(tmpdir(), "dev-batch-"))) await rm(base, { recursive: true, force: true }); } };
}

test("合成写入边界（纯数据）", () => {
  for (const c of syntheticWriteCases) assert.deepEqual(checkSynthetic(c), [], c.name);
});

test("合成写入回归：落盘字节/摘要绑定/无预读可写", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-write-");
  t.after(cleanup);
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const ctx = { runId: "w1", callId: "c1", signal: new AbortController().signal };
  const content = "\uFEFFline1\r\nline2\n";
  assert.ok((await tools.execute("file.write.new", { path: "a.txt", content }, ctx)).ok);
  assert.equal(await readFile(join(root, "a.txt"), "utf8"), content);
  // 无预读写入后绑定摘要：随后分页/全文读不触发版本冲突（写入即基线）。
  // task-10：全文读取保留 BOM——直接与原文比对（落盘检查上方已保留）。
  const r = await tools.execute("file.read", { path: "a.txt" }, ctx);
  assert.ok(r.ok);
  assert.equal(r.content, content);
});

test("路径隔离回归：越界与穿越拒绝", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-iso-");
  t.after(cleanup);
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const ctx = { runId: "iso", callId: "c", signal: new AbortController().signal };
  for (const p of ["../../etc/passwd", "a/../../b.txt", join(root, "..", "outside.txt")]) {
    const r = await tools.execute("file.read", { path: p }, ctx);
    assert.equal(r.ok, false, p);
  }
  assert.ok((await tools.execute("file.write.new", { path: "ok.txt", content: "x" }, ctx)).ok);
});

test("G01 大文件分页：全文拒绝/分页可用/页正文上限/超长行拒绝", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-large-");
  t.after(cleanup);
  const line = "x".repeat(30) + "\r\n"; // 32 字节/行
  const big = line.repeat(2200); // 70400 字节 > 65536
  await writeFile(join(root, "big.txt"), big);
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const ctx = { runId: "g1", callId: "c", signal: new AbortController().signal };
  const full = await tools.execute("file.read", { path: "big.txt" }, ctx);
  assert.equal(full.ok, false);
  assert.ok(full.content.includes("读取上限"));
  const page = await tools.execute("file.read", { path: "big.txt", offset: 2, limit: 1 }, ctx);
  assert.ok(page.ok);
  assert.ok(page.content.startsWith("第 2-2 行"));
  const body = page.content.slice(page.content.indexOf("\n") + 1);
  assert.ok(Buffer.byteLength(body) <= 65536);
  assert.equal(body, line);
  // 页内超长行（70000 字节 > 页正文上限）：分页拒绝，不无限累积。
  await writeFile(join(root, "long.txt"), "y".repeat(70000));
  const long = await tools.execute("file.read", { path: "long.txt", offset: 1, limit: 1 }, ctx);
  assert.equal(long.ok, false);
  // task-15 新文案：单行过长 + 实际字节数 + 整页拒绝不截断，且不返回正文。
  assert.ok(long.content.includes("单行过长"), long.content);
  assert.ok(long.content.includes("70000"), "应含实际字节数");
  assert.ok(long.content.includes("整页拒绝不截断"), long.content);
  assert.ok(long.content.length < 200, "不得返回正文");
  // task-9：第一行 70000 字节、只读第二行——页外行流式丢弃，应成功。
  await writeFile(join(root, "longhead.txt"), "z".repeat(70000) + "\r\nsecond\r\n");
  const skip = await tools.execute("file.read", { path: "longhead.txt", offset: 2, limit: 1 }, ctx);
  assert.ok(skip.ok, skip.content);
  assert.equal(skip.content.slice(skip.content.indexOf("\n") + 1), "second\r\n");
  // task-10：first+LF+70000 个 a（无末尾换行），offset=1 limit=1——页外无换行尾行也计数：
  // 应报「共 2 行，下一页 offset=2」，而不是「共 1 行，已到结尾」。
  await writeFile(join(root, "tail.txt"), "first\n" + "a".repeat(70000));
  const tail = await tools.execute("file.read", { path: "tail.txt", offset: 1, limit: 1 }, ctx);
  assert.ok(tail.ok, tail.content);
  assert.ok(tail.content.includes("共 2 行"), tail.content.split("\n")[0]);
  assert.ok(tail.content.includes("下一页 offset=2"), tail.content.split("\n")[0]);
});

test("G01 累计预算：同 run 并发分页，提交前原子累计，超额拒绝", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-budget-");
  t.after(cleanup);
  const line = "x".repeat(30) + "\r\n";
  await writeFile(join(root, "big.txt"), line.repeat(2200));
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const ctx = { runId: "g2", callId: "c", signal: new AbortController().signal };
  // 每页 2048 行 × 32 字节 = 65536；预算 4×65536=262144 → 至多 4 页成功，提交为同步检查+累加，
  // 交错顺序不影响成功数。
  const rs = await Promise.all(Array.from({ length: 6 }, () => tools.execute("file.read", { path: "big.txt", offset: 1, limit: 2048 }, ctx)));
  const ok = rs.filter((r) => r.ok);
  assert.ok(ok.length <= 4, `成功页数 ${ok.length} 应 ≤ 4`);
  let total = 0;
  for (const r of ok) {
    const body = r.content.slice(r.content.indexOf("\n") + 1);
    assert.ok(Buffer.byteLength(body) <= 65536, "单页正文 ≤ maxReadBytes");
    total += Buffer.byteLength(body);
  }
  assert.ok(total <= 4 * 65536, `累计正文 ${total} ≤ 262144`);
  for (const r of rs.filter((item) => !item.ok)) assert.ok(r.content.includes("超过预算"), `失败应说明预算：${r.content.slice(0, 60)}`);
});

test("定位→分页→外部换版拒绝：真实 Dispatcher 全链", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-locate-");
  t.after(cleanup);
  // 68023 字节级大文件：默认 file.search 跳过限额之外，locate 显式模式可定位。
  const markerLine = 1101;
  const big = "x".repeat(60) + "\r\n";
  await writeFile(join(root, "big.ts"), big.repeat(1100) + "TARGETMARK\r\n" + "y".repeat(30) + "\n");
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const runs = new RunRegistry();
  const dispatcher = new ToolDispatcher(runs, createBuiltinPolicy(runs, new AuthorizationBroker({ ttlMs: 60000 })).interceptor);
  for (const descriptor of tools.descriptors()) {
    dispatcher.register({ ...descriptor, resolveTarget: tools.resolveTarget, execute: (args, ctx2) => tools.execute(descriptor.name, args, ctx2) });
  }
  runs.create("L1", "s1");
  const signal = new AbortController().signal;
  const located = await dispatcher.execute("L1", "c1", "file.search", { path: "big.ts", query: "TARGETMARK", locate: true }, signal);
  assert.equal(located.ok, true, located.content);
  assert.ok(located.content.includes(`匹配行号：${markerLine}`), located.content);
  assert.ok(!located.content.includes("TARGETMARK"), "不回显命中行内容");
  const page = await dispatcher.execute("L1", "c2", "file.read", { path: "big.ts", offset: markerLine, limit: 1 }, signal);
  assert.equal(page.ok, true, page.content);
  // 外部换版：定位绑定的摘要应让分页读取发现冲突。
  await writeFile(join(root, "big.ts"), ("w".repeat(60) + "\r\n").repeat(1100) + "OTHERMARK\r\n" + "y".repeat(30) + "\n");
  const changed = await dispatcher.execute("L1", "c3", "file.read", { path: "big.ts", offset: markerLine, limit: 1 }, signal);
  assert.equal(changed.ok, false);
  assert.equal(changed.errorCode, "VSH_E_FS_VERSION_CONFLICT");
});

test("定位合成回归：中文空格、双文件、长行后分页", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-locate2-");
  t.after(cleanup);
  const ctx = { runId: "L2", callId: "c", signal: new AbortController().signal };
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  // 中文空格文件名与内容。
  await writeFile(join(root, "中文 文件.txt"), "第一行\r\n你好 世界 target\r\n");
  const cn = await tools.execute("file.search", { path: "中文 文件.txt", query: "target", locate: true }, ctx);
  assert.ok(cn.ok, cn.content);
  assert.ok(cn.content.includes("匹配行号：2"), cn.content);
  // 双文件：各自定位互不干扰。
  await writeFile(join(root, "a.txt"), "alpha\nbeta target\n");
  await writeFile(join(root, "b.txt"), "gamma\ntarget delta\n");
  const ra = await tools.execute("file.search", { path: "a.txt", query: "target", locate: true }, ctx);
  const rb = await tools.execute("file.search", { path: "b.txt", query: "target", locate: true }, ctx);
  assert.ok(ra.ok && ra.content.includes("匹配行号：2"), ra.content);
  assert.ok(rb.ok && rb.content.includes("匹配行号：2"), rb.content);
  // 长行后分页：70000 字节首行之后的命中行可分页；命中超长行本身给无法回读提示。
  await writeFile(join(root, "long.txt"), "z".repeat(70000) + "\r\naftermark\r\n");
  const after = await tools.execute("file.search", { path: "long.txt", query: "aftermark", locate: true }, ctx);
  assert.ok(after.ok && after.content.includes("匹配行号：2"), after.content);
  const readAfter = await tools.execute("file.read", { path: "long.txt", offset: 2, limit: 1 }, ctx);
  assert.ok(readAfter.ok);
  const hitLong = await tools.execute("file.search", { path: "long.txt", query: "zzz", locate: true }, ctx);
  assert.ok(hitLong.ok, hitLong.content);
  assert.ok(hitLong.content.includes("无法整行分页读取"), hitLong.content);
  // 默认限额未放宽：locate=false（缺省）对超限单文件走默认契约——ok:true 且明确「未扫描」。
  const plain = await tools.execute("file.search", { path: "long.txt", query: "aftermark" }, ctx);
  assert.ok(plain.ok, `默认契约 ok:true 明示未扫描，got ${plain.ok}`);
  assert.ok(plain.content.includes("未扫描") && plain.content.includes("超大文件"), plain.content);
});

test("预算原子提交（4096：offset=1 limit=60 重复读，串/并行恰 4 过 6 拒）", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-budget-");
  t.after(cleanup);
  const big = "x".repeat(60) + "\r\n";
  // 夹具 301 行×62B≈18662B：>4096（走流式分页）且 <8×4096=32768（扫描封顶内，不被先拒）。
  await writeFile(join(root, "b2.ts"), big.repeat(300) + "TARGETMARK\r\n");
  const size = (await readFile(join(root, "b2.ts"))).length;
  assert.ok(size > 4096 && size < 32768, `fixture size ${size}`);
  const mk = (maxReadBytes = 4096) => new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true, maxReadBytes }, () => {});

  // 串行：重复读同一有效页（offset=1 limit=60，单页 60×62=3720B≤4096）——恰 4 页入预算，
  // 第 5 次起剩余预算不足拒绝（14880+3720>16384），不断言超额也成功。
  const tools = mk();
  let pass = 0;
  let reject = 0;
  for (let i = 0; i < 10; i++) {
    const r = await tools.execute("file.read", { path: "b2.ts", offset: 1, limit: 60 }, { runId: "B1", callId: `c${i}`, signal: new AbortController().signal });
    if (r.ok) pass++;
    else {
      assert.ok(r.content.includes("预算"), `拒绝原因应为剩余预算不足：${r.content}`);
      reject++;
    }
  }
  assert.equal(pass, 4, `串行应恰 4 过（实际 ${pass}）`);
  assert.equal(reject, 6, `串行应恰 6 拒（实际 ${reject}）`);

  // 并发同 run：10 路入口同见 used=0 → 提交阶段同步复核——恰 4 过 6 拒。
  const tools2 = mk();
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => tools2.execute("file.read", { path: "b2.ts", offset: 1, limit: 60 }, { runId: "B2", callId: `p${i}`, signal: new AbortController().signal })),
  );
  assert.equal(results.filter((r) => r.ok).length, 4, "并发应恰 4 过");
  assert.ok(results.every((r) => r.ok || r.content.includes("预算")), "拒绝均应为预算文案");

  // 1024×4 口径：maxReadBytes=1024（预算 4096），limit=16（16×61=976B/页），串行恰 4 过 6 拒。
  const small = "x".repeat(60) + "\n";
  await writeFile(join(root, "b3.txt"), small.repeat(100));
  const tools3 = mk(1024);
  let p2 = 0;
  let r2 = 0;
  for (let i = 0; i < 10; i++) {
    const r = await tools3.execute("file.read", { path: "b3.txt", offset: 1, limit: 16 }, { runId: "B7", callId: `s${i}`, signal: new AbortController().signal });
    if (r.ok) p2++;
    else {
      assert.ok(r.content.includes("预算"), r.content);
      r2++;
    }
  }
  assert.equal(p2, 4, `1024 串行应恰 4 过（实际 ${p2}）`);
  assert.equal(r2, 6, `1024 串行应恰 6 拒（实际 ${r2}）`);

  // 首读目标（新 run 首次读取标记行）：必须成功，不得误拒。
  const first = await tools2.execute("file.read", { path: "b2.ts", offset: 301, limit: 1 }, { runId: "B3", callId: "f", signal: new AbortController().signal });
  assert.equal(first.ok, true, first.content);
});

test("定位预算用例：hit+LF×200、maxReadBytes=1024、串并行 10 次", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-locatebudget-");
  t.after(cleanup);
  await writeFile(join(root, "big.txt"), "hit\n".repeat(200));
  const mk = () => new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true, maxReadBytes: 1024 }, () => {});
  // 串行 10 次：累计输出不超预算（4×1024=4096），至少 1 次剩余预算不足拒绝，无版本冲突。
  const tools = mk();
  let bytes = 0;
  let rejected = 0;
  for (let i = 0; i < 10; i++) {
    const r = await tools.execute("file.search", { path: "big.txt", query: "hit", locate: true }, { runId: "LB1", callId: `c${i}`, signal: new AbortController().signal });
    if (r.ok) bytes += Buffer.byteLength(r.content);
    else {
      assert.ok(r.content.includes("预算"), r.content);
      rejected++;
    }
  }
  assert.ok(bytes <= 4096, `定位累计输出 ${bytes} 不应超预算`);
  assert.ok(rejected >= 1, "应有预算拒绝");
  // 同 run 并发 10 次：提交阶段复核——累计仍不超预算。
  const tools2 = mk();
  const res2 = await Promise.all(
    Array.from({ length: 10 }, (_, i) => tools2.execute("file.search", { path: "big.txt", query: "hit", locate: true }, { runId: "LB3", callId: `q${i}`, signal: new AbortController().signal })),
  );
  let bytes2 = 0;
  for (const r of res2) if (r.ok) bytes2 += Buffer.byteLength(r.content);
  assert.ok(bytes2 <= 4096, `同 run 并发定位累计 ${bytes2} 不应超预算`);
  // 独立 run 并发：各 run 预算独立，互不影响，全部成功。
  const res3 = await Promise.all(
    Array.from({ length: 10 }, (_, i) => tools.execute("file.search", { path: "big.txt", query: "hit", locate: true }, { runId: `LB2-${i}`, callId: `u${i}`, signal: new AbortController().signal })),
  );
  assert.ok(res3.every((r) => r.ok), "独立 run 不应受他人预算影响");
});

test("真实注入交错：终态清理不复活代次、同 ID 新表（fs.lstat 包装 + syncBuiltinESMExports）", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-epoch-");
  t.after(cleanup);
  // task-15：注入用 (await import('node:fs/promises')).default 可变对象 + syncBuiltinESMExports，
  // 不用模块命名空间（命名空间不可变，补丁不生效）。
  const fsDefault = ((await import("node:fs/promises")) as { default: typeof import("node:fs/promises") }).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const originalLstat = fsDefault.lstat;
  const big = "x".repeat(60) + "\r\n";
  await writeFile(join(root, "e1.ts"), big.repeat(300) + "TARGETMARK\r\n");
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  const priv = tools as unknown as {
    readDigests: Map<string, Map<string, string>>;
    pageBudgets: Map<string, Map<string, number>>;
    discardApprovalVersions(runId: string): void;
  };
  let armDiscard = false;
  let armAbort = false;
  let abortTarget: AbortController | null = null;
  const wrapped = async (...a: Parameters<typeof originalLstat>) => {
    const st = await originalLstat(...a);
    // 真实异步交错：在 execute 期间（含最后身份复核 lstat 返回处）触发同实例终态清理或取消。
    if (armDiscard) priv.discardApprovalVersions("E1");
    if (armAbort && abortTarget !== null) abortTarget.abort();
    return st;
  };
  try {
    (fsDefault as { lstat: typeof originalLstat }).lstat = wrapped as typeof originalLstat;
    syncBuiltinESMExports();
    // 全新 run（无写入）首次 locate：清理发生在执行期间 → 提交按代次跳过，摘要/预算表不复活。
    armDiscard = true;
    const res = await tools.execute("file.search", { path: "e1.ts", query: "TARGETMARK", locate: true }, { runId: "E1", callId: "L", signal: new AbortController().signal });
    armDiscard = false;
    assert.equal(res.ok, true, res.content);
    assert.ok(res.content.includes("匹配行号：301"), res.content);
    assert.equal(priv.readDigests.has("E1"), false, "清理后摘要表不得复活");
    assert.equal(priv.pageBudgets.has("E1"), false, "清理后预算表不得复活");
    // 同 ID 新表：清理后同 runId 新操作 → 入口建立新代次 → 首读成功且重建干净表，无旧代残留冲突。
    const fresh = await tools.execute("file.read", { path: "e1.ts", offset: 301, limit: 1 }, { runId: "E1", callId: "N", signal: new AbortController().signal });
    assert.equal(fresh.ok, true, fresh.content);
    assert.equal(priv.readDigests.has("E1"), true, "新代次首次成功读取应重建干净摘要表");
    // 同实例最后 lstat 期间 abort：lstat 返回后触发取消 → 提交前同步复核报 VSH_E_ENGINE_CANCELLED，不提交。
    const ac2 = new AbortController();
    armDiscard = false;
    armAbort = true;
    abortTarget = ac2;
    const aborted = await tools.execute("file.read", { path: "e1.ts", offset: 1, limit: 300 }, { runId: "E2", callId: "A", signal: ac2.signal });
    armAbort = false;
    abortTarget = null;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.errorCode, "VSH_E_ENGINE_CANCELLED");
    assert.equal(priv.readDigests.has("E2"), false, "取消后不得提交摘要表");
  } finally {
    (fsDefault as { lstat: typeof originalLstat }).lstat = originalLstat;
    syncBuiltinESMExports();
  }
});

test("定位模式跳过分类与摘要不可覆盖（task-12）", async (t) => {
  const { root, cleanup } = await tmpRoot("dev-batch-locate3-");
  t.after(cleanup);
  const ctx = { runId: "L3", callId: "c", signal: new AbortController().signal };
  const tools = new FileTools({ roots: [root], backupDir: join(root, "..", "backup"), requireApprovalSnapshots: true }, () => {});
  // 除「超大」外的跳过分类在 locate 下仍拒绝：隐藏、备份扩展、构建目录、node_modules。
  await mkdir(join(root, "dist"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, ".hide.ts"), "x\nTARGETMARK\n");
  await writeFile(join(root, "mock.ts.bak"), "x\nTARGETMARK\n");
  await writeFile(join(root, "dist", "demo.ts"), "x\nTARGETMARK\n");
  await writeFile(join(root, "node_modules", "demo.ts"), "x\nTARGETMARK\n");
  for (const p of [".hide.ts", "mock.ts.bak", "dist/demo.ts", "node_modules/demo.ts"]) {
    const r = await tools.execute("file.search", { path: p, query: "TARGETMARK", locate: true }, ctx);
    assert.equal(r.ok, false, `${p} 应被跳过分类拒绝，got ok`);
  }
  // 已有摘要不可覆盖：基线 v1 后外部改 v2，locate 报冲突且原摘要保留（随后分页仍按 v1 基线判冲突）。
  await writeFile(join(root, "v.ts"), "const i=1\nTARGETMARK\n");
  const first = await tools.execute("file.read", { path: "v.ts" }, ctx);
  assert.ok(first.ok, first.content);
  await writeFile(join(root, "v.ts"), "const i=2\nTARGETMARK\n");
  const located = await tools.execute("file.search", { path: "v.ts", query: "TARGETMARK", locate: true }, ctx);
  assert.equal(located.ok, false);
  assert.equal(located.errorCode, "VSH_E_FS_VERSION_CONFLICT", located.content);
});

test("中断恢复回归：journal×stopReason 期望改判（合成 store，无故障注入）", async (t) => {
  const { base, cleanup } = await tmpRoot("dev-batch-recover-");
  t.after(cleanup);
  const storeDir = join(base, "store");
  await mkdir(storeDir, { recursive: true });
  const cases: { runId: string; stopReason: import("@voidsh/contracts").StopReason; expect: string }[] = [
    { runId: "r-ok", stopReason: "stop", expect: "succeeded" },
    { runId: "r-len", stopReason: "length", expect: "failed" },
    { runId: "r-err", stopReason: "error", expect: "failed" },
    { runId: "r-abort", stopReason: "aborted", expect: "cancelled" },
    { runId: "r-tool", stopReason: "toolUse", expect: "succeeded" },
  ];
  const store = new SQLiteStore(storeDir);
  await store.createSession("s1");
  for (const c of cases) {
    await store.recordRunStart(c.runId, "s1");
    await store.appendMessage("s1", { id: `${c.runId}-m`, role: "assistant", runId: c.runId,
      stopReason: c.stopReason, createdAt: new Date().toISOString(), content: [{ type: "text", text: "partial" }] });
    await store.recordRunFinish(c.runId, "succeeded");
  }
  await store.close();
  const connection: ModelConnectionSpec = { id: "dummy", adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", modelId: "dummy", credentialRef: "VSH_NEVER_USED", connectTimeoutMs: 1000, streamIdleTimeoutMs: 1000 };
  const cordis = new Context();
  let runtime: VshRuntime | undefined;
  await cordis.plugin((nested: unknown) => {
    runtime = new VshRuntime(nested as ConstructorParameters<typeof VshRuntime>[0], {
      connection,
      fileRoots: [join(base, "root")],
      backupDir: join(base, "backup"),
      storeDir,
    });
  });
  assert.ok(runtime);
  await runtime.ready;
  for (const c of cases) assert.equal(runtime.status(c.runId), c.expect, c.runId);
  runtime.dispose();
  await cordis.fiber.dispose();
});
