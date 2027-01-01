// plugin-panel.js 的行为验收：node vm 加载普通浏览器脚本 + 简易 DOM 桩。
// 覆盖：基础工具分组（固定顺序/去重/部分/空/未知名）、剩余工具非空才显示、
// 分组列明插件状态/工具、空目录不假造、启停与布尔/数字配置随保存提交、
// label 包开关、clock/utc 通俗说明、保存防双击、失败还原、非法数字拦截、
// 提示文案、replaceChildren 防重复、安全 DOM（无 innerHTML 一类注入面）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

interface StubNode {
  tag: string;
  className: string;
  textContent: string;
  disabled: boolean;
  checked: boolean;
  value: string;
  type: string;
  onclick: (() => void) | null;
  children: StubNode[];
  parent: StubNode | null;
  appendChild(child: StubNode): StubNode;
  replaceChildren(...children: StubNode[]): void;
}

interface PluginItem {
  id: string;
  enabled: boolean;
  error: boolean;
  tools: string[];
  config: Record<string, boolean | number>;
}

interface PanelData {
  version: number;
  items: PluginItem[];
  otherTools: string[];
}

interface SaveInput {
  id: string;
  enabled: boolean;
  version: number;
  config: Record<string, boolean | number>;
}

type Save = (input: SaveInput) => Promise<void>;

function makeNode(tag: string): StubNode {
  const node: StubNode = {
    tag,
    className: "",
    textContent: "",
    disabled: false,
    checked: false,
    value: "",
    type: "",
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

/** 深度查找第一个 className 匹配的节点（文档顺序）。 */
function firstWithClass(root: StubNode, className: string): StubNode | null {
  let found: StubNode | null = null;
  const walk = (current: StubNode): void => {
    if (found) return;
    if (current.className === className) {
      found = current;
      return;
    }
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 深度收集所有 className 匹配的节点（文档顺序）。 */
function allWithClass(root: StubNode, className: string): StubNode[] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.className === className) found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 深度收集所有标签名匹配的节点（文档顺序）。 */
function allWithTag(root: StubNode, tag: string): StubNode[] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.tag === tag) found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 深度收集所有 <button> 节点（文档顺序）。 */
function buttonsOf(root: StubNode): StubNode[] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.tag === "button") found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 深度收集所有 <input> 节点（文档顺序）。 */
function inputsOf(root: StubNode): StubNode[] {
  const found: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.tag === "input") found.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return found;
}

/** 找 .plugin-enable 行里的启用 <input>。 */
function enableInputOf(root: StubNode): StubNode {
  const rows: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.className === "plugin-enable") rows.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  assert.equal(rows.length, 1, "应恰有一个启用控件行");
  const input = rows[0]!.children.find((child) => child.tag === "input");
  assert.ok(input, "启用行必须有输入控件");
  return input;
}

/** 按标签文本在 .plugin-config 行里找配置 <input>（不依赖渲染顺序）。 */
function configInputOf(root: StubNode, label: string): StubNode {
  const rows: StubNode[] = [];
  const walk = (current: StubNode): void => {
    if (current.className === "plugin-config") rows.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  for (const row of rows) {
    if (!row.children.some((child) => child.textContent === label)) continue;
    const input = row.children.find((child) => child.tag === "input");
    assert.ok(input, `配置行 ${label} 必须有输入控件`);
    return input;
  }
  throw new Error(`未找到配置行：${label}`);
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 在 vm 里执行普通脚本，取回全局 showPlugins；同时校验源码没有 HTML 注入面。 */
function loadShowPlugins(): (root: StubNode, data: PanelData, save: Save) => void {
  const code = readFileSync(new URL("../apps/web/public/plugin-panel.js", import.meta.url), "utf8");
  for (const banned of ["innerHTML", "insertAdjacentHTML", "document.write", "outerHTML"]) {
    assert.ok(!code.includes(banned), `脚本源码不得出现 ${banned}（必须走安全 DOM）`);
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => makeNode(tag) },
  };
  runInNewContext(code, sandbox, { filename: "apps/web/public/plugin-panel.js" });
  const fn = sandbox.showPlugins;
  assert.equal(typeof fn, "function", "脚本必须暴露全局函数 showPlugins");
  return fn as (root: StubNode, data: PanelData, save: Save) => void;
}

const alpha: PluginItem = { id: "alpha", enabled: true, error: false, tools: ["t1", "t2"], config: { flag: true, count: 3 } };

test("分组列明插件状态与工具，剩余工具独立显示", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, {
    version: 1,
    items: [
      alpha,
      { id: "beta", enabled: false, error: true, tools: [], config: {} },
    ],
    otherTools: ["x1"],
  }, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /扩展插件/);
  assert.match(text, /alpha · 已启用/);
  assert.match(text, /工具：t1、t2/);
  assert.match(text, /beta · 已停用 · 加载出错/);
  assert.match(text, /工具：无/);
  assert.match(text, /其他工具：x1/);
  assert.match(text, /仅对当前配置下的新任务生效/);
});

