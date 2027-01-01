// tool-details.js 的行为验收：node vm 加载普通浏览器脚本 + 简易 DOM 桩。
// 覆盖：去重、原生 details 折叠结构、摘要/错误/改动如实展示、缺失历史摘要占位、
// 非终态中止状态、reset 清空。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

interface StubNode {
  tag: string;
  className: string;
  textContent: string;
  children: StubNode[];
  parent: StubNode | null;
  appendChild(child: StubNode): StubNode;
  replaceChildren(...children: StubNode[]): void;
}

function makeNode(tag: string): StubNode {
  const node: StubNode = {
    tag,
    className: "",
    textContent: "",
    children: [],
    parent: null,
    appendChild(child: StubNode): StubNode {
      child.parent = node;
      node.children.push(child);
      return child;
    },
    replaceChildren(...children: StubNode[]): void {
      for (const old of node.children) old.parent = null;
      node.children.length = 0;
      for (const child of children) {
        child.parent = node;
        node.children.push(child);
      }
    },
  };
  return node;
}

/** 按文档顺序收集节点自身 textContent（含后代），用于断言可见文本。 */
function textOf(node: StubNode): string {
  const parts: string[] = [];
  const walk = (current: StubNode): void => {
    if (current.textContent.length > 0) parts.push(current.textContent);
    for (const child of current.children) walk(child);
  };
  walk(node);
  return parts.join("\n");
}

function countIn(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

type DetailsApi = { accept(event: unknown): void; reset(): void };

/** 在 vm 里执行普通脚本，取回全局 createToolDetails。 */
function loadCreateToolDetails(): (root: StubNode) => DetailsApi {
  const code = readFileSync(new URL("../apps/web/public/tool-details.js", import.meta.url), "utf8");
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => makeNode(tag) },
  };
  runInNewContext(code, sandbox, { filename: "apps/web/public/tool-details.js" });
  const factory = sandbox.createToolDetails;
  assert.equal(typeof factory, "function", "脚本必须暴露全局函数 createToolDetails");
  return factory as (root: StubNode) => DetailsApi;
}

function setup(): { root: StubNode; api: DetailsApi; cards: () => StubNode[] } {
  const createToolDetails = loadCreateToolDetails();
  const root = makeNode("div");
  const api = createToolDetails(root);
  return { root, api, cards: () => root.children };
}

const requested = (runId: string, callId: string, tool = "read_file", argsSummary = "读取 apps/web/public/client.js") => ({
  runId, callId, type: "tool_requested", tool, argsSummary,
});
const finished = (runId: string, callId: string, ok: boolean, summary: string) => ({
  runId, callId, type: "tool_finished", ok, summary,
});
const fileChange = (runId: string, callId: string, kind: "created" | "replaced", target: string, bytes: number, recoverable: boolean) => ({
  runId, callId, type: "file_change", kind, target, bytes, recoverable,
});
const runFinished = (runId: string, status: "cancelled" | "failed" | "succeeded") => ({
  type: "run_finished", runId, status,
});

test("tool_requested 建原生 details 卡；同 runId+callId 重复事件去重", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1"));
  api.accept(requested("r1", "c1", "write_file", "别的参数")); // 重复请求不得再建卡、不得改写
  assert.equal(cards().length, 1, "重复 tool_requested 只能有一张卡");
  const card = cards()[0]!;
  assert.equal(card.tag, "details", "必须是原生 details 折叠");
  assert.equal(card.children[0]?.tag, "summary", "details 第一个子节点必须是 summary");
  const text = textOf(card);
  assert.ok(text.includes("read_file"), "摘要要显示工具名");
  assert.ok(text.includes("进行中"), "未收到结束事件时显示进行中");
  assert.ok(text.includes("读取 apps/web/public/client.js"), "要如实显示 argsSummary");
  assert.ok(!text.includes("别的参数"), "去重时保留第一条，不被后到事件改写");
  // 不同 callId 是另一张卡
  api.accept(requested("r1", "c2"));
  assert.equal(cards().length, 2);
  // 不同 runId 同 callId 也是另一张卡（按 runId+callId 组合去重）
  api.accept(requested("r2", "c1"));
  assert.equal(cards().length, 3);
});

test("tool_finished：成功/失败如实展示，重复结束事件幂等，空摘要显式占位", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1"));
  api.accept(requested("r1", "c2"));
  api.accept(finished("r1", "c1", true, "改动 3 行"));
  api.accept(finished("r1", "c1", true, "改动 3 行")); // 幂等
  api.accept(finished("r1", "c2", true, "")); // 缺失历史摘要
  const [c1, c2] = cards();
  const text1 = textOf(c1!);
  assert.ok(text1.includes("成功"), "ok=true 显示成功");
  assert.equal(countIn(text1, "改动 3 行"), 1, "重复结束事件不得重复展示结果");
  assert.ok(text1.includes("结果：改动 3 行"), "结果如实展示");
  const text2 = textOf(c2!);
  assert.ok(text2.includes("成功"), "c2 也是成功");
  assert.ok(text2.includes("缺失历史摘要"), "空 summary 必须显式占位，不编造内容");
});

