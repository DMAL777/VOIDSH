// 策略面板测试：node vm 模拟最小 DOM，加载 apps/web/public/policy-panel.js 后逐项验收。
// 运行：node --test tests/policy-panel.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "apps", "web", "public", "policy-panel.js"), "utf8");

// ---- 最小 DOM 模拟 ----
class El {
  tagName: string;
  className = "";
  type = "";
  name = "";
  value = "";
  checked = false;
  disabled = false;
  children: El[] = [];
  parent: El | null = null;
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  private _text = "";
  constructor(tag: string) {
    this.tagName = tag;
  }
  // 模拟真实 DOM：textContent 聚合自身文本与全部子树；赋值时清空子节点。
  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._text = String(v);
    this.children = [];
  }
  appendChild(child: El): El {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes: El[]): void {
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
}

function collect(root: El, pred: (el: El) => boolean, out: El[] = []): El[] {
  if (pred(root)) out.push(root);
  for (const c of root.children) collect(c, pred, out);
  return out;
}
const byClass = (root: El, cls: string) => collect(root, (el) => el.className === cls);
const buttonOf = (root: El) => byClass(root, "policy-save")[0]!;
const confirmMsgs: string[] = [];

function makeSandbox(confirmResult: boolean) {
  confirmMsgs.length = 0;
  const document = {
    createElement: (tag: string) => new El(tag),
  };
  const window = {
    confirm: (msg: string) => {
      confirmMsgs.push(msg);
      return confirmResult;
    },
  };
  const ctx = vm.createContext({ document, window });
  vm.runInContext(source, ctx, { filename: "policy-panel.js" });
  return ctx as { showPolicy: (root: El, data: unknown, save: unknown) => void; policyLabel: (data: unknown) => string };
}

const flush = () => new Promise((r) => setImmediate(r));
const okData = { enabled: true, mode: "ask", effective: "read-only", version: 3 };

// ---- policyLabel ----
test("policyLabel：空/停用/YOLO/各档短标签", () => {
  const { policyLabel } = makeSandbox(true);
  assert.equal(policyLabel(null), "策略未知");
  assert.equal(policyLabel(undefined), "策略未知");
  assert.equal(policyLabel({ ...okData, enabled: false, effective:"yolo" }), "无策略插件 / YOLO");
  assert.equal(policyLabel({ ...okData, effective: "yolo" }), "YOLO");
  assert.equal(policyLabel({ ...okData, effective: "ask" }), "策略：询问");
  assert.equal(policyLabel({ ...okData, effective: "read-only" }), "策略：只读");
  assert.equal(policyLabel({ ...okData, effective: "deny" }), "策略：禁止");
});

// ---- 未知状态禁止提交 ----
test("data 为 null：显示未知并拒绝提交", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  let saved = 0;
  showPolicy(root, null, () => {
    saved++;
    return Promise.resolve();
  });
  assert.match(byClass(root, "policy-refuse")[0]!.textContent, /策略状态未知/);
  assert.equal(buttonOf(root).disabled, true);
  buttonOf(root).onclick?.();
  assert.equal(saved, 0);
  assert.equal(confirmMsgs.length, 0);
});

// ---- 故障：显示原因并拒绝 ----
test("fault：各故障码显示中文原因并拒绝提交", () => {
  const reasons: Record<string, string> = {
    load: "加载失败",
    reload: "重载失败",
    evaluate: "评估失败",
    storage: "存储失败",
    unloaded: "未加载",
  };
  for (const [fault, text] of Object.entries(reasons)) {
    const { showPolicy } = makeSandbox(true);
    const root = new El("div");
    let saved = 0;
    showPolicy(root, { ...okData, fault }, () => {
      saved++;
      return Promise.resolve();
    });
    const refuseEl = byClass(root, "policy-refuse")[0]!;
    assert.ok(refuseEl, `fault=${fault} 应显示拒绝原因`);
    assert.match(refuseEl.textContent, new RegExp(text));
    assert.equal(buttonOf(root).disabled, true);
    buttonOf(root).onclick?.();
    assert.equal(saved, 0);
  }
});

