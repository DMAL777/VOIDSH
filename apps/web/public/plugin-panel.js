// 插件管理面板（普通浏览器脚本，全局函数，只依赖 document）。
// 契约：showPlugins(root, data, save) → void
// data: {version:number, items:[{id:string, enabled:boolean, error:boolean, tools:string[], config:Record<string,boolean|number>}], otherTools:string[]}
// save: (input:{id,enabled,version,config}) => Promise<void>（GET/POST /api/plugins 接线由外部负责，这里只调用）。
// 每次调用 root.replaceChildren 全量重绘（不累积、防重复挂载）；
// 所有文本走 textContent（安全 DOM，不拼 HTML）；
// 保存进行中禁用按钮并拦截重复点击（防双击），失败提示原因并把未保存输入还原为已保存值；
// 空目录只提示「暂无可管理插件」，不假造插件行。
function showPlugins(root, data, save) {
  const d = data && typeof data === "object" ? data : {};
  const version = Number.isFinite(d.version) ? d.version : 0;
  const items = Array.isArray(d.items) ? d.items : [];
  const otherTools = Array.isArray(d.otherTools) ? d.otherTools.filter((t) => typeof t === "string") : [];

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

  root.replaceChildren();
  const wrap = el("div", "plugin-panel");
  root.appendChild(wrap);

  // 已保存值（快照）：草稿直接读控件，保存失败按快照还原。
  const saved = [];
  for (const item of items) {
    const id = item && typeof item.id === "string" && item.id.length > 0 ? item.id : "";
    if (!id) continue; // 无 id 的畸形条目跳过，不假造成一行。
    const tools = item && Array.isArray(item.tools) ? item.tools.filter((t) => typeof t === "string") : [];
    const config = {};
    const src = item && item.config && typeof item.config === "object" ? item.config : {};
    for (const key of Object.keys(src)) {
      const v = src[key];
      if (typeof v === "boolean") config[key] = v;
      else if (typeof v === "number" && Number.isFinite(v)) config[key] = v;
    }
    saved.push({ id, enabled: item.enabled === true, error: item && item.error === true, tools, config });
  }

  if (saved.length === 0) {
    line(wrap, "暂无可管理插件", "plugin-empty");
  }

  for (const entry of saved) {
    const box = el("div", "plugin-item");
    line(box, `${entry.id} · ${entry.enabled ? "已启用" : "已停用"}${entry.error ? " · 加载出错" : ""}`, "plugin-item-head");
    line(box, entry.tools.length > 0 ? `工具：${entry.tools.join("、")}` : "工具：无", "plugin-tools");

    const enableRow = el("div", "plugin-enable");
    const enableCb = el("input");
    enableCb.type = "checkbox";
    enableCb.checked = entry.enabled;
    enableRow.appendChild(enableCb);
    line(enableRow, "启用");
    box.appendChild(enableRow);

    const flags = {};
    const numbers = {};
    for (const key of Object.keys(entry.config).sort()) {
      const v = entry.config[key];
      const row = el("div", "plugin-config");
      if (typeof v === "boolean") {
        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = v;
        row.appendChild(cb);
        line(row, key);
        flags[key] = cb;
      } else {
        line(row, key);
        const input = el("input");
        input.type = "number";
        input.value = String(v);
        row.appendChild(input);
        numbers[key] = input;
      }
      box.appendChild(row);
    }

    const status = line(box, "", "line err");
    const saveBtn = el("button", "plugin-save");
    saveBtn.textContent = "保存修改";
    box.appendChild(saveBtn);

    function restore() {
      enableCb.checked = entry.enabled;
      for (const key of Object.keys(flags)) flags[key].checked = entry.config[key];
      for (const key of Object.keys(numbers)) numbers[key].value = String(entry.config[key]);
    }

    let busy = false;
    saveBtn.onclick = () => {
      if (busy) return;
      status.textContent = "";
      const config = {};
      for (const key of Object.keys(flags)) config[key] = flags[key].checked === true;
      for (const key of Object.keys(numbers)) {
        const raw = numbers[key].value;
        const num = typeof raw === "string" && raw.trim().length > 0 ? Number(raw) : Number.NaN;
        if (!Number.isFinite(num)) {
          status.textContent = "保存失败：数字配置必须是有限数值，已还原未保存输入";
          restore();
          return;
        }
        config[key] = num;
      }
      busy = true;
      saveBtn.disabled = true;
      const input = { id: entry.id, enabled: enableCb.checked === true, version, config };
      Promise.resolve(save(input))
        .then(() => {
          entry.enabled = input.enabled;
          entry.config = config;
          status.textContent = "已保存；改动仅对当前配置下的新任务生效";
        })
        .catch((err) => {
          const msg = err && typeof err.message === "string" && err.message.length > 0 ? err.message : String(err);
          status.textContent = `保存失败：${msg}，已还原未保存输入`;
          restore();
        })
        .finally(() => {
          busy = false;
          saveBtn.disabled = false;
        });
    };
    wrap.appendChild(box);
  }

  const otherBox = el("div", "plugin-other");
  line(otherBox, otherTools.length > 0 ? `未归类工具：${otherTools.join("、")}` : "未归类工具：无", "plugin-other-head");
  wrap.appendChild(otherBox);

  line(wrap, "提示：已保存的改动仅对当前配置下的新任务生效；未保存的改动重启后失效。已保存设置也仅保留到宿主重启。", "plugin-hint");
}