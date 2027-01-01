// pi-form 渲染组件验收（Wave1 槽1）。
// 做法与 web-ui.test.ts 同源：node:vm 执行**真实**的 apps/web/public/pi-form.js，配极简 DOM 桩。
// 只固定组件行为（渲染、取值、防双击、相同 id 不抹输入、切换不串、错误可重试）；
// 网络与过期由调用方接线，不在本测试范围。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

const scriptPath = path.resolve(import.meta.dirname, "..", "apps", "web", "public", "pi-form.js");
const source = readFileSync(scriptPath, "utf8");

// ---------------------------------------------------------------- 极简 DOM 桩
interface PiFormNode {
  tag: string;
  className: string;
  textContent: string;
  value: string;
  placeholder?: string;
  type?: string;
  disabled: boolean;
  children: PiFormNode[];
  listeners: Map<string, ((event?: unknown) => void)[]>;
  append(...children: PiFormNode[]): void;
  replaceChildren(...children: PiFormNode[]): void;
  addEventListener(type: string, handler: (event?: unknown) => void): void;
  dispatch(type: string): void;
}

function makeNode(tag: string): PiFormNode {
  const node: PiFormNode = {
    tag,
    className: "",
    textContent: "",
    value: "",
    disabled: false,
    children: [],
    listeners: new Map(),
    append(...children) {
      node.children.push(...children);
    },
    replaceChildren(...children) {
      node.children.length = 0;
      node.append(...children);
    },
    addEventListener(type, handler) {
      const list = node.listeners.get(type) ?? [];
      list.push(handler);
      node.listeners.set(type, list);
    },
    dispatch(type) {
      for (const handler of node.listeners.get(type) ?? []) handler({ preventDefault() {} });
    },
  };
  return node;
}

function collectAll(node: PiFormNode, out: PiFormNode[] = []): PiFormNode[] {
  for (const child of node.children) {
    out.push(child);
    collectAll(child, out);
  }
  return out;
}

function findAll(root: PiFormNode, predicate: (n: PiFormNode) => boolean): PiFormNode[] {
  return collectAll(root).filter(predicate);
}

function find(root: PiFormNode, predicate: (n: PiFormNode) => boolean): PiFormNode {
  const hit = findAll(root, predicate)[0];
  assert.ok(hit, "未找到目标节点");
  return hit!;
}

const byClass = (name: string) => (n: PiFormNode) => n.className === name;
const button = (label: string) => (n: PiFormNode) => n.tag === "button" && n.textContent === label;
const allText = (root: PiFormNode) => collectAll(root).map((n) => n.textContent).join("\n");

interface PiFormRequest {
  id: string;
  sessionId: string;
  runId?: string;
  kind: "input" | "editor" | "select" | "confirm";
  title: string;
  placeholder?: string;
  prefill?: string;
  options?: string[];
  message?: string;
}

interface PiFormHandle {
  show(request: PiFormRequest | null): void;
}

type SubmitFn = (request: PiFormRequest, value: string | boolean | null) => Promise<void>;

