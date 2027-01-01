import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import type { AuthorizationRequest, ChatMessage } from "@voidsh/contracts";
import { SQLiteStore } from "../apps/host/src/builtins/services/session-store.ts";

const sid = "__proto__";
const runId = "constructor";
const createdAt = "2026-12-31T00:00:00.000Z";
function message(id: string): ChatMessage {
  return { id, runId, createdAt, role: "user", content: [{ type: "text", text: id }] };
}
function request(id: string): AuthorizationRequest {
  return { id, runId, callId: id, capability: "file.read", operation: "file.read", issuedAt: createdAt,
    expiresAt: "2026-12-31T00:02:00.000Z", normalizedTarget: "private-path", argsDigest: "private-digest" };
}

test("1D：读取冻结的 1C-R2 旧库，追加后重开不丢历史", async t => {
  const dir = mkdtempSync(join(tmpdir(), "void-old-"));
  t.after(() => {
    assert.equal(dirname(dir), tmpdir());
    assert.ok(basename(dir).startsWith("void-old-"));
    rmSync(dir, { recursive: true });
  });
  const db = new DatabaseSync(join(dir, "sessions.sqlite"));
  try {
    db.exec(readFileSync(new URL("./fixtures/1c-r2.sql", import.meta.url), "utf8"));
    db.exec(`INSERT INTO sessions VALUES ('old','2026-12-31T00:00:00.000Z','2026-12-31T00:00:00.000Z');
      INSERT INTO messages(session_id,payload) VALUES ('old','{"id":"a","runId":"r","createdAt":"2026-12-31T00:00:00.000Z","role":"assistant","content":[{"type":"text","text":"旧回复"}],"stopReason":"stop"}');
      INSERT INTO runs VALUES ('r','old','succeeded',NULL,'旧回复');`);
  } finally { db.close(); }
  let store = new SQLiteStore(dir);
  try {
    assert.equal((await store.history("old"))[0]?.role, "assistant");
    assert.equal(await store.sessionCwd("old"), undefined);
    assert.deepEqual(store.workspaces.list(), []);
    await store.recordRunStart(runId, "old");
    await store.appendMessage("old", message("续聊"));
  } finally { await store.close(); }
  store = new SQLiteStore(dir);
  try {
    assert.deepEqual((await store.history("old")).map(m => m.content),
      [[{ type: "text", text: "旧回复" }], message("续聊").content]);
    assert.equal((await store.journal()).length, 2);
  } finally { await store.close(); }
});

test("SQLite 内存库：外键、会话隔离、读取副本和级联删除", async t => {
  const store = new SQLiteStore(":memory:");
  t.after(() => store.close());
  await assert.rejects(store.appendMessage(sid, message("orphan")), /FOREIGN KEY/);
  await assert.rejects(store.saveApproval(sid, request("orphan")), /FOREIGN KEY/);
  const meta = await store.createSession(sid);
  assert.deepEqual(await store.listSessions(), [meta]);
  await store.createSession("other");
  await store.appendMessage("other", message("other"));
  await store.recordRunStart(runId, sid);
  await store.appendMessage(sid, message("one"));
  await store.saveApproval(sid, request("a"));
  (await store.history(sid))[0]!.content.length = 0;
  assert.deepEqual(await store.history(sid), [message("one")]);
  await store.deleteSession(sid);
  assert.equal(await store.getSession(sid), undefined);
  assert.deepEqual(await store.history(sid), []);
  assert.deepEqual(await store.listApprovals(sid), []);
  assert.deepEqual(await store.journal(), []);
  assert.deepEqual(await store.history("other"), [message("other")]);
});

