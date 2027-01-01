// diagnostic-panel.js 的行为验收：node vm 加载普通浏览器脚本 + 简易 DOM 桩。
// 覆盖：字段白名单校验（scope 枚举 / 安全整数 run / VSH_E_ 错误码）、
// 范围与任务筛选、空状态、一键复制只含可见条目、剪贴板失败回退手工复制。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

interface StubNode {
  tag: string;
  className: string;
  textContent: string;
  value: string;
  disabled: boolean;
  focused: boolean;
  selection: [number, number] | null;
  children: StubNode[];
  handlers: Record<string, (() => void)[]>;
  appendChild(child: StubNode): StubNode;
  replaceChildren(...children: StubNode[]): void;
  addEventListener(name: string, handler: () => void): void;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
}

function makeNode(tag: string): StubNode {
  const node: StubNode = {
    tag,
    className: "",
    textContent: "",
    value: "",
    disabled: false,
    focused: false,
    selection: null,
    children: [],
    handlers: {},
    appendChild(child: StubNode): StubNode {
      node.children.push(child);
      return child;
    },
    replaceChildren(...children: StubNode[]): void {
      node.children.length = 0;
      for (const child of children) node.children.push(child);
    },
    addEventListener(name: string, handler: () => void): void {
      (node.handlers[name] ??= []).push(handler);
    },
    focus(): void {
      node.focused = true;
    },
    setSelectionRange(start: number, end: number): void {
      node.selection = [start, end];
    },
  };
  return node;
}

/** 深度优先收集所有节点（含自身），用于按 className 定位控件。 */
function collect(root: StubNode): StubNode[] {
  const out: StubNode[] = [];
  const walk = (current: StubNode): void => {
    out.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return out;
}

function findAll(root: StubNode, className: string): StubNode[] {
  return collect(root).filter((n) => n.className === className);
}

function findByClass(root: StubNode, className: string): StubNode {
  const hits = findAll(root, className);
  assert.ok(hits.length > 0, `应存在 className=${className} 的节点`);
  return hits[0]!;
}

function fire(node: StubNode, name: string): void {
  for (const handler of node.handlers[name] ?? []) handler();
}

/** 可见列表文本（每行 diag-line / diag-empty 的 textContent）。 */
function linesOf(root: StubNode): string[] {
  return findAll(root, "diag-line")
    .concat(findAll(root, "diag-empty"))
    .map((n) => n.textContent);
}

interface ClipboardStub {
  clipboard: { writeText(text: string): Promise<void> };
}

type ShowDiagnostics = (root: StubNode, data: { entries: unknown[] }) => void;

/** 在 vm 里执行普通脚本，取回全局 showDiagnostics。clipboard 可替换为失败/抛错实现。 */
function loadShowDiagnostics(clipboard?: ClipboardStub["clipboard"]): {
  show: ShowDiagnostics;
  writes: string[];
} {
  const code = readFileSync(new URL("../apps/web/public/diagnostic-panel.js", import.meta.url), "utf8");
  const writes: string[] = [];
  const defaultClipboard = {
    writeText(text: string): Promise<void> {
      writes.push(text);
      return Promise.resolve();
    },
  };
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => makeNode(tag) },
    navigator: { clipboard: clipboard ?? defaultClipboard },
  };
  runInNewContext(code, sandbox, { filename: "apps/web/public/diagnostic-panel.js" });
  const show = sandbox.showDiagnostics;
  assert.equal(typeof show, "function", "脚本必须暴露全局函数 showDiagnostics");
  return { show: show as ShowDiagnostics, writes };
}

const entry = (scope: string, run: number, code: string, extra?: Record<string, unknown>) => ({
  scope, run, code, ...extra,
});

function setup(clipboard?: ClipboardStub["clipboard"]) {
  const { show, writes } = loadShowDiagnostics(clipboard);
  const root = makeNode("div");
  return { root, show, writes };
}

