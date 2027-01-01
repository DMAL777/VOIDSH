(() => {
function mountSessions({ listen, actions, read, watch, cleanup }) {
  const searchEl = document.getElementById('sessionSearch');
  const sessionListEl = document.getElementById('sessions');
  if (searchEl) listen(searchEl, 'input', () => actions.search(searchEl.value));
  cleanup(() => sessionListEl.replaceChildren());
  function render({ search, sessionIds, workspaces, session, names, pendingSessions, runningSessions }) {
    if (!sessionListEl) return;
    if (searchEl) searchEl.value = search;
    const keyword = search.trim().toLowerCase();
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
        b.textContent = pendingSessions.has(id) ? `待审批 · ${name}` : runningSessions.has(id) ? `运行中 · ${name}` : name;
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
  function render({ sessionIds, names, session, pendingSessions, runningSessions }) {
    root.replaceChildren();
    for (const id of sessionIds) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = `${names.get(id)} · ${id}`;
      button.textContent = (pendingSessions.has(id) ? '待审批 · ' : runningSessions.has(id) ? '运行中 · ' : '') + names.get(id);
      if (session === id) button.classList.add('active');
      button.addEventListener('click', () => actions.open(id));
      root.append(button);
    }
  }
  render(read());
  watch(render);
}
builtinViews.set('sessions', { mount: mountSessions, setup(api) {
const layout = document.getElementById('sessionLayout');
if (!layout) return;
let removeCompact;
function changeLayout() {
  if (layout.value === 'compact') {
    removeCompact ??= api.register({ slot: 'sessions', id: 'builtin.compact', mount: mountCompact });
  } else {
    removeCompact?.();
    removeCompact = undefined;
  }
  try { localStorage.setItem('vsh.sessionLayout', layout.value); } catch {}
}
layout.addEventListener('change', changeLayout);
try {
  if (localStorage.getItem('vsh.sessionLayout') === 'compact') {
    layout.value = 'compact';
    changeLayout();
  }
} catch {}
return () => layout.removeEventListener('change', changeLayout);
} });
})();
