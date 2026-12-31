/**
 * VoidSH 最薄浏览器界面（M0：输入、流式输出、停止）。
 * 零外部资源：不加载远程脚本、字体、分析（规划 §2 职责表对 apps/web 的硬约束）。
 * 会话令牌来自同源 bootstrap，写请求带 X-VSH-Token 头做双提交校验。
 */
let token = "";

const thread = document.getElementById("thread");
const authBox = document.getElementById("authorizations");
const authList = document.getElementById("authList");
const statusLine = document.getElementById("status");
const input = document.getElementById("input");
const sendBtn = document.getElementById("send");
const stopBtn = document.getElementById("stop");
const connLine = document.getElementById("conn");
const connSelect = document.getElementById("connSelect");
const egressBox = document.getElementById("egress");

// ---- 三栏界面控件（task-3）：全部可选查询——测试桩与旧页面缺这些节点时安全降级 ----
const sidebarEl = document.getElementById("sidebar");
const sidebarToggleBtn = document.getElementById("sidebarToggle");
const rightPanelEl = document.getElementById("rightPanel");
const rightToggleBtn = document.getElementById("rightToggle");
const rightCloseBtn = document.getElementById("rightClose");
const themeToggleBtn = document.getElementById("themeToggle");
const reloadBtn = document.getElementById("reloadResources");
const searchEl = document.getElementById("sessionSearch");
const backdropEl = document.getElementById("backdrop");
const pendingBadgeEl = document.getElementById("pendingBadge");

const isNarrow = () => typeof window !== "undefined" && typeof window.matchMedia === "function"
  ? window.matchMedia("(max-width: 1040px)").matches : false;

// 跨断点收起抽屉，窄屏只允许一侧打开。
let narrow = isNarrow();
function showPanels(left, right) {
  for (const [panel, toggle, open] of [[sidebarEl, sidebarToggleBtn, left], [rightPanelEl, rightToggleBtn, right]]) {
    if (!panel) continue;
    panel.classList.toggle("collapsed", !open);
    panel.inert = !open;
    toggle?.setAttribute?.("aria-expanded", String(open));
  }
  if (backdropEl) backdropEl.hidden = !narrow || !(left || right);
}
const visible = panel => !!panel && !panel.classList.contains("collapsed");
function setRightPanel(open) { showPanels(!narrow && visible(sidebarEl), open); }
function closeDrawers() {
  if (narrow) showPanels(false, false);
  input.focus?.({ preventScroll: true });
}
sidebarToggleBtn?.addEventListener("click", () => showPanels(!visible(sidebarEl), !narrow && visible(rightPanelEl)));
rightToggleBtn?.addEventListener("click", () => setRightPanel(!visible(rightPanelEl)));
rightCloseBtn?.addEventListener("click", () => { setRightPanel(false); input.focus?.(); });
backdropEl?.addEventListener("click", closeDrawers);
window.addEventListener("keydown", e => { if (narrow && e.key === "Escape" && !e.isComposing) closeDrawers(); });
window.addEventListener("resize", () => {
  if (narrow !== isNarrow()) {
    narrow = isNarrow();
    showPanels(!narrow, !narrow);
  }
  fitInput();
});
showPanels(!narrow, !narrow);

// 待审必须可见：有新待授权就展开右面板，并在右面板开关上挂计数角标。
function updatePendingBadge() {
  if (!pendingBadgeEl) return;
  // querySelectorAll 返回 NodeList（测试桩返回数组），真实 DOM 上没有 .filter，先 Array.from。
  const cards = Array.from(authList ? authList.querySelectorAll(".auth") : []);
  const pending = cards.filter((card) => !card.classList.contains("settled")).length;
  pendingBadgeEl.textContent = pending > 0 ? String(pending) : "";
  pendingBadgeEl.hidden = pending === 0;
  if (session && !switching) {
    if (pending) pendingSessions.add(session);
    else pendingSessions.delete(session);
    renderSessionList();
  }
  const heading = document.getElementById("authHeading");
  if (heading) heading.textContent = pending ? `待授权 · ${pending}` : "审批记录";
}
function resetSessionPanels() {
  authList.replaceChildren();
  authBox.hidden = true;
  updatePendingBadge();
  closeDrawers();
}
function revealAuthorizations() {
  setRightPanel(true);
  updatePendingBadge();
}