test("SQLite 落盘：WAL、增量写入、逆序决定、关闭重开后完整恢复", async t => {
  const dir = mkdtempSync(join(tmpdir(), "void-sqlite-"));
  let store = new SQLiteStore(dir);
  t.after(async () => {
    await store.close();
    assert.equal(dirname(dir), tmpdir());
    assert.ok(basename(dir).startsWith("void-sqlite-"));
    rmSync(dir, { recursive: true, force: true });
  });
  const initial = await store.createSession(sid);
  assert.ok(Number.isFinite(Date.parse(initial.createdAt)));
  await store.recordRunStart(runId, sid);
  const messages: ChatMessage[] = [message("z"), { ...message("a"), role: "assistant", stopReason: "stop" }];
  await store.appendMessage(sid, messages[0]!);
  const probe = new DatabaseSync(join(dir, "sessions.sqlite"));
  try {
    assert.equal(probe.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    probe.exec(`CREATE TRIGGER no_rewrite BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'rewrite'); END;
      CREATE TRIGGER no_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'delete'); END;
      UPDATE sessions SET updatedAt='2000-01-01T00:00:00.000Z';`);
    await store.touchSession(sid);
    assert.ok((await store.getSession(sid))!.updatedAt >= initial.createdAt);
    await store.appendMessage(sid, messages[1]!);
  } finally { probe.close(); }
  await store.recordRunFinish(runId, "succeeded", undefined, "a");
  for (const id of ["z", "a"]) await store.saveApproval(sid, request(id));
  await assert.rejects(store.saveApproval(sid, request("a")), /UNIQUE/);
  assert.equal(await store.resolveApproval("a", "approved"), true);
  assert.equal(await store.resolveApproval("z", "denied"), true);
  assert.equal(await store.resolveApproval("a", "denied"), false);
  const approvals = await store.listApprovals(sid);
  assert.deepEqual(approvals.map(a => [a.request.id, a.decision]), [["z", "denied"], ["a", "approved"]]);
  assert.ok(approvals.every(a => a.resolvedAt));
  assert.doesNotMatch(JSON.stringify(approvals), /private-/);
  const meta = await store.getSession(sid);
  assert.equal(meta?.createdAt, initial.createdAt);
  await store.close();
  store = new SQLiteStore(dir);
  assert.deepEqual(await store.createSession(sid), meta);
  assert.deepEqual(await store.history(sid), messages);
  assert.deepEqual(await store.listApprovals(sid), approvals);
  assert.deepEqual(await store.journal(), [{ runId, sessionId: sid, status: "succeeded", assistantText: "a", stopReason: "stop" }]);
});

test('重启恢复事务：失败回滚，成功只收尾未决记录，重复恢复幂等', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'void-recovery-'));
  let store = new SQLiteStore(dir);
  t.after(async () => {
    await store.close();
    assert.equal(dirname(dir), tmpdir());
    assert.ok(basename(dir).startsWith('void-recovery-'));
    rmSync(dir, { recursive: true, force: true });
  });
  await store.createSession(sid);
  await store.recordRunStart(runId, sid);
  await store.saveApproval(sid, request('pending'));
  await store.saveApproval(sid, request('resolved'));
  await store.resolveApproval('resolved', 'approved');
  await store.close();
  store = new SQLiteStore(dir);
  const probe = new DatabaseSync(join(dir, 'sessions.sqlite'));
  try {
    probe.exec("CREATE TRIGGER fail_recovery BEFORE UPDATE ON approvals BEGIN SELECT RAISE(ABORT,'rollback'); END;");
    assert.throws(() => store.recoverInterrupted(), /rollback/);
    assert.equal((await store.journal())[0]?.status, 'running');
    probe.exec('DROP TRIGGER fail_recovery');
  } finally { probe.close(); }
  assert.deepEqual([...store.recoverInterrupted()], [runId]);
  const records = await store.listApprovals(sid);
  assert.deepEqual(records.map(a => a.decision), ['denied', 'approved']);
  assert.ok(records.every(a => a.resolvedAt));
  await store.close();
  store = new SQLiteStore(dir);
  assert.equal(store.recoverInterrupted().size, 0);
  assert.deepEqual(await store.listApprovals(sid), records);
  assert.deepEqual(await store.journal(), [{ runId, sessionId: sid, status: 'failed', reason: 'VSH_E_ENGINE_UNAVAILABLE' }]);
});
