(() => {
// 页面只负责协调视图和状态，通信由同源客户端处理。
let token = "";
const {api, raw, events, describeError, routes} = createHostClient(() => token);

const store = createStore();
const { state, notify, status } = store;
const { sessionCwds, pendingSessions, sessionDates, sessionUpdated, sessionTitles, sessionGroups, titles } = state;
function focusComposer() { state.focus++; notify('chat'); }
const connLine = document.getElementById("conn");
const egressBox = document.getElementById("egress");

// ---- 三栏界面控件（task-3）：全部可选查询——测试桩与旧页面缺这些节点时安全降级 ----
const sidebarEl = document.getElementById("sidebar");
const sidebarToggleBtn = document.getElementById("sidebarToggle");
const rightPanelEl = document.getElementById("rightPanel");
const rightToggleBtn = document.getElementById("rightToggle");
const rightCloseBtn = document.getElementById("rightClose");
const themeToggleBtn = document.getElementById("themeToggle");
const reloadBtn = document.getElementById("reloadResources");
const backdropEl = document.getElementById("backdrop");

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
  focusComposer();
}
sidebarToggleBtn?.addEventListener("click", () => showPanels(!visible(sidebarEl), !narrow && visible(rightPanelEl)));
rightToggleBtn?.addEventListener("click", () => setRightPanel(!visible(rightPanelEl)));
rightCloseBtn?.addEventListener("click", () => { setRightPanel(false); focusComposer(); });
backdropEl?.addEventListener("click", closeDrawers);
window.addEventListener("keydown", e => { if (narrow && e.key === "Escape" && !e.isComposing) closeDrawers(); });
window.addEventListener("resize", () => {
  if (narrow !== isNarrow()) {
    narrow = isNarrow();
    showPanels(!narrow, !narrow);
  }
});
showPanels(!narrow, !narrow);

const usageBox=document.getElementById('usageBox'),logBox=document.getElementById('logBox');
const actionsBox=document.getElementById('actionsBox');
let inspectionVersion=0;
async function inspectSession(){
  const version=++inspectionVersion,session=state.session,connection=state.connection;
  const valid=()=>version===inspectionVersion && session===state.session && connection===state.connection;
  const usage=document.getElementById('usagePanel'),logs=document.getElementById('logPanel');
  usage?.replaceChildren(); logs?.replaceChildren();
  if(!session||!token) { document.getElementById('actionsPanel')?.replaceChildren();return; }
  const actions=document.getElementById('actionsPanel');
  actions?.replaceChildren();
  if(actionsBox?.open && actions) api(routes.actions(session)).then(data=>{
    if(!valid()) return;
    showHistoryActions(actions,data,async req=>{
      if(!valid()||switching||executingCommand||state.busy) throw Error('请刷新会话并在空闲时操作');
      if(req.action==='open') return openSession(req.id);
      if(req.action==='retry'&&!connection) throw Error('请先选择模型');
      const result=await api(routes.actions(session),{method:'POST',body:JSON.stringify({...req,connection})});
      if(result.destination) drafts.set(result.destination,result.draft);
      if(session===state.session&&!state.busy) await openSession(result.destination??session);
      else await refreshSessions();
    });
  }).catch(e=>{if(valid()) actions.textContent=describeError(e);});
  if(logBox?.open && logs) api(routes.diagnostics(session)).then(data=>{
    if(valid()) showDiagnostics(logs,data);
  }).catch(e=>{if(valid()) logs.textContent=describeError(e);});
  if(!usageBox?.open || !usage) return;
  try {
    const data=await api(routes.context(session)+'?connection='+encodeURIComponent(connection??''));
    if(valid()) showUsage(usage,data,async action=>{
      if(!valid()||state.busy||executingCommand||switching) throw Error('请在空闲时重试');
      executingCommand=true;
      try {
        const result=await commands.get('compact').handler(action==='undo'?'undo':'');
        if(session===state.session) status(result.text);
      } finally {executingCommand=false;}
      if(valid()) await inspectSession();
    });
  } catch(e){if(valid()) usage.textContent=describeError(e);}
}
for(const box of [usageBox,logBox,actionsBox]) box?.addEventListener('toggle',inspectSession);
const toolRoot = document.getElementById('toolDetails');
const toolDetails = toolRoot && typeof createToolDetails === 'function' ? createToolDetails(toolRoot) : null;
const piRoot = document.getElementById('piForm');
let piEpoch = 0, piPending = false, piActive = null;
const piForm = piRoot && typeof createPiForm === 'function' ? createPiForm(piRoot, async (q,value) => {
  if (q.sessionId !== state.session || q.id !== piActive?.id) return;
  const epoch = ++piEpoch;
  try {
    await api(routes.piAnswer(q.sessionId,q.id), {method:'POST',body:JSON.stringify({value})});
  } catch (error) {
    if (error.status !== 409) throw error;
    if (piEpoch === epoch) status('这条插件提问已过期');
  }
  if (piEpoch === epoch) showPi(null);
}) : null;
function showPi(q) {
  if (!piForm) return;
  piActive=q;
  piForm.show(q);
  piRoot.hidden=!q;
}
async function refreshPi() {
  const session=state.session, epoch=piEpoch;
  if (!piForm || !session || !token || pageClosing || piPending) return;
  piPending=true;
  try {
    const {requests}=await api(routes.piRequests(session));
    if (session===state.session && epoch===piEpoch && !pageClosing) showPi(requests.find(q=>q.sessionId===session) ?? null);
  } catch (error) {
    if (epoch===piEpoch && (executingCommand || piActive)) status('插件提问读取失败：'+describeError(error));
  } finally { piPending=false; }
}
function resetSessionPanels() {
  piEpoch++;
  showPi(null);
  toolDetails?.reset();
  void inspectSession();
  state.approvals.clear();
  notify('approval');
  closeDrawers();
}

installTheme(themeToggleBtn);
const pluginsBox=document.getElementById('pluginsBox');
const policyBadge=document.getElementById('policyBadge'), policyPanel=document.getElementById('policyPanel');
let policySeq=0, policyView='', policySaving=false;
function renderPolicy(data,force=false){
  if(!policyBadge||!policyPanel||typeof showPolicy!=='function')return;
  policyBadge.hidden=false;
  policyBadge.textContent=policyLabel(data);
  policyBadge.className=data?.effective==='yolo'||data?.effective==='deny'?'policy-alert':'';
  const key=JSON.stringify(data);
  if(!force&&policyView===key)return;
  policyView=key;
  showPolicy(policyPanel,data,async input=>{
    if(policySaving)throw Error('策略正在保存');
    policySaving=true; ++policySeq;
    try{renderPolicy(await api(routes.policy,{method:'POST',body:JSON.stringify(input)}),true);}
    catch(e){policySaving=false;await pollPolicy();throw e;}
    finally{policySaving=false;}
  });
}
async function pollPolicy(){
  if(!policyView||policySaving||pageClosing||!token)return;
  const seq=++policySeq;
  try{const data=await api(routes.policy);if(seq===policySeq)renderPolicy(data);}
  catch{if(seq===policySeq)renderPolicy(null);}
}
policyBadge?.addEventListener('click',()=>{
  setRightPanel(true);
  pluginsBox.open=true;
  policyPanel.scrollIntoView?.({block:'nearest'});
  void pollPolicy();
});
let pluginEpoch=0;
async function refreshPlugins(){
  const root=document.getElementById('pluginPanel'),epoch=++pluginEpoch;
  if(!root||!pluginsBox?.open||!token) return;
  try {
    const data=await api(routes.plugins);
    if(epoch!==pluginEpoch)return;
    showPlugins(root,data,async input=>{
      const result=await api(routes.plugins,{method:'POST',body:JSON.stringify(input)});
      availableTools=result.otherTools.concat(result.items.flatMap(p=>p.tools));
      await refreshPlugins();
    });
  }catch(e){root.textContent=describeError(e);}
}
pluginsBox?.addEventListener('toggle',refreshPlugins);
const profileSelect = document.getElementById("profileSelect");
let currentProfile;
let availableTools = [];
function showProfile(snapshot) {
  void refreshPlugins();
  if (Array.isArray(snapshot?.tools)) availableTools = snapshot.tools;
  if (!profileSelect || !snapshot?.profiles?.length) return;
  currentProfile = snapshot.profile;
  profileSelect.replaceChildren(...snapshot.profiles.map(id => {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = new Map([["default", "默认"], ["read", "仅读取"], ["chat", "纯对话"]]).get(id) ?? id;
    return option;
  }));
  profileSelect.value = currentProfile;
  document.getElementById("profileLabel").hidden = false;
}
profileSelect?.addEventListener("change", async () => {
  profileSelect.disabled = true;
  try {
    const result = await api(routes.profiles, { method: "POST", body: JSON.stringify({ name: profileSelect.value }) });
    showProfile(result);
    status(`新任务可用工具：${result.tools.length} 个，在途任务不变`);
  } catch {
    profileSelect.value = currentProfile;
    status("未确认能力切换，请重载资源核对");
  } finally { profileSelect.disabled = false; }
});

// 受控资源重载：右面板一键让宿主重读模型资源，结果如实回报。
async function reloadResources() {
  try {
    const data = await api(routes.reload, { method: "POST", body: "{}" });
    showProfile(data);
    if (Array.isArray(data.connections)) updateConnections(data);
    status("模型资源已重载");
  } catch (error) {
    status(`资源重载失败：${describeError(error)}`);
  }
}
reloadBtn?.addEventListener("click", reloadResources);

let runId = null;
let lastSeq = 0;
let source = null;
// stopIntent：提交还没回来时按下的停止，等 runId 到手只对「这个新任务」兑现一次。
let stopIntent = false;
// canceling：取消请求在途，连按停止不重发。
let canceling = false;
let stopReceipt = null;
function showStopReceipt(receipt) {
  if (!receipt?.label || receipt.version !== conversationVersion || state.status !== receipt.label) return;
  const cleanup = receipt.cleanup;
  if (!cleanup) return;
  const result = cleanup.confirmed ? '资源清理已确认' : '资源清理未确认，请检查仍在运行的任务';
  const changes = cleanup.fileChanges > 0 ? `已发生 ${cleanup.fileChanges} 次文件改动，未回滚` : '已发生的改动不会自动回滚';
  status(`${receipt.label} · ${result} · ${changes}${cleanup.bash ? '，Bash 改动需另行核实' : ''}`);
}
// storeFailure：恢复记录写不进去要在连接行说明，不能静默丢掉。
let storeFailure = false;
// P075：提交失败草稿守护——submitDraft 只保存本次提交的原始未 trim 草稿（仅内存，不落盘）；
// inputEditVersion 由全局一次性 input 监听计数，失败时据此判断用户提交后是否动过输入框。
let submitDraft = null;
let inputEditVersion = 0;
// P077：会话视图版本——有效提交开始、新建会话、手动切换成功（即使同 ID）都 +1；
// 启动 restoreConversation 在 await 后写视图前校验版本，旧 GET 迟到即作废，不覆盖新视图。
let conversationVersion = 0;
// terminalSeen：任务终态已经入账，取消接口的迟到答复不许再改写状态行。
let terminalSeen = false;

// 会话身份：随机唯一（新会话不串话）；只存会话 ID（禁存原文），页面刷新恢复身份，
// 不回退 web 串首会话。Node 页面替身无 sessionStorage/按钮时安全降级。
const SESSION_KEY = "vsh.session";
const STORE_KEY = "vsh.run";
const EOL = String.fromCharCode(10);

const approval = approvalCommands({ routes, store, api, describeError,
  reveal() {
    if (!ui.api.list().some(view => view.slot === 'approval')) return;
    setRightPanel(true);
    if (rightPanelEl) rightPanelEl.scrollTop = 0;
  },
});
function requestApproval(request, preview) {
  return approval.request(request, preview);
}
// 每次收养运行都换一个对象，避免旧请求写入重开的同名会话。队列原文只保存在内存中。
let queueOwner;
function resetQueue(id, queue = []) {
  queueOwner = { id, serial: 0 };
  Object.assign(state, { queueReady: !!id && state.busy, queueSaving: false, queueError: '', queue: [] });
  showQueue(queue);
}
function showQueue(queue) {
  state.queue = queue.filter(item => item.state !== 'consumed' && !store.consumed(queueOwner.id, item.id));
  notify('chat');
}
async function refreshQueue() {
  const owner = queueOwner;
  if (!owner?.id) return;
  const serial = ++owner.serial;
  try {
    const result = await api(routes.queue(owner.id));
    if (owner === queueOwner && serial === owner.serial) showQueue(result.queue);
  } catch (error) {
    if (owner !== queueOwner || serial !== owner.serial) return;
    state.queueError = `追加列表读取失败：${describeError(error)}`;
    notify('chat');
  }
}
async function changeQueue(action, { id, revision, text, mode } = {}) {
  const owner = queueOwner;
  if (!state.busy || !runId || !state.queueReady || state.queueSaving || switching) return;
  const version = inputEditVersion;
  if (action === 'add') text = state.draft;
  else if (!state.queue.some(item => item.id === id && item.state === 'pending' && item.revision === revision)) {
    state.queueError = '追加消息已变化，请核对后再试';
    notify('chat');
    return;
  }
  if (action !== 'remove' && !text?.trim()) return;
  const body = action === 'add' ? { action, mode, text } : { action, id, revision, text };
  const serial = ++owner.serial;
  state.queueSaving = true;
  state.queueError = '';
  notify('chat');
  try {
    const result = await api(routes.queue(runId), {
      method: 'POST', body: JSON.stringify({ session: state.session, ...body }),
    });
    if (owner !== queueOwner) return;
    if (!Array.isArray(result?.queue)) throw new Error('未收到追加列表');
    // 确认成功才清空，用户期间改写、清空再输入同文均不受影响。
    if (action === 'add' && version === inputEditVersion && state.draft === text) state.draft = '';
    if (serial === owner.serial && state.queueReady) showQueue(result.queue);
    else void refreshQueue(); // 写入与 SSE 刷新交错，重新读取宿主最终版本。
    return true;
  } catch (error) {
    if (owner !== queueOwner) return;
    state.queueError = error.status === 409 ? '追加消息已变化或任务已结束，请核对后再试' : `追加操作失败：${describeError(error)}。请核对后再试`;
    void refreshQueue();
  } finally {
    if (owner === queueOwner) { state.queueSaving = false; notify('chat'); }
  }
}
function extractDraft(text) {
  state.draft += (state.draft ? '\n' : '') + text;
  inputEditVersion++;
  state.focus++;
  notify('chat');
}
function render({ event }, replay = false) {
  if (event?.runId && runId && event.runId !== runId) return;
  if (event.type === 'queue_changed') {
    if (!replay) void refreshQueue();
    return;
  }
  toolDetails?.accept(event);
  store.event(event);
  if (event.type === 'authorization_required') requestApproval(event.request);
  if (event.type === 'run_finished') finishRun(event.status, event.reason);
}

function finishRun(outcome, reason) {
  if (state.queueReady && (state.queue.length || state.queueSaving || queueOwner.serial)) void refreshQueue();
  state.queueReady = false;
  state.runningSessions.delete(state.session);
  void inspectSession();
  const receipt = outcome === 'cancelled' && stopReceipt?.id === runId ? stopReceipt : null;
  terminalSeen = true;
  state.busy = false;
  canceling = false;
  stopIntent = false;
  // 终态即清掉当前任务编号：此后按停止只会被当作「提交在途」的意图，
  // 不会再拿旧编号去发取消；新任务的编号由下一次提交写入。
  runId = null;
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
  status(`${labels[outcome] ?? outcome}${reason ? `（${reasons[reason] ?? reason}）` : ""}`);
  if (receipt) {
    receipt.label = state.status;
    showStopReceipt(receipt);
  }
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
  const self = events(id, since);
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
    window.sessionStorage.setItem(STORE_KEY, JSON.stringify({ runId: id, lastSeq, session: state.session }));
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
  const receipt = stopReceipt = { id, version: conversationVersion };
  api(routes.cancel(id), { method: "POST", body: "{}" })
    .then((body) => {
      if (receipt !== stopReceipt || receipt.version !== conversationVersion) return;
      if (body?.cancelled && body.cleanup) {
        receipt.cleanup = body.cleanup;
        showStopReceipt(receipt);
      }
      // 应答属于旧任务（编号已换或已清）：不碰新任务的在途标志，也不碰状态行。
      if (runId !== id) return;
      canceling = false;
      // 终态可能比这次取消的答复先到页面；那种情况下别把已经确认的结果改写回「正在停止」。
      if (terminalSeen) return;
      if (body?.cancelled === true) {
        status("正在停止");
      } else {
        status("停止未生效：任务可能已经结束或已被停止");
      }
    })
    .catch((error) => {
      if (runId !== id) return;
      canceling = false;
      if (terminalSeen) return;
      status(`停止失败：${describeError(error)}`);
    });
}

let attachmentEditVersion = 0;
let uploading = false;
let attachmentGeneration = 0;
function discardAttachment(session, item) {
  if (!session || !item.id) return;
  void api(routes.attachment(item.id) + '?' + new URLSearchParams({session}), {method:'DELETE'})
    .catch(error => {
      if (session === state.session && error.status !== 404) status('附件已移出草稿，原件未回收：' + error.message);
    });
}
async function addAttachments(files) {
  if (uploading || !state.session || !token) return status('请等待连接或当前上传完成');
  const session = state.session;
  uploading = true;
  const generation = attachmentGeneration;
  const errors = [];
  try {
    for (const file of Array.from(files)) {
      if (session !== state.session || generation !== attachmentGeneration) break;
      if (state.attachments.length >= 6) { errors.push('单条消息最多附加 6 个附件'); break; }
      if (file.size > 64 * 1024 * 1024) { errors.push(file.name + '：单个附件最多 64 MiB'); continue; }
      status('正在上传：' + file.name);
      try {
        const query = new URLSearchParams({session, name: file.name || 'attachment'});
        const item = await api(routes.attachments + '?' + query, {method:'POST', headers:{'content-type':'application/octet-stream'}, body:file});
        if (session !== state.session || generation !== attachmentGeneration) {
          discardAttachment(session, item);
          break;
        }
        if (item.mimeType.startsWith('image/') && state.attachments.reduce((n,a) => n + (a.kind === 'image' ? a.bytes : 0), item.bytes) > 32 * 1024 * 1024) {
          discardAttachment(session, item);
          errors.push(file.name + '：单条消息图片合计最多 32 MiB');
          continue;
        }
        state.attachments.push({...item, localFile:file, kind:item.mimeType.startsWith('image/')?'image':'file'});
        attachmentEditVersion++;
        notify('chat');
      } catch (error) { errors.push(file.name + '：' + error.message); }
    }
  } finally {
    uploading = false;
    if (session === state.session && generation === attachmentGeneration) status(errors.join('；') || '附件已就绪');
  }
}
function removeAttachment(index) {
  if (!Number.isInteger(index) || index < 0 || index >= state.attachments.length) return;
  discardAttachment(state.session, state.attachments[index]);
  state.attachments = state.attachments.filter((_, i) => i !== index);
  attachmentEditVersion++;
  notify("chat");
}
function clearAttachments() {
  attachmentGeneration++;
  if (!state.attachments.length) return;
  for (const item of state.attachments) discardAttachment(state.session, item);
  state.attachments = [];
  attachmentEditVersion++;
  notify("chat");
}

// P075：提交失败时恢复原始草稿——仅当提交后用户没动过输入框（版本未变）且当前为空；
// 中途清空、输入空白或新文字都不覆盖。不自动重发、不落盘。
function restoreSubmitDraft() {
  if (submitDraft !== null && inputEditVersion === submitDraft.version && state.draft === "") {
    state.draft = submitDraft.text;
  }
  if (submitDraft !== null && attachmentEditVersion === submitDraft.attachmentVersion && !state.attachments.length && submitDraft.attachments?.length) {
    state.attachments = submitDraft.attachments.map(a => ({ ...a }));
  }
  submitDraft = null;
}

const commands = createSlashCommands();
function builtin(name, description, handler, acceptsArgs = false) {
  commands.registerCommand(name, { description, handler(args) {
    if (args && !acceptsArgs) throw new Error(`/${name} 不接受参数`);
    return handler(args);
  } });
}
function manageModels() {
  const open = document.getElementById('settingsOpen');
  if (open && !open.disabled && !open.hidden) open.click?.();
  else status('设置中心不可用，请检查设置插件是否启用');
}
// 选择按会话保存。空字符串表示曾经的选择已失效，不能当成首次配置。
const modelChoices = new Map();
const modelKey = () => `vsh.model.${state.session}`;
function rememberModel(id) {
  modelChoices.set(state.session, id);
  try { localStorage.setItem(modelKey(), id); } catch {}
}
function restoreModel(fresh = false) {
  let prior = modelChoices.get(state.session);
  try { prior ??= localStorage.getItem(modelKey()); } catch {}
  const chosen = fresh || prior == null ? state.defaultId : prior;
  state.connection = state.connections.some(c => c.id === chosen) ? chosen : '';
  if (state.connection || prior != null) rememberModel(state.connection);
  describeConnection();
}
function updateConnections({ connections, defaultId, selected }, initial = false) {
  const prior = state.connection;
  state.connections = connections;
  const preferred = defaultId ?? selected;
  state.defaultId = connections.some(c => c.id === preferred) ? preferred : connections[0]?.id ?? '';
  if (initial) return restoreModel();
  if (prior && !connections.some(c => c.id === prior)) {
    rememberModel('');
    status('当前模型已不可用，请重新选择');
  }
  restoreModel();
}
function selectConnection(id) {
  if (!state.connections.some(c => c.id === id)) return;
  state.connection = id;
  void inspectSession();
  rememberModel(id);
  describeConnection();
  if (state.status.includes('当前模型已不可用')) status('已切换模型');
}
function modelLabel(c) { return c.providerName ? `${c.providerName} · ${c.displayName || c.modelId}` : c.displayName || c.modelId; }
builtin('help', '查看所有命令', () => commands.list().map(c => `/${c.name}  ${c.description}`).join('\n'));
builtin('new', '在所选工作区新建会话', createSession);
builtin('resume', '列出会话或按 ID 恢复', id => {
  if (!id) {
    const { names } = store.snapshots.sessions();
    return [...names].map(([key, title]) => `${key}  ${title}`).join('\n') || '暂无历史会话';
  }
  if (!state.sessionIds.includes(id)) throw new Error('未找到会话，请用 /resume 查看编号');
  return openSession(id);
}, true);
builtin('session', '查看当前会话、目录和模型', () =>
  [state.session, sessionCwds.get(state.session) || state.defaultCwd, connectionSummary].join('\n'));
builtin('model', '查看模型或按连接 ID 切换', id => {
  if (!id) return state.connections.map(c => `${state.connection === c.id ? '●' : '○'} ${c.id}  ${modelLabel(c)}`).join('\n') || '请在设置中添加并启用聊天模型';
  if (!state.connections.some(c => c.id === id)) throw new Error('未知连接，请用 /model 查看连接 ID');
  selectConnection(id);
  return `当前连接 ${id} · ${connectionSummary}`;
}, true);
builtin('tools', '查看当前工具清单', () => availableTools.join(' · ') || '当前未启用工具');
builtin('compact', '用当前模型压缩历史，可指定重点或用 undo 撤销', args => {
  status(args === 'undo' ? '正在撤销压缩' : '正在生成历史摘要…');
  return api(routes.piCommand, { method:'POST', body:JSON.stringify({session:state.session, name:'compact', args, connection:state.connection}) });
}, true);
builtin('reload', '重新加载宿主资源', reloadResources);

let executingCommand = false;
async function runCommand(text) {
  const [, name, args] = /^\/(\S*)([\s\S]*)$/.exec(text);
  const command = commands.get(name || 'help');
  if (!command || (!name && args.trim())) return status('未知命令，输入 /help 查看命令，使用 // 发送斜杠原文');
  const version = inputEditVersion, session = state.session;
  executingCommand = true;
  try {
    const result = await command.handler(args.trim(), Object.freeze({ session, connection: state.connection }));
    if (version !== inputEditVersion) return;
    state.draft = session === state.session && typeof result?.editor === 'string' ? result.editor : '';
    if (typeof result?.text === 'string' && session === state.session) state.commandOutput = result.text;
    if (typeof result === 'string' && session === state.session) state.commandOutput = result;
    focusComposer();
  } catch (error) {
    status(error instanceof Error ? error.message : '命令执行失败');
  } finally { executingCommand = false; void inspectSession(); }
}

async function submit(mode = 'steer') {
  if (uploading) return status('附件上传中，请稍后发送');
  if (state.busy && state.attachments.length) return status('运行中追加只支持文字，请等当前任务结束再发送附件');
  if (!token || !state.session) { status("尚未连接宿主，请确认服务已启动后刷新。草稿未发送。"); return; }
  if (mode === 'followUp' && !state.busy) return status('任务已结束，请按 Enter 发送新任务');
  const isParallelNew = mode === 'steer' && /^\/new(?:\s|$)/.test(state.draft);
  if (state.busy && !isParallelNew) {
    if (runId && state.queueReady) return changeQueue('add', { mode });
    status(runId ? "上一次任务还在运行" : "正在提交，请稍候");
    return;
  }
  if (state.queueSaving) return status('正在确认追加消息，请稍候');
  // 切换会话在途：禁止提交，避免响应竞态换错身份。
  if (switching) { status("正在切换会话，请稍候"); return; }
  // P076：仅 trim 判空；POST 与气泡显示用原文（首行 tab/末尾空格/空行不破坏）。
  if (executingCommand) return status('正在执行命令，请稍候');
  if (state.draft.startsWith('/') && !state.draft.startsWith('//')) return runCommand(state.draft);
  const prompt = state.draft.startsWith('//') ? state.draft.slice(1) : state.draft;
  const pendingAttachments = state.attachments.map(a => ({ ...a }));
  if (!prompt.trim() && !pendingAttachments.length) return;
  if (!state.connection) {
    if (state.connections.length) return status('当前模型已不可用，请重新选择。草稿已保留');
    status('请在设置中启用聊天模型，草稿已保留');
    manageModels();
    return;
  }
  // P075：保存本次提交的原始未 trim 草稿与待发附件（仅内存），version 记录提交时刻的编辑计数。
  submitDraft = {
    text: state.draft,
    version: inputEditVersion,
    attachments: pendingAttachments,
    attachmentVersion: attachmentEditVersion,
  };
  // P077：有效提交一开始就作废旧的启动恢复——即使本次提交随后失败，迟到的旧 GET 也不得覆盖。
  conversationVersion += 1;
  state.busy = true;
  terminalSeen = false;
  // 提交一开始就清掉旧的活动身份：恢复失败残留的编号不得在提交在途时被停止命中。
  runId = null;
  const payloadAttachments = pendingAttachments.map(({id}) => ({kind:'upload',id}));
  const submitted = store.begin(prompt, pendingAttachments);
  let body = null;
  try {
    body = await api(routes.runs, {
      method: "POST",
      body: JSON.stringify({
        prompt,
        session: state.session,
        ...(state.connection ? { connection: state.connection } : {}),
        ...(payloadAttachments.length ? { attachments: payloadAttachments } : {}),
      }),
    });
  } catch (error) {
    // 网络异常：不假称已发送、不自动重发，把发送键交还给用户。
    // 停止意图随这次提交一起作废：没有任务编号可兑现，留着会误伤下一次提交。
    restoreSubmitDraft();
    state.busy = false;
    stopIntent = false;
    notify("chat");
    status(`发送失败：${describeError(error)}。重发前请先核实上一条是否已运行，避免重复写入`);
    return;
  }
  if (!body?.runId) {
    restoreSubmitDraft();
    state.busy = false;
    stopIntent = false;
    notify("chat");
    status("发送失败：宿主没有返回任务编号。重发前请先核实上一条是否已运行，避免重复写入");
    return;
  }
  submitDraft = null;
  runId = body.runId;
  submitted.runId = runId;
  resetQueue(runId);
  state.runningSessions.add(state.session);
  void refreshSessions();
  rememberTitle(state.session, prompt || pendingAttachments[0]?.name || "");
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
const cwdEl = document.getElementById("currentCwd");
let listRevision = 0;
const selectedWorkspace = () => state.workspaces.find(w => w.id === state.selected);
function note(text, failed = false) {
  Object.assign(state, { note: text, failed });
  notify('workspace');
}
function showCwd() {
  const group = state.workspaces.find(w => w.sessionIds.includes(state.session));
  const cwd = sessionCwds.get(state.session) || group?.path || state.defaultCwd;
  const missing = state.workspaces.some(w => w.path === cwd && w.status === "missing-dir");
  cwdEl.title = cwd;
  cwdEl.textContent = `${missing ? "目录不可用" : "当前目录"} · ${cwd || "未指定"}`;
  cwdEl.classList.toggle("missing", missing);
}
let highlightTimer = null;
function highlightWorkspace(id) {
  if (highlightTimer !== null && typeof window !== "undefined") window.clearTimeout?.(highlightTimer);
  state.highlightWorkspace = id || "";
  notify('workspace', 'sessions');
  if (id && typeof window !== "undefined" && typeof window.setTimeout === "function") {
    highlightTimer = window.setTimeout(() => {
      if (state.highlightWorkspace === id) {
        state.highlightWorkspace = "";
        notify('workspace', 'sessions');
      }
      highlightTimer = null;
    }, 2600);
  }
}
function setSearchOpen(open) {
  state.searchOpen = !!open;
  if (!state.searchOpen && state.search) {
    state.search = "";
    renderSessionList();
  }
  notify('workspace');
}
function setSidebarSearch(value) {
  state.search = typeof value === "string" ? value : "";
  notify('workspace', 'sessions');
}
function setSort(sortBy) {
  if (sortBy !== 'recent' && sortBy !== 'name') return;
  state.sortBy = sortBy;
  try { window.localStorage?.setItem('vsh.sidebar.sort', sortBy); } catch {}
  notify('workspace', 'sessions');
}
function setFilter(filterBy) {
  if (filterBy !== 'all' && filterBy !== 'nonempty') return;
  state.filterBy = filterBy;
  try { window.localStorage?.setItem('vsh.sidebar.filter', filterBy); } catch {}
  notify('workspace', 'sessions');
}
function syncSessionMetadata(list) {
  if (!Array.isArray(list)) return;
  const seen = new Set();
  for (const row of list) {
    if (!row?.id) continue;
    seen.add(row.id);
    if (row.cwd) sessionCwds.set(row.id, row.cwd);
    if (row.createdAt) sessionDates.set(row.id, row.createdAt);
    if (row.updatedAt) sessionUpdated.set(row.id, row.updatedAt);
    else if (row.createdAt && !sessionUpdated.has(row.id)) sessionUpdated.set(row.id, row.createdAt);
    if (typeof row.title === "string" && row.title.trim()) sessionTitles.set(row.id, row.title.trim());
    else sessionTitles.delete(row.id);
    if (Object.prototype.hasOwnProperty.call(row, "workspaceId")) sessionGroups.set(row.id, row.workspaceId ?? null);
  }
  for (const id of [...sessionGroups.keys()]) if (!seen.has(id)) sessionGroups.delete(id);
  for (const id of [...sessionTitles.keys()]) if (!seen.has(id)) sessionTitles.delete(id);
  for (const id of [...sessionUpdated.keys()]) if (!seen.has(id)) sessionUpdated.delete(id);
}

// 统一深色模态框（重命名、确认移除/删除、目录选择器不可用时的手动路径降级）。
const wsModal = document.getElementById("wsModal");
const wsModalForm = document.getElementById("wsModalForm");
const wsModalTitle = document.getElementById("wsModalTitle");
const wsModalMessage = document.getElementById("wsModalMessage");
const wsModalFields = document.getElementById("wsModalFields");
const wsModalError = document.getElementById("wsModalError");
const wsModalCancel = document.getElementById("wsModalCancel");
const wsModalConfirm = document.getElementById("wsModalConfirm");
let activeModal = null;
function closeModal() {
  if (!wsModal) return;
  activeModal = null;
  if (wsModalError) { wsModalError.hidden = true; wsModalError.textContent = ""; }
  try { if (wsModal.open) wsModal.close(); } catch { wsModal.removeAttribute?.("open"); }
}
function showModalError(text) {
  if (!wsModalError) return;
  wsModalError.textContent = text || "";
  wsModalError.hidden = !text;
}
function openModal({ title, message = "", fields = [], confirmText = "确定", danger = false, onSubmit }) {
  if (!wsModal || !wsModalForm || !wsModalFields || typeof wsModal.showModal !== "function") return;
  wsModalTitle.textContent = title;
  if (message) {
    wsModalMessage.textContent = message;
    wsModalMessage.hidden = false;
  } else {
    wsModalMessage.textContent = "";
    wsModalMessage.hidden = true;
  }
  wsModalFields.replaceChildren();
  const inputs = new Map();
  for (const f of fields) {
    const label = document.createElement("label");
    label.className = "ws-modal-field";
    label.textContent = f.label;
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.name = f.name;
    input.value = f.value ?? "";
    if (f.placeholder) input.placeholder = f.placeholder;
    if (f.required) input.required = true;
    label.appendChild(input);
    wsModalFields.appendChild(label);
    inputs.set(f.name, input);
  }
  wsModalConfirm.textContent = confirmText;
  wsModalConfirm.classList.toggle("danger", !!danger);
  wsModalConfirm.classList.toggle("primary", !danger);
  showModalError("");
  activeModal = { inputs, onSubmit, busy: false };
  wsModal.showModal();
  const first = inputs.values().next().value;
  if (first) { first.focus(); first.select?.(); }
  else wsModalConfirm.focus();
}
wsModalCancel?.addEventListener("click", closeModal);
wsModal?.addEventListener("cancel", () => { activeModal = null; });
wsModalForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeModal || activeModal.busy) return;
  const ctx = activeModal;
  const values = {};
  for (const [k, el] of ctx.inputs) values[k] = el.value;
  ctx.busy = true;
  wsModalConfirm.disabled = true;
  showModalError("");
  try {
    const ok = await ctx.onSubmit(values, showModalError);
    if (ok !== false && activeModal === ctx) closeModal();
  } catch (error) {
    showModalError(describeError(error));
  } finally {
    ctx.busy = false;
    wsModalConfirm.disabled = false;
  }
});

