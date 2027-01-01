// history-actions.js 的行为验收：node vm 加载普通浏览器脚本 + 简易 DOM 桩。
// 覆盖：树状分支导航（含深度、孤儿父级、成环兜底）、open 请求、
// 历史提问分叉（仅复制已完成文字的提示 + branch 请求）、
// 失败重试展示工具数与改动数、0 也可能有副作用的警示、
// 仅显式二次确认才提交（首次点击不触发 act）、
// 防双击、错误可见与按钮恢复、replaceChildren 防重复、安全 DOM。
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

interface Branch {
  id: string;
  parent: string | null;
}

interface Choice {
  messageId: string;
  preview: string;
}

interface Retry {
  runId: string;
  tools: number;
  changes: number;
  preview: string;
}

interface HistoryData {
  branches: Branch[];
  choices: Choice[];
  retry: Retry | null;
}

type ActRequest =
  | { action: "open"; id: string }
  | { action: "branch"; messageId: string }
  | { action: "retry"; runId: string; confirmed: true };

type Act = (request: ActRequest) => Promise<void>;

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

/** 深度收集所有 <button> 节点。 */
function buttonsOf(root: StubNode): StubNode[] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.tag === "button") found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 按可见文本找唯一按钮。 */
function buttonByText(root: StubNode, text: string): StubNode {
  const matches = buttonsOf(root).filter((b) => b.textContent === text);
  assert.equal(matches.length, 1, `应恰有一个文本为「${text}」的按钮`);
  return matches[0]!;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 在 vm 里执行普通脚本，取回全局 showHistoryActions；同时校验源码没有 HTML 注入面。 */
function loadShowHistoryActions(): (root: StubNode, data: HistoryData, act: Act) => void {
  const code = readFileSync(new URL("../apps/web/public/history-actions.js", import.meta.url), "utf8");
  for (const banned of ["innerHTML", "insertAdjacentHTML", "document.write", "outerHTML"]) {
    assert.ok(!code.includes(banned), `脚本源码不得出现 ${banned}（必须走安全 DOM）`);
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => makeNode(tag) },
  };
  runInNewContext(code, sandbox, { filename: "apps/web/public/history-actions.js" });
  const fn = sandbox.showHistoryActions;
  assert.equal(typeof fn, "function", "脚本必须暴露全局函数 showHistoryActions");
  return fn as (root: StubNode, data: HistoryData, act: Act) => void;
}

const sample: HistoryData = {
  branches: [
    { id: "a", parent: null },
    { id: "b", parent: "a" },
    { id: "c", parent: null },
  ],
  choices: [{ messageId: "m1", preview: "帮我重构登录模块" }],
  retry: { runId: "run-1", tools: 3, changes: 2, preview: "执行 shell 命令时失败" },
};

test("树状分支导航：按 parent 嵌套并带深度，点击发 open 请求", async () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  const calls: ActRequest[] = [];
  show(root, sample, (req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    return Promise.resolve();
  });
  assert.match(textOf(root), /分支导航/);
  const branchA = buttonByText(root, "分支 a");
  const branchB = buttonByText(root, "分支 b");
  const branchC = buttonByText(root, "分支 c");
  assert.ok(branchA.className.includes("depth-0"), "根分支深度应为 0");
  assert.ok(branchB.className.includes("depth-1"), "子分支深度应为 1");
  assert.ok(branchC.className.includes("depth-0"));
  branchC.onclick!();
  assert.deepEqual(calls, [{ action: "open", id: "c" }]);
  await tick();
  branchB.onclick!();
  assert.deepEqual(calls[1], { action: "open", id: "b" });
});

test("分支 parent 指向不存在的节点或自身时按根处理；全部成环时兜底平铺", () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  show(root, { branches: [{ id: "x", parent: "ghost" }, { id: "y", parent: "y" }], choices: [], retry: null }, () => Promise.resolve());
  assert.ok(buttonByText(root, "分支 x"), "孤儿父级的分支应作为根渲染");
  assert.ok(buttonByText(root, "分支 y"), "自引用的分支应作为根渲染");

  const root2 = makeNode("div");
  show(root2, { branches: [{ id: "p", parent: "q" }, { id: "q", parent: "p" }], choices: [], retry: null }, () => Promise.resolve());
  assert.ok(buttonByText(root2, "分支 p"));
  assert.ok(buttonByText(root2, "分支 q"));

  const root3 = makeNode("div");
  show(root3, { branches: [], choices: [], retry: null }, () => Promise.resolve());
  assert.match(textOf(root3), /暂无分支/);
});