function loadForm(submit: SubmitFn): { root: PiFormNode; form: PiFormHandle } {
  const root = makeNode("div");
  const sandbox = {
    document: { createElement(tag: string): PiFormNode { return makeNode(tag); } },
    console,
  };
  runInNewContext(source, sandbox, { filename: "apps/web/public/pi-form.js" });
  const createPiForm = (sandbox as unknown as { createPiForm: (r: PiFormNode, s: SubmitFn) => PiFormHandle }).createPiForm;
  assert.equal(typeof createPiForm, "function", "pi-form.js 应暴露全局 createPiForm");
  return { root, form: createPiForm(root, submit) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const baseRequest: PiFormRequest = { id: "r1", sessionId: "s1", kind: "input", title: "输入点什么" };

// ---------------------------------------------------------------- 用例

test("文本安全：恶意内容只作为文本出现，源码不用 innerHTML", () => {
  assert.doesNotMatch(source, /innerHTML/, "pi-form.js 不得出现 innerHTML");
  const { root, form } = loadForm(async () => {});
  form.show({
    ...baseRequest,
    title: '<img src=x onerror="alert(1)">',
    prefill: '</div><script>alert(2)</script>',
  });
  assert.equal(findAll(root, byClass("pi-form-title"))[0]!.textContent, '<img src=x onerror="alert(1)">');
  assert.equal(find(root, (n) => n.tag === "input").value, '</div><script>alert(2)</script>');
  assert.equal(collectAll(root).some((n) => n.tag === "img" || n.tag === "script"), false, "不得生成脚本/图片节点");
});

test("四种交互各自提交正确取值", async () => {
  const seen: Array<[string, string | boolean | null]> = [];
  const { root, form } = loadForm(async (r, v) => { seen.push([r.id, v]); });

  form.show({ ...baseRequest, id: "k-input", placeholder: "请输入" });
  const input = find(root, (n) => n.tag === "input");
  assert.equal(input.placeholder, "请输入");
  input.value = "你好";
  find(root, button("提交")).dispatch("click");
  await settle();

  form.show({ ...baseRequest, id: "k-editor", kind: "editor", prefill: "第一行" });
  const area = find(root, (n) => n.tag === "textarea");
  area.value = "多行\n内容";
  find(root, button("提交")).dispatch("click");
  await settle();

  form.show({ ...baseRequest, id: "k-select", kind: "select", options: ["甲", "乙", "丙"], prefill: "乙" });
  const sel = find(root, (n) => n.tag === "select");
  assert.equal(sel.value, "乙", "prefill 在选项内时默认选中");
  sel.value = "丙";
  find(root, button("提交")).dispatch("click");
  await settle();

  form.show({ ...baseRequest, id: "k-confirm", kind: "confirm", message: "确定执行？" });
  assert.equal(find(root, byClass("pi-form-message")).textContent, "确定执行？");
  find(root, button("确认")).dispatch("click");
  await settle();

  assert.deepEqual(seen, [
    ["k-input", "你好"],
    ["k-editor", "多行\n内容"],
    ["k-select", "丙"],
    ["k-confirm", true],
  ]);
});

test("confirm 三态：确认=true、否=false、取消=null", async () => {
  const seen: Array<string | boolean | null> = [];
  const { root, form } = loadForm(async (_r, v) => { seen.push(v); });
  form.show({ ...baseRequest, kind: "confirm", message: "删掉？" });
  find(root, button("取消")).dispatch("click");
  await settle();
  form.show({ ...baseRequest, id: "r2", kind: "confirm", message: "再问？" });
  find(root, button("否")).dispatch("click");
  await settle();
  form.show({ ...baseRequest, id: "r3", kind: "confirm", message: "还问？" });
  find(root, button("确认")).dispatch("click");
  await settle();
  assert.deepEqual(seen, [null, false, true]);
});

test("input/editor/select 也有取消按钮，提交 null", async () => {
  const seen: Array<string | boolean | null> = [];
  const { root, form } = loadForm(async (_r, v) => { seen.push(v); });
  form.show(baseRequest);
  assert.ok(find(root, button("取消")), "input 应有取消按钮");
  find(root, button("取消")).dispatch("click");
  await settle();
  form.show({ ...baseRequest, id: "r2", kind: "editor" });
  find(root, button("取消")).dispatch("click");
  await settle();
  form.show({ ...baseRequest, id: "r3", kind: "select", options: ["甲"] });
  find(root, button("取消")).dispatch("click");
  await settle();
  assert.deepEqual(seen, [null, null, null]);
});

test("提交防双击：pending 期间的重复点击被忽略", async () => {
  let resolveFirst: (() => void) | undefined;
  let calls = 0;
  const { root, form } = loadForm(() => {
    calls += 1;
    return new Promise<void>((resolve) => { resolveFirst = resolve; });
  });
  form.show(baseRequest);
  const button = find(root, (n) => n.tag === "button");
  button.dispatch("click");
  button.dispatch("click");
  button.dispatch("click");
  assert.equal(calls, 1, "pending 期间只允许提交一次");
  assert.equal(button.disabled, true, "提交期间控件禁用");
  resolveFirst?.();
  await settle();
  await settle();
});

test("相同 id 重新 show 不抹输入，只更新静态文案", async () => {
  const { root, form } = loadForm(async () => {});
  form.show({ ...baseRequest, title: "旧标题" });
  const input = find(root, (n) => n.tag === "input");
  input.value = "打了一半的字";
  form.show({ ...baseRequest, title: "新标题" });
  assert.equal(find(root, (n) => n.tag === "input"), input, "相同 id 不重建输入框");
  assert.equal(input.value, "打了一半的字");
  assert.equal(find(root, byClass("pi-form-title")).textContent, "新标题");
  // 同 id 但换了会话：视为不同请求，必须重建
  form.show({ ...baseRequest, sessionId: "s2", title: "别的会话" });
  assert.notEqual(find(root, (n) => n.tag === "input"), input, "sessionId 不同要重建");
  assert.equal(find(root, (n) => n.tag === "input").value, "");
});

test("切换请求不串：重建表单、旧异步回调不落到新表单", async () => {
  let rejectOld: ((e: Error) => void) | undefined;
  const { root, form } = loadForm((r) =>
    r.id === "old"
      ? new Promise<void>((_res, rej) => { rejectOld = rej; })
      : Promise.resolve());
  form.show({ ...baseRequest, id: "old", title: "旧问题" });
  find(root, (n) => n.tag === "input").value = "旧输入";
  find(root, (n) => n.tag === "button").dispatch("click"); // old 进入 pending

  form.show({ ...baseRequest, id: "new", kind: "editor", title: "新问题" });
  const area = find(root, (n) => n.tag === "textarea");
  assert.ok(area, "切换后应重建为新 kind 的控件");
  assert.equal(area.value, "", "新表单不带旧输入");
  assert.equal(find(root, byClass("pi-form-title")).textContent, "新问题");

  rejectOld?.(new Error("迟到的失败"));
  await settle();
  assert.equal(findAll(root, byClass("pi-form-error")).length, 0, "旧请求的失败不污染新表单");
  assert.equal(area.disabled, false, "新表单控件不被旧回调禁用");
});

test("错误可重试：失败后显示错误、恢复可用、再次提交成功", async () => {
  let attempts = 0;
  const { root, form } = loadForm(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("网络断了");
  });
  form.show(baseRequest);
  const input = find(root, (n) => n.tag === "input");
  input.value = "保留这个";
  const button = find(root, (n) => n.tag === "button");
  button.dispatch("click");
  await settle();

  assert.match(allText(root), /网络断了/);
  assert.equal(button.disabled, false, "失败后恢复可点");
  assert.equal(input.value, "保留这个", "失败不清空输入");

  button.dispatch("click");
  await settle();
  assert.equal(attempts, 2);
  assert.doesNotMatch(allText(root), /提交失败/, "成功后清掉错误提示");
});

test("show(null) 清空表单", () => {
  const { root, form } = loadForm(async () => {});
  form.show(baseRequest);
  assert.ok(findAll(root, byClass("pi-form")).length > 0);
  form.show(null);
  assert.equal(root.children.length, 0);
  // 清空后再 show 同 id 也应正常重建
  form.show(baseRequest);
  assert.equal(findAll(root, byClass("pi-form")).length, 1);
});