function promptAddWorkspace(reason = "") {
  openModal({
    title: "添加工作区",
    message: reason || "填写本机已有文件夹的绝对路径，名称留空则默认使用文件夹名。",
    fields: [
      { name: "path", label: "文件夹绝对路径", placeholder: "例如 D:\\Projects\\App", required: true },
      { name: "title", label: "显示名称（可选）", placeholder: "默认使用文件夹名" },
    ],
    confirmText: "添加",
    async onSubmit(values, setErr) {
      const res = await manageWorkspace("create", { path: values.path, title: values.title });
      if (!res?.ok) { setErr(res?.error || "添加失败"); return false; }
      return true;
    },
  });
}
function promptRenameWorkspace(w) {
  if (!w) return;
  openModal({
    title: "重命名工作区",
    fields: [{ name: "title", label: "工作区名称", value: w.title, required: true }],
    confirmText: "保存",
    async onSubmit(values, setErr) {
      const next = (values.title ?? "").trim();
      if (!next) { setErr("请输入工作区名称"); return false; }
      const res = await manageWorkspace("rename", { id: w.id, title: next });
      if (!res?.ok) { setErr(res?.error || "重命名失败"); return false; }
      return true;
    },
  });
}
function promptRemoveWorkspace(w) {
  if (!w) return;
  openModal({
    title: `移除工作区「${w.title}」？`,
    message: `路径：${w.path}\n仅移除工作区记录，不删除磁盘文件和会话；原会话将归入「未分组」。`,
    confirmText: "移除",
    danger: true,
    async onSubmit(_values, setErr) {
      const res = await manageWorkspace("delete", { id: w.id });
      if (!res?.ok) { setErr(res?.error || "移除失败"); return false; }
      return true;
    },
  });
}
function promptRenameSession(id, currentName) {
  if (!id) return;
  openModal({
    title: "重命名会话",
    fields: [{ name: "title", label: "会话名称", value: currentName || "", required: true }],
    confirmText: "保存",
    async onSubmit(values, setErr) {
      const next = (values.title ?? "").trim();
      if (!next) { setErr("请输入会话名称"); return false; }
      const res = await manageSession("rename", id, { title: next });
      if (!res?.ok) { setErr(res?.error || "重命名失败"); return false; }
      return true;
    },
  });
}
function promptDeleteSession(id, currentName) {
  if (!id) return;
  openModal({
    title: `删除会话「${currentName || id}」？`,
    message: "将永久删除该会话的对话记录与历史，无法恢复。",
    confirmText: "删除",
    danger: true,
    async onSubmit(_values, setErr) {
      const res = await manageSession("delete", id);
      if (!res?.ok) { setErr(res?.error || "删除失败"); return false; }
      return true;
    },
  });
}