test("字段白名单：非法 scope / 非安全整数 run / 不合规模式的 code 一律丢弃", () => {
  const { root, show } = setup();
  show(root, { entries: [
    entry("host", 0, "VSH_E_A"),
    entry("shell", 0, "VSH_E_A"),           // scope 不在枚举
    entry("HOST", 0, "VSH_E_A"),            // 大小写不匹配枚举
    entry("tool", 1.5, "VSH_E_A"),          // run 非整数
    entry("tool", Number.MAX_SAFE_INTEGER + 1, "VSH_E_A"), // run 超出安全整数
    {scope:'tool',run:'2',code:'VSH_E_A'},          // run 是字符串
    entry("tool", 3, "vsh_e_a"),            // code 前缀大小写不符
    entry("tool", 4, "VSH_E_"),             // code 后缀为空
    entry("tool", 5, "VSH_E_" + "A".repeat(65)), // code 后缀超过 64
    entry("tool", 6, "VSH_E_带中文"),        // code 含非 [A-Z0-9_]
    null,                                   // 非对象
  ] });
  const lines = linesOf(root);
  assert.equal(lines.length, 1, `只保留合法条目，实际：${JSON.stringify(lines)}`);
  assert.ok(lines[0]!.includes("VSH_E_A"));
});

test("合法边界值被接受：run=0、code 后缀恰好 64 个字符", () => {
  const { root, show } = setup();
  show(root, { entries: [
    entry("plugin", 0, "VSH_E_ZERO_RUN"),
    entry("tool", 7, "VSH_E_" + "X".repeat(64)),
  ] });
  assert.equal(linesOf(root).length, 2);
});

test("条目额外字段不展示、不复制：只认 scope/run/code", () => {
  const { root, show, writes } = setup();
  show(root, { entries: [entry("host", 1, "VSH_E_LEAK", { message: "SECRET_TOKEN=abc", path: "C:\\secret", stack: "at x" })] });
  const text = linesOf(root).join("\n");
  assert.ok(!text.includes("SECRET_TOKEN"), "message 不得展示");
  assert.ok(!text.includes("C:\\secret"), "path 不得展示");
  fire(findByClass(root, "diag-copy"), "click");
  assert.equal(writes[0], "host 1 VSH_E_LEAK", "复制文本只含白名单字段");
});

test("按范围筛选：只列所选 scope，切换后列表随之更新", () => {
  const { root, show } = setup();
  show(root, { entries: [
    entry("host", 0, "VSH_E_H"),
    entry("plugin", 0, "VSH_E_P"),
    entry("tool", 1, "VSH_E_T"),
  ] });
  assert.equal(linesOf(root).length, 3);
  const scopeSelect = findByClass(root, "diag-scope");
  scopeSelect.value = "plugin";
  fire(scopeSelect, "change");
  const lines = linesOf(root);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("VSH_E_P"));
  scopeSelect.value = "all";
  fire(scopeSelect, "change");
  assert.equal(linesOf(root).length, 3, "切回全部范围恢复完整列表");
});

test("按任务筛选：run 选项由数据生成，run=0 显示为无运行；与范围筛选可叠加", () => {
  const { root, show } = setup();
  show(root, { entries: [
    entry("host", 0, "VSH_E_A"),
    entry("tool", 0, "VSH_E_B"),
    entry("tool", 2, "VSH_E_C"),
  ] });
  const runSelect = findByClass(root, "diag-run");
  const options = runSelect.children.filter((c) => c.tag === "option").map((c) => c.value);
  assert.deepEqual(options, ["all", "0", "2"], "run 选项按数据去重生成，0 保留");
  runSelect.value = "0";
  fire(runSelect, "change");
  let lines = linesOf(root);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => !l.includes("VSH_E_C")));
  const scopeSelect = findByClass(root, "diag-scope");
  scopeSelect.value = "host";
  fire(scopeSelect, "change");
  lines = linesOf(root);
  assert.equal(lines.length, 1, "范围+任务叠加筛选");
  assert.ok(lines[0]!.includes("VSH_E_A"));
});

