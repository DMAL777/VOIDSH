// 单页内存状态。事件、历史和用户动作写入这里，视图只拿快照；无视图时照常消费事件。
function createStore() {
  let savedSort = 'recent', savedFilter = 'all';
  try {
    const s = globalThis.localStorage?.getItem('vsh.sidebar.sort');
    const f = globalThis.localStorage?.getItem('vsh.sidebar.filter');
    if (s === 'recent' || s === 'name') savedSort = s;
    if (f === 'all' || f === 'nonempty') savedFilter = f;
  } catch {}
  const state = {
    session: '', sessionIds: [], runningSessions: new Set(), pendingSessions: new Set(),
    sessionDates: new Map(), sessionUpdated: new Map(), sessionTitles: new Map(), sessionGroups: new Map(), titles: new Map(),
    sessionCwds: new Map(), search: '', searchOpen: false, sortBy: savedSort, filterBy: savedFilter,
    workspaces: [], selected: '', highlightWorkspace: '', defaultCwd: '', managing: false,
    note: '', failed: false, ready: false, title: '', path: '',
    queue: [], queueReady: false, queueSaving: false, queueError: '',
    busy: false, commandOutput: '', draft: '', attachments: [], status: '空闲', connection: '', defaultId: '', connections: [], readOnlyDemo: false,
    follow: true, focus: 0, messages: [], hint: true, approvals: new Map(),
  };
  const blocks = new Map(), calls = new Map(), listeners = new Map();
  let serial = 0;
  function subscribe(name, fn) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    const group = listeners.get(name);
    group.add(fn);
    return () => group.delete(fn);
  }
  function notify(...names) {
    for (const name of names) for (const fn of [...(listeners.get(name) ?? [])]) {
      try { fn(); } catch (error) { console.error('视图更新失败', error); }
    }
  }
  function sessionName(id) {
    const custom = state.sessionTitles.get(id);
    if (custom) return custom;
    const date = state.sessionDates.get(id);
    if (!date) return state.titles.get(id) || id;
    const stamp = new Date(date).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
    return state.titles.get(id) || `会话 · ${stamp} · ${id.slice(-4)}`;
  }
  const workspaces = () => state.workspaces.map(w => ({ ...w, sessionIds: [...w.sessionIds] }));
  const snapshots = {
    settings: () => ({ connection:state.connection, defaultId:state.defaultId, ready: state.ready, readOnlyDemo: state.readOnlyDemo }),
    workspace() {
      const { selected, defaultCwd, managing, note, failed, ready, title, path, search, searchOpen, sortBy, filterBy, highlightWorkspace } = state;
      return { selected, defaultCwd, managing, note, failed, ready, title, path, search, searchOpen, sortBy, filterBy, highlightWorkspace,
        hasSessions: state.sessionIds.length > 0, workspaces: workspaces() };
    },
    sessions() {
      const { session, sessionIds, pendingSessions, search, sortBy, filterBy, highlightWorkspace, managing, ready } = state;
      return { session, search, sortBy, filterBy, highlightWorkspace, managing, ready,
        sessionIds: [...sessionIds], workspaces: workspaces(),
        sessionDates: new Map(state.sessionDates),
        sessionUpdated: new Map(state.sessionUpdated),
        sessionGroups: new Map(state.sessionGroups),
        runningSessions: new Set(state.runningSessions),
        names: new Map(sessionIds.map(id => [id, sessionName(id)])),
        pendingSessions: new Set(pendingSessions) };
    },
    chat() {
      const { session, busy, draft, status, connection, connections, follow, focus, hint, messages, readOnlyDemo } = state;
      return { cwd:state.sessionCwds.get(session) || state.defaultCwd, queue: state.queue.map(item => ({ ...item })), queueReady: state.queueReady,
        queueSaving: state.queueSaving, queueError: state.queueError,
        commandOutput: state.commandOutput, session, busy, draft, attachments: state.attachments.map(a => ({ ...a })), status, connection, defaultId: state.defaultId, connections: connections.map(({ id, modelId, providerId, providerName, displayName }) => ({ id, modelId, providerId, providerName, displayName })),
        follow, focus, hint, readOnlyDemo, messages: messages.map(row => ({ ...row })) };
    },
    approval: () => Array.from(state.approvals.values(), row => JSON.parse(JSON.stringify(row))),
  };
  function status(text) {
    state.status = text;
    notify('chat');
  }
  function add(kind, text, fields = {}) {
    const row = { key: ++serial, kind, text, ...fields };
    state.messages.push(row);
    return row;
  }
  function block(id, kind, event) {
    if (!blocks.has(id)) blocks.set(id, add(kind, '', { revision: 0 }));
    const row = blocks.get(id);
    if (event) {
      row.runId = event.runId;
      if (kind === 'tool') row.callId = event.callId;
      else row.messageId = event.messageId;
    }
    row.revision++;
    return row;
  }
  function begin(prompt, attachments = []) {
    blocks.clear();
    calls.clear();
    state.hint = false;
    state.follow = true;
    state.draft = '';
    state.attachments = [];
    const saved = Array.isArray(attachments) && attachments.length ? attachments.map(a => ({ ...a })) : undefined;
    const row = add('msg user', prompt, saved ? { attachments: saved } : {});
    notify('chat');
    return row;
  }
  function consumed(runId, id) {
    return state.messages.some(row => row.addition && row.runId === runId && row.id === id);
  }
  function history(messages) {
    state.commandOutput = "";
    blocks.clear();
    calls.clear();
    state.messages = [];
    state.hint = false;
    state.follow = true;
    const valid = new Set(messages.filter(m => m.role === 'assistant' && m.text.trim()).map(m => m.runId));
    for (const { role, text, attachments, runStatus, stopReason, runId, id, addition, previousReply } of messages) {
      if (addition && consumed(runId, id)) continue;
      const last = state.messages.at(-1);
      if (addition && previousReply?.trim() && !(last?.role === 'assistant' && last.runId === runId && last.text === previousReply)) {
        add('msg history-message', previousReply, { role: 'assistant', runId, runStatus });
      }
      const noReply = role === 'user' && runId && runStatus === 'succeeded' && !valid.has(runId);
      const attField = Array.isArray(attachments) && attachments.length ? { attachments: attachments.map(a => ({ ...a })) } : {};
      add(role === 'assistant' ? 'msg history-message' : 'msg user history-message', text,
        { role, runId, runStatus, stopReason, noReply, id, addition, ...attField });
    }
    notify('chat');
  }
  function pendingChanged() {
    if (state.session) {
      const pending = [...state.approvals.values()].some(row => !row.settled);
      if (pending) state.pendingSessions.add(state.session);
      else state.pendingSessions.delete(state.session);
    }
    notify('approval', 'sessions');
  }
  function setToolPreview(request, preview) {
    const row = blocks.get('c:' + request.callId);
    if (!row || row.runId !== request.runId || !['bash','write','edit','file.edit','file.write.new'].includes(row.tool)) return;
    row.preview = preview;
    row.revision++;
    notify('chat');
  }
  function requestApproval(request, preview) {
    if (state.approvals.has(request.id)) return;
    const row = { ...request, preview, verdict: '等待你的决定', disabled: false, settled: false };
    state.approvals.set(request.id, row);
    calls.set(request.id, request.callId);
    setToolPreview(request, preview);
    state.status = '等待授权';
    pendingChanged();
    notify('chat');
    return row;
  }
  // 调用状态和审批记录共享同一事件，callId 只在本次运行内关联。
  function event(e) {
    state.hint = false;
    const message = `m:${e.messageId}`, tool = `c:${e.callId}`;
    switch (e.type) {
      case 'queue_consumed':
        state.queue = state.queue.filter(item => item.id !== e.id);
        if (!consumed(e.runId, e.id)) add('msg user', e.text, { runId: e.runId, id: e.id, addition: e.mode });
        break;
      case 'run_started': state.status = '运行中'; break;
      case 'message_start': block(message, 'msg', e); break;
      case 'text_delta': block(message, 'msg', e).text += e.delta; break;
      case 'thinking_delta': {
        const row = block(message, 'msg', e);
        row.thinking = (row.thinking ?? '') + e.delta;
        break;
      }
      case 'message_end': {
        const row = blocks.get(message);
        if (e.stopReason === 'aborted') state.status = '已停止';
        if (!row) break;
        if (e.stopReason === 'toolUse' && !row.text.trim() && row.thinking === undefined) {
          state.messages.splice(state.messages.indexOf(row), 1);
          blocks.delete(message);
          break;
        }
        row.revision++;
        row.stopReason = e.stopReason;
        if (e.stopReason === 'stop' && !row.text.trim() && !row.noted) {
          row.noted = true;
          add('notice warn empty-reply', '提示：本轮未收到回复正文，请先核实工具结果，避免重复操作。');
        }
        break;
      }
      case 'tool_requested':
        Object.assign(block(tool, 'tool', e), { tool: e.tool, args: e.argsSummary || '（无参数）', text: '准备中…' });
        break;
      case 'tool_finished': {
        const row = block(tool, 'tool', e);
        row.done = true;
        row.failed = !e.ok;
        row.text = `${e.ok ? '完成' : '失败'}：${e.summary || ''}`;
        break;
      }
      case 'run_finished':
        for (const row of blocks.values()) {
          if (row.kind === 'tool' && !row.done && /正在生成|准备中|执行中|等待授权/.test(row.text)) {
            row.text = '已结束，未收到执行结果'; row.revision++;
          }
        }
        break;
      case 'authorization_required': {
        const id = `c:${e.request.callId}`;
        if (blocks.has(id)) {
          block(id, 'tool').text = '等待授权…';
          const known = state.approvals.get(e.request.id);
          if (known) setToolPreview(e.request, known.preview);
        }
        break;
      }
      case 'authorization_decided': {
        const row = state.approvals.get(e.requestId);
        if (row) {
          row.disabled = row.settled = true;
          row.verdict = e.decision === 'approved' ? '已批准' : e.decision === 'denied' ? '已拒绝' : e.decision === 'expired' ? '已过期' : '参数已变化';
          pendingChanged();
        }
        const id = `c:${calls.get(e.requestId)}`;
        if (calls.has(e.requestId) && blocks.has(id)) block(id, 'tool').text =
          e.decision === 'approved' ? '执行中…' : e.decision === 'denied' ? '已拒绝，未执行'
            : e.decision === 'expired' ? '授权已过期，未执行' : '参数已变化，未执行';
        break;
      }
      case 'file_change':
        add('change', `${e.kind === 'created' ? '新建' : '覆盖'} ${e.target}（${e.bytes} 字节${e.recoverable ? '，已留可恢复副本' : ''}）`, { path:e.target, bytes:e.bytes });
        break;
      case 'notice':
        add(`notice ${e.level}`, `${e.level === 'error' ? '错误' : '提示'} ${e.code}${e.detail ? `（${e.detail}）` : ''}`);
        break;
    }
    notify('chat');
  }
  return { state, subscribe, notify, snapshots, status, begin, history, consumed, event, requestApproval, setToolPreview };
}
