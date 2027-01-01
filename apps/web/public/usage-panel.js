// 用量面板（普通浏览器脚本，全局函数，只依赖 document）。
// 契约：showUsage(root, data, act) → void
// data: {tokens:number, window:number|null, source:'configured'|'unknown', canUndo:boolean}
// act: (action:'compact'|'undo') => Promise<void>（网络接线由外部负责，这里只调用）。
// 每次调用 root.replaceChildren 全量重绘（不累积、防重复挂载）；
// 所有文本走 textContent（安全 DOM，不拼 HTML）；
// act 进行中禁用按钮（防重复触发），失败在错误行提示并恢复按钮。
function showUsage(root, data, act) {
  const d = data && typeof data === "object" ? data : {};
  const tokens = Number.isFinite(d.tokens) ? d.tokens : null;
  const windowSize = Number.isFinite(d.window) ? d.window : null;
  const windowKnown = d.source === "configured" && windowSize !== null;
  const canUndo = d.canUndo === true;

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
  const wrap = el("div", "usage-panel");
  root.appendChild(wrap);

  line(wrap, tokens === null ? "历史文本用量：未知" : `历史文本用量：${tokens} tokens（不含系统与工具开销）`);
  line(wrap, windowKnown ? `上下文窗口：${windowSize} tokens（已配置）` : "上下文窗口：未知（未配置）");
  line(wrap, windowKnown && tokens !== null ? `预计剩余：${Math.max(0, windowSize - tokens)} tokens` : "预计剩余：未知");

  const status = line(wrap, "", "line err");
  const actions = el("div", "usage-actions");
  const compactBtn = el("button", "usage-btn");
  compactBtn.textContent = "立即压缩";
  const undoBtn = el("button", "usage-btn");
  undoBtn.textContent = "撤销上次压缩";
  undoBtn.disabled = !canUndo;
  actions.appendChild(compactBtn);
  actions.appendChild(undoBtn);
  wrap.appendChild(actions);

  let busy = false;
  function run(action) {
    if (busy) return;
    busy = true;
    compactBtn.disabled = true;
    undoBtn.disabled = true;
    status.textContent = "";
    Promise.resolve(act(action))
      .catch((err) => {
        const msg = err && typeof err.message === "string" && err.message.length > 0 ? err.message : String(err);
        status.textContent = `操作失败：${msg}`;
      })
      .finally(() => {
        busy = false;
        compactBtn.disabled = false;
        undoBtn.disabled = !canUndo;
      });
  }
  compactBtn.onclick = () => run("compact");
  undoBtn.onclick = () => run("undo");
}