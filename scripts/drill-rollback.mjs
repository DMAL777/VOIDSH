// 仅操作新建的临时目录和合成数据，不读取用户工作根。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';

const git = (...args) => execFileSync('git', args, {encoding:'utf8'}).trim();
const dir = mkdtempSync(join(tmpdir(),'void-drill-'));
const bundle = join(dir,'before.bundle');
const restored = join(dir,'restored');
const before = git('rev-parse','--verify','--end-of-options',`${process.argv[2] ?? '8e9f0cfda902ed6584db6163508beacde509fd11'}^{commit}`);
git('bundle','create',bundle,'--all');
git('bundle','verify',bundle);
git('clone','-q','--no-checkout',bundle,restored);
git('-C',restored,'checkout','-q','--detach',before);
assert.equal(git('-C',restored,'rev-parse','HEAD'), before);
git('-C',restored,'fsck','--full');
// 兼容尚未迁至 builtins 的历史提交，仅从隔离还原的仓库加载。
const currentStore = join(restored,'apps/host/src/builtins/services/session-store.ts');
const historicalStore = existsSync(currentStore) ? currentStore : join(restored,'apps/host/src','session-store.ts');
const Old = (await import(pathToFileURL(historicalStore))).SQLiteStore;
const dbPath = name => join(dir,name,'sessions.sqlite');
const original = new Old(join(dir,'before'));
const msg = {id:'prior',runId:'old',role:'user',createdAt:'2026-12-31T00:00:00.000Z',content:[{type:'text',text:'升级前'}]};
try {
  await original.createSession('s');
  await original.recordRunStart('old','s');
  await original.appendMessage('s',msg);
} finally { await original.close(); }
const snapshot = join(dir,'offline.sqlite');
copyFileSync(dbPath('before'),snapshot);
const candidate = new SQLiteStore(join(dir,'before'));
try {
  assert.deepEqual(await candidate.history('s'),[msg]);
  await candidate.deleteSession('s');
  assert.equal(await candidate.getSession('s'),undefined);
} finally { await candidate.close(); }
mkdirSync(join(dir,'rollback'));
copyFileSync(snapshot,dbPath('rollback'));
assert.deepEqual(readFileSync(snapshot), readFileSync(dbPath('rollback')));
const db = new DatabaseSync(dbPath('rollback'), {readOnly:true});
try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok'); }
finally { db.close(); }
const rollback = new Old(join(dir,'rollback'));
try {
  assert.deepEqual(await rollback.history('s'),[msg]);
  await rollback.appendMessage('s',{...msg,id:'after'});
  assert.equal((await rollback.history('s')).length,2);
} finally { await rollback.close(); }
console.log(`恢复通过：${before}；Git 历史、SQLite 完整性、旧版读写均正常。演练目录：${dir}`);