// ---- 正常渲染：启停、三档、动态提示、生效说明 ----
test("正常态：label 内启用开关、三档单选短文案、生效文案说明全局跨重启", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.resolve());
  const enableRow = byClass(root, "policy-enable")[0]!;
  assert.equal(enableRow.tagName, "label");
  const cb = collect(enableRow, (el) => el.tagName === "input" && el.type === "checkbox")[0]!;
  assert.ok(cb, "启用 checkbox 应在 policy-enable label 内");
  assert.equal(cb.checked, true);
  assert.equal(enableRow.textContent, "启用策略插件");
  const modes = byClass(root, "policy-modes");
  assert.equal(modes.length, 1);
  const modeRows = byClass(root, "policy-mode");
  assert.equal(modeRows.length, 3);
  assert.deepEqual(modeRows.map((r) => r.textContent), ["询问", "只读", "YOLO"]);
  const radios = collect(root, (el) => el.tagName === "input" && el.type === "radio");
  assert.deepEqual(radios.map((r) => r.value), ["ask", "read-only", "yolo"]);
  assert.equal(radios.filter((r) => r.checked).length, 1);
  assert.equal(radios.find((r) => r.value === okData.mode)!.checked, true);
  const eff = byClass(root, "policy-effective")[0]!.textContent;
  assert.match(eff, /当前实际生效：只读/);
  assert.match(eff, /全局，重启后仍然生效/);
  assert.equal(buttonOf(root).disabled, false);
});

test("简化：不再显示版本号", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.resolve());
  assert.equal(byClass(root, "policy-version").length, 0);
  assert.doesNotMatch(root.textContent, /版本/);
});

// ---- 动态提示：随草稿变化，停用/YOLO 说明自动执行；停用时禁用三档 ----
test("policy-note：随启用开关与档位动态更新文案", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.resolve());
  const note = byClass(root, "policy-note")[0]!;
  assert.equal(note.textContent, "询问模式：敏感操作前会先确认。");
  const radios = collect(root, (el) => el.tagName === "input" && el.type === "radio");
  const yolo = radios.find((r) => r.value === "yolo")!;
  yolo.checked = true;
  yolo.onchange?.();
  assert.match(note.textContent, /YOLO/);
  assert.match(note.textContent, /不再询问，将直接执行/);
  const ro = radios.find((r) => r.value === "read-only")!;
  yolo.checked = false; // 模拟真实 DOM：单选互斥
  ro.checked = true;
  ro.onchange?.();
  assert.match(note.textContent, /只读/);
  const cb = collect(root, (el) => el.tagName === "input" && el.type === "checkbox")[0]!;
  cb.checked = false;
  cb.onchange?.();
  assert.match(note.textContent, /停用后写文件与执行命令不再询问，将直接执行/);
});

test("停用时禁用三档单选，重新启用后恢复", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.resolve());
  const radios = collect(root, (el) => el.tagName === "input" && el.type === "radio");
  assert.ok(radios.every((r) => r.disabled === false), "启用时三档可用");
  const cb = collect(root, (el) => el.tagName === "input" && el.type === "checkbox")[0]!;
  cb.checked = false;
  cb.onchange?.();
  assert.ok(radios.every((r) => r.disabled === true), "停用时三档禁用");
  cb.checked = true;
  cb.onchange?.();
  assert.ok(radios.every((r) => r.disabled === false), "重新启用后三档恢复");
});

// ---- ask 档提交：无 confirm，不带 confirmYolo ----
test("提交：启用+ask 直接保存，不弹 confirm、不带 confirmYolo", async () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  const inputs: unknown[] = [];
  showPolicy(root, okData, (input: unknown) => {
    inputs.push(input);
    return Promise.resolve();
  });
  buttonOf(root).onclick?.();
  await flush();
  assert.equal(confirmMsgs.length, 0);
  // vm 跨 realm 对象原型不同，展开成宿主对象再比。
  assert.deepEqual(inputs.map((i) => ({ ...(i as object) })), [{ enabled: true, mode: "ask", version: 3 }]);
});

