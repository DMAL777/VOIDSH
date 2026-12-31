/**
 * 模拟推理节点（M0 测试夹具，不是产品代码）。
 *
 * 用途：在零外联的前提下验证网关与引擎的五条路径 —— 正常流、工具调用、
 * 重定向（网关必须拒绝）、流中断（必须报 error 且不回退）、鉴权失败。
 * 行为由请求里的 model 名选择，因此网关与引擎走的是完全相同的调用路径。
 *
 * 只绑定 127.0.0.1，无外部依赖。
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const HOST = "127.0.0.1";
const PORT = Number(process.env.VSH_MOCK_PORT ?? 8788);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chunk(model, delta, finishReason = null) {
  return JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

function startSse(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
}
const send = (res, payload) => res.write(`data: ${payload}\n\n`);

/** 最后一轮（消息里已含 tool 结果）时改成确认语气，用于验证工具回路真的闭合。 */
function sawToolResult(body) {
  return (body.messages ?? []).some((m) => m.role === "tool");
}

const handler = async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // 每一行都是「模型出口经由网关到达本节点」的证据；宿主侧的 /api/egress 是同一件事的另一侧记录。
  console.log(`[mock] ${req.method} ${url.pathname}`);

  if (url.pathname === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock/stream", object: "model" }] }));
    return;
  }
  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname !== "/v1/chat/completions") {
    // 网关按 pathPrefix 白名单拦在请求之前，这里不该被命中；命中说明白名单配置有问题。
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unexpected path" } }));
    return;
  }

  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || "{}");
  const model = body.model ?? "mock/stream";
  const auth = req.headers.authorization ?? "";

  if (model === "mock/unauthorized") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "nope" } }));
    return;
  }
  if (model === "mock/redirect") {
    // 网关必须拒绝跟随：3xx 直接报错，且绝不发起第二跳。
    res.writeHead(302, { location: "http://127.0.0.1:9/v1/chat/completions" });
    res.end();
    return;
  }
  if (!auth.startsWith("Bearer ")) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "missing bearer" } }));
    return;
  }

  startSse(res);

  if (model === "mock/tool" && !sawToolResult(body)) {
    send(res, chunk(model, { role: "assistant" }));
    send(res, chunk(model, { content: "我先写一个文件。" }));
    send(res, chunk(model, {
      tool_calls: [{
        index: 0,
        id: "call-1",
        type: "function",
        function: { name: body.tools?.some(t => t.function?.name === "write") ? "write" : "file.write.new", arguments: '{"path":"notes/mock.txt","content":"来自模拟节点的写入\\n"}' },
      }],
    }));
    send(res, chunk(model, {}, "tool_calls"));
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  if (model === "mock/interrupt") {
    send(res, chunk(model, { role: "assistant" }));
    send(res, chunk(model, { content: "这句话会被切断。" }));
    // 先让响应头与已产出的分片真正抵达客户端，再断开：
    // 不等待的话 Node 会在销毁时丢掉未刷新的数据，客户端只看到「连不上」，测不出「流中断」。
    await sleep(200);
    res.write("data: {\n\n"); // 故意发坏数据，验证不会当作成功终态
    res.destroy();
    return;
  }

  if (model === "mock/idle-timeout") {
    send(res, chunk(model, { role: "assistant" }));
    send(res, chunk(model, { content: "首片之后不再发送。" }));
    // 保持连接但不产出，由网关的空闲超时切断。
    return;
  }

  // 断连检测不能看 req.destroyed：请求体被 for-await 读完之后 req 就已 destroyed，
  // 用它会让流式分支在第一片后直接返回（实测踩过）。改用响应侧的 close 事件。
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });

  const reply = model === "mock/tool"
    ? "工具回路闭合，请以工具卡片显示的执行结果为准。"
    : "这是来自模拟推理节点的流式回复：一、二、三。";
  send(res, chunk(model, { role: "assistant" }));
  for (const piece of reply.match(/.{1,6}/gu) ?? []) {
    if (clientGone) return;
    await sleep(35);
    send(res, chunk(model, { content: piece }));
  }
  send(res, chunk(model, {}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
};

/** 测试内嵌启动与 CLI 启动共用同一份行为定义，避免两套 SSE 语义漂移。 */
export function createMockServer() {
  return createServer(handler);
}

const isCli = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  createMockServer().listen(PORT, HOST, () => {
    console.log(`mock inference node on http://${HOST}:${PORT}/v1 (models: mock/stream, mock/tool, mock/redirect, mock/interrupt, mock/idle-timeout, mock/unauthorized)`);
  });
}