// 深浅色：auto（跟随系统）→ light → dark 循环；选择持久化，缺存储时只影响本次会话。
const THEME_KEY = "vsh.theme";
const themeModes = ["auto", "light", "dark"];
let themeMode = "auto";
try { themeMode = themeModes.includes(localStorage.getItem(THEME_KEY)) ? localStorage.getItem(THEME_KEY) : "auto"; } catch { /* 无存储 */ }
function applyTheme() {
  const root = document.documentElement;
  if (!root) return;
  if (themeMode === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", themeMode);
  if (themeToggleBtn) themeToggleBtn.title = `深浅色：${themeMode === "auto" ? "跟随系统" : themeMode === "light" ? "浅色" : "深色"}（点击切换）`;
}
applyTheme();
themeToggleBtn?.addEventListener("click", () => {
  themeMode = themeModes[(themeModes.indexOf(themeMode) + 1) % themeModes.length];
  try { localStorage.setItem(THEME_KEY, themeMode); } catch { /* 无存储 */ }
  applyTheme();
});

// 受控资源重载：右面板一键让宿主重读模型资源，结果如实回报。
reloadBtn?.addEventListener("click", async () => {
  try {
    await api("/api/resources/reload", { method: "POST", body: "{}" });
    statusLine.textContent = "模型资源已重载";
  } catch (error) {
    statusLine.textContent = `资源重载失败：${describeError(error)}`;
  }
});

// S04（task-31）：只读演示模式——中文入口提示读取文件；模拟故障连接已由宿主侧排除。
function showReadOnlyDemo() {
  const inputEl = document.getElementById("input");
  if (inputEl) inputEl.placeholder = "读取文件（只读演示）";
  // 只读演示：把写入授权说明替换为只读说明（原模式保留原文案）。
  const hintEl = document.querySelector("p.hint");
  if (hintEl) hintEl.textContent = "只能读取合成目录，不可写入。";
}

let runId = null;
let lastSeq = 0;
let source = null;
// busy：提交在途或任务还在跑；这段时间一律不再发第二份任务。
let busy = false;
// stopIntent：提交还没回来时按下的停止，等 runId 到手只对「这个新任务」兑现一次。
let stopIntent = false;
// canceling：取消请求在途，连按停止不重发。
let canceling = false;
// storeFailure：恢复记录写不进去要在连接行说明，不能静默丢掉。
let storeFailure = false;
// P075：提交失败草稿守护——submitDraft 只保存本次提交的原始未 trim 草稿（仅内存，不落盘）；
// inputEditVersion 由全局一次性 input 监听计数，失败时据此判断用户提交后是否动过输入框。
let submitDraft = null;
let inputEditVersion = 0;
function fitInput() {
  if (!input.style) return;
  input.style.height = "auto";
  if (input.value) input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
}
input.addEventListener("input", () => { inputEditVersion += 1; fitInput(); });
let followTail = true;
thread.addEventListener("scroll", () => {
  followTail = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
});
function scrollToTail() {
  followTail = true;
  thread.scrollTop = thread.scrollHeight;
}
if (typeof MutationObserver !== "undefined") {
  new MutationObserver(() => { if (followTail) scrollToTail(); })
    .observe(thread, { childList: true, subtree: true, characterData: true });
}
// P077：会话视图版本——有效提交开始、新建会话、手动切换成功（即使同 ID）都 +1；
// 启动 restoreConversation 在 await 后写视图前校验版本，旧 GET 迟到即作废，不覆盖新视图。
let conversationVersion = 0;
// terminalSeen：任务终态已经入账，取消接口的迟到答复不许再改写状态行。
let terminalSeen = false;

// 会话身份：随机唯一（新会话不串话）；只存会话 ID（禁存原文），页面刷新恢复身份，
// 不回退 web 串首会话。Node 页面替身无 localStorage/按钮时安全降级。
const SESSION_KEY = "vsh.session";
let session = "";
const STORE_KEY = "vsh.run";
const EOL = String.fromCharCode(10);

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", "x-vsh-token": token, ...(options.headers ?? {}) },
    credentials: "same-origin",
  });
  // 204 表示「没有内容」（例如事件流游标已读到终态），既不是失败也不是空 JSON。
  if (response.status === 204) return null;
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    // 宿主把失败写成 { error: 错误码, detail?: 说明 }（apps/host/src/http.ts）。
    // 统一在此抛错，调用方必须显式反馈：401/403/404 不得当成成功渲染。
    const error = new Error(body?.detail ?? `HTTP ${response.status}`);
    error.status = response.status;
    error.code = body?.error;
    throw error;
  }
  return body;
}

/** 把宿主错误码翻成中文提示；未知码保留原码，便于用户回报。 */
function describeError(error) {
  const labels = {
    VSH_E_HOST_UNAUTHENTICATED: "本地会话已失效，刷新页面重新取得令牌",
    VSH_E_HOST_ORIGIN_REJECTED: "请求来源被宿主拒绝",
    VSH_E_WORKSPACE_INVALID: "工作区目录无效或不可用，请核对目录并刷新",
    VSH_E_RUN_NOT_FOUND: "这个任务已经不在宿主里了",
  };
  const label = labels[error?.code];
  if (label) return label;
  return error?.code ? `${error.code}：${error.message}` : (error?.message ?? "网络不可用");
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 仅在助手消息结束时排版。只创建固定标签，不解析 HTML、链接或远程图片。
function formatReply(node, text) {
  if (!text || text.length > 100000 || !/```|\*\*|`|\|/.test(text)) return;
  const lines = text.split(/\r?\n/);
  if (lines.length > 1500) return;
  const pieces = [];
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(s => s.trim());
  function inline(parent, line) {
    for (const part of line.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)) {
      if (!part) continue;
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) parent.append(el("strong", "", part.slice(2,-2)));
      else if (part.startsWith("`") && part.endsWith("`") && part.length > 2) parent.append(el("code", "", part.slice(1,-1)));
      else parent.append(el("span", "", part));
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```[^`]*$/.test(line)) {
      let end = i + 1;
      while (end < lines.length && lines[end].trim() !== "```") end++;
      if (end === lines.length) { pieces.push(el("span", "", lines.slice(i).join("\n"))); break; }
      pieces.push(el("pre", "reply-code", lines.slice(i+1,end).join("\n")));
      i = end;
    } else if (line.includes("|") && lines[i+1]?.includes("|") && cells(lines[i+1]).every(s => /^:?-{3,}:?$/.test(s)) && cells(line).length === cells(lines[i+1]).length) {
      const wrap = el("div", "reply-table"), table = el("table");
      const row = (source, tag) => {
        const tr = el("tr");
        for (const value of cells(source)) { const cell = el(tag); inline(cell, value); tr.append(cell); }
        table.append(tr);
      };
      row(line, "th"); i++;
      while (lines[i+1]?.includes("|") && !lines[i+1].startsWith("```")) row(lines[++i], "td");
      wrap.append(table); pieces.push(wrap);
    } else {
      const span = el("span"); inline(span, line + (i+1 < lines.length ? "\n" : "")); pieces.push(span);
    }
  }
  node.replaceChildren(...pieces);
}

function clearHint() {
  thread.querySelector(".hint")?.remove();
}

/** 一条 run 内的块级渲染：messageId 对应助手消息，callId 对应工具调用。 */
const blocks = new Map();
/** requestId→callId：只从实际收到的 authorization_required 登记，决定事件据此找回工具块。 */
const callIdByRequest = new Map();

// blocks 键分命名空间：m:messageId / c:callId。两类 id 值域独立，不加前缀时同值会互相查到
// 结构不同的节点（消息节点没有 .result），查询即崩。
function messageNode(messageId) {
  const key = `m:${messageId}`;
  let node = blocks.get(key);
  if (!node) {
    node = el("div", "msg");
    node.append(el("div", "who", "助手"));
    node.append(el("div", "body", ""));
    blocks.set(key, node);
    thread.append(node);
  }
  return node;
}

function toolNode(callId) {
  const key = `c:${callId}`;
  let node = blocks.get(key);
  if (!node) {
    node = el("div", "tool");
    node.append(el("div", "who", "工具调用"));
    node.append(el("pre", "args", ""));
    node.append(el("div", "result", ""));
    blocks.set(key, node);
    thread.append(node);
  }
  return node;
}