// ---- YOLO 档：confirm 通过才提交且带 confirmYolo:true；拒绝则不提交 ----
test("提交：选 YOLO 需 confirm，通过后带 confirmYolo:true", async () => {
  for (const answer of [true, false]) {
    const { showPolicy } = makeSandbox(answer);
    const root = new El("div");
    const inputs: Array<Record<string, unknown>> = [];
    showPolicy(root, okData, (input: Record<string, unknown>) => {
      inputs.push(input);
      return Promise.resolve();
    });
    const radios = collect(root, (el) => el.tagName === "input" && el.type === "radio");
    radios.find((r) => r.value === "yolo")!.checked = true;
    buttonOf(root).onclick?.();
    await flush();
    assert.equal(confirmMsgs.length, 1);
    assert.match(confirmMsgs[0]!, /写文件和执行命令将不再询问/);
    if (answer) {
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0]!.confirmYolo, true);
      assert.equal(inputs[0]!.mode, "yolo");
    } else {
      assert.equal(inputs.length, 0);
    }
  }
});

// ---- 停用：confirm 说明后提交 enabled:false + confirmYolo:true ----
test("提交：停用需 confirm，说明写文件与执行命令不再询问", async () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  const inputs: Array<Record<string, unknown>> = [];
  showPolicy(root, okData, (input: Record<string, unknown>) => {
    inputs.push(input);
    return Promise.resolve();
  });
  const cb = collect(root, (el) => el.tagName === "input" && el.type === "checkbox")[0]!;
  cb.checked = false;
  buttonOf(root).onclick?.();
  await flush();
  assert.equal(confirmMsgs.length, 1);
  assert.match(confirmMsgs[0]!, /停用策略插件/);
  assert.match(confirmMsgs[0]!, /写文件和执行命令将不再询问/);
  assert.equal(inputs.length, 1);
  assert.deepEqual({ ...inputs[0]! }, { enabled: false, mode: "ask", version: 3, confirmYolo: true });
});

// ---- 防连点 ----
test("防连点：保存进行中按钮禁用、重复点击只提交一次", async () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  showPolicy(root, okData, () => {
    calls++;
    return gate;
  });
  const btn = buttonOf(root);
  btn.onclick?.();
  btn.onclick?.();
  btn.onclick?.();
  await flush();
  assert.equal(calls, 1);
  assert.equal(btn.disabled, true);
  release();
  await flush();
  assert.equal(btn.disabled, false);
});

// ---- 报错：显示原因、不显示新状态、按钮恢复 ----
test("报错：显示保存失败原因，不重绘新状态，按钮恢复可用", async () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.reject(new Error("磁盘只读")));
  const btn = buttonOf(root);
  btn.onclick?.();
  await flush();
  assert.match(byClass(root, "line err")[0]!.textContent, /保存失败：磁盘只读/);
  // 旧状态仍在：生效行未被新值覆盖，也没有出现“已保存”类成功文案。
  assert.match(byClass(root, "policy-effective")[0]!.textContent, /只读/);
  assert.doesNotMatch(root.children.map((c) => c.textContent).join("\n"), /已保存/);
  assert.equal(btn.disabled, false);
});

// ---- 全量重绘 ----
test("重绘：再次调用 replaceChildren 清空，不累积旧节点", () => {
  const { showPolicy } = makeSandbox(true);
  const root = new El("div");
  showPolicy(root, okData, () => Promise.resolve());
  const firstCount = collect(root, () => true).length;
  showPolicy(root, { ...okData, mode: "yolo" }, () => Promise.resolve());
  const radios = collect(root, (el) => el.tagName === "input" && el.type === "radio");
  assert.equal(radios.filter((r) => r.checked).length, 1);
  assert.equal(radios.find((r) => r.value === "yolo")!.checked, true);
  assert.ok(collect(root, () => true).length >= firstCount);
  assert.equal(byClass(root, "policy-panel").length, 1);
});