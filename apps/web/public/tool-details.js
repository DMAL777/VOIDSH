// 工具调用明细卡（普通浏览器脚本，全局函数，只依赖 document）。
// 契约：createToolDetails(root) → { accept(event), reset() }
// accept 接收单条 VshEvent：tool_requested / tool_finished / file_change / run_finished。
// 按 runId+callId 去重；所有文本走 textContent（安全 DOM，不拼 HTML）；
// 缺失的历史摘要、中止状态一律显式占位，不编造内容。
function createToolDetails(root) {
  const SEP = "\u0000";
  const cards = new Map(); // runId + SEP + callId → 卡片状态
  const runStatus = new Map(); // runId → 终态 status

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function line(parent, text, className) {
    const node = el("div", className);
    node.textContent = text;
    parent.appendChild(node);
  }

  function stateOf(card) {
    if (card.finished) return card.ok ? "成功" : "失败";
    if (card.aborted) return card.abortNote;
    return "进行中";
  }

  function render(card) {
    card.summary.textContent = `${card.tool ?? "工具调用"} · ${stateOf(card)}`;
    card.body.replaceChildren();
    if (!card.requested) line(card.body, "缺少对应的请求事件", "line warn");
    if (card.requested) {
      line(card.body, card.argsSummary.length > 0 ? card.argsSummary : "未提供参数摘要");
    }
    if (card.finished) {
      const label = card.ok ? "结果" : "错误";
      const text = card.result.length > 0 ? card.result : "缺失历史摘要";
      line(card.body, `${label}：${text}`, card.ok ? "line ok" : "line err");
    }
    if (card.aborted) line(card.body, card.abortText, "line warn");
    for (const change of card.changes) line(card.body, change.text, "line change");
  }

  function cardFor(runId, callId) {
    const key = `${String(runId)}${SEP}${String(callId)}`;
    const existing = cards.get(key);
    if (existing) return existing;
    const details = el("details", "tool-card");
    const summary = el("summary");
    const body = el("div", "tool-card-body");
    details.appendChild(summary);
    details.appendChild(body);
    root.appendChild(details);
    const card = {
      key,
      runId: String(runId),
      callId: String(callId),
      details, summary, body,
      tool: null,
      argsSummary: "",
      requested: false,
      finished: false,
      ok: false,
      result: "",
      aborted: false,
      abortNote: "",
      abortText: "",
      changeKeys: new Set(),
      changes: [],
    };
    cards.set(key, card);
    return card;
  }

  function changeText(change) {
    const kinds = { created: "新建", replaced: "替换" };
    const kind = Object.prototype.hasOwnProperty.call(kinds, change.kind) ? kinds[change.kind] : `未知类型 ${String(change.kind)}`;
    const size = Number.isFinite(change.bytes) ? `${change.bytes} 字节` : "字节数未知";
    const recover = change.recoverable === true ? "可恢复" : change.recoverable === false ? "不可恢复" : "可恢复性未知";
    const target = typeof change.target === "string" && change.target.length > 0 ? change.target : "未知目标";
    return `${kind} ${target}（${size}，${recover}）`;
  }

  function finishRun(runId, status) {
    const labels = {
      cancelled: ["中止：任务被取消", "任务被取消，此调用未收到结束事件"],
      failed: ["中止：任务失败", "任务失败，此调用未收到结束事件"],
      succeeded: ["已结束", "任务已正常结束，但此调用没有结束事件"],
    };
    runStatus.set(String(runId), String(status));
    const entry = Object.prototype.hasOwnProperty.call(labels, status) ? labels[status] : null;
    for (const card of cards.values()) {
      if (card.runId !== String(runId)) continue;
      if (card.finished || card.aborted) continue;
      card.aborted = true;
      card.abortNote = entry ? entry[0] : `已结束：任务状态 ${String(status)}`;
      card.abortText = entry ? entry[1] : `任务状态 ${String(status)}`;
      render(card);
    }
  }

  return {
    accept(event) {
      if (!event || typeof event !== "object" || typeof event.type !== "string") return;
      if (event.type === "run_finished") {
        if (event.runId === undefined) return;
        finishRun(event.runId, event.status);
        return;
      }
      if (event.runId === undefined || event.callId === undefined) return;
      if (event.type !== "tool_requested" && event.type !== "tool_finished" && event.type !== "file_change") return;
      const card = cardFor(event.runId, event.callId);
      if (event.type === "tool_requested") {
        if (card.requested) return; // 去重：同一 runId+callId 只认第一条请求事件
        card.requested = true;
        card.tool = typeof event.tool === "string" && event.tool.length > 0 ? event.tool : "工具调用";
        card.argsSummary = typeof event.argsSummary === "string" ? event.argsSummary : "";
        render(card);
      } else if (event.type === "tool_finished") {
        if (card.finished) return; // 幂等：重复的结束事件不改写已展示的终态
        card.finished = true;
        card.ok = event.ok === true;
        card.result = typeof event.summary === "string" ? event.summary : "";
        render(card);
      } else if (event.type === "file_change") {
        const dedupeKey = `${String(event.kind)}|${String(event.target)}|${String(event.bytes)}|${String(event.recoverable)}`;
        if (card.changeKeys.has(dedupeKey)) return; // 同一条改动不重复列
        card.changeKeys.add(dedupeKey);
        card.changes.push({ text: changeText(event) });
        render(card);
      }
    },
    reset() {
      cards.clear();
      runStatus.clear();
      root.replaceChildren();
    },
  };
}