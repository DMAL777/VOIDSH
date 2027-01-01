import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { SQLiteStore } from "../apps/host/src/builtins/services/session-store.ts";
import { VshRuntime } from "../apps/host/src/runtime.ts";
import { HostHttp } from "../apps/host/src/http.ts";
import { createMockServer } from "../tools/mock-model-server.mjs";

const rootDir = join(import.meta.dirname, "..");
const requireFromHost = createRequire(join(rootDir, "apps", "host", "package.json"));
const { Context } = requireFromHost("@deepseek-ai/cordis") as {
  Context: new () => { plugin(fn: (nested: unknown) => void): Promise<unknown>; fiber: { dispose(): Promise<unknown> } };
};

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), "void-ws-sess-"));
  const a = join(root, "项目甲");
  const b = join(root, "项目乙");
  const storeDir = join(root, "store");
  mkdirSync(a);
  mkdirSync(b);
  return { root, a, b, storeDir };
}

function cleanupDir(root: string) {
  assert.equal(dirname(root), tmpdir());
  assert.ok(basename(root).startsWith("void-ws-sess-"));
  rmSync(root, { recursive: true, force: true });
}

test("旧库幂等迁移：自动补齐 title 与 group_workspace_id 且保留已有会话", async (t) => {
  const { root, storeDir, a } = makeDirs();
  t.after(() => cleanupDir(root));
  mkdirSync(storeDir, { recursive: true });
  const dbPath = join(storeDir, "sessions.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, payload TEXT NOT NULL);
    CREATE TABLE approvals (seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, request_id TEXT UNIQUE NOT NULL, request TEXT NOT NULL, decision TEXT, resolvedAt TEXT);
    CREATE TABLE runs (run_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, status TEXT NOT NULL, reason TEXT, reply TEXT);
    CREATE TABLE run_events (run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE, seq INTEGER NOT NULL CHECK(seq > 0), at TEXT NOT NULL, payload TEXT NOT NULL, chars INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run_id, seq)) WITHOUT ROWID;
    INSERT INTO sessions(id, createdAt, updatedAt) VALUES ('legacy-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  legacy.close();

  const first = new SQLiteStore(storeDir);
  const cols1 = (await first.listSessions()).find(m => m.id === "legacy-1");
  assert.ok(cols1);
  assert.equal(cols1.updatedAt, "2026-01-01T00:00:00.000Z");
  await first.renameSession("legacy-1", "旧会话新名字");
  const wsA = await first.workspaces.create(a, "甲");
  await first.moveSessionGroup("legacy-1", wsA.id);
  await first.close();

  // 第二次打开验证幂等，不丢数据。
  const second = new SQLiteStore(storeDir);
  const cols2 = (await second.listSessions()).find(m => m.id === "legacy-1");
  assert.equal(cols2?.title, "旧会话新名字");
  assert.equal(cols2?.workspaceId, wsA.id);
  await second.close();
});

test("会话重命名与移动分组：不污染 updatedAt、不改 cwd、删新组不跳回旧组", async (t) => {
  const { root, storeDir, a, b } = makeDirs();
  const store = new SQLiteStore(storeDir);
  t.after(async () => {
    await store.close();
    cleanupDir(root);
  });

  const wsA = await store.workspaces.create(a, "甲");
  const wsB = await store.workspaces.create(b, "乙");
  const sid = "sess-immutable-cwd";
  (store.workspaces as unknown as { createSession(s: string, w: string, now: string): void }).createSession(sid, wsA.id, "2026-02-01T00:00:00.000Z");

  // 重命名边界校验
  assert.equal(await store.renameSession(sid, "   "), false);
  assert.equal(await store.renameSession(sid, "a".repeat(129)), false);
  assert.equal(await store.renameSession("no-such-session", "有效名"), false);
  assert.equal(await store.renameSession(sid, "  我的开发会话  "), true);

  // 移动到 wsB：元数据指向 wsB，但 cwd 保持 wsA.path，updatedAt 不变。
  assert.equal(await store.moveSessionGroup(sid, "non-existent-ws"), false);
  assert.equal(await store.moveSessionGroup(sid, wsB.id), true);
  const afterMove = (await store.listSessions()).find(m => m.id === sid)!;
  assert.equal(afterMove.title, "我的开发会话");
  assert.equal(afterMove.workspaceId, wsB.id);
  assert.equal(afterMove.cwd, wsA.path);
  assert.equal(afterMove.updatedAt, "2026-02-01T00:00:00.000Z");

  // wsA 成员列表不再包含已移走的会话。
  const listAfterMove = await store.workspaces.list();
  assert.equal(listAfterMove.find(w => w.id === wsA.id)?.sessionIds.includes(sid), false);

  // 移除 wsB 后，会话应落入未分组（null），绝不能跳回 wsA。
  await store.workspaces.delete(wsB.id);
  const afterRemove = (await store.listSessions()).find(m => m.id === sid)!;
  assert.equal(afterRemove.workspaceId, null);
  assert.equal(afterRemove.cwd, wsA.path);

  // 删除会话后列表中不再出现。
  await store.deleteSession(sid);
  assert.equal((await store.listSessions()).some(m => m.id === sid), false);
});

async function startTestHost(t: TestContext, mockModelId = "mock/echo") {
  const { root, a, b } = makeDirs();
  const mock = createMockServer();
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  const mockPort = (mock.address() as AddressInfo).port;
  process.env.VSH_TEST_KEY = "local-mock-key";
  const ctx = new Context();
  let runtime: VshRuntime | undefined;
  await ctx.plugin((nested) => {
    runtime = new VshRuntime(nested as never, {
      connection: {
        id: "mock",
        adapter: "openai-compatible",
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        modelId: mockModelId,
        credentialRef: "VSH_TEST_KEY",
        connectTimeoutMs: 4000,
        streamIdleTimeoutMs: 4000,
      },
      fileRoots: [a, b],
      backupDir: join(root, ".vsh-backup"),
    });
  });
  if (!runtime) throw new Error("运行时服务未注册");
  const owned = runtime;

  let handler!: HostHttp;
  const server = createServer((req, res) => { void handler.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  handler = new HostHttp(owned, {
    host: "127.0.0.1",
    port,
    webRoot: join(rootDir, "apps", "web", "public"),
  });

  t.after(async () => {
    owned.dispose();
    await ctx.fiber.dispose();
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 300)),
    ]);
    mock.closeAllConnections?.();
    await Promise.race([
      new Promise<void>(resolve => mock.close(() => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 300)),
    ]);
    cleanupDir(root);
  });

  const call = (path: string, opts: { method?: string; cookie?: string; token?: string; body?: string } = {}) =>
    new Promise<{ status: number; body: string; setCookie: string[] }>((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (opts.cookie) headers.cookie = opts.cookie;
      if (opts.token) headers["x-vsh-token"] = opts.token;
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const req = httpRequest({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers }, res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          setCookie: (res.headers["set-cookie"] ?? []) as string[],
        }));
      });
      req.on("error", reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });

  const page = await call("/");
  const cookie = page.setCookie[0]!.split(";")[0]!;
  const boot = JSON.parse((await call("/api/bootstrap", { cookie })).body);
  return { root, a, b, call, cookie, token: boot.token as string };
}