function render(event) {
  const e = event.event;
  // 旧运行（或别的运行）的迟到事件不得改写当前视图：只渲染属于当前 run 的事件。
  if (e?.runId && runId && e.runId !== runId) return;
  clearHint();
  switch (e.type) {
    case "run_started":
      statusLine.textContent = "运行中";
      break;
    case "message_start":
      messageNode(e.messageId);
      break;
    case "text_delta":
      messageNode(e.messageId).querySelector(".body").textContent += e.delta;
      break;
    case "thinking_delta": {
      const node = messageNode(e.messageId);
      let thinking = node.querySelector(".thinking");
      if (!thinking) {
        thinking = el("div", "thinking", "");
        const details = el("details", "reasoning");
        details.append(el("summary", "", "思考过程"), thinking);
        node.append(details);
      }
      thinking.textContent += e.delta;
      break;
    }
    case "message_end": {
      const message = blocks.get(`m:${e.messageId}`);
      const reply = message?.querySelector(".body");
      if (e.stopReason === "toolUse" && reply && !reply.textContent.trim() && !message.querySelector(".thinking")) {
        message.remove();
        blocks.delete(`m:${e.messageId}`);
        break;
      }
      if (reply && !reply.dataset.formatted && e.stopReason !== "aborted") {
        formatReply(reply, reply.textContent);
        reply.dataset.formatted = "1";
      }
      if (e.stopReason === "aborted") statusLine.textContent = "已停止";
      // P093：正常 stop 但正文纯空白只剩空气泡——给已存在的助手节点附独立提示；
      // 不为缺失节点建气泡、不改正文/思考/状态，节点打标记防重复结束重复提示。
      if (e.stopReason === "stop") {
        const node = blocks.get(`m:${e.messageId}`);
        const body = node?.querySelector(".body");
        if (node && body && body.textContent.trim() === "" && !node.dataset.emptyReplyNoted) {
          node.dataset.emptyReplyNoted = "1";
          thread.append(el("div", "notice warn empty-reply", "提示：本轮未收到回复正文，请先核实工具结果，避免重复操作。"));
        }
      }
      break;
    }
    case "tool_requested": {
      const node = toolNode(e.callId);
      node.querySelector(".who").textContent = `工具调用：${e.tool}`;
      node.querySelector(".args").textContent = e.argsSummary || "（无参数）";
      // 此刻还不知道要不要授权（只读工具根本不申请）：先显示准备中，收到 authorization_required 才改「等待授权」。
      node.querySelector(".result").textContent = "准备中…";
      break;
    }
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
    case "tool_finished": {
      const node = toolNode(e.callId);
      node.querySelector(".result").textContent = `${e.ok ? "完成" : "失败"}：${e.summary || ""}`;
      node.classList.toggle("failed", !e.ok);
      break;
    }
    case "file_change": {
      const node = el("div", "change", `${e.kind === "created" ? "新建" : "覆盖"} ${e.target}（${e.bytes} 字节${e.recoverable ? "，已留可恢复副本" : ""}）`);
      thread.append(node);
      break;
    }
    case "notice": {
      const node = el("div", `notice ${e.level}`, `${e.level === "error" ? "错误" : "提示"} ${e.code}${e.detail ? `（${e.detail}）` : ""}`);
      thread.append(node);
      break;
    }
    case "run_finished":
      finishRun(e.status, e.reason);
      break;
  }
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
  const actions = el("div", "actions");
  for (const [label, decision, kind] of [["批准", "approved", "primary"], ["拒绝", "denied", "ghost"]]) {
    const button = el("button", kind, label);
    button.type = "button";
    button.addEventListener("click", async () => {
      const buttons = actions.querySelectorAll("button");
      for (const b of buttons) b.disabled = true;
      try {
        const reply = await api(`/api/authorizations/${encodeURIComponent(request.id)}`, { method: "POST", body: JSON.stringify({ decision }) });
        // 宿主的决定接口恒 200，受理与否在应答体里（apps/host/src/http.ts：{decided}）。
        // decided:false 表示这条决定没被受理（请求不存在、已被决定或已过期），
        // 绝不能就地显示成已批准；最终结果以宿主推来的 authorization_decided 为准。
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
        if (card.classList.contains("settled")) return;
        statusLine.textContent = "决定已提交，等待宿主确认";
      } catch (error) {
        // 迟到的失败同样不得改写已定案的卡片，也不得把按钮重新启用。
        if (card.classList.contains("settled")) return;
        statusLine.textContent = `决定提交失败：${describeError(error)}（可重试）`;
        for (const b of buttons) b.disabled = false;
      }
    });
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

function finishRun(status, reason) {
  terminalSeen = true;
  busy = false;
  canceling = false;
  stopIntent = false;
  // 终态即清掉当前任务编号：此后按停止只会被当作「提交在途」的意图，
  // 不会再拿旧编号去发取消；新任务的编号由下一次提交写入。
  runId = null;
  stopBtn.disabled = true;
  sendBtn.disabled = false;
  const labels = { succeeded: "完成", failed: "失败", cancelled: "已取消" };
  const reasons = {
    VSH_E_ENGINE_CANCELLED: "用户停止",
    VSH_E_GATEWAY_STREAM_INTERRUPTED: "模型流中断",
    VSH_E_GATEWAY_UNAUTHORIZED: "网关未授权",
    VSH_E_GATEWAY_TIMEOUT: "网关超时",
    VSH_E_POLICY_DENIED: "策略拒绝",
    VSH_E_POLICY_EXPIRED: "授权已过期",
    VSH_E_TOOL_FAILED: "工具执行失败",
    VSH_E_ENGINE_UNAVAILABLE: "遗留运行中断（进程重启）",
    VSH_E_ENGINE_OUTPUT_LIMIT: "模型输出达到长度上限，回答被截断；可缩短问题或拆分任务后重试",
    // 存储故障与「进程重启遗留中断」是两回事：不能共用引擎码，UI 得给用户可操作的排查方向。
    VSH_E_STORAGE_WRITE_FAILED: "会话保存失败，请检查磁盘空间与目录权限",
  };
  // 终态原因要留着：刷新恢复后也能看出是停止、失败还是中断。
  statusLine.textContent = `${labels[status] ?? status}${reason ? `（${reasons[reason] ?? reason}）` : ""}`;
  // 终态之前预约过的重连必须撤掉：否则 300ms 到点会重开一条没人要的流，
  // 断流/重连痕迹也会一直挂在连接行上。终态后流按设计关闭，痕迹一并清掉。
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
  streamInterrupted = false;
  streamReconnected = false;
  paintConnection();
  source?.close();
  source = null;
  // 终态刷新会话列表：新会话/续聊的任务结束后列表要跟上（QA 退修）。
  void refreshSessions();
}

let streamInterrupted = false;
let streamReconnected = false;
let streamDead = false;
let streamRetries = 0;
let connectionSummary = "";
let pageClosing = false;
let retryTimer = null;

/** 连续重连失败上限：到限视为永久关闭，停止重连并提示刷新，不无限重开。 */
const MAX_STREAM_RETRIES = 5;

/** 连接行同时给出当前连接与事件流状态：断线痕迹不会被后续事件冲掉。 */
function paintConnection() {
  let suffix = streamDead
    ? " · 事件流已永久关闭（多次重连失败），请刷新页面恢复"
    : streamInterrupted ? " · 事件流中断，正在按已确认位置重连" : streamReconnected ? " · 事件流已重连" : "";
  if (storeFailure) suffix += " · 恢复记录没存下（刷新后不能续传）";
  connLine.textContent = suffix ? suffix.slice(3) : connectionSummary;
}

/** 永久关闭：停掉这条流并释放引用。只置 streamDead 不 close 的话，原生
 * EventSource 在浏览器侧仍可能自动重连，绕开页面上限用旧游标重放。 */
function markStreamDead() {
  streamDead = true;
  streamInterrupted = false;
  paintConnection();
  source?.close();
  source = null;
}

function openStream(id, since) {
  source?.close();
  // 每条流认自己：回调和重连计时器都先核对「这条流还是不是当前流」。
  // 同一 run 的旧流对象可能还活着（浏览器重放、未关干净的旧连接），它捕获的
  // 回调迟到触发时不得改游标、不得写视图、不得触发重连。
  const self = new EventSource(`/api/runs/${encodeURIComponent(id)}/events?since=${since}`);
  source = self;
  self.onmessage = (message) => {
    if (source !== self) return;
    const payload = JSON.parse(message.data);
    // 先过滤旧流与异任务的帧，再更新游标：异任务帧不得推进续传位置，
    // 否则之后正常的低序号事件会被当成重复吞掉。归属看内层事件 runId
    // （SequencedEvent 顶层没有 runId；runId 为 null 的全局帧放行）。
    const owner = payload.event?.runId ?? null;
    if (owner !== null && owner !== runId) return;
    // 连接活着：连续失败计数清零。
    streamRetries = 0;
    // 浏览器 EventSource 重连沿用当初的 URL，宿主会把旧事件重放：
    // 只接受比已确认游标更新的事件，重复序号不回写。
    if (payload.seq <= lastSeq) return;
    lastSeq = payload.seq;
    if (streamInterrupted) {
      streamInterrupted = false;
      streamReconnected = true;
      paintConnection();
    }
    render(payload);
    // 游标按「这条流所属的任务」写存储：终态把活动身份清掉后，
    // 存储仍须指向刚收尾的任务，刷新恢复才找得回终态与原因。
    writeStore(id);
  };
  self.onerror = () => {
    // 旧流的迟到错误：与当前流无关，不得触发重连或改写断流痕迹。
    if (source !== self) return;
    // 不依赖 EventSource 的自动重连（它按旧游标重放）。页面自己按 lastSeq 重开一条流，
    // 期间绝不重新提交任务；页面已关闭则不再重连。
    if (pageClosing) return;
    // 终态已确认：流按设计关闭，迟到的错误不得再开新流。
    if (terminalSeen) return;
    // 已到重连上限：视为永久关闭，停止重连并提示刷新恢复。
    if (streamDead) return;
    // readyState=2（CLOSED）是原生 EventSource 的永久关闭：再预约重连没有
    // 意义，立即停、主动关流、提示刷新。
    if (self.readyState === 2) {
      markStreamDead();
      return;
    }
    streamInterrupted = true;
    paintConnection();
    if (retryTimer !== null) return;
    if (streamRetries >= MAX_STREAM_RETRIES) {
      markStreamDead();
      return;
    }
    streamRetries += 1;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      // 计时器也认当前流：期间已经换过流（终态、新提交）就不再重开。
      if (source !== self) return;
      if (pageClosing || !runId || terminalSeen) return;
      openStream(runId, lastSeq);
    }, 300);
  };
}

