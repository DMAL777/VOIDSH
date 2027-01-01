import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sheetPreview } from "../apps/host/src/builtins/services/sheet-preview.ts";

const XLSX = createRequire(new URL("../apps/host/package.json", import.meta.url))("@e965/xlsx");

async function fixture(t: TestContext, format: string, extra: object = {}) {
  const dir = await mkdtemp(join(tmpdir(), "voidsh-sheet-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `测试.${format}`);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["仅首页"]]), "首页");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ["跳过首行"], [], ["中文 & 甲", null, 42], [{ t: "n", f: "1+2", v: 12345 }],
    ...Array.from({ length: 500 }, (_, i) => ["尾部".repeat(40), i]),
  ]), "数据表");
  await writeFile(path, XLSX.write(book, { type: "buffer", bookType: format, compression: true, ...extra }));
  return path;
}

for (const format of ["xlsx", "xls", "ods"]) {
  test(`${format}：工作表、真实行号、稀疏列、缓存值及截断`, async t => {
    const file = await fixture(t, format, { bookSST: true });
    const result = await sheetPreview(file, file, 3, 1);
    assert.match(result, /首页.*数据表/);
    assert.doesNotMatch(result, /仅首页|跳过首行|1\+2/);
    assert.match(result, /\n3:\t中文 & 甲\t\t42\n4:\t12345/);
    assert.ok(result.length <= 16000);
    assert.match(result, /已截断/);
  });
}

test("默认页、非共享字符串、参数检查及拒绝伪装 ZIP", async t => {
  const file = await fixture(t, "xlsx");
  assert.match(await sheetPreview(file, "BOOK.XLSX"), /\n1:\t仅首页/);
  await assert.rejects(sheetPreview(file, file, 0), /起始行/);
  await assert.rejects(sheetPreview(file, file, 1, 2), /索引越界/);
  await assert.rejects(sheetPreview(file, "假.xls"), /XLS/);
});

test("拒绝声明超大展开尺寸的压缩项", async t => {
  const file = await fixture(t, "xlsx");
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(file);
  const header = bytes.indexOf(Buffer.from("504b0102", "hex"));
  assert.ok(header > 0);
  bytes.writeUInt32LE(900 * 1024 * 1024, header + 24);
  await writeFile(file, bytes);
  await assert.rejects(sheetPreview(file, file), /超限|size/i);
});
