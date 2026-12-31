builtinViews.set('workspace', { mount({ listen, actions, read, watch }) {
  const get = id => document.getElementById(id);
  const select = get('workspaceSelect'), path = get('workspaceRoot'), title = get('workspaceTitle');
  const fields = () => ({ path: path.value, title: title.value });
  for (const input of [path, title]) listen(input, 'input', () => actions.edit(fields()));
  listen(select, 'change', () => actions.select(select.value));
  for (const [id, action] of [['workspaceAdd', 'create'], ['workspaceRename', 'rename'], ['workspaceRemove', 'delete']]) {
    listen(get(id), 'click', () => actions.manage(action, fields()));
  }
  let previous;
  function render(s) {
    const signature = JSON.stringify(s.workspaces);
    if (signature !== previous) {
      previous = signature;
      select.replaceChildren(...[null, ...s.workspaces].map(w => {
        const option = document.createElement('option');
        option.textContent = w ? `${w.status === 'missing-dir' ? '不可用 · ' : ''}${w.title} — ${w.path}` : '默认目录';
        option.value = w?.id ?? '';
        return option;
      }));
    }
    const w = s.workspaces.find(w => w.id === s.selected);
    select.value = s.selected;
    select.disabled = s.managing || !s.ready;
    select.title = w?.path || s.defaultCwd;
    get('workspacePath').textContent = select.title;
    get('workspaceRename').disabled = get('workspaceRemove').disabled = s.managing || !w;
    get('workspaceAdd').disabled = select.disabled;
    get('workspaceNote').textContent = s.note;
    get('workspaceNote').classList.toggle('missing', s.failed);
    if (title.value !== s.title) title.value = s.title;
    if (path.value !== s.path) path.value = s.path;
  }
  render(read());
  watch(render);
} });