test("基础工具组：按 read write edit bash 固定顺序、只取实际存在的项并去重", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, {
    version: 1,
    items: [],
    otherTools: ["bash", "read", "read", "edit", "write", "custom"],
  }, () => Promise.resolve());
  const basic = firstWithClass(root, "basic-tools");
  assert.ok(basic, "otherTools 含基础四项时必须渲染 .basic-tools");
  assert.equal(basic.tag, "div");
  const title = firstWithClass(basic, "plugin-section-title");
  assert.ok(title);
  assert.equal(title.textContent, "基础工具");
  const grid = firstWithClass(basic, "basic-grid");
  assert.ok(grid, ".basic-tools 内层必须有 .basic-grid");
  const tools = grid.children;
  assert.equal(tools.length, 4, "重复与乱序输入必须去重并按固定顺序渲染四项");
  for (const tool of tools) assert.equal(tool.className, "basic-tool");
  const codes = tools.map((t) => t.children.find((c) => c.tag === "code")?.textContent);
  const spans = tools.map((t) => t.children.find((c) => c.tag === "span")?.textContent);
  assert.deepEqual(codes, ["read", "write", "edit", "bash"]);
  assert.deepEqual(spans, ["读取", "写入", "编辑", "命令"]);
  // 基础组必须是面板最前的内容块。
  const panel = firstWithClass(root, "plugin-panel");
  assert.ok(panel);
  assert.equal(panel.children[0], basic);
  // 去重后剩余工具只有 custom。
  assert.match(textOf(root), /其他工具：custom/);
  assert.equal(countIn(textOf(root), "read"), 1, "read 不得重复出现");
});

test("基础工具部分命中与空：部分命中只列命中项；未命中整组不显示且无空其他工具行", () => {
  const showPlugins = loadShowPlugins();
  const partial = makeNode("div");
  showPlugins(partial, { version: 1, items: [], otherTools: ["write", "zzz"] }, () => Promise.resolve());
  const partialBasic = firstWithClass(partial, "basic-tools");
  assert.ok(partialBasic);
  const grid = firstWithClass(partialBasic, "basic-grid");
  assert.ok(grid);
  assert.equal(grid.children.length, 1, "部分命中只渲染命中的项");
  assert.equal(grid.children[0]!.children.find((c) => c.tag === "code")?.textContent, "write");
  assert.match(textOf(partial), /其他工具：zzz/);

  const empty = makeNode("div");
  showPlugins(empty, { version: 1, items: [], otherTools: [] }, () => Promise.resolve());
  const text = textOf(empty);
  assert.equal(firstWithClass(empty, "basic-tools"), null, "无基础工具时整组不显示");
  assert.equal(firstWithClass(empty, "plugin-other"), null, "无剩余工具时不显示空的其他工具行");
  assert.ok(!text.includes("基础工具"));
  assert.ok(!text.includes("其他工具"));
  assert.ok(!text.includes("未归类"));
  assert.match(text, /暂无可管理插件/);
});

