(() => {
function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
// 保留同一请求的卡片身份，卸载时解绑；重新挂载一律以快照覆盖显示。
const cards = new Map();
function mount({ read, watch, actions, cleanup }) {
  const list = document.getElementById('authList');
  const box = document.getElementById('authorizations');
  function build(row) {
    const card = el('div', 'auth');
    card.dataset.request = row.id;
    const verdict = el('div', 'verdict'), preview = el('pre', 'row preview'), buttons = el('div', 'actions');
    card.append(verdict, el('div', 'row', `能力：${row.capability}`), el('div', 'row', `操作：${row.operation}`),
      el('div', 'row', `目标：${row.normalizedTarget}`), el('div', 'row', `参数摘要：${row.argsDigest}`),
      el('div', 'row', `有效期至：${new Date(row.expiresAt).toLocaleTimeString('zh-CN')}`), preview, buttons);
    for (const [label, decision, kind] of [['批准', 'approved', 'primary'], ['拒绝', 'denied', 'ghost']]) {
      const button = el('button', kind, label);
      button.type = 'button';
      button.dataset.decision = decision;
      buttons.append(button);
    }
    list.prepend(card);
    return { card, preview, verdict, buttons: buttons.children };
  }
  const bound = new Map();
  function unbind(id) {
    for (const [button, fn] of bound.get(id) ?? []) button.removeEventListener('click', fn);
    bound.delete(id);
  }
  cleanup(() => { for (const id of bound.keys()) unbind(id); });
  function render(rows) {
    const ids = new Set(rows.map(row => row.id));
    for (const [id, item] of cards) if (!ids.has(id)) {
      unbind(id);
      item.card.remove();
      cards.delete(id);
    }
    for (const row of rows) {
      if (!cards.has(row.id)) cards.set(row.id, build(row));
      const { card, preview, verdict, buttons } = cards.get(row.id);
      if (!bound.has(row.id)) {
        const handlers = new Map();
        for (const button of buttons) {
          const decide = () => actions.decide(row.id, button.dataset.decision);
          handlers.set(button, decide);
          button.addEventListener('click', decide);
        }
        bound.set(row.id, handlers);
      }
      verdict.textContent = row.verdict;
      preview.textContent = row.preview;
      card.classList.toggle('settled', row.settled);
      for (const button of buttons) button.disabled = row.disabled;
    }
    box.hidden = !rows.length;
    const pending = rows.filter(row => !row.settled).length;
    document.getElementById('authHeading').textContent = pending ? `待授权 · ${pending}` : '审批记录';
  }
  render(read());
  watch(render);
}
function setup(api, store) {
  const badge = document.getElementById('pendingBadge');
  if (!badge) return;
  return store.subscribe('approval', () => {
    const pending = [...store.state.approvals.values()].filter(row => !row.settled).length;
    badge.textContent = pending ? String(pending) : '';
    badge.hidden = !pending;
  });
}
builtinViews.set('approval', { mount, setup });
})();