test("空状态：无条目与筛选无结果各有明确占位文案", () => {
  const { root, show } = setup();
  show(root, { entries: [] });
  let empties = linesOf(root);
  assert.equal(empties.length, 1);
  assert.ok(empties[0]!.includes("暂无诊断条目"), `空数据占位：${empties[0]}`);
  show(root, { entries: [entry("host", 0, "VSH_E_A")] });
  const scopeSelect = findByClass(root, "diag-scope");
  scopeSelect.value = "tool";
  fire(scopeSelect, "change");
  empties = linesOf(root);
  assert.equal(empties.length, 1);
  assert.ok(empties[0]!.includes("没有符合当前筛选的诊断条目"), `筛选空占位：${empties[0]}`);
});

test("复制只含当前筛选下的可见条目，成功时给出状态反馈", async () => {
  const { root, show, writes } = setup();
  show(root, { entries: [
    entry("host", 1, "VSH_E_A"),
    entry("tool", 1, "VSH_E_B"),
    entry("tool", 2, "VSH_E_C"),
  ] });
  const runSelect = findByClass(root, "diag-run");
  runSelect.value = "1";
  fire(runSelect, "change");
  fire(findByClass(root, "diag-copy"), "click");
  assert.equal(writes[0], "host 1 VSH_E_A\ntool 1 VSH_E_B", "只复制可见条目，按 scope run code 逐行");
  await new Promise((resolve) => setTimeout(resolve, 0)); // 成功反馈在 writeText 的 then 回调里
  assert.ok(findByClass(root, "diag-status").textContent.includes("已复制"), "成功要有反馈");
});

test("可见条目为空时复制按钮禁用，点击不产生复制", () => {
  const { root, show, writes } = setup();
  show(root, { entries: [entry("host", 0, "VSH_E_A")] });
  const scopeSelect = findByClass(root, "diag-scope");
  scopeSelect.value = "plugin";
  fire(scopeSelect, "change");
  const copyButton = findByClass(root, "diag-copy");
  assert.equal(copyButton.disabled, true, "无可见条目时禁用复制");
  fire(copyButton, "click");
  assert.equal(writes.length, 0, "禁用状态下点击不得复制");
});

test("剪贴板 reject：回退为可选中文本框供手工复制，不静默吞错", async () => {
  const failing = { writeText: (_text: string) => Promise.reject(new Error("denied")) };
  const { root, show } = setup(failing);
  show(root, { entries: [entry("host", 3, "VSH_E_F")] });
  fire(findByClass(root, "diag-copy"), "click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fallback = findByClass(root, "diag-fallback");
  assert.equal(fallback.value, "host 3 VSH_E_F", "回退文本框内容与可见日志一致");
  assert.equal(fallback.focused, true, "回退文本框应获得焦点");
  assert.deepEqual(fallback.selection, [0, "host 3 VSH_E_F".length], "回退文本框应预选中文本");
  assert.ok(findByClass(root, "diag-status").textContent.includes("手工复制"), "提示用户手工复制");
});

test("剪贴板同步抛错：同样回退到手工复制", () => {
  const throwing = { writeText: (_text: string): Promise<void> => { throw new Error("no clipboard"); } };
  const { root, show } = setup(throwing as unknown as ClipboardStub["clipboard"]);
  show(root, { entries: [entry("plugin", 0, "VSH_E_G")] });
  fire(findByClass(root, "diag-copy"), "click");
  const fallback = findByClass(root, "diag-fallback");
  assert.equal(fallback.value, "plugin 0 VSH_E_G");
});

test("非数组 data / 缺 entries：不抛错，按空状态处理", () => {
  const { root, show } = setup();
  assert.doesNotThrow(() => show(root, undefined as unknown as { entries: unknown[] }));
  assert.ok(linesOf(root).some((l) => l.includes("暂无诊断条目")));
  show(root, {} as { entries: unknown[] });
  assert.ok(linesOf(root).some((l) => l.includes("暂无诊断条目")));
});