/** 把「接着看哪一条事件」写进本地存储；写失败只影响刷新续传，要如实标出来。 */
function writeStore(id) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ runId: id, lastSeq }));
    if (storeFailure) {
      storeFailure = false;
      paintConnection();
    }
  } catch {
    storeFailure = true;
    paintConnection();
  }
}

/**
 * 发出一次取消。取消只是请求：宿主回 cancelled:true 也只说「正在停止」，
 * 真正的终态由事件流的 run_finished 确认；回 cancelled:false 就写明未生效。
 */
function requestStop(id) {
  if (canceling) return;
  canceling = true;
  api(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" })
    .then((body) => {
      // 应答属于旧任务（编号已换或已清）：不碰新任务的在途标志，也不碰状态行。
      if (runId !== id) return;
      canceling = false;
      // 终态可能比这次取消的答复先到页面；那种情况下别把已经确认的结果改写回「正在停止」。
      if (terminalSeen) return;
      if (body?.cancelled === true) {
        statusLine.textContent = "正在停止";
      } else {
        statusLine.textContent = "停止未生效：任务可能已经结束或已被停止";
      }
    })
    .catch((error) => {
      if (runId !== id) return;
      canceling = false;
      if (terminalSeen) return;
      statusLine.textContent = `停止失败：${describeError(error)}`;
    });
}

// P075：提交失败时恢复原始草稿——仅当提交后用户没动过输入框（版本未变）且当前为空；
// 中途清空、输入空白或新文字都不覆盖。不自动重发、不落盘。
function restoreSubmitDraft() {
  if (submitDraft !== null && inputEditVersion === submitDraft.version && input.value === "") {
    input.value = submitDraft.text;
    fitInput();
  }
  submitDraft = null;
}

async function submit() {
  if (!token || !session) { statusLine.textContent = "尚未连接宿主，请确认服务已启动后刷新。草稿未发送。"; return; }
  // 启动恢复、提交在途、运行中统一挡住重复提交；输入保留，让用户看清还没发出去。
  if (busy) {
    statusLine.textContent = runId ? "上一次任务还在运行" : "正在提交，请稍候";
    return;
  }
  // 切换会话在途：禁止提交，避免响应竞态换错身份。
  if (switching) { statusLine.textContent = "正在切换会话，请稍候"; return; }
  // P076：仅 trim 判空；POST 与气泡显示用原文（首行 tab/末尾空格/空行不破坏）。
  const prompt = input.value;
  if (!prompt.trim()) return;
  // P075：保存本次提交的原始未 trim 草稿（仅内存），version 记录提交时刻的输入编辑计数。
  submitDraft = { text: input.value, version: inputEditVersion };
  // P077：有效提交一开始就作废旧的启动恢复——即使本次提交随后失败，迟到的旧 GET 也不得覆盖。
  conversationVersion += 1;
  busy = true;
  terminalSeen = false;
  // 提交一开始就清掉旧的活动身份：恢复失败残留的编号不得在提交在途时被停止命中。
  runId = null;
  input.value = "";
  fitInput();
  followTail = true;
  sendBtn.disabled = true;
  stopBtn.disabled = false;
  blocks.clear();
  callIdByRequest.clear();
  clearHint();
  thread.append(el("div", "msg user", prompt));
  let body = null;
  try {
    body = await api("/api/runs", {
      method: "POST",
      body: JSON.stringify({ prompt, session, ...(connSelect.value ? { connection: connSelect.value } : {}) }),
    });
  } catch (error) {
    // 网络异常：不假称已发送、不自动重发，把发送键交还给用户。
    // 停止意图随这次提交一起作废：没有任务编号可兑现，留着会误伤下一次提交。
    restoreSubmitDraft();
    busy = false;
    stopIntent = false;
    statusLine.textContent = `发送失败：${describeError(error)}。重发前请先核实上一条是否已运行，避免重复写入`;
    sendBtn.disabled = false;
    stopBtn.disabled = true;
    return;
  }
  if (!body?.runId) {
    restoreSubmitDraft();
    busy = false;
    stopIntent = false;
    statusLine.textContent = "发送失败：宿主没有返回任务编号。重发前请先核实上一条是否已运行，避免重复写入";
    sendBtn.disabled = false;
    stopBtn.disabled = true;
    return;
  }
  submitDraft = null;
  runId = body.runId;
  rememberTitle(session, prompt);
  renderSessionList();
  lastSeq = 0;
  writeStore(runId);
  // 新任务拿到全新的流：上一轮的断线/永久关闭痕迹全部作废。
  streamInterrupted = false;
  streamReconnected = false;
  streamDead = false;
  streamRetries = 0;
  paintConnection();
  openStream(runId, 0);
  if (stopIntent) {
    // 提交未返回时按过停止：意图只对这个新任务兑现一次，不碰任何旧编号。
    stopIntent = false;
    requestStop(runId);
  }
}

// 选择器只决定下一次新建会话的目标；当前会话目录始终来自宿主。
const workspaceSelect = document.getElementById("workspaceSelect");
const workspaceNote = document.getElementById("workspaceNote");
const workspaceRoot = document.getElementById("workspaceRoot");
const workspaceTitle = document.getElementById("workspaceTitle");
const cwdEl = document.getElementById("currentCwd");
const sessionCwds = new Map();
let workspaces = [], defaultCwd = "", managing = false, listRevision = 0;
const selectedWorkspace = () => workspaces.find(w => w.id === workspaceSelect.value);
function note(text, failed = false) {
  workspaceNote.textContent = text;
  workspaceNote.classList.toggle("missing", failed);
}
function showCwd() {
  const group = workspaces.find(w => w.sessionIds.includes(session));
  const cwd = sessionCwds.get(session) || group?.path || defaultCwd;
  const missing = workspaces.some(w => w.path === cwd && w.status === "missing-dir");
  cwdEl.title = cwd;
  cwdEl.textContent = `${missing ? "目录不可用" : "当前目录"} · ${cwd || "未指定"}`;
  cwdEl.classList.toggle("missing", missing);
}
function showSelection() {
  const w = selectedWorkspace();
  workspaceSelect.disabled = managing || !token;
  workspaceSelect.title = w?.path || defaultCwd;
  document.getElementById("workspacePath").textContent = workspaceSelect.title;
  document.getElementById("workspaceRename").disabled = managing || !w;
  document.getElementById("workspaceRemove").disabled = managing || !w;
  document.getElementById("workspaceAdd").disabled = managing || !token;
  document.getElementById("newSession").disabled = managing || !token || w?.status === "missing-dir";
}
function syncWorkspaces(items, choice = workspaceSelect.value) {
  if (Array.isArray(items)) workspaces = items;
  workspaceSelect.replaceChildren();
  for (const w of [null, ...workspaces]) {
    const option = el("option", "", w ? `${w.status === "missing-dir" ? "不可用 · " : ""}${w.title} — ${w.path}` : "默认目录");
    option.value = w?.id ?? "";
    workspaceSelect.appendChild(option);
  }
  workspaceSelect.value = workspaces.some(w => w.id === choice) ? choice : "";
  showSelection();
  showCwd();
}
workspaceSelect.addEventListener("change", () => {
  showSelection();
  note(selectedWorkspace()?.status === "missing-dir" ? "目录不可用，恢复后请刷新" : "仅用于新会话，当前目录不变");
});
async function manageWorkspace(action) {
  if (!token || managing || switching) return;
  const w = selectedWorkspace();
  const title = workspaceTitle.value.trim();
  const path = workspaceRoot.value.trim();
  if (action === "create" && !path) return note("请输入已有目录的绝对路径", true);
  if (action !== "create" && !w) return;
  if (action === "rename" && !title) return note("请输入新名称", true);
  if (action === "delete" && !window.confirm(`移除工作区「${w.title}」？\n${w.path}\n仅取消分组，不删除目录和会话。`)) return;
  const payload = action === "create" ? { action, path, title: title || undefined }
    : { action, id: w.id, title: action === "rename" ? title : undefined };
  managing = true;
  showSelection();
  try {
    const result = await api("/api/workspaces", { method: "POST", body: JSON.stringify(payload) });
    if (!Array.isArray(result?.workspaces)) throw new Error("未收到工作区列表");
    listRevision++;
    syncWorkspaces(result.workspaces, action === "delete" ? "" : result.workspaceId ?? w?.id);
    renderSessionList();
    workspaceTitle.value = "";
    if (action === "create") workspaceRoot.value = "";
    note(action === "create" ? "已选中，点击「新会话」开始" : action === "delete" ? "已移除，原会话和目录保留" : "已重命名");
  } catch (error) { note(describeError(error), true); }
  finally { managing = false; showSelection(); }
}
for (const [id, action] of [["workspaceAdd", "create"], ["workspaceRename", "rename"], ["workspaceRemove", "delete"]]) {
  document.getElementById(id).addEventListener("click", () => void manageWorkspace(action));
}

sendBtn.addEventListener("click", () => void submit());
// 中文「新会话」：重置本页身份——随机唯一编号（只存 ID，禁存原文）、清空 thread、恢复状态。
// busy 期间不重置：停止与失败收尾照常走完。Node 页面替身缺按钮时安全跳过（?.）。
document.getElementById("newSession")?.addEventListener("click", async () => {
  if (busy) { statusLine.textContent = "请先停止当前任务，再新建会话"; return; }
  if (switching) { statusLine.textContent = "正在切换会话，请稍候"; return; }
  conversationVersion += 1; // P077：新建即作废旧的启动恢复
  switching = true;
  try {
    const w = selectedWorkspace();
    if (managing || w?.status === "missing-dir") return note("暂时无法新建，请检查工作区", true);
    const result = await api("/api/sessions", { method: "POST", body: JSON.stringify({ workspaceId: w?.id }) });
    if (!result?.session?.id) throw new Error("未取得会话编号");
    session = result.session.id;
    listRevision++;
    sessionDates.set(session, result.session.createdAt);
    sessionCwds.set(session, result.session.cwd || w?.path || defaultCwd);
    if (w && !w.sessionIds.includes(session)) w.sessionIds.unshift(session);
    showCwd();
  } catch (error) {
    statusLine.textContent = `新建失败：${describeError(error)}`;
    return;
  } finally { switching = false; }
  try { localStorage.setItem(SESSION_KEY, session); } catch {}
  runId = null; lastSeq = 0; canceling = false; terminalSeen = false; storeFailure = false;
  thread.replaceChildren();
  try { localStorage.removeItem(STORE_KEY); } catch {}
  resetSessionPanels();
  if (searchEl) searchEl.value = "";
  statusLine.textContent = `新会话 ${session} 已就绪`;
  // 新会话身份立即可见：把新编号插到列表并高亮，不必等下一次刷新。
  if (!sessionIds.includes(session)) sessionIds = [session, ...sessionIds];
  renderSessionList();
});

// ---- S03（task-30）：会话列表与续聊（中文页面可选回、续聊） ----
const sessionListEl = document.getElementById("sessions");
function messageText(m) {
  return (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}
/** P078：恢复与手动切换共用的历史消息渲染——textContent、角色前缀、截断提示不变；
 * 复用 msg 气泡风格并加 history-message（CSS 保 pre-wrap，缩进/末尾空格/空行不塌）。 */
function historyMessageEl(m) {
  const div = document.createElement("div");
  div.className = m.role === "assistant" ? "msg history-message" : "msg user history-message";
  // 截断轮要在消息本身上标注，不能只靠状态行——历史里这条回复就是残缺的，读者需要就地看到。
  // P079：宿主对每条消息附 runStatus（仅注册表可知时）——失败/取消的孤立轮就地标注，
  // 不再长得像正常上下文；succeeded 与未知（无 runStatus）行为不变。
  const roundNote = m.runStatus === "failed" ? "\n（本轮失败，未纳入后续上下文）"
    : m.runStatus === "cancelled" ? "\n（本轮已取消，未纳入后续上下文）" : "";
  div.textContent = `${m.role === "assistant" ? "助手" : "我"}：${messageText(m)}${m.stopReason === "length" ? "\n（回复被截断：模型输出达到长度上限）" : ""}${roundNote}`;
  if (m.role === "assistant" && !roundNote && m.stopReason !== "length" && /[`|]|\*\*/.test(messageText(m))) {
    const body = el("div", "body", messageText(m));
    formatReply(body, body.textContent);
    div.replaceChildren(el("div", "who", "助手"), body);
  }
  return div;
}
/** P092：批量渲染前先按 runId 收集「有非空白文本的助手回复」；succeeded 且无有效回复的
 * user 消息就地追加说明——纯空白回复不再假装成有效上下文。原文案、顺序与竞态守卫不变。 */
function historyMessageEls(msgs) {
  const validReply = new Set();
  for (const m of msgs) if (m.role === "assistant" && m.runId && messageText(m).trim() !== "") validReply.add(m.runId);
  return msgs.map((m) => {
    const div = historyMessageEl(m);
    if (m.role === "user" && m.runId && m.runStatus === "succeeded" && !validReply.has(m.runId))
      div.textContent += "\n（本轮无有效回复，未纳入后续上下文）";
    return div;
  });
}
// switching：切换会话在途——禁止提交与并发切换，响应竞态不得换错身份（QA 退修）。
let switching = false;
async function openSession(id) {
  if (switching) return;
  if (busy) { statusLine.textContent = "请先停止当前任务，再切换会话"; return; }
  switching = true;
  try {
    // 手动打开优先走快照接口（messages + runs + previews 一次取齐）。
    // 只在「路由不存在」（404/405，老宿主）或应答缺 messages 数组（形状不对）时回退原
    // history 接口；其他非 2xx（如 5xx）说明宿主不健康，直接按读取失败处理，不追加第二次请求。
    let data = null;
    let fallback = false;
    try {
      const snapRes = await fetch(`/api/sessions/${encodeURIComponent(id)}/snapshot`);
      if (snapRes.ok) {
        const snap = await snapRes.json();
        if (snap && Array.isArray(snap.messages)) data = snap;
        else fallback = true;
      } else if (snapRes.status === 404 || snapRes.status === 405) {
        fallback = true;
      } else {
        statusLine.textContent = `会话 ${id} 读取失败`;
        return;
      }
    } catch {
      fallback = true;
    }
    if (fallback) {
      const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`);
      if (!res.ok) { statusLine.textContent = `会话 ${id} 读取失败`; return; }
      data = await res.json();
    }
    // 成功后才切换身份；清旧 run 缓存（活动身份、续传游标、消息节点）。
    // P077：切换成功即作废旧恢复——重开同 ID 也要拿到较新快照；失败不 +1，原会话恢复不丢。
    conversationVersion += 1;
    resetSessionPanels();
    session = id;
    if (data.session?.cwd) sessionCwds.set(id, data.session.cwd);
    showCwd();
    try { localStorage.setItem(SESSION_KEY, id); } catch {}
    runId = null; lastSeq = 0; canceling = false; terminalSeen = false; storeFailure = false;
    try { localStorage.removeItem(STORE_KEY); } catch {}
    blocks.clear();
    callIdByRequest.clear();
    thread.replaceChildren();
    // P078：改用共享渲染函数（msg 风格 + history-message 保留空白），文案与截断提示不变。
    for (const el of historyMessageEls(data.messages ?? [])) thread.appendChild(el);
    rememberHistory(id, data.messages ?? []);
    statusLine.textContent = `已恢复会话 ${id}，可继续发送`;
    // 快照里遗留的待审请求也要亮出来（待审必须可见）；事件流里的重复投递按 requestId 归一。
    // 预览取自快照 previews，一次取齐，不再对每条待审额外 GET preview。
    for (const run of data.runs ?? []) {
      for (const request of run.pending ?? []) renderAuthorization(request, (data.previews ?? {})[request.id]);
    }
    if ((data.runs ?? []).some(run => run.pending?.length)) pendingSessions.add(id);
    else pendingSessions.delete(id);
    // 快照里有未完成任务：收养其身份与游标，从末位续传（与刷新恢复同形），不重新提交。
    // 全部终态就保持空闲，可继续发送。
    const active = (data.runs ?? []).filter((run) => !["succeeded", "failed", "cancelled"].includes(run.status)).pop();
    if (active) {
      runId = active.runId;
      // 已完成消息由历史提供；尚未结束的流式消息只有事件前缀，续传前先补齐。
      const unfinished = new Set();
      for (const { event } of active.events ?? []) {
        if (event.type === "message_start") unfinished.add(event.messageId);
        if (event.type === "message_end") unfinished.delete(event.messageId);
      }
      for (const item of active.events ?? []) {
        if (unfinished.has(item.event.messageId)) render(item);
      }
      lastSeq = active.lastSeq;
      writeStore(active.runId);
      busy = true;
      stopBtn.disabled = false;
      sendBtn.disabled = true;
      openStream(runId, lastSeq);
      statusLine.textContent = `已恢复会话 ${id}，任务进行中，可停止`;
    }
  } catch {
    statusLine.textContent = `会话 ${id} 读取失败`;
  } finally {
    switching = false;
  }
  await refreshSessions();
}
/**
 * 恢复会话完整对话（全量消息，非末轮）：不改身份、不清 run 缓存、不覆盖状态行
 * （停止/中断原因保留）。空会话不渲染不切换（避免空会话初始页无端切换）。
 */
async function restoreConversation() {
  // P077：发起时记下视图版本；await 之后、写视图之前复核——期间发生过有效提交、新建
  // 或手动切换成功，本响应即过期，直接放弃，不清 thread 也不覆盖新会话。
  const viewVersion = conversationVersion;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(session)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (conversationVersion !== viewVersion) return;
    const msgs = data.messages ?? [];
    if (!msgs.length) return;
    blocks.clear();
    callIdByRequest.clear();
    thread.replaceChildren();
    // P078：改用共享渲染函数，版本保护与清理时序（blocks/callIdByRequest/thread 先清后填）不变。
    for (const el of historyMessageEls(msgs)) thread.appendChild(el);
    rememberHistory(session, msgs);
  } catch {
    /* 替身/离线环境静默 */
  }
}
async function refreshSessions() {
  if (!sessionListEl) return;
  try {
    const revision = ++listRevision;
    const res = await fetch("/api/sessions");
    if (!res.ok) return;
    const data = await res.json();
    if (revision !== listRevision) return;
    sessionIds = data.sessions ?? [];
    for (const row of data.metadata ?? []) if (row.cwd) sessionCwds.set(row.id, row.cwd);
    syncWorkspaces(data.workspaces);
    for (const row of data.metadata ?? []) sessionDates.set(row.id, row.createdAt);
  } catch { /* 替身/离线环境静默 */ }
  renderSessionList();
}
/** 会话栏渲染：搜索框按子串过滤（不区分大小写），当前会话高亮。 */
let sessionIds = [];
const pendingSessions = new Set();
// 标题仅在当前页面内存中生成，不把对话正文写入浏览器存储。
const titles = new Map(), sessionDates = new Map();
function rememberTitle(id, text) {
  if (!titles.has(id) && text.trim()) titles.set(id, Array.from(text.trim().replace(/\s+/g, " ")).slice(0, 32).join(""));
}
function rememberHistory(id, messages) {
  const first = messages.find(m => m.role === "user");
  if (first) rememberTitle(id, messageText(first));
  renderSessionList();
  scrollToTail();
}
function sessionName(id) {
  const date = sessionDates.get(id);
  if (!date) return titles.get(id) || id;
  const stamp = new Date(date).toLocaleString("zh-CN", { month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit" });
  return titles.get(id) || `会话 · ${stamp} · ${id.slice(-4)}`;
}
function renderSessionList() {
  if (!sessionListEl) return;
  const keyword = (searchEl?.value ?? "").trim().toLowerCase();
  sessionListEl.replaceChildren();
  const ungrouped = new Set(sessionIds);
  function appendGroup(w, ids) {
    const matching = ids.filter(id => {
      if (!ungrouped.delete(id)) return false;
      return `${sessionName(id)} ${id} ${w?.title ?? ""} ${w?.path ?? ""}`.toLowerCase().includes(keyword);
    });
    if (!matching.length && (!w || keyword)) return;
    if (workspaces.length) {
      const missing = w?.status === "missing-dir";
      const heading = el("div", "workspace-heading", w ? `${missing ? "目录不可用 · " : ""}${w.title}` : "未分组");
      if (missing) heading.classList.add("missing");
      heading.title = w?.path ?? "";
      sessionListEl.appendChild(heading);
    }
    for (const id of matching) {
    const name = sessionName(id);
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = pendingSessions.has(id) ? `待审批 · ${name}` : name;
    b.title = `${name} · ${id}`;
    if (id === session) b.classList.add("active");
    b.addEventListener("click", () => { void openSession(id); });
    sessionListEl.appendChild(b);
    }
  }
  for (const w of workspaces) appendGroup(w, w.sessionIds);
  appendGroup(null, [...ungrouped]);
}
searchEl?.addEventListener("input", renderSessionList);
void refreshSessions();
stopBtn.addEventListener("click", () => {
  if (!runId) {
    if (busy) {
      stopIntent = true;
      statusLine.textContent = "正在提交，停止将在任务建立后立即生效";
    }
    return;
  }
  requestStop(runId);
});

// 中文输入法：组合输入过程中的回车（选词、确认候选）不得触发发送。
// 规划把这条列为 M2 的实测验收项，这里先按 isComposing 与 keyCode 229 双重判断实现。
input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submit();
});

