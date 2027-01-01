// 同源通信边界。写请求从当前页面取令牌，事件流使用同源 Cookie。
function createHostClient(getToken) {
  const routes = {
    plugins:'/api/plugins',
    policy:'/api/plugins/policy',
    actions:id=>`/api/sessions/${encodeURIComponent(id)}/actions`,
    context:id=>`/api/sessions/${encodeURIComponent(id)}/context`,
    diagnostics:id=>`/api/sessions/${encodeURIComponent(id)}/diagnostics`,
    bootstrap: '/api/bootstrap',
    connections: '/api/connections',
    legacySession: '/api/session',
    profiles: '/api/profiles/switch',
    reload: '/api/resources/reload',
    piCommand: '/api/pi/command',
    runs: '/api/runs',
    pickDir: '/api/workspaces/pick-dir',
    workspaces: '/api/workspaces',
    sessions: '/api/sessions',
    egress: '/api/egress',
    providers: '/api/settings/providers',
    discover: '/api/settings/discover',
    attachments: '/api/attachments',
    approval: id => `/api/authorizations/${encodeURIComponent(id)}`,
    preview: id => `/api/authorizations/${encodeURIComponent(id)}/preview`,
    queue: id => `/api/runs/${encodeURIComponent(id)}/queue`,
    cancel: id => `/api/runs/${encodeURIComponent(id)}/cancel`,
    run: id => `/api/runs/${encodeURIComponent(id)}`,
    snapshot: id => `/api/sessions/${encodeURIComponent(id)}/snapshot`,
    session: id => `/api/sessions/${encodeURIComponent(id)}`,
    attachment: id => `/api/attachments/${encodeURIComponent(id)}`,
    piRequests: id => `/api/sessions/${encodeURIComponent(id)}/pi/requests`,
    piAnswer: (id,request) => `/api/sessions/${encodeURIComponent(id)}/pi/requests/${encodeURIComponent(request)}`,
    events: id => `/api/runs/${encodeURIComponent(id)}/events`,
  };
  function raw(path, options = {}) {
    if (!path.startsWith('/api/')) throw new Error('仅支持宿主接口');
    return fetch(path, {...options, redirect:'error', credentials:'same-origin'});
  }
  function events(id, since) { return new EventSource(routes.events(id) + '?since=' + since); }
  async function api(path, options = {}) {
    const response = await raw(path, {
      ...options,
      headers: { "content-type": "application/json", "x-vsh-token": getToken(), ...(options.headers ?? {}) },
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
      VSH_E_MODEL_REQUIRED: '请先在设置中启用聊天模型',
      VSH_E_HOST_UNAUTHENTICATED: "本地会话已失效，刷新页面重新取得令牌",
      VSH_E_HOST_ORIGIN_REJECTED: "请求来源被宿主拒绝",
      VSH_E_WORKSPACE_INVALID: "工作区目录无效或不可用，请核对目录并刷新",
      VSH_E_PICK_DIR_BUSY: "目录选择对话框已打开，请先完成选择",
      VSH_E_REVEAL_FAILED: "无法打开系统文件管理器",
      VSH_E_SESSION_BUSY: "会话有进行中的任务，请等待结束或先停止",
      VSH_E_SESSION_INVALID: "会话操作参数无效",
      VSH_E_SESSION_NOT_FOUND: "该会话已不存在",
      VSH_E_RUN_NOT_FOUND: "这个任务已经不在宿主里了",
    };
    const label = labels[error?.code];
    if (label) return label;
    return error?.code ? `${error.code}：${error.message}` : (error?.message ?? "网络不可用");
  }
  return {api,raw,events,routes,describeError};
}

// 请求随页面存活，视图替换不会重取预览或重发决定。
function approvalCommands({ routes, api, store, describeError, reveal }) {
  const { state, notify, status } = store;
  const current = row => state.approvals.get(row.id) === row && !row.settled;
  const preview = text => typeof text === 'string' && text !== ''
    ? `内容预览：\n${text}` : '内容预览：不可用（已决定或已过期）';
  async function request(request, text) {
    const row = store.requestApproval(request, text === undefined ? '内容预览：加载中…' : preview(text));
    if (!row) return;
    reveal();
    if (text !== undefined) return;
    try {
      const reply = await api(routes.preview(request.id));
      if (!current(row)) return;
      row.preview = preview(reply?.preview);
    } catch {
      if (!current(row)) return;
      row.preview = '内容预览：不可用（获取失败）';
    }
    store.setToolPreview(request, row.preview);
    notify('approval');
  }
  async function decide(id, decision) {
    const row = state.approvals.get(id);
    if (!row || row.disabled || !['approved', 'denied'].includes(decision)) return;
    row.disabled = true;
    notify('approval');
    try {
      const reply = await api(routes.approval(id), { method: 'POST', body: JSON.stringify({ decision }) });
      if (!current(row)) return;
      // 受理并非定案，仅宿主事件可以写入最终决定。
      if (reply?.decided === true) return status('决定已提交，等待宿主确认');
      status('决定未受理：请求可能已被决定或已过期，以事件流为准（可重试）');
    } catch (error) {
      if (!current(row)) return;
      status(`决定提交失败：${describeError(error)}（可重试）`);
    }
    row.disabled = false;
    notify('approval');
  }
  return { request, decide };
}
