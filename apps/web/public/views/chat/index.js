(() => {
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 仅识别本地文件，不把模型给出的地址直接放入 href 或 src。
function localPath(value) {
  let path = value.trim().replace(/^<|>$/g, '').replace(/#L\d+(?:-L?\d+)?$/, '');
  try { path = decodeURIComponent(path); } catch {}
  if (!path || /[\x00-\x1f]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return;
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
  return path;
}
function formatReply(node, text, session) {
  if (!text || text.length > 100000 || !/```|\*\*|`|\||\]\(/.test(text)) return;
  const lines = text.split(/\r?\n/);
  if (lines.length > 1500) return;
  const pieces = [];
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(s => s.trim());
  function inline(parent, line) {
    for (const part of line.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)) {
      if (!part) continue;
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) parent.append(el("strong", "", part.slice(2,-2)));
      else if (part.startsWith("`") && part.endsWith("`") && part.length > 2) parent.append(el("code", "", part.slice(1,-1)));
      else {
        let offset = 0;
        for (const m of part.matchAll(/!?\[([^\]\n]{0,300})\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
          const path = localPath(m[2]);
          if (!path || !session) continue;
          parent.append(el('span', '', part.slice(offset, m.index)), fileCard({ path }, session));
          offset = m.index + m[0].length;
        }
        parent.append(el('span', '', part.slice(offset)));
      }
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function imageSource(att) {
  return att.id ? '/api/attachments/' + encodeURIComponent(att.id) : 'data:' + att.mimeType + ';base64,' + att.data;
}

function showImagePreview(dataUrl, name) {
  if (typeof document === 'undefined' || !document.body) return;
  let dlg = document.getElementById('imgPreviewDialog');
  if (!dlg) {
    dlg = el('dialog', 'img-preview-dialog');
    dlg.id = 'imgPreviewDialog';
    const close = el('button', 'img-preview-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭预览');
    close.addEventListener('click', () => dlg.close?.());
    const img = el('img', 'img-preview-full');
    const caption = el('div', 'img-preview-caption');
    dlg.append(close, img, caption);
    dlg.addEventListener('click', event => { if (event.target === dlg) dlg.close?.(); });
    document.body.append(dlg);
  }
  const img = dlg.querySelector('img');
  const caption = dlg.querySelector('.img-preview-caption');
  if (img) { img.src = dataUrl; img.alt = name || '图片预览'; }
  if (caption) caption.textContent = name || '';
  if (dlg.showModal) dlg.showModal();
  else dlg.setAttribute?.('open', '');
}

// 目录句柄只在当前视图内存保留。仅在用户点击时按相对路径读取，绝不上传所选文件。
function workspaceFiles() {
  const directories = new Map();
  return async function resolveFile(file, context, choose=false) {
    if (file.localFile) return file.localFile;
    if (typeof file.text === 'string') return new File([file.text], file.name, {type:'text/plain'});
    const root = (context.cwd || '').replaceAll('\\','/').replace(/\/+$/, '');
    const path = (file.path || '').replaceAll('\\','/');
    const relative = path.startsWith(root + '/') && root ? path.slice(root.length+1) : path;
    const parts = relative.replace(/^\.\//,'').split('/');
    const key = JSON.stringify([context.session, root]);
    if (!choose && root && file.path && window.showDirectoryPicker && parts.every(p => p && !p.startsWith('.') && !p.includes(':'))) {
      let dir = directories.get(key);
      if (!dir) {
        dir = await window.showDirectoryPicker({ mode:'read' });
        if (dir.name !== root.split('/').pop()) throw Error('请选择会话对应的目录：' + root);
        directories.set(key, dir);
      }
      for (const part of parts.slice(0,-1)) dir = await dir.getDirectoryHandle(part);
      return (await dir.getFileHandle(parts.at(-1))).getFile();
    }
    const input = el('input'); input.type = 'file';
    return new Promise((resolve, reject) => {
      input.addEventListener('change', () => {
        const picked = input.files?.[0];
        if (picked?.name === (file.name || parts.at(-1))) resolve(picked);
        else reject(Error('请选择对应的同名文件。'));
      });
      input.addEventListener('cancel', () => reject(Error('已取消选择。')));
      input.click();
    });
  };
}
function fileCard(file, context) {
  const name = file.name || file.path?.split(/[\\/]/).pop() || '文件';
  const card = el('button', 'msg-att-file file-card');
  card.type = 'button';
  card.title = '预览 ' + (file.path || name);
  const meta = el('span', 'att-meta');
  meta.append(el('span', 'msg-att-file-name', name), el('span', 'msg-att-file-size', file.path || formatBytes(file.bytes) || '本地文件'));
  card.append(el('span', 'file-ext', (name.match(/\.([a-z0-9]{1,6})$/i)?.[1] || 'FILE').toUpperCase()), meta, el('span','file-action','预览 ↗'));
  card.addEventListener('click', () => previewFile(file, context));
  return card;
}
async function previewFile(file, context) {
  if (file.kind === 'image') return showImagePreview(imageSource(file), file.name);
  const name = file.name || file.path?.split(/[\\/]/).pop() || '文件';
  const dlg = el('dialog', 'file-preview');
  const head = el('div', 'file-preview-head');
  const close = el('button', '', '关闭');
  close.type = 'button';
  close.addEventListener('click', () => dlg.close());
  head.append(el('strong', '', file.path || name), close);
  const view = el('div', 'file-preview-body');
  dlg.append(head, view);
  document.body.append(dlg);
  const urls = [];
  let closed = false;
  dlg.addEventListener('close', () => { closed=true; urls.forEach(u => URL.revokeObjectURL(u)); dlg.remove(); });
  dlg.addEventListener('click', event => { if (event.target === dlg) dlg.close(); });
  dlg.showModal();
  async function load(choose) {
    view.textContent = '正在读取…';
    try {
      const source = await context.resolve(file, context, choose);
      const bytes = new Uint8Array(await source.slice(0, 2*1024*1024).arrayBuffer());
      if (closed) return;
      const pdf = String.fromCharCode(...bytes.slice(0,5)) === '%PDF-';
      const url = URL.createObjectURL(source.slice(0,source.size,pdf?'application/pdf':'application/octet-stream'));
      urls.push(url);
      const save = el('a', 'file-download', '下载原件'); save.href=url; save.download=source.name;
      head.replaceChildren(el('strong','',file.path || name), save, close);
      if (pdf) {
        const link = el('a','file-download','在新标签页查看 PDF'); link.href=url; link.target='_blank'; link.rel='noopener noreferrer';
        view.replaceChildren(link); return;
      }
      if (/\.(png|gif|jpe?g|webp|bmp|avif|ico)$/i.test(name)) {
        const img = el('img','file-preview-image'); img.alt=name;
        const reader = new FileReader();
        reader.onload = () => { if (!closed) img.src=reader.result; };
        reader.readAsDataURL(source.slice(0,source.size,'image/' + name.split('.').pop().toLowerCase()));
        view.replaceChildren(img); return;
      }
      const truncated = source.size > bytes.length;
      let text;
      try {
        if (bytes.includes(0)) throw Error();
        text = new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:truncated});
      } catch { view.textContent = '该格式暂不支持内联预览，可下载后用本地应用打开。'; return; }
      view.replaceChildren(el('pre','', (text || '（空文件）') + (truncated?'\n… 仅预览前 2 MiB':'')));
    } catch (error) {
      const pick = el('button','','选择同名文件'); pick.type='button';
      pick.addEventListener('click', () => load(true));
      view.replaceChildren(el('p','',error.name === 'NotFoundError' ? '目录中未找到该文件。' : error.message), pick);
    }
  }
  await load(false);
}
function buildAttachmentList(attachments, context) {
  const wrap = el('div', 'msg-attachments');
  for (const att of attachments) {
    if (att.kind === 'image' && (att.id || att.data) && att.mimeType) {
      const src = imageSource(att);
      const btn = el('button', 'msg-att-img');
      btn.type = 'button';
      btn.title = `${att.name || '图片'}${att.bytes ? ` · ${formatBytes(att.bytes)}` : ''}（点击查看大图）`;
      const img = el('img');
      img.src = src;
      img.alt = att.name || '图片';
      img.loading = 'lazy';
      btn.append(img);
      btn.addEventListener('click', () => showImagePreview(src, att.name));
      wrap.append(btn);
    } else if (att.kind === 'file') {
      wrap.append(fileCard(att, context));
    }
  }
  return wrap;
}

/** P078：恢复与手动切换共用的历史消息渲染——textContent、角色前缀、截断提示不变；
 * 复用 msg 气泡风格并加 history-message（CSS 保 pre-wrap，缩进/末尾空格/空行不塌）。 */
function historyMessageEl(m, context) {
  const div = document.createElement("div");
  div.className = m.role === "assistant" ? "msg history-message" : "msg user history-message";
  // 截断轮要在消息本身上标注，不能只靠状态行——历史里这条回复就是残缺的，读者需要就地看到。
  // P079：宿主对每条消息附 runStatus（仅注册表可知时）——失败/取消的孤立轮就地标注，
  // 不再长得像正常上下文；succeeded 与未知（无 runStatus）行为不变。
  const roundNote = m.runStatus === "failed" ? "\n（本轮失败，未纳入后续上下文）"
    : m.runStatus === "cancelled" ? "\n（本轮已取消，未纳入后续上下文）" : "";
  div.textContent = `${m.role === "assistant" ? "助手" : "我"}：${m.text}${m.stopReason === "length" ? "\n（回复被截断：模型输出达到长度上限）" : ""}${roundNote}`;
  if (m.role === "assistant" && !roundNote && m.stopReason !== "length" && /[`|]|\*\*|\]\(/.test(m.text)) {
    const body = el("div", "body", m.text);
    formatReply(body, body.textContent, context);
    div.replaceChildren(el("div", "who", "助手"), body);
  }
  if (m.noReply) div.textContent += '\n（本轮无有效回复，未纳入后续上下文）';
  if (m.role === "user" && Array.isArray(m.attachments) && m.attachments.length) {
    div.append(buildAttachmentList(m.attachments, context));
  }
  return div;
}
function modelPicker({ actions, read, listen }, hideMenu) {
  const root = document.getElementById('connPicker'), trigger = document.getElementById('connSelect');
  const popup = document.getElementById('connPopup'), search = document.getElementById('connSearch');
  const providersEl = document.getElementById('connProviders'), hintEl = document.getElementById('connHint');
  const list = document.getElementById('connList'), empty = document.getElementById('connEmpty');
  const manage = document.getElementById('manageModels'), configure = document.getElementById('configureModels');
  const shortcut = document.getElementById('useDefault');
  const label = c => c.displayName || c.modelId;
  const providerKey = c => c.providerId || c.providerName || '';
  const providerTitle = c => c.providerName || '其他模型';
  let options = [], active = 0, selectedProvider = '';
  function close(restore = false) {
    popup.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restore) trigger.focus();
  }
  function choose(id) {
    const s = read();
    if (s.busy || !s.connections.some(c => c.id === id)) return;
    close(true);
    actions.connect(id);
  }
  function highlight(index) {
    options[active]?.classList.toggle('active', false);
    active = index;
    const row = options[index];
    search.setAttribute('aria-activedescendant', row?.id || '');
    row?.classList.add('active');
    row?.scrollIntoView?.({ block: 'nearest' });
  }
  function renderProviders(s, allGroups, currentKey) {
    if (!providersEl) return;
    const total = s.connections.length;
    const entries = [{ key: '', name: '全部供应商', count: total, current: false }];
    for (const [key, models] of allGroups) {
      entries.push({ key, name: providerTitle(models[0]), count: models.length, current: key === currentKey });
    }
    if (selectedProvider && !entries.some(item => item.key === selectedProvider)) selectedProvider = '';
    providersEl.replaceChildren(...entries.map(item => {
      const btn = el('button', 'conn-provider-item');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(item.key === selectedProvider));
      btn.classList.toggle('active', item.key === selectedProvider);
      const title = el('span', 'conn-provider-title');
      title.append(el('span', '', item.name));
      if (item.current) title.append(el('span', 'conn-current-tag', '当前'));
      btn.append(title, el('span', 'conn-provider-meta', `${item.count} 个模型`));
      btn.addEventListener('click', () => {
        selectedProvider = item.key;
        filter();
        search.focus();
      });
      return btn;
    }));
  }
  function filter() {
    const s = read(), query = search.value.trim().toLowerCase();
    const allGroups = new Map();
    const activeConn = s.connections.find(c => c.id === s.connection);
    const currentKey = activeConn ? providerKey(activeConn) : '';
    for (const c of s.connections) {
      const key = providerKey(c);
      if (!allGroups.has(key)) allGroups.set(key, []);
      allGroups.get(key).push(c);
    }
    renderProviders(s, allGroups, currentKey);
    const groups = new Map();
    options = [];
    for (const c of s.connections) {
      const key = providerKey(c);
      if (selectedProvider && key !== selectedProvider) continue;
      if (![c.providerName, c.modelId, c.displayName].some(v => v?.toLowerCase().includes(query))) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    list.replaceChildren();
    for (const models of groups.values()) {
      const group = el('div', 'conn-group'), provider = providerTitle(models[0]);
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', provider);
      group.append(el('div', 'conn-group-name', provider));
      for (const c of models) {
        const row = el('button', 'conn-option'), selected = c.id === s.connection;
        row.type = 'button';
        row.id = 'conn-option-' + options.length;
        row.value = c.id;
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(selected));
        const name = el('span', 'conn-name', label(c));
        if (label(c) !== c.modelId) name.append(el('small', '', c.modelId));
        row.title = label(c) === c.modelId ? c.modelId : `${label(c)} · ${c.modelId}`;
        row.append(name);
        if (c.id === s.defaultId) row.append(el('span', 'conn-default', '默认'));
        if (selected) row.append(el('span', 'conn-check', '✓'));
        row.addEventListener('click', () => choose(c.id));
        group.append(row);
        options.push(row);
      }
      list.append(group);
    }
    empty.hidden = options.length > 0;
    if (hintEl) {
      hintEl.textContent = activeConn ? `当前：${providerTitle(activeConn)} · ${label(activeConn)}（仅用于当前会话）` : '仅作用于当前会话';
    }
    list.scrollTop = 0;
    highlight(Math.max(0, options.findIndex(row => row.value === s.connection)));
  }
  function open() {
    if (read().busy || trigger.hidden) return;
    hideMenu();
    search.value = '';
    selectedProvider = '';
    popup.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    filter();
    search.focus();
  }
  close();
  listen(trigger, 'click', () => popup.hidden ? open() : close());
  listen(trigger, 'keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); }
  });
  listen(search, 'input', filter);
  listen(search, 'keydown', e => {
    if (popup.hidden || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); close(true); }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (options[active]) choose(options[active].value);
    }
    if (options.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      highlight((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    }
  });
  listen(root, 'keydown', e => {
    if (!popup.hidden && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === 'Escape') {
      e.preventDefault(); close(true);
    }
  });
  function outside(e) {
    if (!popup.hidden && !root.contains?.(e?.target)) close();
  }
  listen(window, 'pointerdown', outside);
  listen(window, 'focusin', outside);
  listen(shortcut, 'click', () => choose(read().defaultId));
  for (const button of [manage, configure]) listen(button, 'click', () => {
    close(true);
    actions.manageModels();
  });
  return s => {
    const current = s.connections.find(c => c.id === s.connection);
    const fallback = s.connections.find(c => c.id === s.defaultId);
    const canManage = !s.readOnlyDemo && !!document.getElementById('settingsOpen');
    trigger.hidden = !s.connections.length;
    trigger.disabled = shortcut.disabled = s.busy;
    trigger.value = current?.id || '';
    trigger.textContent = current ? label(current) : '请重新选择模型';
    trigger.title = current ? [current.providerName, label(current)].filter(Boolean).join(' · ') : '当前模型不可用，请重新选择模型';
    trigger.setAttribute('aria-label', '聊天模型，' + trigger.title);
    trigger.classList.toggle('unavailable', !current);
    shortcut.hidden = !!current || !fallback;
    shortcut.title = fallback ? '使用默认模型 ' + label(fallback) : '';
    configure.hidden = !canManage || !trigger.hidden;
    configure.textContent = '＋ 配置模型';
    manage.hidden = !canManage || trigger.hidden;
    manage.textContent = '管理模型';
    root.hidden = trigger.hidden && configure.hidden;
    if (s.busy || trigger.hidden) close();
    if (trigger.hidden) { options = []; list.replaceChildren(); }
    else if (!popup.hidden) filter();
  };
}
function mount({ actions, read, listen, watch }) {
  const input = document.getElementById('input'), thread = document.getElementById('thread');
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
      if (command.name === 'model' && command.value) {
        row.append(el('strong', '', command.description));
        row.title = command.value;
      } else row.append(el('strong', '', command.value || '/' + command.name), el('span', '', command.description));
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
  const renderPicker = modelPicker({ actions, read, listen }, hideMenu);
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
  const resolve = workspaceFiles();
  const fileContext = s => ({ session:s.session, cwd:s.cwd, resolve });
  function update(row, s) {
    let item = nodes.get(row.key);
    if (item && item.revision === row.revision) return false;
    if (!item) {
      const node = row.role ? historyMessageEl(row, fileContext(s)) : el('div', row.kind);
      if (row.kind === 'msg') node.append(el('div', 'who', '助手'), el('div', 'body'));
      else if (row.kind === 'tool') node.append(el('div', 'who'), el('pre', 'args'), el('div', 'result'));
      else if (!row.role) {
        if (Array.isArray(row.attachments) && row.attachments.length) {
          if (row.text) node.append(el('div', 'user-text', row.text));
          node.append(buildAttachmentList(row.attachments, fileContext(s)));
        } else {
          node.textContent = row.text;
          if (row.kind === 'change' && row.path) node.append(fileCard({ path:row.path, bytes:row.bytes }, fileContext(s)));
        }
      }
      item = { node };
      nodes.set(row.key, item);
      thread.append(node);
    }
    const { node } = item;
    item.revision = row.revision;
    if (row.kind === 'msg') {
      const body = node.querySelector('.body');
      body.textContent = row.text;
      if (row.stopReason && row.stopReason !== 'aborted') formatReply(body, row.text, fileContext(s));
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
      const args = node.querySelector('.args');
      args.textContent = row.preview?.startsWith('内容预览：\n') ? row.preview.slice(6) : row.args ?? '';
      node.classList.toggle('complete', !!row.done && !row.failed);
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
  const attachBtn = document.getElementById('attachBtn');
  const attachInput = document.getElementById('attachInput');
  const attachStrip = document.getElementById('attachments');
  const composerEl = input.closest?.('.composer');
  let attachSignature = '';

  async function ingestFiles(fileList) {
    if (!fileList || !fileList.length) return;
    await actions.addAttachments?.(Array.from(fileList));
  }

  if (attachBtn && attachInput) {
    listen(attachBtn, 'click', () => attachInput.click?.());
    listen(attachInput, 'change', async () => {
      const files = attachInput.files;
      await ingestFiles(files);
      attachInput.value = '';
    });
  }
  listen(input, 'paste', async event => {
    const items = Array.from(event.clipboardData?.items || []);
    const imageFiles = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
    if (!imageFiles.length) return;
    event.preventDefault();
    await ingestFiles(imageFiles);
  });
  if (composerEl) {
    listen(composerEl, 'dragover', event => {
      if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      event.preventDefault();
      composerEl.classList?.add('is-dragover');
    });
    listen(composerEl, 'dragleave', event => {
      if (composerEl.contains?.(event.relatedTarget)) return;
      composerEl.classList?.remove('is-dragover');
    });
    listen(composerEl, 'drop', async event => {
      composerEl.classList?.remove('is-dragover');
      const files = event.dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      await ingestFiles(files);
    });
  }

  function renderAttachmentStrip(s) {
    if (!attachStrip) return;
    const items = Array.isArray(s.attachments) ? s.attachments : [];
    const sig = JSON.stringify(items.map(a => [a.id, a.kind, a.name, a.mimeType, a.bytes]));
    if (sig === attachSignature) return;
    attachSignature = sig;
    attachStrip.hidden = !items.length;
    attachStrip.replaceChildren(...items.map((att, index) => {
      const card = el('div', att.kind === 'image' ? 'att-chip is-image' : 'att-chip is-file');
      const open = el('button', 'att-open');
      open.type = 'button'; open.title = '预览 ' + att.name;
      open.addEventListener('click', () => previewFile(att, fileContext(s)));
      if (att.kind === 'image' && (att.id || att.data)) {
        const img = el('img', 'att-thumb');
        img.src = imageSource(att);
        img.alt = att.name || '图片';
        open.append(img);
      }
      const meta = el('div', 'att-meta');
      meta.append(el('span', 'att-name', att.name || (att.kind === 'image' ? '图片' : '文件')));
      if (att.bytes) meta.append(el('span', 'att-size', formatBytes(att.bytes)));
      const rm = el('button', 'att-remove', '×');
      rm.type = 'button';
      rm.setAttribute('aria-label', `移除 ${att.name || '附件'}`);
      rm.addEventListener('click', () => actions.removeAttachment?.(index));
      open.append(meta);
      card.append(open, rm);
      return card;
    }));
  }

  let connections, focus = 0;
  function render(s) {
    const signature = JSON.stringify([s.connections, s.connection, s.defaultId, s.busy, s.readOnlyDemo]);
    if (signature !== connections) {
      connections = signature;
      if (!menu.hidden && input.value.startsWith('/model ')) suggest();
      renderPicker(s);
    }
    if (s.readOnlyDemo) {
      input.placeholder = '读取文件（只读演示）';
      const hint = thread.querySelector('.hint');
      if (hint) hint.textContent = '只能读取合成目录，不可写入。';
    }
    if (input.value !== s.draft) { hideMenu(); input.value = s.draft; fitInput(); }
    renderAttachmentStrip(s);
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
    for (const row of s.messages) if (update(row, s)) changed = true;
    if (changed && s.follow) thread.scrollTop = thread.scrollHeight;
  }
  thread.replaceChildren(...thread.querySelectorAll('.hint'));
  render(read());
  watch(render);
}
builtinViews.set('chat', { mount });
})();