function showSelection() {
  notify('workspace');
}
function syncWorkspaces(items, choice = state.selected) {
  if (Array.isArray(items)) state.workspaces = items;
  state.selected = state.workspaces.some(w => w.id === choice) ? choice : '';
  showSelection();
  showCwd();
}
function selectWorkspace(id) {
  if (id !== undefined) {
    if (state.managing || (id && !state.workspaces.some(w => w.id === id))) return;
    state.selected = id;
  }
  showSelection();
  note(selectedWorkspace()?.status === "missing-dir" ? "目录不可用，恢复后请刷新" : "");
}
async function pickAndCreateWorkspace() {
  if (!token || state.managing || switching) return;
  state.managing = true;
  note("正在打开目录选择器…");
  showSelection();
  let result;
  try {
    result = await api(routes.pickDir, {
      method: "POST",
      body: JSON.stringify({ defaultPath: selectedWorkspace()?.path || state.defaultCwd || undefined }),
    });
  } catch (error) {
    state.managing = false;
    showSelection();
    if (error?.code === "VSH_E_PICK_DIR_BUSY") return note(describeError(error), true);
    note("目录选择器暂不可用，请手动输入路径", true);
    promptAddWorkspace("系统目录选择器暂不可用，请填写本机已有文件夹的绝对路径。");
    return;
  }
  state.managing = false;
  showSelection();
  if (!result || result.status === "cancelled") {
    note("");
    return;
  }
  if (result.status === "unavailable") {
    note(result.reason || "系统目录选择器暂不可用", true);
    promptAddWorkspace(result.reason || "系统目录选择器暂不可用，请填写本机已有文件夹的绝对路径。");
    return;
  }
  if (result.status === "selected" && result.path) {
    await manageWorkspace("create", { path: result.path, title: "" });
  }
}
async function manageWorkspace(action, fields = {}) {
  if (!['create', 'rename', 'delete', 'reveal'].includes(action)) return { ok: false };
  if (!token || state.managing || switching) return { ok: false };
  const targetId = fields.id ?? state.selected;
  const w = targetId ? state.workspaces.find(item => item.id === targetId) : selectedWorkspace();
  state.title = fields.title ?? state.title;
  state.path = fields.path ?? state.path;
  const title = (fields.title ?? state.title).trim();
  const path = (fields.path ?? state.path).trim();
  if (action === "create" && !path) {
    const msg = "请输入已有目录的绝对路径";
    note(msg, true);
    return { ok: false, error: msg };
  }
  if (action !== "create" && !w) return { ok: false };
  if (action === "rename" && !title) {
    const msg = "请输入新名称";
    note(msg, true);
    return { ok: false, error: msg };
  }
  const payload = action === "create" ? { action, path, title: title || undefined }
    : { action, id: w.id, title: action === "rename" ? title : undefined };
  state.managing = true;
  showSelection();
  try {
    const result = await api(routes.workspaces, { method: "POST", body: JSON.stringify(payload) });
    if (!Array.isArray(result?.workspaces)) throw new Error("未收到工作区列表");
    listRevision++;
    const nextChoice = action === "delete" ? (state.selected === w.id ? "" : state.selected) : (result.workspaceId ?? w?.id);
    syncWorkspaces(result.workspaces, nextChoice);
    if (action === "delete") await refreshSessions();
    else renderSessionList();
    state.title = "";
    if (action === "create") state.path = "";
    if (action === "create" && result.duplicate && result.workspaceId) {
      highlightWorkspace(result.workspaceId);
      note("该目录已在工作区中");
      return { ok: true, duplicate: true, workspaceId: result.workspaceId };
    }
    if (action === "create" && result.workspaceId) highlightWorkspace(result.workspaceId);
    note(action === "create" ? "已添加工作区"
      : action === "delete" ? "已移除，原会话归入「未分组」"
      : action === "reveal" ? "已在文件管理器中打开"
      : "已重命名工作区");
    return { ok: true, workspaceId: result.workspaceId };
  } catch (error) {
    const msg = describeError(error);
    note(msg, true);
    return { ok: false, error: msg };
  } finally {
    state.managing = false;
    showSelection();
  }
}
async function manageSession(action, id, payload = {}) {
  if (!['rename', 'move', 'delete'].includes(action) || !id) return { ok: false };
  if (!token || state.managing || switching) return { ok: false };
  if (action === "rename" && !(payload.title ?? "").trim()) return { ok: false, error: "请输入会话名称" };
  state.managing = true;
  try {
    const result = await api(routes.session(id), {
      method: "POST",
      body: JSON.stringify({ action, ...payload }),
    });
    listRevision++;
    if (Array.isArray(result?.activity)) {
      state.runningSessions = new Set(result.activity.map(item => item.session));
      for (const sid of pendingSessions) if (sid !== state.session) pendingSessions.delete(sid);
      for (const item of result.activity) if (item.pending && item.session !== state.session) pendingSessions.add(item.session);
    }
    if (Array.isArray(result?.sessions)) state.sessionIds = result.sessions;
    syncSessionMetadata(result?.metadata);
    syncWorkspaces(result?.workspaces);
    if (action === "delete" && state.session === id) {
      conversationVersion += 1;
      source?.close(); source = null;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      retryTimer = null;
      runId = null;
      state.busy = stopIntent = terminalSeen = canceling = false;
      state.messages = [];
      state.hint = true;
      state.draft = "";
      state.session = "";
      resetSessionPanels();
      resetQueue(null);
      try { window.sessionStorage.removeItem(STORE_KEY); window.sessionStorage.removeItem(SESSION_KEY); } catch {}
      store.history([]);
      showCwd();
      status("会话已删除");
    }
    renderSessionList();
    note(action === "rename" ? "已重命名会话" : action === "move" ? (payload.workspaceId ? "已移动到目标工作区" : "已移至「未分组」") : "已删除会话");
    return { ok: true };
  } catch (error) {
    const msg = describeError(error);
    note(msg, true);
    return { ok: false, error: msg };
  } finally {
    state.managing = false;
  }
}
// 仅在目标读取成功后交接视图。运行归宿主管理，切走不取消，也不为后台会话占用 SSE。
const drafts = new Map();
let restoringRun = false;
function navigationBlocked() {
  if (restoringRun || (state.busy && !runId) || state.queueSaving) {
    status('正在确认任务状态，请稍候再切换');
    return true;
  }
  return false;
}
function enterSession(id, fresh = false) {
  if (state.draft && !executingCommand) drafts.set(state.session, state.draft);
  else drafts.delete(state.session);
  state.draft = drafts.get(id) ?? '';
  inputEditVersion++;
  source?.close(); source = null;
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = null;
  streamInterrupted = streamReconnected = streamDead = false;
  streamRetries = lastSeq = 0;
  state.busy = stopIntent = terminalSeen = canceling = storeFailure = false;
  runId = null;
  if (state.session !== id) clearAttachments();
  state.session = id;
  resetSessionPanels();
  resetQueue(null);
  void refreshPi();
  restoreModel(fresh);
  void inspectSession();
  try {
    window.sessionStorage.removeItem(STORE_KEY);
    window.sessionStorage.setItem(SESSION_KEY, id);
  } catch { storeFailure = true; paintConnection(); }
}
async function createSession(targetWorkspaceId) {
  if (navigationBlocked()) return;
  if (switching) { status("正在切换会话，请稍候"); return; }
  const explicitId = typeof targetWorkspaceId === "string" && targetWorkspaceId ? targetWorkspaceId : undefined;
  const w = explicitId ? state.workspaces.find(item => item.id === explicitId) : selectedWorkspace();
  if (state.managing || (explicitId && !w) || w?.status === "missing-dir") {
    return note("暂时无法新建，请检查工作区目录", true);
  }
  conversationVersion += 1; // P077：新建即作废旧的启动恢复
  switching = true;
  try {
    const result = await api(routes.sessions, { method: "POST", body: JSON.stringify({ workspaceId: w?.id }) });
    if (!result?.session?.id) throw new Error("未取得会话编号");
    enterSession(result.session.id, true);
    listRevision++;
    sessionDates.set(state.session, result.session.createdAt);
    sessionUpdated.set(state.session, result.session.updatedAt || result.session.createdAt);
    sessionCwds.set(state.session, result.session.cwd || w?.path || state.defaultCwd);
    sessionGroups.set(state.session, w?.id ?? null);
    if (w) {
      state.selected = w.id;
      if (!w.sessionIds.includes(state.session)) w.sessionIds.unshift(state.session);
    }
    showCwd();
  } catch (error) {
    status(`新建失败：${describeError(error)}`);
    return;
  } finally { switching = false; }
  store.history([]);
  state.search = '';
  status(`新会话 ${state.session} 已就绪`);
  // 新会话身份立即可见：把新编号插到列表并高亮，不必等下一次刷新。
  if (!state.sessionIds.includes(state.session)) state.sessionIds = [state.session, ...state.sessionIds];
  renderSessionList();
}

