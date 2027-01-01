import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { GatewayError, ModelGateway, parseConnection } from "../apps/model-gateway/src/index.ts";
import { HostHttp } from "../apps/host/src/http.ts";
import { VshRuntime } from "../apps/host/src/runtime.ts";
import { buildHistory } from "../apps/host/src/history.ts";
import { ProviderSettings } from "../apps/host/src/builtins/services/providers.ts";

const requireFromHost = createRequire(new URL("../apps/host/package.json", import.meta.url));
const { Context } = requireFromHost("@deepseek-ai/cordis");

// 1x1 透明 PNG
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("parseConnection：HTTP/HTTPS 不区分主机类型，免鉴权可选", () => {
  const base = {
    id: "ts",
    adapter: "openai-compatible" as const,
    modelId: "qwen-vl",
    credentialRef: "TS_KEY",
    connectTimeoutMs: 4000,
    streamIdleTimeoutMs: 4000,
  };
  for (const baseUrl of [
    "http://100.90.1.2:11434/v1", "http://gpu-box.tail999.ts.net:8000/v1",
    "http://[2001:db8::42]:8080/v1", "http://192.168.1.20:11434/v1",
    "http://model.example.com/v1", "https://model.example.com/v1", "http://gpu:1234",
  ]) {
    for (const noAuth of [true, false]) {
      const parsed = parseConnection({ ...base, baseUrl, noAuth });
      assert.equal(parsed.allowed.host, new URL(baseUrl).hostname);
      assert.equal(parsed.spec.noAuth, noAuth);
    }
  }
  for (const baseUrl of ["ftp://gpu/v1", "http://user@gpu/v1", "http://gpu/v1?", "https://gpu/v1#", "http://gpu/v1%2Fother"]) {
    assert.throws(
      () => parseConnection({ ...base, baseUrl, noAuth: true }),
      (error: unknown) => error instanceof GatewayError && error.code === "VSH_E_GATEWAY_TARGET_NOT_ALLOWED",
    );
  }
});

test("providers：所有主机可保存，旧版私网开关不再影响授权", () => {
  const gateway = new ModelGateway({ resolveCredential: () => undefined });
  let savedEntry: { revision: number; sealed: Buffer } | undefined;
  const store = {
    readProviders: () => savedEntry,
    writeProviders: (expected: number, sealed: Buffer) => {
      if ((savedEntry?.revision ?? 0) !== expected) return false;
      savedEntry = { revision: expected + 1, sealed };
      return true;
    },
  };
  const settings = new ProviderSettings(gateway, store as never);

  const form = { action: "save", protocol: "openai-completions", models: ["m1"], enabled: ["m1"] };
  for (const [revision, baseUrl] of ["http://model.example.com/v1", "https://gpu.example.org", "http://100.88.1.2:11434/v1"].entries()) {
    const saved = settings.change({
      ...form, revision, name: `GPU ${revision}`, baseUrl, noAuth: true,
      ...(revision === 2 ? { allowPlaintextPrivate: false } : {}),
    });
    const provider = saved.providers.find(p => p.baseUrl === baseUrl)!;
    assert.equal(provider.noAuth, true);
    assert.equal(provider.hasKey, false);
    assert.equal("allowPlaintextPrivate" in provider, false);
  }
  assert.equal(gateway.listConnections().length, 3);
});