test("未知名工具：不属于基础四项的名字全部进其他工具，不出基础组", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, { version: 1, items: [], otherTools: ["websearch", "fetch", "fetch"] }, () => Promise.resolve());
  assert.equal(firstWithClass(root, "basic-tools"), null, "无基础四项时不得出现基础工具组");
  assert.match(textOf(root), /其他工具：websearch、fetch/);
});

test("启用与布尔配置用 label 包开关", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, { version: 1, items: [alpha], otherTools: [] }, () => Promise.resolve());
  const enableRow = firstWithClass(root, "plugin-enable");
  assert.ok(enableRow);
  assert.equal(enableRow.tag, "label", ".plugin-enable 必须是 label");
  assert.ok(enableRow.children.some((c) => c.tag === "input"), "label 内必须有开关");
  assert.ok(enableRow.children.some((c) => c.textContent === "启用"), "label 内必须有说明文本");
  const configRows = allWithClass(root, "plugin-config");
  const flagRow = configRows.find((r) => r.children.some((c) => c.textContent === "flag"));
  assert.ok(flagRow);
  assert.equal(flagRow.tag, "label", "布尔 .plugin-config 必须是 label");
  assert.ok(flagRow.children.some((c) => c.tag === "input"), "布尔配置 label 内必须有开关");
  const countRow = configRows.find((r) => r.children.some((c) => c.textContent === "count"));
  assert.ok(countRow);
  assert.equal(countRow.tag, "div", "数字配置行保持普通容器");
});

test("本地时钟插件的 UTC 设置使用中文标签", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, {
    version: 1,
    items: [
      { id: "clock", enabled: true, error: false, tools: ["local_time"], config: { utc: true } },
    ],
    otherTools: [],
  }, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /clock · 本地时钟/);
  assert.equal(configInputOf(root, "使用 UTC 时间").checked, true);
});

test("空目录不假造：无插件行、无分组标题，只提示暂无", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, {
    version: 0,
    // id 为空的畸形条目也不得被假造成一行。
    items: [{ id: "", enabled: true, error: false, tools: ["ghost"], config: { g: true } }],
    otherTools: [],
  }, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /暂无可管理插件/);
  assert.ok(!text.includes("未归类"), "不得再出现未归类空行");
  assert.ok(!text.includes("其他工具"));
  assert.ok(!text.includes("基础工具"));
  assert.ok(!text.includes("扩展插件"), "无插件行时不得出现扩展插件标题");
  assert.ok(!text.includes("ghost"), "不得假造条目内容");
  assert.equal(buttonsOf(root).length, 0, "无插件行时不得出现保存按钮");
  assert.equal(inputsOf(root).length, 0);
});

test("启停、布尔与数字配置随保存提交，并带上数据版本号", async () => {
  const showPlugins = loadShowPlugins();
  const calls: SaveInput[] = [];
  const root = makeNode("div");
  showPlugins(root, { version: 7, items: [alpha], otherTools: [] }, (input) => {
    calls.push(input);
    return Promise.resolve();
  });
  const enableCb = enableInputOf(root);
  const flagCb = configInputOf(root, "flag");
  const countInput = configInputOf(root, "count");
  assert.equal(inputsOf(root).length, 3, "应渲染 启用/flag/count 三个控件");
  assert.equal(enableCb.type, "checkbox");
  assert.equal(enableCb.checked, true);
  assert.equal(flagCb.checked, true);
  assert.equal(countInput.type, "number");
  assert.equal(countInput.value, "3");
  enableCb.checked = false;
  flagCb.checked = false;
  countInput.value = "7";
  const saveBtn = buttonsOf(root)[0]!;
  saveBtn.onclick!();
  await tick();
  // vm 跨 realm 对象原型不同，不能 deepEqual，逐字段断言。
  assert.equal(calls.length, 1);
  const sent = calls[0]!;
  assert.equal(sent.id, "alpha");
  assert.equal(sent.enabled, false);
  assert.equal(sent.version, 7);
  assert.deepEqual(Object.keys(sent.config).sort(), ["count", "flag"]);
  assert.equal(sent.config["flag"], false);
  assert.equal(sent.config["count"], 7);
  assert.match(textOf(root), /已保存/);
});