// ---- S03（task-30）：会话列表与续聊（中文页面可选回、续聊） ----

function messageText(m) {
  return (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}
function messageAttachments(m) {
  const out = [];
  for (const b of m.content ?? []) {
    if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      out.push({ kind: "image", name: b.name || "image", mimeType: b.mimeType, data: b.data, bytes: b.bytes });
    } else if (b.type === "attachment" && typeof b.name === "string") {
      out.push({ kind: b.uploadId && b.mimeType.startsWith('image/')?'image':'file', id:b.uploadId, name: b.name, mimeType: b.mimeType || "text/plain", text: b.text, bytes: b.bytes });
    }
  }
  return out;
}
// switching：切换会话在途——禁止提交与并发切换，响应竞态不得换错身份（QA 退修）。
let switching = false;
async function openSession(id) {
  if (switching) return;
  if (navigationBlocked()) return;
  switching = true;
  try {
    // 手动打开优先走快照接口（messages + runs + previews 一次取齐）。
    // 只在「路由不存在」（404/405，老宿主）或应答缺 messages 数组（形状不对）时回退原
    // history 接口；其他非 2xx（如 5xx）说明宿主不健康，直接按读取失败处理，不追加第二次请求。
    let data = null;
    let fallback = false;
    try {
      const snapRes = await raw(routes.snapshot(id));
      if (snapRes.ok) {
        const snap = await snapRes.json();
        if (snap && Array.isArray(snap.messages)) data = snap;
        else fallback = true;
      } else if (snapRes.status === 404 || snapRes.status === 405) {
        fallback = true;
      } else {
        status(`会话 ${id} 读取失败`);
        return;
      }
    } catch {
      fallback = true;
    }
    if (fallback) {
      const res = await raw(routes.session(id));
      if (!res.ok) { status(`会话 ${id} 读取失败`); return; }
      data = await res.json();
    }
    // 成功后才切换身份；清旧 run 缓存（活动身份、续传游标、消息节点）。
    // P077：切换成功即作废旧恢复——重开同 ID 也要拿到较新快照；失败不 +1，原会话恢复不丢。
    conversationVersion += 1;
    enterSession(id);
    if (data.session?.cwd) sessionCwds.set(id, data.session.cwd);
    showCwd();
    const latest = data.runs?.at(-1);
    resetQueue(latest?.runId, latest?.queue);
    loadHistory(data.messages ?? []);
    rememberHistory(id, data.messages ?? []);
    status(`已恢复会话 ${id}，可继续发送`);
    // 快照里遗留的待审请求也要亮出来（待审必须可见）；事件流里的重复投递按 requestId 归一。
    // 预览取自快照 previews，一次取齐，不再对每条待审额外 GET preview。
    for (const run of data.runs ?? []) {
      if (toolDetails) for (const item of run.events ?? []) toolDetails.accept(item.event);
      for (const request of run.pending ?? []) requestApproval(request, (data.previews ?? {})[request.id]);
    }
    if ((data.runs ?? []).some(run => run.pending?.length)) pendingSessions.add(id);
    else pendingSessions.delete(id);
    // 快照里有未完成任务：收养其身份与游标，从末位续传（与刷新恢复同形），不重新提交。
    // 全部终态就保持空闲，可继续发送。
    const active = (data.runs ?? []).filter((run) => !["succeeded", "failed", "cancelled"].includes(run.status)).pop();
    if (active) {
      state.runningSessions.add(id);
      runId = active.runId;
      state.busy = true;
      resetQueue(runId, active.queue);
      // 已完成消息由历史提供；尚未结束的流式消息只有事件前缀，续传前先补齐。
      const unfinished = new Set();
      for (const { event } of active.events ?? []) {
        if (event.type === "message_start") unfinished.add(event.messageId);
        if (event.type === "message_end") unfinished.delete(event.messageId);
      }
      for (const item of active.events ?? []) {
        if (unfinished.has(item.event.messageId) || ['queue_consumed','tool_requested','tool_finished','file_change','authorization_required','authorization_decided'].includes(item.event.type)) render(item, true);
      }
      lastSeq = active.lastSeq;
      writeStore(active.runId);
      openStream(runId, lastSeq);
      status(`已恢复会话 ${id}，任务进行中，可停止`);
    }
  } catch {
    status(`会话 ${id} 读取失败`);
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
    const res = await raw(routes.session(state.session));
    if (!res.ok) return;
    const data = await res.json();
    if (conversationVersion !== viewVersion) return;
    const msgs = data.messages ?? [];
    if (!msgs.length) return;
    loadHistory(msgs);
    rememberHistory(state.session, msgs);
  } catch {
    /* 替身/离线环境静默 */
  }
}
async function refreshSessions() {
  try {
    const revision = ++listRevision;
    const res = await raw(routes.sessions);
    if (!res.ok) return;
    const data = await res.json();
    if (revision !== listRevision) return;
    if (Array.isArray(data.activity)) {
      state.runningSessions = new Set(data.activity.map(item => item.session));
      for (const id of pendingSessions) if (id !== state.session) pendingSessions.delete(id);
      for (const item of data.activity) if (item.pending && item.session !== state.session) pendingSessions.add(item.session);
    }
    state.sessionIds = data.sessions ?? [];
    syncSessionMetadata(data.metadata);
    syncWorkspaces(data.workspaces);
  } catch { /* 替身/离线环境静默 */ }
  renderSessionList();
}
function loadHistory(messages) {
  store.history(messages.map(({ role, runId, stopReason, runStatus, content, addition, id, previousReply }) => ({
    role, runId, stopReason, runStatus, addition, id, previousReply,
    text: messageText({ content }),
    attachments: messageAttachments({ content }),
  })));
}
// 标题仅在当前页面内存中生成，不把对话正文写入浏览器存储。
function rememberTitle(id, text) {
  if (!titles.has(id) && text.trim()) titles.set(id, Array.from(text.trim().replace(/\s+/g, " ")).slice(0, 32).join(""));
}
function rememberHistory(id, messages) {
  const first = messages.find(m => m.role === "user");
  if (first) {
    const label = messageText(first) || messageAttachments(first)[0]?.name || "";
    rememberTitle(id, label);
  }
  renderSessionList();
}
function renderSessionList() { notify('sessions'); }
function stopRun() {
  if (!runId) {
    if (state.busy) {
      stopIntent = true;
      status("正在提交，停止将在任务建立后立即生效");
    }
    return;
  }
  requestStop(runId);
}