test("历史提问分叉：展示预览与「仅复制已完成文字」提示，点击发 branch 请求", () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  const calls: ActRequest[] = [];
  show(root, { branches: [], choices: sample.choices, retry: null }, (req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    return Promise.resolve();
  });
  const text = textOf(root);
  assert.match(text, /帮我重构登录模块/);
  assert.match(text, /仅复制此前已完成的文字/);
  assert.match(text, /草稿/);
  buttonByText(root, "在此分叉").onclick!();
  assert.deepEqual(calls, [{ action: "branch", messageId: "m1" }]);
});

test("失败重试：展示工具数与改动数、重新执行与 0 副作用警示；仅显式二次确认才提交", () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  const calls: ActRequest[] = [];
  show(root, sample, (req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    return Promise.resolve();
  });
  const text = textOf(root);
  assert.match(text, /工具数：3；改动数：2/);
  assert.match(text, /执行 shell 命令时失败/);
  assert.match(text, /重新执行/);
  assert.match(text, /即使工具数与改动数为 0，也可能有副作用/);

  const retryBtn = buttonByText(root, "重试该步骤");
  retryBtn.onclick!();
  assert.equal(calls.length, 0, "首次点击不得提交，只进入确认态");
  assert.equal(retryBtn.textContent, "确认重试");
  assert.match(textOf(root), /确定要重新执行吗/);
  retryBtn.onclick!();
  assert.deepEqual(calls, [{ action: "retry", runId: "run-1", confirmed: true }]);
  assert.equal(retryBtn.textContent, "重试该步骤", "提交后恢复原文案");

  const root2 = makeNode("div");
  show(root2, { branches: [], choices: [], retry: null }, () => Promise.resolve());
  assert.ok(!textOf(root2).includes("失败重试"), "retry 为 null 时不渲染重试节");
});

test("act 进行中防双击：pending 期间全部按钮禁用且不再调用，结束后恢复", async () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  let resolveFirst: (() => void) | null = null;
  const calls: ActRequest[] = [];
  show(root, sample, (req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    return new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
  });
  const branchBtn = buttonByText(root, "分支 b");
  branchBtn.onclick!();
  assert.equal(calls.length, 1);
  assert.equal(branchBtn.disabled, true, "pending 期间按钮必须禁用");
  assert.equal(buttonByText(root, "在此分叉").disabled, true);
  assert.equal(buttonByText(root, "重试该步骤").disabled, true);
  branchBtn.onclick!();
  assert.equal(calls.length, 1, "pending 期间重复点击不得再次调用 act");
  resolveFirst!();
  await tick();
  assert.equal(branchBtn.disabled, false);
  branchBtn.onclick!();
  assert.equal(calls.length, 2, "结束后应可再次触发");
});

test("act 失败时错误行提示原因并恢复按钮，重试回到未确认态", async () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  show(root, sample, () => Promise.reject(new Error("boom")));
  const retryBtn = buttonByText(root, "重试该步骤");
  retryBtn.onclick!();
  const confirmBtn = buttonByText(root, "确认重试");
  confirmBtn.onclick!();
  await tick();
  assert.match(textOf(root), /操作失败：boom/);
  assert.equal(retryBtn.disabled, false);
  assert.equal(retryBtn.textContent, "重试该步骤", "失败后应退出确认态");
  branchByTextEnabled(root);

  function branchByTextEnabled(r: StubNode): void {
    for (const b of buttonsOf(r)) assert.equal(b.disabled, false);
  }
});

test("重复调用不累积：replaceChildren 全量重绘", () => {
  const show = loadShowHistoryActions();
  const root = makeNode("div");
  show(root, sample, () => Promise.resolve());
  show(root, { branches: [{ id: "solo", parent: null }], choices: [], retry: null }, () => Promise.resolve());
  assert.equal(root.children.length, 1);
  const text = textOf(root);
  assert.equal(text.split("分支导航").length - 1, 1);
  assert.ok(text.includes("分支 solo"));
  assert.ok(!text.includes("分支 a"));
});