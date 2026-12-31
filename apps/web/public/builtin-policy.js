// 随产品装配的审批面板。页面只传递视图端口，不暴露运行令牌。
function createPolicyPanel({ blocks, statusLine, rightPanelEl, el, api, describeError, setRightPanel, pendingChanged }) {
const decisions = new Map();
let mounted = false;
function bindButtons(active) {
  for (const { handlers } of decisions.values()) {
    for (const { button, decide } of handlers.values()) {
      if (active) button.addEventListener('click', decide);
      else button.removeEventListener('click', decide);
    }
  }
}
const authBox = document.getElementById("authorizations");
const authList = document.getElementById("authList");
const pendingBadgeEl = document.getElementById("pendingBadge");
/** requestId→callId：只从实际收到的 authorization_required 登记，决定事件据此找回工具块。 */
const callIdByRequest = new Map();
// 待审必须可见：有新待授权就展开右面板，并在右面板开关上挂计数角标。
function updatePendingBadge() {
  if (!pendingBadgeEl) return;
  // querySelectorAll 返回 NodeList（测试桩返回数组），真实 DOM 上没有 .filter，先 Array.from。
  const cards = Array.from(authList ? authList.querySelectorAll(".auth") : []);
  const pending = cards.filter((card) => !card.classList.contains("settled")).length;
  pendingBadgeEl.textContent = pending > 0 ? String(pending) : "";
  pendingBadgeEl.hidden = pending === 0;
  pendingChanged(pending);
  const heading = document.getElementById("authHeading");
  if (heading) heading.textContent = pending ? `待授权 · ${pending}` : "审批记录";
}
function resetSessionPanels() {
  if (mounted) bindButtons(false);
  decisions.clear();
  authList.replaceChildren();
  authBox.hidden = true;
  updatePendingBadge();
 }
function revealAuthorizations() {
  setRightPanel(true);
  updatePendingBadge();
}
function setStatusForRequest(requestId, decision) {
  const card = authList.querySelector(`[data-request="${requestId}"]`);
  if (!card) return;
  card.classList.add("settled");
  card.querySelector(".verdict").textContent = decision === "approved" ? "已批准" : decision === "denied" ? "已拒绝" : decision === "expired" ? "已过期" : "参数已变化";
  card.querySelectorAll("button").forEach((button) => (button.disabled = true));
  updatePendingBadge();
}

function renderAuthorization(request, previewText) {
  // previewText：会话快照的 previews[request.id] 已随快照送达（string|null）。
  // 给了（哪怕 null）就直接展示，不再额外 GET preview；undefined 才走原异步拉取。
  // 快照的 pending 与事件流的 authorization_required 是同一件事的两种投递，
  // 卡片按 requestId 归一：已存在就只复用，不再新建第二张。
  const already = authList.querySelector(`[data-request="${request.id}"]`);
  if (already) return already;
  callIdByRequest.set(request.id, request.callId);
  statusLine.textContent = "等待授权";
  authBox.hidden = false;
  const card = el("div", "auth");
  card.dataset.request = request.id;
  card.append(el("div", "verdict", "等待你的决定"));
  card.append(el("div", "row", `能力：${request.capability}`));
  card.append(el("div", "row", `操作：${request.operation}`));
  card.append(el("div", "row", `目标：${request.normalizedTarget}`));
  card.append(el("div", "row", `参数摘要：${request.argsDigest}`));
  card.append(el("div", "row", `有效期至：${new Date(request.expiresAt).toLocaleTimeString("zh-CN")}`));
  // pre 自带保留换行的 UA 样式，不靠内联 style（测试桩的节点没有 style 属性）。
  const previewBox = el("pre", "row preview", "内容预览：加载中…");
  card.append(previewBox);
  const handlers = new Map();
  decisions.set(request.id, { request, card, handlers, previewBox });
  const actions = el("div", "actions");
  for (const [label, decision, kind] of [["批准", "approved", "primary"], ["拒绝", "denied", "ghost"]]) {
    const button = el("button", kind, label);
    button.type = "button";
    const decide = async () => {
      if (button.disabled || decisions.get(request.id)?.card !== card || card.classList.contains('settled')) return;
      const buttons = actions.querySelectorAll("button");
      for (const b of buttons) b.disabled = true;
      try {
        const reply = await api(`/api/authorizations/${encodeURIComponent(request.id)}`, { method: "POST", body: JSON.stringify({ decision }) });
        // 宿主的决定接口恒 200，受理与否在应答体里（apps/host/src/http.ts：{decided}）。
        // decided:false 表示这条决定没被受理（请求不存在、已被决定或已过期），
        // 绝不能就地显示成已批准；最终结果以宿主推来的 authorization_decided 为准。
        if (decisions.get(request.id)?.card !== card) return;
        if (reply?.decided !== true) {
          if (!card.classList.contains("settled")) {
            statusLine.textContent = "决定未受理：请求可能已被决定或已过期，以事件流为准（可重试）";
            for (const b of buttons) b.disabled = false;
          }
          return;
        }
        // decided:true 只说明宿主受理了这次决定，最终结果以宿主推来的 authorization_decided 为准。
        // 事件未到时卡片保持等待确认：不就地定案，按钮保持禁用防重复提交。
        // 宿主事件先定案时，迟到的成功应答也不得改写卡片。
        if (decisions.get(request.id)?.card !== card || card.classList.contains("settled")) return;
        statusLine.textContent = "决定已提交，等待宿主确认";
      } catch (error) {
        // 迟到的失败同样不得改写已定案的卡片，也不得把按钮重新启用。
        if (decisions.get(request.id)?.card !== card || card.classList.contains("settled")) return;
        statusLine.textContent = `决定提交失败：${describeError(error)}（可重试）`;
        for (const b of buttons) b.disabled = false;
      }
    };
    handlers.set(decision, { button, decide });
    if (mounted) button.addEventListener('click', decide);
    actions.append(button);
  }
  card.append(actions);
  if (authList.prepend) authList.prepend(card);
  else authList.append(card);
  revealAuthorizations();
  if (rightPanelEl) rightPanelEl.scrollTop = 0;
  // 预览只在请求 pending 期间可取；决定/过期后宿主返回 null。只用 textContent 展示，绝不注入 HTML。
  // 迟到应答先复查：卡片已被同 id 新卡替换或已定案（settled）就直接丢弃，不让预览复活一张已决定的卡。
  const isCurrent = () => authList.querySelector(`[data-request="${request.id}"]`) === card && !card.classList.contains("settled");
  if (previewText !== undefined) {
    previewBox.textContent = typeof previewText === "string" && previewText !== ""
      ? `内容预览：\n${previewText}`
      : "内容预览：不可用（已决定或已过期）";
    return;
  }
  api(`/api/authorizations/${encodeURIComponent(request.id)}/preview`)
    .then((reply) => {
      if (!isCurrent()) return;
      const text = reply?.preview;
      previewBox.textContent = typeof text === "string" && text !== ""
        ? `内容预览：\n${text}`
        : "内容预览：不可用（已决定或已过期）";
    })
    .catch(() => {
      if (!isCurrent()) return;
      previewBox.textContent = "内容预览：不可用（获取失败）";
    });
}
function render(e) {
  switch (e.type) {
    case "authorization_required": {
      const waitingNode = blocks.get(`c:${e.request.callId}`);
      if (waitingNode) waitingNode.querySelector(".result").textContent = "等待授权…";
      renderAuthorization(e.request);
      break;
    }
    case "authorization_decided": {
      setStatusForRequest(e.requestId, e.decision);
      // 决定落定后同步工具块状态：被拒/过期的调用不会再有 tool_finished（宿主按阻塞处理），
      // 不补这一步工具块会永远停在「等待授权…」。
      const callId = callIdByRequest.get(e.requestId);
      const node = callId ? blocks.get(`c:${callId}`) : undefined;
      if (node) {
        node.querySelector(".result").textContent =
          e.decision === "approved" ? "执行中…"
            : e.decision === "denied" ? "已拒绝，未执行"
              : e.decision === "expired" ? "授权已过期，未执行"
                : "参数已变化，未执行";
      }
      break;
    }
    default: return false;
  }
  return true;
}
const plugin = {
  mount() {
    mounted = true; bindButtons(true);
    return () => { mounted = false; bindButtons(false); };
  },
  port: {
    read: () => Array.from(decisions.values(), ({ request, card, previewBox }) => ({
      ...request, preview: previewBox.textContent, verdict: card.querySelector('.verdict').textContent,
      disabled: card.querySelector('button').disabled,
    })),
    actions: { decide: (id, decision) => decisions.get(id)?.handlers.get(decision)?.decide() },
  },
};
return { plugin, render, renderAuthorization, resetSessionPanels, clear: () => callIdByRequest.clear() };
}