document.querySelector(".audit summary")?.addEventListener("click", async () => {
  try {
    const body = await api(routes.egress);
    egressBox.textContent =
      (body?.egress ?? [])
        .map((row) => `${row.at.slice(11)} ${row.outcome.padEnd(16)} ${row.host}:${row.port}${row.path}`)
        .join(EOL) || "（无记录）";
  } catch (error) {
    egressBox.textContent = `出口记录读取失败：${describeError(error)}`;
  }
});

function describeConnection() {
  const selected = state.connections.find(c => c.id === state.connection);
  connectionSummary = selected ? `${modelLabel(selected)} · ${new URL(selected.baseUrl).host}` : state.connections.length ? "当前模型已不可用，请重新选择" : "请在设置中添加并启用聊天模型";
  connLine.title = selected ? `${selected.id} · ${connectionSummary} · 凭据引用 ${selected.credentialRef}` : connectionSummary;
  paintConnection();
  notify('chat');
}
async function boot() {
  let body, remembered = false;
  try {
    body = await api(routes.bootstrap);
    if (!body?.token || !body.initialSessionId) throw new Error("初始化失败");
    token = body.token;
    if(body.policy)renderPolicy(body.policy);
    state.ready = true;
    state.readOnlyDemo = !!body.readOnlyDemo;
    notify('settings');
    showProfile(body);
    for (const { name, description, shortcut } of body.piCommands ?? []) {
      if (commands.get(name)) continue;
      commands.registerCommand(name, { description: `Pi · ${description}`, async handler(args, { session }) {
        const version = inputEditVersion;
        const result = await api(routes.piCommand, { method: 'POST', body: JSON.stringify({ session, name, args, connection: state.connection }) });
        if (result.connection && session === state.session && version === inputEditVersion) selectConnection(result.connection);
        if (result.destination && session === state.session && version === inputEditVersion) await openSession(result.destination);
        return result;
      } });
      if (shortcut) window.addEventListener('keydown', event => {
        if (event.isComposing || event.repeat || event.defaultPrevented || executingCommand || switching || state.busy || state.draft) return;
        const keys = shortcut.split('+');
        if (keys.pop() !== event.key.toLowerCase() || ['ctrl','alt','meta','shift'].some(k => keys.includes(k) !== !!event[k+'Key'])) return;
        event.preventDefault(); void runCommand('/' + name);
      });
    }
    state.session = body.initialSessionId;
    state.defaultCwd = body.defaultCwd ?? "";
    syncWorkspaces(body.workspaces);
    try {
      const stored = window.sessionStorage.getItem(SESSION_KEY);
      if (stored && /^web-[a-z0-9]+-[a-z0-9]+$/i.test(stored)) {
        state.session = stored;
        remembered = true;
      }
    } catch { /* 无本地存储时使用宿主分配的临时身份 */ }
  } catch (error) {
    connLine.textContent = "会话失效";
    status(`未连接：${describeError(error)}`);
    return;
  }
  updateConnections({connections:body.connections ?? [],defaultId:body.defaultId}, true);
  showCwd();
  for (const id of body.pendingSessions ?? []) pendingSessions.add(id);
  renderSessionList();

  // 刷新恢复：按本标签页 里的 runId + seq 向宿主续传事件，不重新提交任务。
  let stored = null;
  try {
    stored = JSON.parse(window.sessionStorage.getItem(STORE_KEY) ?? "null");
  } catch {}
  if (stored?.session && stored.session !== state.session) stored = null;
  if (!stored?.runId) {
    // 同一宿主仍存活时，干净浏览器可恢复唯一待审任务；有歧义时不擅自选择。
    const target = pendingSessions.has(state.session) ? state.session
      : !remembered && pendingSessions.size === 1 ? [...pendingSessions][0] : null;
    if (target) return openSession(target);
    if (pendingSessions.size) status("其他会话有待审批任务，请从会话列表选择");
    else try { window.sessionStorage.setItem(SESSION_KEY, state.session); } catch {}
    // 空闲启动：自动恢复上次会话的完整对话（不能只显示末轮）；空会话不无端切换。
    void restoreConversation();
    return;
  }
  // 恢复期间同样不许提交；每条提前退出的路径都要把状态放回去，别把页面锁死。
  state.busy = true;
  notify('chat');
  terminalSeen = false;
  runId = stored.runId;
  lastSeq = 0;
  let snapshot;
  try {
    restoringRun = true;
    snapshot = await api(routes.run(runId));
  } catch (error) {
    state.busy = false;
    // 恢复失败：活动身份一并清掉，残留的旧编号不得被停止命中。
    runId = null;
    status(`恢复失败：${describeError(error)}`);
    try {
      window.sessionStorage.removeItem(STORE_KEY);
    } catch {}
    return;
  } finally { restoringRun = false; }
  if (!snapshot?.events?.length && !snapshot?.queue?.length) {
    state.busy = false;
    notify('chat');
    // 空快照：无事可恢复，活动身份清掉后回到空闲恢复（完整对话；空会话不切换）。
    runId = null;
    void restoreConversation();
    return;
  }
  const running = snapshot.status && !['succeeded', 'failed', 'cancelled'].includes(snapshot.status);
  resetQueue(runId, snapshot.queue);
  state.queueReady = !!running;
  let terminalReason = null;
  for (const event of snapshot.events ?? []) {
    if (event.event?.type === "run_finished") terminalReason = event.event.reason ?? null;
    else render(event, true);
  }
  lastSeq = snapshot.events?.at(-1)?.seq ?? snapshot.lastSeq ?? 0;
  for (const request of snapshot.pending ?? []) requestApproval(request);
  if (running) {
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
  // 仅有后台运行时刷新清单，避免为每个会话常驻连接。
  const policyTimer=policyBadge&&window.setInterval?.(()=>{if(!document.hidden)void pollPolicy();},3500);
  const piTimer=piForm && window.setInterval?.(()=>{
    if (state.busy || executingCommand || piActive) void refreshPi();
  }, 650);
  let polling = false;
  const timer = window.setInterval?.(async () => {
    if (polling || pageClosing || ![...state.runningSessions].some(id => id !== state.session)) return;
    polling = true;
    try { await refreshSessions(); } finally { polling = false; }
  }, 2000);
  window.addEventListener('focus', () => { if (state.ready && !pageClosing) void refreshSessions(); });
  window.addEventListener("pagehide", event => {
    if (!event?.persisted) { window.clearInterval?.(timer); if(policyTimer)window.clearInterval?.(policyTimer); if(piTimer) window.clearInterval?.(piTimer); }
    if (!event?.persisted) {
      for (const cleanup of disposers) cleanup?.();
      ui.dispose();
    }
    pageClosing = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    source?.close();
    source = null;
  });
}

const ui = createUiPlugins(store, {
  workspace: {
    select: selectWorkspace, manage: manageWorkspace, createSession,
    pickAndCreate: pickAndCreateWorkspace,
    promptAdd: promptAddWorkspace,
    setSearchOpen, search: setSidebarSearch, setSort, setFilter,
    edit({ title, path }) { state.title = title; state.path = path; notify('workspace'); },
  },
  sessions: {
    open: openSession, createSession, search: setSidebarSearch,
    pickAndCreate: pickAndCreateWorkspace,
    manageWorkspace, manageSession,
    promptRenameWorkspace, promptRemoveWorkspace,
    promptRenameSession, promptDeleteSession,
  },
  chat: {
    submit, changeQueue, extractDraft, stop: stopRun, commands: commands.list,
    addAttachments, removeAttachment, clearAttachments, notifyStatus: status,
    choices(name) {
      if (name === 'model') return state.connections.map(c => ({ value: c.id, description: modelLabel(c) + (c.displayName && c.displayName !== c.modelId ? ` (${c.modelId})` : '') }));
      if (name === 'resume') return Array.from(store.snapshots.sessions().names, ([value, description]) => ({ value, description }));
      return [];
    },
    dismiss() { state.commandOutput = ""; notify("chat"); },
    edit(text) { state.commandOutput = ""; state.draft = text; inputEditVersion++; notify('chat'); },
    follow(value) { state.follow = value; },
    connect: selectConnection, manageModels,
  },
  approval: { decide: approval.decide },
  settings: {
    providers: () => api(routes.providers),
    discover: fields => api(routes.discover, { method: 'POST', body: JSON.stringify(fields) }),
    async change(fields) {
      const result = await api(routes.providers, { method: 'POST', body: JSON.stringify(fields) });
      if (!Array.isArray(result?.connections)) throw new Error('未收到更新后的连接列表，请重新打开设置核对');
      updateConnections(result);
      try { localStorage.setItem('vsh.providers.changed', String(result.revision)); } catch {}
      return result;
    },
    describeError,
  },
});
window.VoidSH = Object.freeze({ ...ui.api, registerCommand: commands.registerCommand,
  ...(typeof registerSettingsPage === 'function' ? { registerSettingsPage } : {}) });
window.addEventListener('storage', async event => {
  if (!state.ready || event.key !== 'vsh.providers.changed') return;
  try {
    const result = await api(routes.providers);
    if (Array.isArray(result.connections)) updateConnections(result);
  } catch { status('模型配置已变更，暂时无法同步，请重载资源'); }
});
const disposers = ui.api.list().map(({ slot }) => builtinViews.get(slot).setup?.(ui.api, store));
void refreshSessions();
boot();
})();
