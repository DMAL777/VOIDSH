// 策略插件面板（普通浏览器脚本，全局函数，只依赖 document 与 window.confirm）。
// 契约：showPolicy(root, data, save) → void；policyLabel(data) → string（短顶栏中文）。
// data: {enabled:boolean, mode:'ask'|'read-only'|'yolo', effective:'ask'|'read-only'|'yolo'|'deny', fault?:'load'|'reload'|'evaluate'|'storage'|'unloaded', version:number} | null
// save: (input:{enabled,mode,version,confirmYolo?}) => Promise<void>（GET/POST /api/plugins/policy 接线由外部负责，成功后由外部重绘）。
// 每次调用 root.replaceChildren 全量重绘（不累积）；所有文本走 textContent（安全 DOM，不拼 HTML）。
// data 为 null（状态未知）或带 fault 时：只提示原因并禁用提交（拒绝）。
// 停用或选 YOLO：提交前必须 window.confirm 说明「写文件和执行命令不再询问」，通过才传 confirmYolo:true。
// 保存进行中禁用按钮防连点；失败只提示原因、按钮恢复，不显示新状态（新状态一律由外部重绘给出）。
const POLICY_MODES = ["ask", "read-only", "yolo"];
const POLICY_FAULT_TEXT = { load: "加载失败", reload: "重载失败", evaluate: "评估失败", storage: "存储失败", unloaded: "未加载" };
const POLICY_EFFECTIVE_TEXT = { ask: "询问", "read-only": "只读", yolo: "YOLO", deny: "禁止" };
const POLICY_MODE_TEXT = { ask: "询问", "read-only": "只读", yolo: "YOLO" };

function policyLabel(data) {
  if (!data || typeof data !== "object") return "策略未知";
  if (data.fault) return '策略故障 · 已拒绝';
  if (data.enabled === false && data.effective==='yolo') return '无策略插件 / YOLO';
  if (data.effective === "yolo") return "YOLO";
  const t = POLICY_EFFECTIVE_TEXT[data.effective];
  return t ? `策略：${t}` : "策略未知";
}

function showPolicy(root, data, save) {
  const known = !!data && typeof data === "object"
    && typeof data.enabled === "boolean"
    && POLICY_MODES.indexOf(data.mode) >= 0
    && Number.isSafeInteger(data.version) && Object.hasOwn(POLICY_EFFECTIVE_TEXT,data.effective);

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function line(parent, text, className) {
    const node = el("div", className);
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  // 拒绝态共用：只说明原因 + 禁用提交按钮。
  function refuse(wrap, text) {
    line(wrap, text, "policy-refuse");
    const btn = el("button", "policy-save");
    btn.textContent = "保存策略";
    btn.disabled = true;
    wrap.appendChild(btn);
  }

  root.replaceChildren();
  const wrap = el("div", "policy-panel");
  root.appendChild(wrap);
  const status = line(wrap, "", "line err");

  if (!known) {
    refuse(wrap, "策略状态未知：未能读取到有效策略配置，禁止提交。");
    return;
  }

  const version = data.version;
  if (typeof data.fault === "string" && data.fault.length > 0) {
    const reason = POLICY_FAULT_TEXT[data.fault] || "未知故障";
    refuse(wrap, `策略插件故障：${reason}，已拒绝提交，请修复后重试。`);
    if(data.fault!=='storage'){
      const retry=el('button','policy-recover');
      retry.textContent='重新加载询问策略';
      retry.onclick=async()=>{if(retry.disabled)return;retry.disabled=true;
        try{await save({enabled:true,mode:'ask',version});}catch{status.textContent='恢复失败，仍拒绝执行';}finally{retry.disabled=false;}};
      wrap.appendChild(retry);
    }
    return;
  }

  const enableRow = el("label", "policy-enable");
  const enableCb = el("input");
  enableCb.type = "checkbox";
  enableCb.checked = data.enabled === true;
  enableRow.appendChild(enableCb);
  line(enableRow, "启用策略插件");
  wrap.appendChild(enableRow);

  const radios = [];
  const modeBox = el("div", "policy-modes");
  for (const m of POLICY_MODES) {
    const row = el("label", "policy-mode");
    const r = el("input");
    r.type = "radio";
    r.name = "policy-mode";
    r.value = m;
    r.checked = m === data.mode;
    row.appendChild(r);
    line(row, POLICY_MODE_TEXT[m]);
    modeBox.appendChild(row);
    radios.push({ mode: m, input: r });
  }
  wrap.appendChild(modeBox);

  // 动态提示：随当前草稿（启用开关 + 所选档位）更新，停用或 YOLO 时说明将直接执行。
  const note = line(wrap, "", "policy-note");
  function refresh() {
    const enabled = enableCb.checked === true;
    let picked = null;
    for (const r of radios) if (r.input.checked === true) picked = r;
    const mode = picked ? picked.mode : data.mode;
    for (const r of radios) r.input.disabled = !enabled;
    if (!enabled) {
      note.textContent = "停用后写文件与执行命令不再询问，将直接执行。";
    } else if (mode === "yolo") {
      note.textContent = "YOLO 模式下写文件与执行命令不再询问，将直接执行。";
    } else if (mode === "read-only") {
      note.textContent = "只读模式：禁止写文件与执行命令。";
    } else {
      note.textContent = "询问模式：敏感操作前会先确认。";
    }
  }
  enableCb.onchange = refresh;
  for (const r of radios) r.input.onchange = refresh;
  refresh();

  const eff = POLICY_EFFECTIVE_TEXT[data.effective] || "未知";
  line(wrap, `当前实际生效：${eff}（全局，重启后仍然生效）`, "policy-effective");

  const btn = el("button", "policy-save");
  btn.textContent = "保存策略";
  wrap.appendChild(btn);

  let busy = false;
  btn.onclick = () => {
    if (busy) return;
    status.textContent = "";
    const nextEnabled = enableCb.checked === true;
    let picked = null;
    for (const r of radios) if (r.input.checked === true) picked = r;
    const nextMode = picked ? picked.mode : data.mode;
    const needsConfirm = !nextEnabled || nextMode === "yolo";
    if (needsConfirm) {
      const parts = [];
      if (!nextEnabled) parts.push("停用策略插件");
      if (nextMode === "yolo") parts.push("选择 YOLO 模式");
      const ok = window.confirm(`确定${parts.join("并")}？此后写文件和执行命令将不再询问，直接执行。`);
      if (!ok) return;
    }
    busy = true;
    btn.disabled = true;
    const input = { enabled: nextEnabled, mode: nextMode, version };
    if (needsConfirm) input.confirmYolo = true;
    Promise.resolve(save(input))
      .then(() => {
        // 成功后不自行渲染新状态：由外部拿到结果后重绘。
      })
      .catch((err) => {
        const msg = err && typeof err.message === "string" && err.message.length > 0 ? err.message : String(err);
        status.textContent = `保存失败：${msg}`;
      })
      .finally(() => {
        busy = false;
        btn.disabled = false;
      });
  };
}
