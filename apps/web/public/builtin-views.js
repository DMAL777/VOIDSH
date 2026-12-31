// 内置交互与列表渲染。业务请求、流和草稿由页面持有。
function mountWorkspace({ listen, actions }) {
  listen(document.getElementById('workspaceSelect'), 'change', () => actions.select());
  for (const [id, action] of [['workspaceAdd', 'create'], ['workspaceRename', 'rename'], ['workspaceRemove', 'delete']]) {
    listen(document.getElementById(id), 'click', () => actions.manage(action));
  }
}
function mountChat({ listen, actions }) {
  const input = document.getElementById('input');
  const thread = document.getElementById('thread');
  listen(input, 'input', () => actions.edit(input.value));
  listen(thread, 'scroll', () => actions.follow(thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48));
  listen(document.getElementById('send'), 'click', () => actions.submit());
  listen(document.getElementById('stop'), 'click', () => actions.stop());
  listen(input, 'keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    actions.submit();
  });
}
function mountSessions({ listen, actions, read, watch, cleanup }) {
  const searchEl = document.getElementById('sessionSearch');
  const sessionListEl = document.getElementById('sessions');
  if (searchEl) listen(searchEl, 'input', () => render(read()));
  cleanup(() => sessionListEl.replaceChildren());
  function render({ sessionIds, workspaces, session, names, pendingSessions }) {
    if (!sessionListEl) return;
    const keyword = (searchEl?.value ?? "").trim().toLowerCase();
    sessionListEl.replaceChildren();
    const ungrouped = new Set(sessionIds);
    function appendGroup(w, ids) {
      const matching = ids.filter(id => {
        if (!ungrouped.delete(id)) return false;
        return `${names.get(id)} ${id} ${w?.title ?? ""} ${w?.path ?? ""}`.toLowerCase().includes(keyword);
      });
      if (!matching.length && (!w || keyword)) return;
      if (workspaces.length) {
        const missing = w?.status === "missing-dir";
        const heading = document.createElement("div");
        heading.className = "workspace-heading";
        heading.textContent = w ? `${missing ? "目录不可用 · " : ""}${w.title}` : "未分组";
        if (missing) heading.classList.add("missing");
        heading.title = w?.path ?? "";
        sessionListEl.appendChild(heading);
      }
      for (const id of matching) {
        const name = names.get(id);
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = pendingSessions.has(id) ? `待审批 · ${name}` : name;
        b.title = `${name} · ${id}`;
        if (id === session) b.classList.add("active");
        b.addEventListener("click", () => { void actions.open(id); });
        sessionListEl.appendChild(b);
      }
    }
    for (const w of workspaces) appendGroup(w, w.sessionIds);
    appendGroup(null, [...ungrouped]);
  }
  render(read());
  watch(render);
}

// 替代视图只使用公开端口，按会话顺序平铺。
function mountCompact({ root, read, watch, actions }) {
  root.className = 'session-list compact-list';
  function render({ sessionIds, names, session, pendingSessions }) {
    root.replaceChildren();
    for (const id of sessionIds) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = `${names.get(id)} · ${id}`;
      button.textContent = (pendingSessions.has(id) ? '待审批 · ' : '') + names.get(id);
      if (session === id) button.classList.add('active');
      button.addEventListener('click', () => actions.open(id));
      root.append(button);
    }
  }
  render(read());
  watch(render);
}
