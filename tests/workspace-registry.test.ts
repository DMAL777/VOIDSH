import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLiteStore, validateWorkspacePath } from "../apps/host/src/builtins/services/session-store.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "void-ws-"));
  const a = join(root, "项目甲"), b = join(root, "项目乙"), dir = join(root, "store");
  for (const path of [a, b]) mkdirSync(path);
  const opened: SQLiteStore[] = [];
  t.after(async () => {
    for (const store of opened) await store.close();
    assert.equal(dirname(root), tmpdir());
    assert.ok(basename(root).startsWith("void-ws-"));
    rmSync(root, { recursive: true, force: true });
  });
  const open = (guard?: (path: string) => void) => {
    const store = new SQLiteStore(dir, guard);
    opened.push(store);
    return store;
  };
  return { root, a, b, dir, open };
}

test("1E：工作区按真实目录去重，校验后才持久化，标题允许重名", async t => {
  const { root, a, b, open } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(a, alias, "junction");
  const registry = open().workspaces;
  const first = await registry.create(a);
  assert.equal(first.path, realpathSync.native(a));
  assert.equal(first.title, basename(a));
  assert.equal(first.createdAt, first.updatedAt);
  assert.equal(await registry.create(alias, "不应覆盖"), first);
  assert.equal(await registry.resolveByPath(alias), first);
  assert.equal(await registry.resolveByPath(b), undefined);
  assert.equal(registry.list().length, 1);
  const second = await registry.create(b, first.title);
  assert.deepEqual(registry.list(), [second, first]);
  assert.equal(await second.status(), "ok");
  const file = join(a, "file");
  writeFileSync(file, "x");
  for (const p of ["", ".", parse(root).root, file, join(root, "missing")]) {
    assert.throws(() => validateWorkspacePath(p));
    await assert.rejects(registry.create(p));
  }
  assert.equal(registry.list().length, 2);
});

test("1E：会话 cwd 在新建事务内冻结，重开保持手动顺序，解绑及删除注册不删除数据", async t => {
  const { a, b, open } = fixture(t);
  let store = open();
  const first = await store.workspaces.create(a);
  const second = await store.workspaces.create(b);
  await Promise.all([store.createSession("one", first.id), store.createSession("two", first.id), store.createSession("three", first.id)]);
  await store.createSession("other", second.id);
  await store.createSession("default");
  assert.deepEqual(first.sessionIds, ["three", "two", "one"]);
  await first.attachSession("two");
  await assert.rejects(first.attachSession("unknown"));
  await assert.rejects(first.attachSession("default"));
  await assert.rejects(first.attachSession("other"));
  await assert.rejects(store.createSession("one", second.id));
  await assert.rejects(first.insertSessionBefore("one", "other"));
  assert.deepEqual(first.sessionIds, ["three", "two", "one"]);
  await first.insertSessionBefore("one", "two");
  await first.insertSessionBefore("three");
  await first.setTitle("主项目");
  await store.appendMessage("three", { id: "m", role: "user", content: [], createdAt: new Date().toISOString() });
  assert.deepEqual(first.sessionIds, ["one", "two", "three"]);
  assert.equal((await store.createSession("one")).cwd, first.path);
  assert.equal((await store.getSession("one"))?.cwd, first.path);
  assert.equal((await store.listSessions()).find(m => m.id === "other")?.cwd, second.path);
  await store.close();
  store = open();
  const restored = store.workspaces.get(first.id)!;
  assert.equal(restored.title, "主项目");
  assert.deepEqual(restored.sessionIds, ["one", "two", "three"]);
  assert.deepEqual(store.workspaces.list().map(w => w.id), [second.id, first.id]);
  await restored.detachSession("one");
  await restored.detachSession("one");
  assert.equal(await store.sessionCwd("one"), restored.path);
  await restored.attachSession("one");
  await store.deleteSession("two");
  assert.deepEqual(restored.sessionIds, ["one", "three"]);
  assert.equal(await store.workspaces.delete(restored.id), true);
  assert.equal(await store.workspaces.delete(restored.id), false);
  assert.equal(store.workspaces.get(restored.id), undefined);
  await store.close();
  store = open();
  assert.equal((await store.history("three"))[0]?.id, "m");
  assert.equal(await store.sessionCwd("three"), restored.path);
  const replacement = await store.workspaces.create(a);
  assert.notEqual(replacement.id, first.id);
  assert.deepEqual(replacement.sessionIds, []);
  await replacement.attachSession("three");
  assert.deepEqual(replacement.sessionIds, ["three"]);
});

test("1E：目录失效或重定向不得新增绑定、改写原 cwd 或自动建目录", async t => {
  const { a, b, root, open } = fixture(t);
  const store = open();
  const project = await store.workspaces.create(a);
  await store.createSession("session", project.id);
  const moved = join(root, "moved");
  assert.equal(dirname(a), root);
  assert.equal(dirname(moved), root);
  renameSync(a, moved);
  assert.equal(await project.status(), "missing-dir");
  await assert.rejects(store.createSession("lost", project.id));
  assert.deepEqual(project.sessionIds, ["session"]);
  symlinkSync(b, a, "junction");
  assert.equal(await project.status(), "missing-dir");
  assert.deepEqual(project.sessionIds, []);
  await assert.rejects(project.attachSession("session"));
  await assert.rejects(store.createSession("redirected", project.id));
  assert.equal((await store.listSessions()).length, 1);
  assert.equal(await store.sessionCwd("session"), project.path);
});

test("1E：真实路径检查拒绝后不写库，关联失败回滚会话插入", async t => {
  const { root, a, b, dir, open } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(b, alias, "junction");
  const store = open(p => { if (p === realpathSync.native(b)) throw new Error("blocked"); });
  await assert.rejects(store.workspaces.create(alias), /blocked/);
  const workspace = await store.workspaces.create(a);
  const probe = new DatabaseSync(join(dir, "sessions.sqlite"));
  try {
    probe.exec("CREATE TRIGGER reject_binding BEFORE INSERT ON session_workspaces BEGIN SELECT RAISE(ABORT, 'reject'); END;");
    await assert.rejects(store.createSession("failed", workspace.id), /reject/);
    assert.equal(await store.getSession("failed"), undefined);
    assert.deepEqual(workspace.sessionIds, []);
  } finally { probe.close(); }
});