test("tool_finished ok=false：失败状态与错误信息如实展示", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1", "bash", "npm test"));
  api.accept(finished("r1", "c1", false, "EACCES: 拒绝访问"));
  const text = textOf(cards()[0]!);
  assert.ok(text.includes("失败"), "ok=false 显示失败");
  assert.ok(text.includes("错误：EACCES: 拒绝访问"), "错误信息如实展示");
});

test("file_change：新建/替换、字节数、可恢复性如实列出，重复改动去重", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1", "write_file", "写入 notes.txt"));
  api.accept(fileChange("r1", "c1", "created", "notes.txt", 128, true));
  api.accept(fileChange("r1", "c1", "created", "notes.txt", 128, true)); // 重复改动
  api.accept(fileChange("r1", "c1", "replaced", "notes.txt", 256, false));
  const text = textOf(cards()[0]!);
  assert.equal(countIn(text, "新建 notes.txt（128 字节，可恢复）"), 1, "同一条改动只列一次");
  assert.ok(text.includes("替换 notes.txt（256 字节，不可恢复）"), "替换与不可恢复如实展示");
});

test("缺少请求事件的 file_change：建卡并诚实标注缺少请求事件", () => {
  const { api, cards } = setup();
  api.accept(fileChange("r1", "ghost", "replaced", "data.bin", 4096, false));
  assert.equal(cards().length, 1, "迟到的改动事件也要能看到");
  const text = textOf(cards()[0]!);
  assert.ok(text.includes("缺少对应的请求事件"), "不得假装收到过请求事件");
  assert.ok(text.includes("替换 data.bin（4096 字节，不可恢复）"));
});

test("run_finished：未结束卡片显示中止状态；已结束卡片不受影响；重复事件幂等", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1")); // 进行中
  api.accept(requested("r1", "c2"));
  api.accept(finished("r1", "c2", true, "已完成")); // 已结束
  api.accept(runFinished("r1", "cancelled"));
  api.accept(runFinished("r1", "cancelled")); // 幂等
  const [c1, c2] = cards();
  const text1 = textOf(c1!);
  assert.ok(text1.includes("中止：任务被取消"), "未结束调用要显示中止状态");
  assert.ok(text1.includes("任务被取消，此调用未收到结束事件"), "中止原因如实说明");
  const text2 = textOf(c2!);
  assert.ok(text2.includes("成功"), "已结束的卡不改写终态");
  assert.ok(!text2.includes("中止"), "已结束的卡不得标中止");
  assert.equal(countIn(text1, "此调用未收到结束事件"), 1, "重复 run_finished 不重复追加");
});

test("run_finished failed / succeeded：中止文案区分状态", () => {
  const { api, cards } = setup();
  api.accept(requested("r1", "c1"));
  api.accept(runFinished("r1", "failed"));
  assert.ok(textOf(cards()[0]!).includes("中止：任务失败"));
  api.accept(requested("r2", "c1"));
  api.accept(runFinished("r2", "succeeded"));
  const text = textOf(cards()[1]!);
  assert.ok(text.includes("已结束"), "succeeded 终态下未结束调用标已结束");
  assert.ok(text.includes("任务已正常结束，但此调用没有结束事件"));
});

test("reset 清空全部卡片与状态，之后可继续使用", () => {
  const { api, cards, root } = setup();
  api.accept(requested("r1", "c1"));
  api.accept(fileChange("r1", "c1", "created", "a.txt", 1, true));
  api.accept(runFinished("r1", "failed"));
  assert.equal(cards().length, 1);
  api.reset();
  assert.equal(root.children.length, 0, "reset 必须清空 root");
  // 清空后同一 key 重新出现要能重新建卡（内部状态确实清掉了）
  api.accept(requested("r1", "c1"));
  assert.equal(cards().length, 1);
  assert.ok(textOf(cards()[0]!).includes("进行中"), "reset 后不带旧的中止状态");
});

test("畸形事件安全忽略：null / 缺 type / 缺 id 不建卡不抛错", () => {
  const { api, cards } = setup();
  assert.doesNotThrow(() => {
    api.accept(null);
    api.accept({ runId: "r1", callId: "c1" });
    api.accept({ type: "tool_requested" });
    api.accept({ runId: "r1", callId: "c1", type: "unknown_kind" });
  });
  assert.equal(cards().length, 0, "未知事件类型与缺 id 的事件一律忽略，不建卡");
});