document.querySelector(".audit summary")?.addEventListener("click", async () => {
  try {
    const body = await api("/api/egress");
    egressBox.textContent =
      (body?.egress ?? [])
        .map((row) => `${row.at.slice(11)} ${row.outcome.padEnd(16)} ${row.host}:${row.port}${row.path}`)
        .join(EOL) || "（无记录）";
  } catch (error) {
    egressBox.textContent = `出口记录读取失败：${describeError(error)}`;
  }
});

async function boot() {
  let body, remembered = false;
  try {
    body = await api("/api/bootstrap");
    if (!body?.token || !body.initialSessionId) throw new Error("初始化失败");
    token = body.token;
    if (body.readOnlyDemo) showReadOnlyDemo();
    session = body.initialSessionId;
    defaultCwd = body.defaultCwd ?? "";
    syncWorkspaces(body.workspaces);
    try {
      const stored = localStorage.getItem(SESSION_KEY);
      if (stored && /^web-[a-z0-9]+-[a-z0-9]+$/i.test(stored)) {
        session = stored;
        remembered = true;
      }
    } catch { /* 无本地存储时使用宿主分配的临时身份 */ }
  } catch (error) {
    connLine.textContent = "会话失效";
    statusLine.textContent = `未连接：${describeError(error)}`;
    return;
  }
  const connections = body?.connections ?? [];
  connSelect.innerHTML = "";
  for (const c of connections) {
    const option = document.createElement("option");
    option.value = c.id;
    option.textContent = `${c.id} · ${c.modelId}`;
    connSelect.append(option);
  }
  function describeConnection() {
    const selected = connections.find(c => c.id === connSelect.value) ?? connections[0];
    connectionSummary = selected ? `${selected.modelId} · ${new URL(selected.baseUrl).host}` : "没有可用连接";
    connLine.title = selected ? `${selected.id} · ${connectionSummary} · 凭据引用 ${selected.credentialRef}` : connectionSummary;
    paintConnection();
  }
  connSelect.addEventListener("change", describeConnection);
  describeConnection();
  showCwd();
  for (const id of body.pendingSessions ?? []) pendingSessions.add(id);
  renderSessionList();

  // 刷新恢复：按 localStorage 里的 runId + seq 向宿主续传事件，不重新提交任务。
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
  } catch {}
  if (!stored?.runId) {
    // 同一宿主仍存活时，干净浏览器可恢复唯一待审任务；有歧义时不擅自选择。
    const target = pendingSessions.has(session) ? session
      : !remembered && pendingSessions.size === 1 ? [...pendingSessions][0] : null;
    if (target) return openSession(target);
    if (pendingSessions.size) statusLine.textContent = "其他会话有待审批任务，请从会话列表选择";
    else try { localStorage.setItem(SESSION_KEY, session); } catch {}
    // 空闲启动：自动恢复上次会话的完整对话（不能只显示末轮）；空会话不无端切换。
    void restoreConversation();
    return;
  }
  // 恢复期间同样不许提交；每条提前退出的路径都要把状态放回去，别把页面锁死。
  busy = true;
  terminalSeen = false;
  runId = stored.runId;
  lastSeq = 0;
  let snapshot;
  try {
    snapshot = await api(`/api/runs/${encodeURIComponent(runId)}`);
  } catch (error) {
    busy = false;
    // 恢复失败：活动身份一并清掉，残留的旧编号不得被停止命中。
    runId = null;
    statusLine.textContent = `恢复失败：${describeError(error)}`;
    try {
      localStorage.removeItem(STORE_KEY);
    } catch {}
    return;
  }
  if (!snapshot?.events?.length) {
    busy = false;
    // 空快照：无事可恢复，活动身份清掉后回到空闲恢复（完整对话；空会话不切换）。
    runId = null;
    void restoreConversation();
    return;
  }
  let terminalReason = null;
  for (const event of snapshot.events) {
    if (event.event?.type === "run_finished") terminalReason = event.event.reason ?? null;
    render(event);
  }
  lastSeq = snapshot.events[snapshot.events.length - 1].seq;
  for (const request of snapshot.pending ?? []) renderAuthorization(request);
  if (snapshot.status && !["succeeded", "failed", "cancelled"].includes(snapshot.status)) {
    stopBtn.disabled = false;
    sendBtn.disabled = true;
    openStream(runId, lastSeq);
  } else {
    // 终态原因从叙述里的 run_finished 取，刷新后也要显示「已取消（用户停止）」这类可辨认说明。
    finishRun(snapshot.status, terminalReason ?? undefined);
    // 终态分支恢复完整会话历史（快照事件只有末轮；两轮成功后重启要能看到全部原文），
    // 状态行保留停止/中断原因（restoreConversation 不覆盖状态行）。
    void restoreConversation();
  }
}

// 关闭页面只关流：不发取消、不留连接，也不在页面已卸载后继续重连。
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("pagehide", () => {
    pageClosing = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    source?.close();
    source = null;
  });
}

boot();
