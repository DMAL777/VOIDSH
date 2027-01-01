// 历史操作面板（普通浏览器脚本，全局函数，只依赖 document）。
// 契约：showHistoryActions(root, data, act) → void
// data: {
//   branches: {id:string,parent:string|null}[],
//   choices: {messageId:string,preview:string}[],
//   retry: null | {runId:string,tools:number,changes:number,preview:string}
// }
// act: (request) => Promise<void>，request 为
//   {action:'open',id:string} | {action:'branch',messageId:string} | {action:'retry',runId:string,confirmed:true}
// GET/POST /api/sessions/:id/actions 的网络接线由外部负责，这里只调用 act。
// 每次调用 root.replaceChildren 全量重绘（不累积、防重复挂载）；
// 所有文本走 textContent（安全 DOM，不拼 HTML）；
// act 进行中禁用全部按钮（防双击），失败在错误行提示并恢复；
// 失败重试需显式二次确认：先点「重试该步骤」进入确认态，再点「确认重试」才提交。
function showHistoryActions(root, data, act) {
  const d = data && typeof data === "object" ? data : {};
  const branches = Array.isArray(d.branches) ? d.branches : [];
  const choices = Array.isArray(d.choices) ? d.choices : [];
  const retry = d.retry && typeof d.retry === "object" ? d.retry : null;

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
  const wrap = el("div", "history-actions");
  root.appendChild(wrap);
  const status = line(wrap, "", "line hist-err");

  const buttons = [];
  let busy = false;
  function track(button) {
    buttons.push(button);
    return button;
  }
  function setBusy(on) {
    busy = on;
    for (const b of buttons) b.disabled = on;
  }
  function run(request) {
    if (busy) return;
    setBusy(true);
    status.textContent = "";
    Promise.resolve(act(request))
      .catch((err) => {
        const msg = err && typeof err.message === "string" && err.message.length > 0 ? err.message : String(err);
        status.textContent = `操作失败：${msg}`;
      })
      .finally(() => setBusy(false));
  }

  // ── 分支导航（树状）──────────────────────────────
  line(wrap, "分支导航", "hist-title");
  const nodes = new Map();
  for (const b of branches) {
    if (!b || typeof b.id !== "string" || b.id.length === 0) continue;
    if (!nodes.has(b.id)) {
      nodes.set(b.id, { id: b.id, parent: typeof b.parent === "string" ? b.parent : null, children: [] });
    }
  }
  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.parent !== null ? nodes.get(node.parent) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  // 全部成环（无根）时兜底平铺，避免整节空白。
  if (roots.length === 0 && nodes.size > 0) roots.push(...nodes.values());

  const seen = new Set();
  function renderBranch(container, node, depth) {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    const row = el("button", `hist-branch depth-${depth}`);
    row.textContent = `分支 ${node.id}`;
    row.onclick = () => run({ action: "open", id: node.id });
    track(row);
    container.appendChild(row);
    if (node.children.length > 0) {
      const kids = el("div", "hist-branch-children");
      for (const child of node.children) renderBranch(kids, child, depth + 1);
      container.appendChild(kids);
    }
  }

  if (nodes.size === 0) {
    line(wrap, "暂无分支");
  } else {
    for (const node of roots) renderBranch(wrap, node, 0);
  }

  // ── 从历史提问分叉 ──────────────────────────────
  line(wrap, "从历史提问分叉", "hist-title");
  line(wrap, "分叉仅复制此前已完成的文字，原问题会放入草稿。", "hist-hint");
  let choiceCount = 0;
  for (const c of choices) {
    if (!c || typeof c.messageId !== "string" || c.messageId.length === 0) continue;
    choiceCount += 1;
    const row = el("div", "hist-choice");
    line(row, typeof c.preview === "string" ? c.preview : "", "hist-choice-preview");
    const btn = el("button", "hist-btn");
    btn.textContent = "在此分叉";
    btn.onclick = () => run({ action: "branch", messageId: c.messageId });
    track(btn);
    row.appendChild(btn);
    wrap.appendChild(row);
  }
  if (choiceCount === 0) line(wrap, "没有可分叉的提问");

  // ── 失败重试（显式二次确认）──────────────────────
  if (retry) {
    line(wrap, "失败重试", "hist-title");
    if (typeof retry.preview === "string" && retry.preview.length > 0) {
      line(wrap, retry.preview, "hist-choice-preview");
    }
    const tools = Number.isFinite(retry.tools) ? retry.tools : null;
    const changes = Number.isFinite(retry.changes) ? retry.changes : null;
    line(wrap, `工具数：${tools === null ? "未知" : tools}；改动数：${changes === null ? "未知" : changes}`);
    line(wrap, "重试会重新执行该步骤。即使工具数与改动数为 0，也可能有副作用（例如再次写入或再次发送），请谨慎确认。", "hist-warn");
    const confirmLine = line(wrap, "", "hist-warn");
    let armed = false;
    const retryBtn = el("button", "hist-btn");
    retryBtn.textContent = "重试该步骤";
    retryBtn.onclick = () => {
      if (busy) return;
      if (!armed) {
        armed = true;
        retryBtn.textContent = "确认重试";
        confirmLine.textContent = "确定要重新执行吗？再次点击「确认重试」才会提交。";
        return;
      }
      armed = false;
      retryBtn.textContent = "重试该步骤";
      confirmLine.textContent = "";
      run({ action: "retry", runId: retry.runId, confirmed: true });
    };
    track(retryBtn);
    wrap.appendChild(retryBtn);
  }
}