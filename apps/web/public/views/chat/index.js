(() => {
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
  div.textContent = `${m.role === "assistant" ? "助手" : "我"}：${m.text}${m.stopReason === "length" ? "\n（回复被截断：模型输出达到长度上限）" : ""}${roundNote}`;
  if (m.role === "assistant" && !roundNote && m.stopReason !== "length" && /[`|]|\*\*/.test(m.text)) {
    const body = el("div", "body", m.text);
    formatReply(body, body.textContent);
    div.replaceChildren(el("div", "who", "助手"), body);
  }
  if (m.noReply) div.textContent += '\n（本轮无有效回复，未纳入后续上下文）';
  return div;
}
function mount({ actions, read, listen, watch }) {
  const input = document.getElementById('input'), thread = document.getElementById('thread');
  const select = document.getElementById('connSelect');
  function fitInput() {
    if (!input.style) return;
    input.style.height = "auto";
    if (input.value) input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
  }
  const submit = (mode = 'steer') => {
    if (input.value !== read().draft) actions.edit(input.value);
    actions.submit(mode);
  };
  const menu = document.getElementById('slashMenu'), output = document.getElementById('slashOutput');
  let matches = [], active = 0, navigated = false;
  function hideMenu() {
    navigated = false;
    matches = [];
    menu.hidden = true;
    menu.replaceChildren();
  }
  function complete(command) {
    hideMenu();
    actions.edit(command.value ? `/${command.name} ${command.value}` : `/${command.name} `);
    if (!command.value) suggest();
    input.focus?.();
  }
  function highlight() {
    Array.from(menu.children).forEach((node, index) => node.classList.toggle('active', index === active));
    menu.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }
  function suggest() {
    hideMenu();
    if (read().busy) return;
    const parsed = /^\/([a-z0-9_-]*)(?: ([^\r\n]*))?$/.exec(input.value);
    if (!parsed) return;
    const [, name, arg] = parsed;
    matches = arg === undefined ? actions.commands().filter(c => c.name.startsWith(name))
      : actions.choices(name).filter(c => c.value.startsWith(arg) || (name === 'model' && c.description.toLowerCase().includes(arg.toLowerCase()))).slice(0, 50).map(c => ({ ...c, name }));
    active = 0;
    for (const command of matches) {
      const row = el('button', 'slash-item');
      row.type = 'button';
      row.append(el('strong', '', command.value || '/' + command.name), el('span', '', command.description));
      row.addEventListener('click', () => complete(command));
      menu.append(row);
    }
    menu.hidden = !matches.length;
    highlight();
  }
  listen(document.getElementById('slashClose'), 'click', () => actions.dismiss());
  listen(window, 'resize', fitInput);
  listen(input, 'input', () => { actions.edit(input.value); fitInput(); suggest(); });
  listen(thread, 'scroll', () => actions.follow(thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48));
  const manage = document.getElementById('manageModels');
  listen(manage, 'click', actions.manageModels);
  listen(select, 'change', () => actions.connect(select.value));
  listen(document.getElementById('send'), 'click', () => submit());
  const followUp = document.getElementById('followUp');
  listen(followUp, 'click', () => submit('followUp'));
  listen(document.getElementById('stop'), 'click', () => actions.stop());
  listen(input, 'keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    if (event.key === 'Escape' && (matches.length || !output.hidden)) {
      event.preventDefault(); hideMenu(); actions.dismiss(); return;
    }
    if (matches.length && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') return complete(matches[active]);
      active = (active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
      navigated = true;
      highlight(); return;
    }
    if (event.key !== 'Enter') return;
    const candidate = matches[active];
    if (candidate && (candidate.value ? navigated : input.value !== '/' + candidate.name)) {
      event.preventDefault(); complete(matches[active]); return;
    }
    event.preventDefault();
    if (!event.repeat) submit(event.altKey ? 'followUp' : 'steer');
  });
  // 增量更新消息，避免每个流式片段都重建历史或收起已展开的思考过程。
  const nodes = new Map();
  function update(row) {
    let item = nodes.get(row.key);
    if (item && item.revision === row.revision) return false;
    if (!item) {
      const node = row.role ? historyMessageEl(row) : el('div', row.kind);
      if (row.kind === 'msg') node.append(el('div', 'who', '助手'), el('div', 'body'));
      else if (row.kind === 'tool') node.append(el('div', 'who'), el('pre', 'args'), el('div', 'result'));
      else if (!row.role) node.textContent = row.text;
      item = { node };
      nodes.set(row.key, item);
      thread.append(node);
    }
    const { node } = item;
    item.revision = row.revision;
    if (row.kind === 'msg') {
      const body = node.querySelector('.body');
      body.textContent = row.text;
      if (row.stopReason && row.stopReason !== 'aborted') formatReply(body, row.text);
      if (row.thinking !== undefined) {
        if (!item.thinking) {
          item.thinking = el('div', 'thinking');
          const details = el('details', 'reasoning');
          details.append(el('summary', '', '思考过程'), item.thinking);
          node.append(details);
        }
        item.thinking.textContent = row.thinking;
      }
    } else if (row.kind === 'tool') {
      node.querySelector('.who').textContent = row.tool ? '工具调用：' + row.tool : '工具调用';
      node.querySelector('.args').textContent = row.args ?? '';
      node.querySelector('.result').textContent = row.text;
      node.classList.toggle('failed', !!row.failed);
    }
    return true;
  }
  const queue = document.getElementById('queue'), error = document.getElementById('queueError');
  const editor = document.getElementById('queueEditor'), text = document.getElementById('queueText');
  const save = document.getElementById('queueSave'), placeholder = input.placeholder;
  let editing, queueSignature;
  function cancelEdit() {
    editing = null;
    editor.hidden = true;
    text.value = '';
  }
  cancelEdit();
  listen(document.getElementById('queueCancel'), 'click', cancelEdit);
  listen(save, 'click', async () => {
    const target = editing;
    if (!target || !text.value.trim()) return;
    if (await actions.changeQueue('edit', { ...target, text: text.value }) && editing === target) cancelEdit();
  });
  function renderQueue(s) {
    const signature = JSON.stringify([s.session, s.queue, s.queueReady, s.queueSaving, s.queueError]);
    if (signature === queueSignature) return;
    queueSignature = signature;
    error.hidden = !s.queueError;
    error.textContent = s.queueError;
    if (editing && editing.session !== s.session) cancelEdit();
    text.disabled = save.disabled = s.queueSaving;
    const stale = editing && !s.queue.some(item => item.id === editing.id && item.revision === editing.revision && item.state === 'pending');
    save.disabled ||= !s.queueReady || !!stale;
    save.textContent = stale || !s.queueReady ? '不可保存' : '保存';
    queue.hidden = !s.queue.length;
    queue.replaceChildren(...s.queue.map(item => {
      const row = el('div', 'queue-row');
      const terminal = !s.busy || item.state === 'undelivered';
      const label = item.mode === 'steer' ? '引导' : '跟进';
      const phase = terminal ? '未送达' : item.state === 'delivering' ? '投递中' : '待发送';
      row.append(el('span', '', label + ' · ' + phase), el('div', 'queue-text', item.text));
      function button(name, fn) {
        const b = el('button', '', name);
        b.type = 'button';
        b.disabled = s.queueSaving;
        b.addEventListener('click', fn);
        row.append(b);
      }
      if (terminal) button('提取草稿', () => actions.extractDraft(item.text));
      else if (item.state === 'pending' && s.queueReady) {
        const { id, revision } = item;
        button('编辑', () => {
          editing = { id, revision, session: s.session };
          save.disabled = false;
          save.textContent = '保存';
          editor.hidden = false;
          text.value = item.text;
          text.focus?.();
        });
        button('撤回', () => actions.changeQueue('remove', { id, revision }));
      }
      return row;
    }));
  }
  let connections, focus = 0;
  function render(s) {
    const signature = JSON.stringify(s.connections);
    if (signature !== connections) {
      connections = signature;
      if (!menu.hidden && input.value.startsWith('/model ')) suggest();
      select.replaceChildren(...s.connections.map(c => {
        const option = el('option', '', c.providerName ? c.providerName + ' · ' + c.modelId : c.modelId);
        option.value = c.id;
        return option;
      }));
    }
    select.value = s.connection;
    select.hidden = !s.connections.length;
    select.disabled = s.busy || !s.connections.length;
    manage.hidden = s.readOnlyDemo || !document.getElementById('settingsOpen');
    manage.textContent = s.connections.length ? '管理模型' : '配置模型';
    if (s.readOnlyDemo) {
      input.placeholder = '读取文件（只读演示）';
      const hint = thread.querySelector('.hint');
      if (hint) hint.textContent = '只能读取合成目录，不可写入。';
    }
    if (input.value !== s.draft) { hideMenu(); input.value = s.draft; fitInput(); }
    output.hidden = !s.commandOutput;
    document.getElementById('slashText').textContent = s.commandOutput;
    const send = document.getElementById('send');
    send.disabled = s.queueSaving || (s.busy && !s.queueReady);
    send.textContent = s.queueReady ? '引导' : '发送';
    followUp.hidden = !s.queueReady;
    followUp.disabled = s.queueSaving;
    if (s.queueReady) input.placeholder = 'Enter 引导当前任务，Alt + Enter 跟进，Shift + Enter 换行';
    else if (!s.readOnlyDemo) input.placeholder = placeholder;
    renderQueue(s);
    document.getElementById('stop').disabled = !s.busy;
    document.getElementById('status').textContent = s.status;
    if (s.focus !== focus) { focus = s.focus; input.focus?.({ preventScroll: true }); }
    if (!s.hint) thread.querySelector('.hint')?.remove();
    const keys = new Set(s.messages.map(row => row.key));
    for (const [key, item] of nodes) if (!keys.has(key)) { item.node.remove(); nodes.delete(key); }
    let changed = false;
    for (const row of s.messages) if (update(row)) changed = true;
    if (changed && s.follow) thread.scrollTop = thread.scrollHeight;
  }
  thread.replaceChildren(...thread.querySelectorAll('.hint'));
  render(read());
  watch(render);
}
builtinViews.set('chat', { mount });
})();