test("HTTP 工作区接口：pick-dir 鉴权、重复路径去重、缺失目录 reveal 拒绝", async (t) => {
  const { call, cookie, token, a, b } = await startTestHost(t);

  // 未鉴权访问 pick-dir 必须 401
  assert.equal((await call("/api/workspaces/pick-dir", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await call("/api/workspaces/pick-dir", { method: "POST", cookie, body: "{}" })).status, 401);

  // 创建工作区并重复添加同一路径：返回 duplicate:true 与原 ID
  const c1 = JSON.parse((await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "create", path: a, title: "工作区甲" }),
  })).body);
  assert.ok(c1.workspaceId);
  assert.equal(c1.duplicate, undefined);

  const c2 = JSON.parse((await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "create", path: a, title: "重复添加" }),
  })).body);
  assert.equal(c2.duplicate, true);
  assert.equal(c2.workspaceId, c1.workspaceId);
  assert.equal(c2.workspaces.length, 1);

  // 移除物理目录后 reveal 必须拒绝并返回 400 VSH_E_WORKSPACE_INVALID
  const cb = JSON.parse((await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "create", path: b, title: "将删目录" }),
  })).body);
  rmSync(b, { recursive: true, force: true });
  const rev = await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "reveal", id: cb.workspaceId }),
  });
  assert.equal(rev.status, 400);
  assert.equal(JSON.parse(rev.body).error, "VSH_E_WORKSPACE_INVALID");
});

