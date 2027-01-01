// usage-panel.js 的行为验收：node vm 加载普通浏览器脚本 + 简易 DOM 桩。
// 覆盖：历史文本用量估算（不含系统与工具开销）、配置窗口/未知、预计剩余、
// 压缩/撤销按钮（不可撤销则禁用）、replaceChildren 防重复、act 进行中防重复触发、
// 失败提示与按钮恢复、安全 DOM（无 innerHTML 一类注入面）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

interface StubNode {
  tag: string;
  className: string;
  textContent: string;
  disabled: boolean;
  onclick: (() => void) | null;
  children: StubNode[];
  parent: StubNode | null;
  appendChild(child: StubNode): StubNode;
  replaceChildren(...children: StubNode[]): void;
}

interface UsageData {
  tokens: number;
  window: number | null;
  source: "configured" | "unknown";
  canUndo: boolean;
}

type Act = (action: "compact" | "undo") => Promise<void>;

function makeNode(tag: string): StubNode {
  const node: StubNode = {
    tag,
    className: "",
    textContent: "",
    disabled: false,
    onclick: null,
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

/** 深度收集所有 <button> 节点。 */
function buttonsOf(root: StubNode): [StubNode,StubNode] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.tag === "button") found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  assert.equal(found.length,2);
  return [found[0]!,found[1]!];
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 在 vm 里执行普通脚本，取回全局 showUsage；同时校验源码没有 HTML 注入面。 */
function loadShowUsage(): (root: StubNode, data: UsageData, act: Act) => void {
  const code = readFileSync(new URL("../apps/web/public/usage-panel.js", import.meta.url), "utf8");
  for (const banned of ["innerHTML", "insertAdjacentHTML", "document.write", "outerHTML"]) {
    assert.ok(!code.includes(banned), `脚本源码不得出现 ${banned}（必须走安全 DOM）`);
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => makeNode(tag) },
  };
  runInNewContext(code, sandbox, { filename: "apps/web/public/usage-panel.js" });
  const fn = sandbox.showUsage;
  assert.equal(typeof fn, "function", "脚本必须暴露全局函数 showUsage");
  return fn as (root: StubNode, data: UsageData, act: Act) => void;
}

const configured: UsageData = { tokens: 12345, window: 200000, source: "configured", canUndo: true };

test("配置窗口时展示用量估算、窗口与预计剩余，两按钮可用", () => {
  const showUsage = loadShowUsage();
  const root = makeNode("div");
  showUsage(root, configured, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /历史文本用量：12345 tokens（不含系统与工具开销）/);
  assert.match(text, /上下文窗口：200000 tokens（已配置）/);
  assert.match(text, /预计剩余：187655 tokens/);
  const buttons = buttonsOf(root);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].textContent, "立即压缩");
  assert.equal(buttons[1].textContent, "撤销上次压缩");
  assert.equal(buttons[0].disabled, false);
  assert.equal(buttons[1].disabled, false);
});

test("窗口未知时展示未知占位，预计剩余不编造，撤销按钮禁用", () => {
  const showUsage = loadShowUsage();
  const root = makeNode("div");
  showUsage(root, { tokens: 1000, window: null, source: "unknown", canUndo: false }, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /历史文本用量：1000 tokens（不含系统与工具开销）/);
  assert.match(text, /上下文窗口：未知/);
  assert.match(text, /预计剩余：未知/);
  assert.ok(!text.includes("186555"));
  const buttons = buttonsOf(root);
  assert.equal(buttons[0].disabled, false);
  assert.equal(buttons[1].disabled, true, "canUndo=false 时撤销按钮必须禁用");
});

test("重复调用不累积：replaceChildren 全量重绘", () => {
  const showUsage = loadShowUsage();
  const root = makeNode("div");
  showUsage(root, configured, () => Promise.resolve());
  showUsage(root, { tokens: 500, window: null, source: "unknown", canUndo: false }, () => Promise.resolve());
  assert.equal(root.children.length, 1);
  const text = textOf(root);
  assert.equal(countIn(text, "历史文本用量"), 1);
  assert.match(text, /历史文本用量：500 tokens/);
  assert.ok(!text.includes("12345"));
});

test("act 进行中防重复触发：pending 期间再点不重复调用，结束后按钮恢复", async () => {
  const showUsage = loadShowUsage();
  const calls: string[] = [];
  let resolveFirst: (() => void) | null = null;
  const act: Act = (action) => {
    calls.push(action);
    return new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
  };
  const root = makeNode("div");
  showUsage(root, configured, act);
  const buttons = buttonsOf(root);
  const compact = buttons[0];
  assert.ok(compact.onclick);
  compact.onclick!();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], "compact");
  assert.equal(compact.disabled, true, "pending 期间按钮必须禁用");
  assert.equal(buttons[1].disabled, true);
  compact.onclick!();
  assert.equal(calls.length, 1, "pending 期间重复点击不得再次调用 act");
  resolveFirst!();
  await tick();
  assert.equal(compact.disabled, false);
  assert.equal(buttons[1].disabled, false);
  compact.onclick!();
  assert.equal(calls.length, 2, "结束后应可再次触发");
});

test("undo 按钮触发时传 'undo' 给 act", () => {
  const showUsage = loadShowUsage();
  const calls: string[] = [];
  const root = makeNode("div");
  showUsage(root, configured, (action) => {
    calls.push(action);
    return Promise.resolve();
  });
  const undo = buttonsOf(root)[1];
  assert.ok(undo.onclick);
  undo.onclick!();
  assert.deepEqual(calls, ["undo"]);
});

test("act 失败时错误行提示原因并恢复按钮", async () => {
  const showUsage = loadShowUsage();
  const root = makeNode("div");
  showUsage(root, configured, () => Promise.reject(new Error("boom")));
  const buttons = buttonsOf(root);
  buttons[0].onclick!();
  await tick();
  assert.match(textOf(root), /操作失败：boom/);
  assert.equal(buttons[0].disabled, false);
  assert.equal(buttons[1].disabled, false);
});