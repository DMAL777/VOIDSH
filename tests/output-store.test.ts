import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { bashTool, findBash } from '../apps/host/src/builtins/services/bash.ts';
import { OutputStore } from '../apps/host/src/builtins/services/output-store.ts';

function fixture(t: TestContext, limits = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "vsh 'test $-"));
  const store = new OutputStore(limits, base);
  t.after(() => { store.cleanup(); rmdirSync(base); });
  const files = () => readdirSync(base).flatMap(dir => readdirSync(path.join(base, dir)).map(f => path.join(base, dir, f)));
  return { store, files };
}

test('短输出和 64 KiB 边界不创建文件；跨块卸载保留首尾及完整原始字节', t => {
  const { store, files } = fixture(t);
  const small = store.capture();
  small.write(Buffer.alloc(65536, 65));
  assert.equal(small.finish(), 'A'.repeat(65536));
  assert.deepEqual(files(), []);
  const raw = Buffer.from('中文'.repeat(20000));
  const large = store.capture();
  for (let i = 0; i < raw.length; i += 701) large.write(raw.subarray(i, i + 701));
  const preview = large.finish();
  assert.match(preview, /^中文.*已截断.*120000 字节.*完整输出.*中文$/s);
  assert.doesNotMatch(preview, /�/);
  assert.ok(preview.includes("'\\''"));
  assert.equal(files().length, 1);
  assert.deepEqual(readFileSync(files()[0]!), raw);
  if (process.platform !== 'win32') assert.equal(statSync(files()[0]!).mode & 0o777, 0o600);
});

test('文件硬上限、总字节及数量预算，写入中不被驱逐，清理后无残留', t => {
  const { store, files } = fixture(t, { fileBytes: 70000, totalBytes: 138000, files: 2 });
  const first = store.capture();
  first.write(Buffer.alloc(80000, 65));
  first.write(Buffer.from('末尾'));
  const add = (byte: number, length = 66000) => {
    const next = store.capture(); next.write(Buffer.alloc(length, byte)); return next.finish();
  };
  add(66); add(67);
  assert.deepEqual(files().map(f => readFileSync(f)[0]).sort(), [65, 67]);
  assert.match(first.finish(), /仅保存前 70000 字节.*末尾$/s);
  assert.deepEqual(files().map(f => statSync(f).size).sort(), [66000, 70000]);
  store.cleanup();
  add(68, 71000); add(69, 71000);
  assert.equal(files().length, 1);
  assert.deepEqual(readFileSync(files()[0]!), Buffer.alloc(70000, 69));
});

test('临时目录不可用时照常给出首尾且不承诺重读', () => {
  const stream = new OutputStore({}, 'relative').capture();
  stream.write(Buffer.from('首' + 'x'.repeat(80000) + '尾'));
  assert.match(stream.finish(), /^首.*存储不可用.*尾$/s);
});

const bash = findBash(process.env.VSH_BASH_PATH);
test('默认工厂分别卸载 stdout/stderr，非零退出仍能用提示命令重读中段', { skip: !bash }, async () => {
  const tool = bashTool(bash!, process.cwd(), []);
  const call = (command: string) => tool.execute({ command }, { runId: '../unsafe', callId: '../../unsafe', signal: new AbortController().signal });
  const result = await call(`for i in {1..2000}; do printf 'out-%04d %040d\\n' "$i" 0; done; printf '%80000s' z >&2; exit 7`);
  assert.equal(result.ok, false);
  assert.match(result.content, /退出码 7.*out-0001.*out-2000.*stderr:.*z$/s);
  const commands = [...result.content.matchAll(/按行重读：([^\n]+)/g)].map(m => m[1]!);
  assert.equal(commands.length, 2);
  assert.notEqual(commands[0], commands[1]);
  assert.doesNotMatch(commands.join(''), /unsafe/);
  const lines = await call(commands[0]!);
  assert.equal(lines.ok, true, lines.content);
  assert.match(lines.content, /out-0101.*out-0150/s);
  assert.doesNotMatch(lines.content, /out-0100|out-0151/);
  const bytes = result.content.match(/按字节重读：([^\n]+)/)![1]!;
  assert.match((await call(bytes)).content, /out-0170/);
});