test("保存进行中防双击：pending 期间重复点击不再调用，结束后按钮恢复", async () => {
  const showPlugins = loadShowPlugins();
  const calls: SaveInput[] = [];
  let resolveFirst: (() => void) | null = null;
  const save: Save = (input) => {
    calls.push(input);
    return new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
  };
  const root = makeNode("div");
  showPlugins(root, { version: 2, items: [alpha], otherTools: [] }, save);
  const saveBtn = buttonsOf(root)[0]!;
  assert.ok(saveBtn.onclick);
  saveBtn.onclick!();
  assert.equal(calls.length, 1);
  assert.equal(saveBtn.disabled, true, "pending 期间保存按钮必须禁用");
  saveBtn.onclick!();
  assert.equal(calls.length, 1, "pending 期间重复点击不得再次调用 save");
  resolveFirst!();
  await tick();
  assert.equal(saveBtn.disabled, false);
  saveBtn.onclick!();
  assert.equal(calls.length, 2, "结束后应可再次保存");
});

test("保存失败提示原因并还原未保存输入", async () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, { version: 3, items: [alpha], otherTools: [] }, () => Promise.reject(new Error("boom")));
  const enableCb = enableInputOf(root);
  const flagCb = configInputOf(root, "flag");
  const countInput = configInputOf(root, "count");
  enableCb.checked = false;
  flagCb.checked = false;
  countInput.value = "9";
  const saveBtn = buttonsOf(root)[0]!;
  saveBtn.onclick!();
  await tick();
  assert.match(textOf(root), /保存失败：boom，已还原未保存输入/);
  assert.equal(enableCb.checked, true, "失败后启停必须还原为已保存值");
  assert.equal(flagCb.checked, true, "失败后布尔配置必须还原");
  assert.equal(countInput.value, "3", "失败后数字配置必须还原");
  assert.equal(saveBtn.disabled, false, "失败后按钮必须恢复可用");
});

test("非法数字输入被拦截：不调用 save，提示并还原", async () => {
  const showPlugins = loadShowPlugins();
  const calls: SaveInput[] = [];
  const root = makeNode("div");
  showPlugins(root, { version: 3, items: [alpha], otherTools: [] }, (input) => {
    calls.push(input);
    return Promise.resolve();
  });
  const countInput = configInputOf(root, "count");
  const enableCb = enableInputOf(root);
  enableCb.checked = false;
  countInput.value = "abc";
  const saveBtn = buttonsOf(root)[0]!;
  saveBtn.onclick!();
  await tick();
  assert.equal(calls.length, 0, "非法数字不得触发保存");
  assert.match(textOf(root), /保存失败：数字配置必须是有限数值，已还原未保存输入/);
  assert.equal(countInput.value, "3", "非法输入必须还原");
  assert.equal(saveBtn.disabled, false);
});

test("重复调用不累积：replaceChildren 全量重绘", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, { version: 1, items: [alpha], otherTools: [] }, () => Promise.resolve());
  showPlugins(root, { version: 1, items: [alpha], otherTools: [] }, () => Promise.resolve());
  assert.equal(root.children.length, 1);
  const text = textOf(root);
  assert.equal(countIn(text, "alpha · 已启用"), 1);
  assert.equal(countIn(text, "扩展插件"), 1);
});

test("提示简化：只保留新任务生效说明", () => {
  const showPlugins = loadShowPlugins();
  const root = makeNode("div");
  showPlugins(root, { version: 1, items: [alpha], otherTools: [] }, () => Promise.resolve());
  const text = textOf(root);
  assert.match(text, /提示：已保存的改动仅对当前配置下的新任务生效。/);
  assert.ok(!text.includes("重启后失效"), "旧提示的冗长部分必须移除");
  assert.ok(!text.includes("正式宿主"), "旧提示的冗长部分必须移除");
});