test("POST /api/runs：图片与文本文件附件校验、透传上游模型、历史保留与 buildHistory 折叠", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "voidsh-att-"));
  const ws = path.join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const capturedBodies: Array<Record<string, unknown>> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (capturedBodies.length===3) {
        const call={index:0,id:'call_image',type:'function',function:{name:'attachment_read',arguments:JSON.stringify({id:'大图.png'})}};
        const chunk={id:'c2',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[call]},finish_reason:'tool_calls'}]};
        res.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
        return;
      }
      res.end('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"已收到附件"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upPort = (upstream.address() as { port: number }).port;
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });

  process.env.VSH_ATT_KEY = "test-att-key";
  const ctx = new Context();
  let runtime!: VshRuntime;
  await ctx.plugin((nested: unknown) => {
    runtime = new VshRuntime(nested as never, {
      connection: {
        id: "vision-mock",
        adapter: "openai-compatible",
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        modelId: "mock-vl",
        credentialRef: "VSH_ATT_KEY",
        connectTimeoutMs: 4000,
        streamIdleTimeoutMs: 4000,
      },
      fileRoots: [ws],
      backupDir: path.join(dir, ".backup"),
    });
  });
  let handler!: HostHttp;
  const server = createServer((req, res) => { void handler.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  handler = new HostHttp(runtime, { host: "127.0.0.1", port, webRoot: path.resolve("apps/web/public") });
  t.after(async () => {
    runtime.dispose();
    await ctx.fiber.dispose();
    server.closeAllConnections?.();
    server.close();
  });

  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base + "/");
  const cookie = home.headers.get("set-cookie")!.split(";")[0]!;
  const boot = await (await fetch(base + "/api/bootstrap", { headers: { cookie } })).json() as { token: string };
  const headers = { cookie, "x-vsh-token": boot.token, "content-type": "application/json" };

  // 拒绝 SVG 图片、非法 base64、含 NUL 字节的伪装文本文件
  const rejectSvg = await fetch(base + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "看图", session: "s-bad", attachments: [{ kind: "image", name: "x.svg", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" }] }),
  });
  assert.equal(rejectSvg.status, 400);

  const rejectBadB64 = await fetch(base + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "看图", session: "s-bad", attachments: [{ kind: "image", name: "x.png", mimeType: "image/png", data: "!!!not-base64!!!" }] }),
  });
  assert.equal(rejectBadB64.status, 400);

  const rejectBin = await fetch(base + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "看文件", session: "s-bad", attachments: [{ kind: "file", name: "a.bin", mimeType: "text/plain", text: "abc\0def" }] }),
  });
  assert.equal(rejectBin.status, 400);

  // 允许纯图片 + 文本文件（无 prompt 亦可发送）
  const okRes = await fetch(base + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt: "",
      session: "s-att",
      attachments: [
        { kind: "image", name: "shot.png", mimeType: "image/png", data: TINY_PNG_BASE64 },
        { kind: "file", name: "notes.md", mimeType: "text/markdown", text: "# 你好\n测试附件内容" },
      ],
    }),
  });
  assert.equal(okRes.status, 202);
  const { runId } = await okRes.json() as { runId: string };

  // 等待运行结束
  for (let i = 0; i < 40; i++) {
    const snap = await (await fetch(`${base}/api/runs/${runId}`, { headers: { cookie, "x-vsh-token": boot.token } })).json() as { status?: { terminal?: boolean } };
    if (snap.status?.terminal) break;
    await new Promise(r => setTimeout(r, 50));
  }

  assert.equal(capturedBodies.length, 1);
  const msgs = capturedBodies[0]!.messages as Array<{ role: string; content: unknown }>;
  const userMsg = msgs.find(m => m.role === "user");
  assert.ok(userMsg, "上游应收到 user 消息");
  assert.ok(Array.isArray(userMsg.content), "带图片时上游 content 应为多模态数组");
  const parts = userMsg.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  assert.ok(parts.some(p => p.type === "text" && p.text?.includes("notes.md") && p.text?.includes("测试附件内容")), "文本附件正文应进入模型提示");
  assert.ok(parts.some(p => p.type === "image_url" && p.image_url?.url === `data:image/png;base64,${TINY_PNG_BASE64}`), "图片 data URI 应透传至上游模型");

  // 历史记录接口应保留图片与文件附件
  const histRes = await (await fetch(`${base}/api/sessions/s-att`, { headers: { cookie, "x-vsh-token": boot.token } })).json() as {
    messages: Array<{ role: string; content: Array<{ type: string; name?: string; data?: string; text?: string }> }>;
  };
  const savedUser = histRes.messages.find(m => m.role === "user");
  assert.ok(savedUser);
  assert.ok(savedUser.content.some(b => b.type === "image" && b.name === "shot.png" && b.data === TINY_PNG_BASE64));
  assert.ok(savedUser.content.some(b => b.type === "attachment" && b.name === "notes.md" && b.text?.includes("测试附件内容")));

  // buildHistory 应折叠图片为占位文字（避免每轮重复灌 base64），并保留文本附件摘要
  const built = buildHistory(
    histRes.messages as never,
    "s-att",
    "r-next",
    (id) => (id === runId ? { sessionId: "s-att", status: "succeeded" } : undefined),
  );
  assert.equal(built.history[0]?.role, "user");
  assert.ok(built.history[0]?.text.includes("[图片：shot.png]"));
  assert.ok(built.history[0]?.text.includes("notes.md"));
  assert.ok(!built.history[0]?.text.includes(TINY_PNG_BASE64));

  const upload = async (name:string, bytes:Buffer) => {
    const r=await fetch(`${base}/api/attachments?session=large&name=${encodeURIComponent(name)}`,{method:'POST', headers,body:new Uint8Array(bytes)});
    assert.equal(r.status,201);
    return await r.json() as {id:string;bytes:number};
  };
  const large=Buffer.concat([Buffer.from(TINY_PNG_BASE64,'base64'),Buffer.alloc(20*1024*1024)]);
  const png=await upload('大图.png',large);
  assert.equal(png.bytes,large.length);
  const imageUrl=`${base}/api/attachments/${png.id}`;
  assert.equal((await fetch(imageUrl)).status,401);
  assert.equal((await (await fetch(imageUrl,{headers:{cookie}})).arrayBuffer()).byteLength,large.length);
  const csv=await upload('销售.csv',Buffer.from('地区,金额\n华北,100\n'.repeat(100000)));
  const start=(session:string)=>fetch(base+'/api/runs',{method:'POST',headers,body:JSON.stringify({session,prompt:'分析',attachments:[png,csv].map(({id})=>({kind:'upload',id}))})});
  assert.equal((await start('other')).status,400);
  const result=await start('large');
  assert.equal(result.status,202);
  const largeId=(await result.json() as {runId:string}).runId;
  for (let i=0;i<150 && !['failed','succeeded'].includes(runtime.status(largeId)??'');i++) await new Promise(r=>setTimeout(r,50));
  assert.equal(runtime.status(largeId),'succeeded');
  const sent=JSON.stringify(capturedBodies[1]);
  assert.ok(sent.includes('attachment_read') && sent.includes('华北') && sent.includes('下一页'));
  assert.ok(sent.includes(large.toString('base64')));
  const history=await (await fetch(`${base}/api/sessions/large`,{headers})).text();
  assert.ok(history.includes(png.id) && history.includes(csv.id) && history.length<4096);
  assert.ok(sent.includes('大图.png') && sent.includes(png.id));
  const follow=await runtime.startRun('重新查看图片','large');
  for (let i=0;i<150 && !['failed','succeeded'].includes(runtime.status(follow)??'');i++) await new Promise(r=>setTimeout(r,50));
  assert.equal(runtime.status(follow),'succeeded');
  assert.equal(capturedBodies.length,4);
  assert.ok(!JSON.stringify(capturedBodies[2]).includes('data:image/png'));
  const replay=JSON.stringify(capturedBodies[3]);
  assert.ok(replay.includes('data:image/png;base64,'+large.toString('base64')));
  assert.ok(!JSON.stringify(runtime.since(follow,0)).includes(TINY_PNG_BASE64.slice(0,40)));
});
