builtinViews.set('workspace', { mount({ listen, actions, read, watch, cleanup }) {
  const get = id => document.getElementById(id);
  const searchBtn = get('sidebarSearchBtn');
  const searchRow = get('sidebarSearchRow');
  const searchInput = get('sessionSearch');
  const searchClear = get('sessionSearchClear');
  const filterBtn = get('sidebarFilterBtn');
  const filterPopover = get('sidebarFilterPopover');
  const addBtn = get('workspaceAddBtn');
  const noteEl = get('workspaceNote');

  let popoverOpen = false;
  let lastSearchOpen = false;

  function setPopover(open) {
    popoverOpen = !!open;
    if (filterPopover) filterPopover.hidden = !popoverOpen;
    filterBtn?.setAttribute?.('aria-expanded', String(popoverOpen));
    filterBtn?.classList?.toggle('is-active', popoverOpen || read().sortBy !== 'recent' || read().filterBy !== 'all');
  }

  if (searchBtn) {
    listen(searchBtn, 'click', () => {
      const next = !read().searchOpen;
      setPopover(false);
      actions.setSearchOpen?.(next);
      if (next) searchInput?.focus?.();
    });
  }
  if (searchInput) {
    listen(searchInput, 'input', () => {
      const fn = actions.search ?? (() => {});
      fn(searchInput.value);
    });
    listen(searchInput, 'keydown', event => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        actions.setSearchOpen?.(false);
      }
    });
  }
  if (searchClear) {
    listen(searchClear, 'click', () => {
      actions.search?.('');
      searchInput?.focus?.();
    });
  }
  if (filterBtn && filterPopover) {
    listen(filterBtn, 'click', event => {
      event.stopPropagation?.();
      setPopover(!popoverOpen);
    });
    listen(filterPopover, 'click', event => {
      const item = event.target?.closest?.('.ws-popover-item');
      if (!item) return;
      if (item.dataset?.sort) actions.setSort?.(item.dataset.sort);
      if (item.dataset?.filter) actions.setFilter?.(item.dataset.filter);
      setPopover(false);
    });
    if (typeof document !== 'undefined' && document.addEventListener) {
      const onDocClick = event => {
        if (!popoverOpen) return;
        if (filterPopover.contains?.(event.target) || filterBtn.contains?.(event.target)) return;
        setPopover(false);
      };
      const onDocKey = event => {
        if (popoverOpen && event.key === 'Escape') {
          setPopover(false);
          filterBtn.focus?.();
        }
      };
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onDocKey);
      cleanup(() => {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKey);
      });
    }
  }
  if (addBtn) {
    listen(addBtn, 'click', () => {
      setPopover(false);
      if (actions.pickAndCreate) void actions.pickAndCreate();
      else actions.promptAdd?.('');
    });
  }

  function render(s) {
    if (searchRow) searchRow.hidden = !s.searchOpen;
    if (searchBtn) {
      searchBtn.setAttribute('aria-expanded', String(!!s.searchOpen));
      searchBtn.classList.toggle('is-active', !!s.searchOpen || !!(s.search && s.search.trim()));
    }
    if (searchInput && searchInput.value !== s.search) searchInput.value = s.search || '';
    if (searchClear) searchClear.hidden = !(s.search && s.search.length);
    if (s.searchOpen && !lastSearchOpen) searchInput?.focus?.();
    lastSearchOpen = !!s.searchOpen;

    if (filterBtn) {
      filterBtn.classList.toggle('is-active', popoverOpen || s.sortBy !== 'recent' || s.filterBy !== 'all');
    }
    if (filterPopover) {
      for (const btn of filterPopover.querySelectorAll?.('[data-sort]') ?? []) {
        const checked = btn.dataset.sort === s.sortBy;
        btn.setAttribute('aria-checked', String(checked));
        btn.classList.toggle('is-checked', checked);
      }
      for (const btn of filterPopover.querySelectorAll?.('[data-filter]') ?? []) {
        const checked = btn.dataset.filter === s.filterBy;
        btn.setAttribute('aria-checked', String(checked));
        btn.classList.toggle('is-checked', checked);
      }
    }
    if (addBtn) addBtn.disabled = !!s.managing || !s.ready;
    if (noteEl) {
      noteEl.textContent = s.note || '';
      noteEl.classList.toggle('missing', !!s.failed);
    }
  }

  render(read());
  watch(render);
} });
