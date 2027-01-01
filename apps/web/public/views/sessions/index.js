(() => {
const MAX_VISIBLE_SESSIONS = 5;

function relativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMon = Math.floor(diffDay / 30);
  if (diffMon < 12) return `${diffMon}mo`;
  return `${Math.floor(diffMon / 12)}y`;
}

function makeGlyph(kind, fallback = '') {
  const el = document.createElement('span');
  el.className = `ws-glyph ws-glyph-${kind}`;
  el.setAttribute('aria-hidden', 'true');
  if (fallback) el.textContent = fallback;
  return el;
}

function mountSessions({ root, actions, read, watch, cleanup }) {
  const sessionListEl = document.getElementById('sessions');
  // 菜单归属本视图 root，卸载/裁剪时一并移除，不写外部公共 DOM。
  const menuEl = document.createElement('div');
  menuEl.className = 'ctx-menu';
  menuEl.setAttribute('role', 'menu');
  menuEl.hidden = true;
  (root || sessionListEl?.parentNode)?.appendChild?.(menuEl);

  // UI 展开态（会话分组折叠与「展开其余 N 个会话」）仅保存在当前页面内存。
  const collapsedGroups = new Set();
  const expandedGroups = new Set();
  let lastHighlight = '';
  let menuOpen = false;
  let menuAnchorCleanup = null;

  function closeMenu() {
    if (!menuEl) return;
    menuOpen = false;
    menuEl.hidden = true;
    menuEl.replaceChildren();
    menuAnchorCleanup?.();
    menuAnchorCleanup = null;
  }

  function positionMenu(x, y) {
    if (!menuEl) return;
    menuEl.hidden = false;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768;
    const mw = menuEl.offsetWidth || 180;
    const mh = menuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(x, vw - mw - 8));
    const top = Math.max(8, Math.min(y, vh - mh - 8));
    if (menuEl.style) {
      menuEl.style.left = `${left}px`;
      menuEl.style.top = `${top}px`;
    }
  }

  function addMenuItem(parent, label, onClick, opts = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-menu-item';
    if (opts.danger) btn.classList.add('danger');
    if (opts.checked) btn.classList.add('is-checked');
    btn.setAttribute('role', 'menuitem');
    btn.textContent = label;
    if (opts.disabled) btn.disabled = true;
    btn.addEventListener('click', event => {
      event.stopPropagation?.();
      if (opts.keepOpen) {
        onClick(btn);
        return;
      }
      closeMenu();
      onClick();
    });
    parent.appendChild(btn);
    return btn;
  }

  function addMenuDivider(parent) {
    const div = document.createElement('div');
    div.className = 'ctx-menu-divider';
    parent.appendChild(div);
  }

  function openMenuAt(x, y, build, anchorEl) {
    if (!menuEl) return;
    closeMenu();
    build(menuEl);
    menuOpen = true;
    positionMenu(x, y);
    if (anchorEl?.classList) {
      anchorEl.classList.toggle('menu-open', true);
      menuAnchorCleanup = () => anchorEl.classList.toggle('menu-open', false);
    }
  }

  function anchorPos(btn, fallbackRow) {
    const r = btn?.getBoundingClientRect?.();
    if (r && (r.width > 0 || r.height > 0)) return { x: r.left, y: r.bottom + 4 };
    const fr = fallbackRow?.getBoundingClientRect?.();
    if (fr && (fr.width > 0 || fr.height > 0)) return { x: Math.max(8, fr.right - 160), y: fr.bottom + 4 };
    return { x: 200, y: 120 };
  }

  function openWorkspaceMenu(w, x, y, anchorEl) {
    openMenuAt(x, y, root => {
      addMenuItem(root, '重命名', () => actions.promptRenameWorkspace?.(w));
      addMenuItem(root, '在文件管理器中打开', () => {
        void actions.manageWorkspace?.('reveal', { id: w.id });
      }, { disabled: w.status === 'missing-dir' });
      addMenuDivider(root);
      addMenuItem(root, '移除工作区', () => actions.promptRemoveWorkspace?.(w), { danger: true });
    }, anchorEl);
  }

  function openSessionMenu(id, name, currentWsId, workspaces, running, x, y, anchorEl) {
    openMenuAt(x, y, root => {
      addMenuItem(root, '重命名', () => actions.promptRenameSession?.(id, name));
      const moveHeader = document.createElement('div');
      moveHeader.className = 'ctx-menu-sublabel';
      moveHeader.textContent = '移动分组（不改会话目录）';
      addMenuDivider(root);
      root.appendChild(moveHeader);
      const targets = [
        ...workspaces.map(w => ({ id: w.id, label: w.status === 'missing-dir' ? `${w.title}（目录不可用）` : w.title })),
        { id: null, label: '未分组' },
      ];
      for (const target of targets) {
        const isCurrent = (target.id ?? null) === (currentWsId ?? null);
        addMenuItem(root, isCurrent ? `✓ ${target.label}` : target.label, () => {
          void actions.manageSession?.('move', id, { workspaceId: target.id });
        }, { checked: isCurrent, disabled: isCurrent });
      }
      addMenuDivider(root);
      addMenuItem(root, running ? '删除会话（运行中）' : '删除会话', () => actions.promptDeleteSession?.(id, name), {
        danger: true,
        disabled: running,
      });
    }, anchorEl);
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    const onDocClick = event => {
      if (menuOpen && menuEl && !menuEl.contains?.(event.target)) closeMenu();
    };
    const onDocKey = event => {
      if (menuOpen && event.key === 'Escape') closeMenu();
    };
    const onScroll = () => { if (menuOpen) closeMenu(); };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKey);
    sessionListEl?.addEventListener?.('scroll', onScroll);
    cleanup(() => {
      closeMenu();
      menuEl.remove?.();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKey);
      sessionListEl?.removeEventListener?.('scroll', onScroll);
    });
  } else {
    cleanup(() => { closeMenu(); menuEl.remove?.(); });
  }
  cleanup(() => sessionListEl?.replaceChildren());

  function groupIdForSession(id, workspaces, sessionGroups) {
    if (sessionGroups && sessionGroups.has(id)) {
      const gid = sessionGroups.get(id);
      if (!gid) return null;
      return workspaces.some(w => w.id === gid) ? gid : null;
    }
    const found = workspaces.find(w => Array.isArray(w.sessionIds) && w.sessionIds.includes(id));
    return found ? found.id : null;
  }

  function render(s) {
    if (!sessionListEl) return;
    const {
      search = '', sortBy = 'recent', filterBy = 'all', highlightWorkspace = '',
      sessionIds = [], workspaces = [], session = '', names = new Map(),
      pendingSessions = new Set(), runningSessions = new Set(),
      sessionUpdated = new Map(), sessionDates = new Map(), sessionGroups = new Map(),
      managing = false, ready = true,
    } = s;

    if (highlightWorkspace && highlightWorkspace !== lastHighlight) {
      collapsedGroups.delete(highlightWorkspace);
    }
    lastHighlight = highlightWorkspace;

    const keyword = search.trim().toLowerCase();
    sessionListEl.replaceChildren();

    // 首次无工作区且没有任何会话：展示空状态引导卡片。
    if (!workspaces.length && !sessionIds.length) {
      const empty = document.createElement('div');
      empty.className = 'ws-empty';
      const icon = document.createElement('div');
      icon.className = 'ws-empty-icon';
      icon.appendChild(makeGlyph('folder-lg'));
      const title = document.createElement('div');
      title.className = 'ws-empty-title';
      title.textContent = '还没有工作区';
      const desc = document.createElement('p');
      desc.className = 'ws-empty-desc';
      desc.textContent = '先选择一个本机文件夹作为工作区，再在其中新建会话。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ws-empty-btn primary';
      btn.textContent = '选择工作区文件夹';
      btn.disabled = managing || !ready;
      btn.addEventListener('click', () => { void actions.pickAndCreate?.(); });
      empty.append(icon, title, desc, btn);
      sessionListEl.appendChild(empty);
      return;
    }

    const updatedTime = id => {
      const raw = sessionUpdated.get(id) || sessionDates.get(id) || '';
      const ts = Date.parse(raw);
      return Number.isFinite(ts) ? ts : 0;
    };

    // 按权威分组映射归桶：优先 metadata.workspaceId，回退 w.sessionIds。
    const buckets = new Map(workspaces.map(w => [w.id, []]));
    const ungroupedIds = [];
    for (const id of sessionIds) {
      const gid = groupIdForSession(id, workspaces, sessionGroups);
      if (gid && buckets.has(gid)) buckets.get(gid).push(id);
      else ungroupedIds.push(id);
    }

    const sortSessions = ids => [...ids].sort((a, b) => {
      if (sortBy === 'name') return (names.get(a) || a).localeCompare(names.get(b) || b, 'zh-CN');
      return updatedTime(b) - updatedTime(a);
    });

    const sortedWorkspaces = [...workspaces].sort((a, b) => {
      if (sortBy === 'name') return a.title.localeCompare(b.title, 'zh-CN');
      const aIds = buckets.get(a.id) ?? [];
      const bIds = buckets.get(b.id) ?? [];
      const aTs = Math.max(Date.parse(a.updatedAt || a.createdAt || '') || 0, ...aIds.map(updatedTime));
      const bTs = Math.max(Date.parse(b.updatedAt || b.createdAt || '') || 0, ...bIds.map(updatedTime));
      return bTs - aTs;
    });

    let renderedGroups = 0;

    function renderGroup(w, rawIds) {
      const isUngrouped = !w;
      const missing = w?.status === 'missing-dir';
      const groupKey = w ? w.id : '__ungrouped__';
      const ordered = sortSessions(rawIds);

      if (isUngrouped && !ordered.length) return;
      if (!isUngrouped && filterBy === 'nonempty' && !ordered.length && !keyword) return;

      const wsMatches = !!keyword && !isUngrouped && `${w.title} ${w.path}`.toLowerCase().includes(keyword);
      const matchingIds = keyword
        ? ordered.filter(id => `${names.get(id) || ''} ${id} ${w?.title ?? ''} ${w?.path ?? ''}`.toLowerCase().includes(keyword))
        : ordered;

      if (keyword && !matchingIds.length && !wsMatches) return;
      renderedGroups++;

      const isHighlighted = !isUngrouped && w.id === highlightWorkspace;
      const isCollapsed = keyword ? false : collapsedGroups.has(groupKey);
      const isExpandedAll = !!keyword || expandedGroups.has(groupKey);

      const groupEl = document.createElement('div');
      groupEl.className = 'ws-group';
      if (isUngrouped) groupEl.classList.add('is-ungrouped');
      if (missing) groupEl.classList.add('is-missing');
      if (isHighlighted) groupEl.classList.add('is-highlighted');
      groupEl.dataset.workspaceId = groupKey;

      const row = document.createElement('div');
      row.className = 'ws-row';
      if (missing) row.classList.add('missing');

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'ws-row-main';
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.title = isUngrouped ? '未分组会话' : (missing ? `${w.title}（目录不可用）\n${w.path}` : w.path);

      const chevron = document.createElement('span');
      chevron.className = 'ws-chevron' + (isCollapsed ? '' : ' is-open');
      chevron.appendChild(makeGlyph('chevron'));

      const icon = document.createElement('span');
      icon.className = 'ws-folder-icon';
      icon.appendChild(makeGlyph(isUngrouped ? 'list' : 'folder'));

      const label = document.createElement('span');
      label.className = 'ws-row-title';
      label.textContent = isUngrouped ? '未分组' : w.title;

      toggle.append(chevron, icon, label);
      if (missing) {
        const warnDot = document.createElement('span');
        warnDot.className = 'ws-missing-badge';
        warnDot.textContent = '目录不可用';
        toggle.appendChild(warnDot);
      }

      toggle.addEventListener('click', () => {
        if (collapsedGroups.has(groupKey)) collapsedGroups.delete(groupKey);
        else collapsedGroups.add(groupKey);
        render(read());
      });
      row.appendChild(toggle);

      if (!isUngrouped) {
        const rowActions = document.createElement('div');
        rowActions.className = 'ws-row-actions';

        const newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.className = 'ws-row-btn';
        newBtn.title = missing ? '目录不可用，无法新建会话' : `在「${w.title}」新建会话`;
        newBtn.setAttribute('aria-label', newBtn.title);
        newBtn.disabled = managing || missing;
        newBtn.appendChild(makeGlyph('plus', '+'));
        newBtn.addEventListener('click', event => {
          event.stopPropagation?.();
          collapsedGroups.delete(groupKey);
          void actions.createSession?.(w.id);
        });

        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'ws-row-btn';
        moreBtn.title = '工作区操作';
        moreBtn.setAttribute('aria-label', `${w.title} 更多操作`);
        moreBtn.appendChild(makeGlyph('more', '⋯'));
        moreBtn.addEventListener('click', event => {
          event.stopPropagation?.();
          const pos = anchorPos(moreBtn, row);
          openWorkspaceMenu(w, pos.x, pos.y, row);
        });

        rowActions.append(newBtn, moreBtn);
        row.appendChild(rowActions);
        row.addEventListener('contextmenu', event => {
          event.preventDefault?.();
          openWorkspaceMenu(w, event.clientX ?? 160, event.clientY ?? 120, row);
        });
      }

      groupEl.appendChild(row);

      if (!isCollapsed) {
        const children = document.createElement('div');
        children.className = 'ws-children';
        const showIds = isExpandedAll ? matchingIds : matchingIds.slice(0, MAX_VISIBLE_SESSIONS);

        for (const id of showIds) {
          const name = names.get(id) || id;
          const pending = pendingSessions.has(id);
          const running = runningSessions.has(id);
          const stamp = relativeTime(sessionUpdated.get(id) || sessionDates.get(id));

          const sRow = document.createElement('div');
          sRow.className = 'sess-row';
          if (pending) sRow.classList.add('is-pending');
          else if (running) sRow.classList.add('is-running');
          if (id === session) sRow.classList.add('active');

          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'sess-row-main';
          openBtn.title = pending ? `待审批 · ${name}` : running ? `运行中 · ${name}` : name;

          const nameSpan = document.createElement('span');
          nameSpan.className = 'sess-row-title';
          nameSpan.textContent = name;
          openBtn.appendChild(nameSpan);

          if (stamp) {
            const timeSpan = document.createElement('span');
            timeSpan.className = 'sess-row-time';
            timeSpan.textContent = stamp;
            openBtn.appendChild(timeSpan);
          }

          openBtn.addEventListener('click', () => { void actions.open?.(id); });

          const sMore = document.createElement('button');
          sMore.type = 'button';
          sMore.className = 'ws-row-btn sess-more';
          sMore.title = '会话操作';
          sMore.setAttribute('aria-label', `${name} 更多操作`);
          sMore.appendChild(makeGlyph('more', '⋯'));
          sMore.addEventListener('click', event => {
            event.stopPropagation?.();
            const pos = anchorPos(sMore, sRow);
            openSessionMenu(id, name, w?.id ?? null, workspaces, running, pos.x, pos.y, sRow);
          });

          sRow.append(openBtn, sMore);
          sRow.addEventListener('contextmenu', event => {
            event.preventDefault?.();
            openSessionMenu(id, name, w?.id ?? null, workspaces, running, event.clientX ?? 160, event.clientY ?? 160, sRow);
          });
          children.appendChild(sRow);
        }

        if (!isExpandedAll && matchingIds.length > MAX_VISIBLE_SESSIONS) {
          const rest = matchingIds.length - MAX_VISIBLE_SESSIONS;
          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'ws-more-toggle';
          expandBtn.textContent = `展开其余 ${rest} 个会话`;
          expandBtn.addEventListener('click', () => {
            expandedGroups.add(groupKey);
            render(read());
          });
          children.appendChild(expandBtn);
        } else if (!keyword && expandedGroups.has(groupKey) && matchingIds.length > MAX_VISIBLE_SESSIONS) {
          const foldBtn = document.createElement('button');
          foldBtn.type = 'button';
          foldBtn.className = 'ws-more-toggle';
          foldBtn.textContent = '收起';
          foldBtn.addEventListener('click', () => {
            expandedGroups.delete(groupKey);
            render(read());
          });
          children.appendChild(foldBtn);
        } else if (!matchingIds.length && !isUngrouped && !keyword) {
          const hint = document.createElement('div');
          hint.className = 'ws-group-empty';
          hint.textContent = missing ? '目录已移除或移动' : '暂无会话，点击 + 新建';
          children.appendChild(hint);
        }

        groupEl.appendChild(children);
      }

      sessionListEl.appendChild(groupEl);
      if (isHighlighted) groupEl.scrollIntoView?.({ block: 'nearest' });
    }

    for (const w of sortedWorkspaces) renderGroup(w, buckets.get(w.id) ?? []);
    renderGroup(null, ungroupedIds);

    if (!renderedGroups) {
      const noMatch = document.createElement('div');
      noMatch.className = 'ws-no-match';
      noMatch.textContent = keyword ? '未找到匹配的工作区或会话' : '当前筛选下没有工作区';
      sessionListEl.appendChild(noMatch);
    }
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
      const pending = pendingSessions.has(id), running = runningSessions.has(id);
      const button = document.createElement('button');
      button.type = 'button';
      button.title = `${names.get(id)} · ${id}`;
      button.textContent = (pending ? '待审批 · ' : running ? '运行中 · ' : '') + names.get(id);
      if (pending) button.classList.add('is-pending');
      else if (running) button.classList.add('is-running');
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