test("HTTP 会话管理：鉴权、重命名/移动/删除与运行中 409 拒绝", async (t) => {
  const { call, cookie, token, a, b } = await startTestHost(t, "mock/tool");
  const wsA = JSON.parse((await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "create", path: a, title: "甲" }),
  })).body);
  const wsB = JSON.parse((await call("/api/workspaces", {
    method: "POST", cookie, token,
    body: JSON.stringify({ action: "create", path: b, title: "乙" }),
  })).body);

  const created = JSON.parse((await call("/api/sessions", {
    method: "POST", cookie, token,
    body: JSON.stringify({ workspaceId: wsA.workspaceId }),
  })).body);
  const sid: string = created.session.id;

  // 未鉴权必须 401
  assert.equal((await call(`/api/sessions/${sid}`, {
    method: "POST", body: JSON.stringify({ action: "rename", title: "越权" }),
  })).status, 401);

  // rename 校验与成功
  assert.equal((await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "rename", title: "" }),
  })).status, 400);
  assert.equal((await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "rename", title: "x".repeat(129) }),
  })).status, 400);
  const renamed = await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "rename", title: "接口测试会话" }),
  });
  assert.equal(renamed.status, 200);
  assert.equal(JSON.parse(renamed.body).metadata.find((m: { id: string }) => m.id === sid).title, "接口测试会话");

  // move 校验与成功（不改 cwd）
  assert.equal((await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "move", workspaceId: "missing-ws" }),
  })).status, 400);
  const moved = await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "move", workspaceId: wsB.workspaceId }),
  });
  assert.equal(moved.status, 200);
  const mMeta = JSON.parse(moved.body).metadata.find((m: { id: string }) => m.id === sid);
  assert.equal(mMeta.workspaceId, wsB.workspaceId);
  assert.equal(mMeta.cwd, a);

  // 触发一次需要审批的运行，验证运行/待审中禁止删除（409 VSH_E_SESSION_BUSY）。
  const runRes = JSON.parse((await call("/api/runs", {
    method: "POST", cookie, token,
    body: JSON.stringify({ session: sid, prompt: "写入 notes/busy.txt" }),
  })).body);
  assert.ok(runRes.runId);
  const busyDel = await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "delete" }),
  });
  assert.equal(busyDel.status, 409);
  assert.equal(JSON.parse(busyDel.body).error, "VSH_E_SESSION_BUSY");

  // 取消运行并等待终止后允许删除。
  await call(`/api/runs/${runRes.runId}/cancel`, { method: "POST", cookie, token, body: "{}" });
  let delStatus = 0;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 50));
    const res = await call(`/api/sessions/${sid}`, {
      method: "POST", cookie, token, body: JSON.stringify({ action: "delete" }),
    });
    delStatus = res.status;
    if (res.status === 200) break;
  }
  assert.equal(delStatus, 200);
  const list = JSON.parse((await call("/api/sessions", { cookie })).body);
  assert.equal(list.sessions.includes(sid), false);

  // 删除不存在的会话返回 404
  assert.equal((await call(`/api/sessions/${sid}`, {
    method: "POST", cookie, token, body: JSON.stringify({ action: "delete" }),
  })).status, 404);
});
