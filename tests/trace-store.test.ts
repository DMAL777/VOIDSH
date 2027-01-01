import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { VshEvent } from '@voidsh/contracts';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';

const at = '2026-01-01T00:00:00.000Z';
const runId = 'r';
const callId = 'c';
const messageId = 'm';
const secret = 'PRIVATE_CANARY';
const request = { id: 'a', runId, callId, capability: 'fs.write', operation: 'write',
  issuedAt: at, expiresAt: at, argsDigest: secret, normalizedTarget: secret };

test('归档按原序恢复末条回复及 usage，工具轨迹与事件均不落原文，删会话级联清除', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'voidsh-trace-'));
  let db = new SQLiteStore(dir);
  t.after(async () => { await db.close(); rmSync(dir, { recursive: true }); });
  await db.createSession('s');
  await db.recordRunStart(runId, 's');
  const usage = { totalTokens: 5, inputTokens: 2, outputTokens: 3, extra: secret };
  const events: VshEvent[] = [
    { type: 'run_started', runId, sessionId: 's' },
    { type: 'text_delta', runId, messageId: 'early', delta: secret },
    { type: 'tool_requested', runId, callId, tool: 'write', argsSummary: secret },
    { type: 'authorization_required', runId, request },
    { type: 'authorization_decided', runId, requestId: 'a', decision: 'approved' },
    { type: 'file_change', runId, callId, target: secret, bytes: 7, recoverable: true, kind: 'created' },
    { type: 'tool_finished', runId, callId, ok: false, summary: secret },
    { type: 'notice', runId, level: 'info', code: 'VSH_I_PI_EXTENSION', detail: secret },
    { type: 'queue_consumed', runId, id: 'q', mode: 'steer', text: secret },
    { type: 'thinking_delta', runId, messageId, delta: secret },
    { type: 'text_delta', runId, messageId, delta: '答🚀' },
    { type: 'text_delta', runId, messageId, delta: '复' },
    { type: 'message_end', runId, messageId, stopReason: 'stop', usage },
    { type: 'run_finished', runId, status: 'succeeded', usage, steps: 2 },
  ];
  events.forEach((event, i) => db.appendRunEvent({ seq: i + 1, at, event: Object.assign(event, { apiKey: secret }) }));
  assert.throws(() => db.appendRunEvent({ seq: 1, at, event: events[0]! }));
  await db.appendMessage('s', { runId, id: 'answer', role: 'assistant', createdAt: at, stopReason: 'stop', content: [{ type: 'text', text: '答🚀复' }] });
  await db.recordRunFinish(runId, 'succeeded', undefined, '答🚀复');
  await db.close();
  const raw = new DatabaseSync(join(dir, 'sessions.sqlite'));
  try {
    for (const table of ['run_events', 'tool_traces']) {
      assert.doesNotMatch(JSON.stringify(raw.prepare(`SELECT * FROM ${table}`).all()), /PRIVATE_CANARY|答🚀|复/);
    }
  } finally { raw.close(); }
  db = new SQLiteStore(dir);
  db.recoverInterrupted();
  assert.deepEqual(db.readSessionRuns('s'), [{ runId, sessionId: 's', status: 'succeeded', stopReason: 'stop', assistantText: '答🚀复', lastSeq: 14 }]);
  assert.deepEqual(db.readToolTraces(runId), [
    { seq: 3, at, runId, callId, type: 'tool_requested', tool: 'write' },
    { seq: 7, at, runId, callId, type: 'tool_finished', ok: false },
  ]);
  const all = db.readRunEvents(runId);
  assert.deepEqual(all.map(row => row.seq), events.map((_, i) => i + 1));
  assert.deepEqual(all.flatMap(({ event }) => event.type === 'text_delta' ? [event.delta] : []), ['', '答🚀', '复']);
  assert.deepEqual(db.readRunEvents(runId, 11), all.slice(11));
  assert.deepEqual(all.at(-1)?.event, { type: 'run_finished', runId, status: 'succeeded', steps: 2, usage: { totalTokens: 5, inputTokens: 2, outputTokens: 3 } });
  await db.deleteSession('s');
  assert.deepEqual(db.readRunEvents(runId), []);
  assert.deepEqual(db.readToolTraces(runId), []);
  assert.equal(db.readRun(runId), undefined);
});

test('上游工具名和调用标识内的凭据、自由文本不进入轨迹', async t => {
  const db = new SQLiteStore();
  t.after(() => db.close());
  await db.createSession('s');
  await db.recordRunStart(runId, 's');
  db.appendRunEvent({ seq: 1, at, event: { type: 'tool_requested', runId,
    callId: 'sk-' + secret.repeat(2), tool: 'invalid ' + secret, argsSummary: secret } });
  assert.doesNotMatch(JSON.stringify([db.readToolTraces(runId), db.readRunEvents(runId)]), /PRIVATE_CANARY/);
});

test('旧库增量迁移与幂等中断恢复：不重放工具，拒绝待审，补齐终态写入窗口', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'voidsh-migrate-'));
  const raw = new DatabaseSync(join(dir, 'sessions.sqlite'));
  raw.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE runs(run_id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id), status TEXT, reason TEXT, reply TEXT);
    INSERT INTO sessions VALUES('s','a','b'); INSERT INTO runs VALUES('old','s','succeeded',NULL,'old reply');`);
  raw.close();
  let db = new SQLiteStore(dir);
  t.after(async () => { await db.close(); rmSync(dir, { recursive: true }); });
  await db.recordRunStart(runId, 's');
  await db.saveApproval('s', request);
  db.appendRunEvent({ seq: 1, at, event: { type: 'tool_requested', runId, callId, tool: 'write', argsSummary: '' } });
  await db.recordRunStart('other', 's');
  db.appendRunEvent({ seq: 1, at, event: { type: 'run_started', runId: 'other', sessionId: 's' } });
  await db.recordRunFinish('other', 'succeeded');
  await db.close();
  db = new SQLiteStore(dir);
  assert.equal(db.readRun(runId)?.status, 'running');
  assert.deepEqual([...db.recoverInterrupted()], [runId]);
  assert.deepEqual([...db.recoverInterrupted()], []);
  assert.deepEqual(db.readRun('old'), { runId: 'old', sessionId: 's', status: 'succeeded', assistantText: 'old reply', lastSeq: 0 });
  assert.deepEqual(db.readRunEvents('old'), []);
  assert.equal((await db.listApprovals('s'))[0]?.decision, 'denied');
  assert.deepEqual(db.readRunEvents(runId).map(row => row.event.type), ['tool_requested', 'notice', 'run_finished']);
  assert.equal(db.readToolTraces(runId).length, 1);
  assert.equal(db.readRun(runId)?.status, 'failed');
  assert.deepEqual(db.readRunEvents('other', 1)[0]?.event, { type: 'run_finished', runId: 'other', status: 'succeeded' });
});
