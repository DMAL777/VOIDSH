import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { Checkpoint } from '../apps/host/src/builtins/services/compaction.ts';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'void-checkpoints-'));
  t.after(() => {
    assert.equal(dirname(dir), tmpdir());
    assert.ok(basename(dir).startsWith('void-checkpoints-'));
    rmSync(dir, { recursive: true });
  });
  return dir;
}

function version(id: string): Checkpoint {
  return { id, timestamp: 'now', sourceCount: 4, count: 2, digest: 'same', summary: `摘要${id}`,
    firstKeptEntryId: 'm3', tokensBefore: 100 };
}

test('候选仅允许按会话、当前版本且仅一次提交或回滚', async () => {
  const store = new SQLiteStore();
  try {
    await store.createSession('a'); await store.createSession('b');
    store.saveCompact('a', version('1'));
    store.saveCompact('a', version('2'));
    store.saveCompact('b', version('1'));
    assert.equal(store.rejectCompact('b', '2'), false);
    assert.equal(store.rejectCompact('a', '1'), false);
    assert.equal(store.acceptCompact('a', '1'), false);
    assert.deepEqual(store.pendingCompact('a'), version('2'));
    assert.equal(store.acceptCompact('a', '2'), true);
    assert.equal(store.acceptCompact('a', '2'), false);
    assert.equal(store.rejectCompact('a', '2'), false);
    assert.equal(store.pendingCompact('a'), undefined);
    assert.equal(store.rejectCompact('a', '1'), false);
    assert.equal(store.undoCompact('a'), true);
    assert.deepEqual(store.pendingCompact('a'), version('1'));
    assert.equal(store.rejectCompact('a', '1'), true);
    assert.equal(store.rejectCompact('a', '1'), false);
    assert.equal(store.latestCompact('a'), undefined);
    assert.throws(() => store.saveCompact('a', version('2')), /UNIQUE/);
    assert.deepEqual(store.pendingCompact('b'), version('1'));
  } finally { await store.close(); }
});

test('重启保留待验证和已接受状态；拒绝、分支重压和逐级撤销不改变原文', async t => {
  const dir = directory(t);
  let store = new SQLiteStore(dir);
  try {
    await store.createSession('s');
    await store.appendMessage('s', { id: 'm', role: 'user', createdAt: 'now', runId: 'r', content: [{ type: 'text', text: '原文' }] });
    const history = await store.history('s');
    for (const id of ['1', '2', '3']) {
      store.saveCompact('s', version(id));
      if (id !== '3') assert.equal(store.acceptCompact('s', id), true);
    }
    await store.close(); store = new SQLiteStore(dir);
    assert.deepEqual(store.pendingCompact('s'), version('3'));
    assert.equal(store.rejectCompact('s', '3'), true);
    assert.deepEqual(store.latestCompact('s'), version('2'));
    assert.equal(store.pendingCompact('s'), undefined);
    store.saveCompact('s', version('4'));
    assert.equal(store.rejectCompact('s', '3'), false);
    assert.equal(store.undoCompact('s'), true);
    await store.close(); store = new SQLiteStore(dir);
    for (const id of ['2', '1']) {
      assert.deepEqual(store.latestCompact('s'), version(id));
      assert.equal(store.rejectCompact('s', id), false);
      assert.equal(store.undoCompact('s'), true);
    }
    assert.equal(store.undoCompact('s'), false);
    assert.deepEqual(await store.history('s'), history);
    const db = new DatabaseSync(join(dir, 'sessions.sqlite'));
    try {
      assert.deepEqual(db.prepare('SELECT state FROM compactions ORDER BY seq').all().map(row => row.state),
        ['undone', 'undone', 'rejected', 'undone']);
      await store.deleteSession('s');
      assert.equal(db.prepare('SELECT 1 FROM compactions').get(), undefined);
    } finally { db.close(); }
  } finally { await store.close(); }
});

test('旧表迁移保留所有版本，旧摘要不作为自动回滚候选', async t => {
  const dir = directory(t);
  const db = new DatabaseSync(join(dir, 'sessions.sqlite'));
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      INSERT INTO sessions VALUES ('s','now','now');
      CREATE TABLE compactions (seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, payload TEXT NOT NULL);`);
    for (const id of ['1','2']) db.prepare("INSERT INTO compactions(session_id,payload) VALUES ('s',?)").run(JSON.stringify(version(id)));
  } finally { db.close(); }
  const store = new SQLiteStore(dir);
  try {
    assert.equal(store.pendingCompact('s'), undefined);
    assert.deepEqual(store.latestCompact('s'), version('2'));
    assert.equal(store.rejectCompact('s', '2'), false);
    assert.equal(store.undoCompact('s'), true);
    assert.deepEqual(store.latestCompact('s'), version('1'));
  } finally { await store.close(); }
});
