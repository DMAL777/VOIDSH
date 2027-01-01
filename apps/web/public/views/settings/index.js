// 设置页使用同步 mount，返回清理函数或 { dispose, canLeave }。离开检查可异步返回 false。
const settingsPages = new Map(), settingsListeners = new Set();
function registerSettingsPage({ id, title, label, mount, canLeave }) {
  title ??= label;
  if (typeof id !== 'string' || !id.trim() || id === 'models' || settingsPages.has(id) ||
      typeof title !== 'string' || !title.trim() || typeof mount !== 'function' ||
      (canLeave !== undefined && typeof canLeave !== 'function')) throw Error('设置页标识重复或定义无效');
  const page = { id, title, mount, canLeave };
  settingsPages.set(id, page);
  for (const refresh of settingsListeners) refresh();
  return () => {
    if (settingsPages.get(id) !== page) return;
    settingsPages.delete(id);
    for (const refresh of settingsListeners) refresh();
  };
}

builtinViews.set('settings', {
  mount({ actions, listen, read, watch }) {
    const get = id => document.getElementById(id);
    const open = get('settingsOpen'), dialog = get('settingsDialog'), status = get('settingsStatus');
    const nav = get('settingsNav'), extension = get('settingsExtension'), prompt = get('settingsPrompt');
    const search = get('providerSearch'), list = get('providerList'), editor = get('settingsEditor');
    const name = get('providerName'), url = get('providerUrl'), protocol = get('providerProtocol'), key = get('providerKey');
    const noAuth = get('providerNoAuth'), result = get('providerResult');
    const modelId = get('modelId'), modelsTab = get('modelsTab'), modelList = get('modelList');
    const filter = get('modelSearch');
    let keyEndpoint, explicitDefault;
    const save = get('providerSave'), remove = get('providerDelete'), retry = get('settingsRetry');
    let providers = [], connections = [], revision, defaultId, current, rows = [], preferred, baseline;
    let epoch = 0, busy = '', replacing = false, invalid, pending, navigating = false;
    let page, mounted;

    function element(tag, text = '') {
      const el = document.createElement(tag);
      el.textContent = text;
      return el;
    }
    function note(text, failed = false) {
      status.textContent = text;
      status.classList.toggle('failed', failed);
    }
    function snapshot() {
      return JSON.stringify([name.value.trim(), url.value.trim(), protocol.value, noAuth.checked,
        key.value.trim(), modelId.value.trim(), rows.map(r => [r.uid, r.id.trim(), r.name.trim(), r.context.trim(), r.enabled]),
        rows.indexOf(preferred)]);
    }
    function dirty() { return baseline !== snapshot(); }
    function lock(operation) {
      busy = operation;
      editor.inert = get('settingsProviders').inert = operation === 'write' || operation === 'discover';
      save.disabled = !!operation || revision === undefined || !dirty();
      get('providerReset').disabled = !!operation || !dirty();
      retry.hidden = !!operation || revision !== undefined;
      get('providerDiscover').disabled = get('providerTest').disabled = !!operation;
      get('providerNew').disabled = !!operation;
      get('settingsClose').disabled = operation === 'write';
    }
    function clearError() {
      invalid?.setAttribute('aria-invalid', 'false');
      invalid = undefined;
    }
    function edited(message) {
      clearError();
      lock(busy);
      note(message || (dirty() ? '有未保存的修改' : ''));
    }
    function tab(showModels) {
      get('providerFields').hidden = showModels;
      get('modelFields').hidden = !showModels;
      get('connectionTab').setAttribute('aria-pressed', String(!showModels));
      modelsTab.setAttribute('aria-pressed', String(showModels));
      editor.scrollTop = 0;
    }
    function fail(field, message, models = false) {
      clearError();
      tab(models);
      if (models) { filter.value = ''; filterModels(); }
      invalid = field;
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      note(message, true);
    }
    function renderProviders() {
      const query = search.value.trim().toLowerCase();
      const items = providers.filter(p => [p.name, ...p.models, ...p.models.map(id => p.metadata?.[id]?.name)]
        .some(s => s?.toLowerCase().includes(query)));
      list.replaceChildren(...items.map(p => {
        const button = element('button');
        button.append(element('span', p.name), element('small', `${p.enabled.length}/${p.models.length}`));
        button.setAttribute('aria-current', String(current === p));
        button.addEventListener('click', () => {
          if (current !== p) leave(() => select(providers.find(item => item.id === p.id)));
        });
        return button;
      }));
      if (!items.length) list.append(element('small', query ? '没有匹配的供应商' : '暂无供应商'));
    }

    // 默认选择跟随草稿行，修改模型 ID 不会改变原连接的身份。
    function originalDefault() { return connections.find(c => c.id === defaultId); }
    function elsewhere() { return connections.find(c => c.providerId !== current?.id); }
    function fallback() {
      const enabled = rows.filter(r => r.enabled);
      const outside = originalDefault() && originalDefault().providerId !== current?.id;
      preferred = outside ? undefined : enabled.find(r => r.uid && r.uid === defaultId) ?? enabled[0];
      const next = preferred?.name || preferred?.id || elsewhere()?.displayName || elsewhere()?.modelId;
      return next ? `保存后默认模型将切换为「${next}」` : '保存后没有可用的默认模型';
    }
    function modelRow(id, enabled, meta = {}) {
      return { id, enabled, uid: meta.uid, name: meta.name ?? '', context: String(meta.contextWindow ?? '') };
    }
    function modelInput(r, prop, title) {
      const label = element('label'), input = element('input');
      input.value = r[prop];
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('aria-label', title);
      if (prop === 'context') input.inputMode = 'numeric';
      input.addEventListener('input', () => { r[prop] = input.value; edited(); });
      label.append(element('span', title), input);
      r.fields[prop] = input;
      return label;
    }
    function syncModels() {
      modelsTab.textContent = `聊天模型 · ${rows.filter(r => r.enabled).length}/${rows.length}`;
      for (const r of rows) {
        r.star.disabled = !r.enabled || preferred === r;
        r.star.textContent = preferred === r ? '默认模型' : '设为默认';
        r.star.setAttribute('aria-pressed', String(preferred === r));
      }
    }
    function renderModels() {
      modelList.replaceChildren(...rows.map(r => {
        const row = r.row = element('div'), label = element('label'), check = element('input');
        const controls = element('div'), drop = element('button', '移除');
        const star = r.star = element('button');
        controls.className = 'settings-row';
        check.type = 'checkbox';
        check.checked = r.enabled;
        check.addEventListener('change', () => {
          r.enabled = check.checked;
          let message;
          if (!r.enabled && preferred === r) {
            explicitDefault = false;
            message = fallback();
          } else if (r.enabled && !explicitDefault && r.uid && r.uid === defaultId) preferred = r;
          else if (r.enabled && !preferred && (!originalDefault() || originalDefault().providerId === current?.id)) fallback();
          syncModels();
          edited(message);
        });
        r.check = check;
        drop.setAttribute('aria-label', `移除模型 ${r.id}`);
        drop.addEventListener('click', () => {
          rows.splice(rows.indexOf(r), 1);
          if (preferred === r) explicitDefault = false;
          const message = preferred === r ? fallback() : '';
          renderModels();
          edited(message);
          modelId.focus();
        });
        star.addEventListener('click', () => {
          if (!r.enabled) return;
          preferred = r;
          explicitDefault = true;
          syncModels();
          edited();
          r.check.focus();
        });
        label.append(check, element('span', '启用'));
        controls.append(label, drop, star);
        r.fields = {};
        row.append(controls, modelInput(r, 'id', '模型 ID'), modelInput(r, 'name', '显示名'), modelInput(r, 'context', '上下文窗口'));
        return row;
      }));
      syncModels();
      filterModels();
    }
    function filterModels() {
      const query = filter.value.trim().toLowerCase();
      let found = false;
      for (const r of rows) {
        r.row.hidden = ![r.id, r.name].some(s => s.toLowerCase().includes(query));
        if (!r.row.hidden) found = true;
      }
      modelList.querySelector('small')?.remove();
      if (!found) modelList.append(element('small', query ? '没有匹配的聊天模型' : '暂无模型，可手动添加或从端点获取。'));
    }
    function addModel() {
      const id = modelId.value.trim();
      if (!id || rows.some(r => r.id.trim() === id)) return fail(modelId, id ? '该模型已存在' : '请输入模型 ID', true);
      rows.push(modelRow(id, true));
      if (!preferred && (!originalDefault() || originalDefault().providerId === current?.id)) fallback();
      filter.value = modelId.value = '';
      renderModels();
      edited();
      modelId.focus();
    }

    function localHost(host) {
      return ['localhost', '[::1]'].includes(host) || /^127(?:\.\d+){3}$/.test(host);
    }
    function endpoint() {
      try {
        const address = url.value.trim();
        if (!/^https?:\/\//i.test(address) || address.length > 2048 || /[?#\s\\]/.test(address)) return;
        const parsed = new URL(address);
        if (parsed.protocol === 'http:' && !localHost(parsed.hostname)) return;
        if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) return parsed;
      } catch { /* 错误在提交时聚焦到地址栏。 */ }
    }
    function reusable() {
      return current?.hasKey && current.baseUrl === url.value.trim() && current.protocol === protocol.value;
    }
    function clearKey() {
      keyEndpoint = undefined;
      key.value = '';
      key.type = 'password';
      replacing = false;
      get('providerKeyToggle').textContent = '显示';
    }
    function keyHint() {
      const host = endpoint()?.hostname ?? '';
      const local = localHost(host);
      get('noAuthRow').hidden = !local;
      if (!local) noAuth.checked = false;
      const keep = reusable() && !replacing;
      get('keySection').hidden = noAuth.checked;
      get('providerKeyChange').hidden = !keep;
      get('providerKeyCancel').hidden = !reusable() || !replacing;
      get('keyState').textContent = keep ? '已配置' : '';
      get('keyEntry').hidden = !!keep;
      get('keyHint').textContent = current?.hasKey && !reusable() ? '地址或协议已更改，请重新输入密钥。' : '';
    }
    function connection(saving) {
      if (saving && !name.value.trim()) return fail(name, '请输入供应商名称');
      if (saving && (name.value.trim().length > 80 || /[\x00-\x1f\x7f]/.test(name.value.trim()))) return fail(name, '供应商名称最多 80 个字符且不能含控制字符');
      if (saving && providers.some(p => p !== current && p.name.toLowerCase() === name.value.trim().toLowerCase())) return fail(name, '供应商名称已存在');
      if (!['openai-completions', 'openai-responses'].includes(protocol.value)) return fail(protocol, '请选择 API 协议');
      if (!endpoint()) return fail(url, '请输入 HTTPS 或本机 HTTP 地址，不能包含凭据、查询参数或片段');
      const fields = { id: current?.id, baseUrl: url.value.trim(), protocol: protocol.value, noAuth: noAuth.checked };
      if (!fields.noAuth && (!reusable() || replacing)) {
        if (!key.value.trim()) return fail(key, '请为当前地址和协议输入密钥');
        if (!/^[!-~]{1,8192}$/.test(key.value.trim()) || key.value.includes('***')) return fail(key, '密钥无效，请勿输入掩码或空格');
        fields.apiKey = key.value.trim();
      }
      return fields;
    }
    function select(p, empty = false) {
      current = p;
      explicitDefault = false;
      clearError();
      clearKey();
      get('settingsEmpty').hidden = !empty;
      get('providerForm').hidden = get('settingsFooter').hidden = empty;
      get('providerHeading').textContent = p?.name ?? '新增供应商';
      remove.hidden = !p;
      name.value = p?.name ?? '';
      url.value = p?.baseUrl ?? '';
      protocol.value = p?.protocol ?? 'openai-completions';
      noAuth.checked = !!p?.noAuth;
      filter.value = modelId.value = result.textContent = '';
      keyHint();
      const enabled = new Set(p?.enabled);
      rows = (p?.models ?? []).map(id => modelRow(id, enabled.has(id), p.metadata?.[id]));
      preferred = rows.find(r => r.enabled && r.uid && r.uid === defaultId);
      if (!preferred && !originalDefault()) preferred = rows.find(r => r.enabled);
      baseline = snapshot();
      tab(false);
      renderProviders();
      renderModels();
      note('');
      lock(busy);
    }

    function accept(data) {
      if (!Array.isArray(data?.providers) || !Number.isSafeInteger(data.revision)) throw Error('供应商数据无效');
      providers = data.providers;
      revision = data.revision;
      connections = data.connections ?? [];
      defaultId = data.defaultId;
    }
    // 关闭或卸载后，旧请求不再影响新草稿。
    async function request(operation, text, fetchData, apply) {
      if (busy) return false;
      const version = epoch, started = Date.now();
      const elapsed = () => `${Date.now() - started} ms`;
      lock(operation);
      note(text);
      try {
        const data = await fetchData();
        if (version !== epoch) return false;
        apply(data, elapsed());
        return true;
      } catch (error) {
        if (version !== epoch) return false;
        let reason = actions.describeError(error);
        if (operation === 'load') {
          if (error.status === 404) reason = '当前宿主没有设置接口，请更新并重启 VoidSH';
          reason = `读取失败，草稿可编辑。${reason}`;
        } else if (operation === 'discover') {
          reason = `连接失败 · ${elapsed()} · ${reason}`;
          result.textContent = reason;
          result.classList.toggle('failed', true);
        }
        note(reason, true);
        return false;
      } finally {
        if (version === epoch) lock('');
      }
    }
    function loadProviders() {
      return request('load', '正在读取供应商…', actions.providers, data => {
        accept(data);
        if (dirty()) {
          renderProviders();
          note('已加载供应商，保留当前草稿');
        } else {
          const active = connections.find(c => c.id === read().connection) ?? originalDefault();
          select(providers.find(p => p.id === active?.providerId) ?? providers[0], !providers.length);
        }
      });
    }
    function discover(test) {
      const fields = connection(false);
      if (!fields || busy) return;
      result.textContent = '';
      return request('discover', test ? '正在测试连接…' : '正在获取模型…', () => actions.discover(fields), (data, elapsed) => {
        const ids = new Set(data.models.map(id => id.trim()).filter(Boolean));
        result.classList.toggle('failed', false);
        result.textContent = `连接成功 · ${elapsed} · 获取 ${ids.size} 个模型`;
        if (test) return note(result.textContent);
        const known = new Set(rows.map(r => r.id.trim()));
        const added = [...ids].filter(id => !known.has(id));
        filter.value = '';
        for (const id of added) rows.push(modelRow(id, false));
        renderModels();
        tab(true);
        note(`${result.textContent}，新增 ${added.length} 个，请勾选后保存`);
      });
    }
    function write(fields) {
      if (busy || revision === undefined) return false;
      const deleting = fields.action === 'delete', before = defaultId;
      return request('write', '正在更新…', () => actions.change({ ...fields, revision }), data => {
        accept(data);
        search.value = '';
        select(providers.find(p => p.id === (data.savedId ?? fields.id)) ?? providers[0], !providers.length);
        const changed = before !== defaultId ? '。默认模型变更仅用于新会话，不切换已有会话' : '';
        note((deleting ? '已删除供应商' : '已保存，聊天模型已更新') + changed);
      });
    }
    function saveDraft() {
      if (busy || !dirty()) return false;
      if (revision === undefined) return fail(name, '请先重新加载供应商，再保存草稿');
      const fields = connection(true);
      if (!fields) return false;
      if (modelId.value.trim()) return fail(modelId, '请先添加模型或清空输入框', true);
      const seen = new Set(), enabled = [], metadata = Object.create(null);
      for (const r of rows) {
        const id = r.id.trim(), context = r.context.trim();
        if (!id || seen.has(id)) return fail(r.fields.id, id ? '模型 ID 重复' : '请输入模型 ID', true);
        if (id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) return fail(r.fields.id, '模型 ID 最多 256 个字符且不能含控制字符', true);
        if (r.name.trim().length > 256 || /[\x00-\x1f\x7f]/.test(r.name.trim())) return fail(r.fields.name, '显示名最多 256 个字符且不能含控制字符', true);
        if (context && (!/^\d+$/.test(context) || !Number.isSafeInteger(Number(context)) || Number(context) <= 4096)) {
          return fail(r.fields.context, '上下文窗口必须是大于 4096 的安全整数', true);
        }
        seen.add(id);
        if (r.enabled) enabled.push(id);
        metadata[id] = { uid: r.uid, name: r.name.trim() || undefined, contextWindow: context ? Number(context) : undefined };
      }
      if (preferred && (!preferred.uid || preferred.uid !== defaultId)) fields.defaultModel = preferred.id.trim();
      return write({ action: 'save', ...fields, name: name.value.trim(), models: [...seen], enabled, metadata });
    }

    function answer(choice) {
      if (prompt.open) prompt.close();
      const next = pending;
      pending = undefined;
      if (choice === 'discard') next?.();
      if (choice === 'save') {
        const version = epoch;
        Promise.resolve(saveDraft()).then(ok => { if (ok && version === epoch) next?.(); });
      }
    }
    function leave(next) {
      if (busy === 'write' || pending || navigating) return;
      if (!page && dirty()) {
        pending = next;
        get('settingsSaveContinue').disabled = !!busy || revision === undefined;
        prompt.showModal();
        return;
      }
      const check = mounted?.canLeave ?? page?.canLeave;
      if (!check) return next();
      const version = epoch;
      navigating = true;
      Promise.resolve().then(() => check.call(mounted ?? page)).then(ok => {
        if (version === epoch && ok !== false) next();
      }).catch(error => console.error('设置页离开检查失败', error)).finally(() => { navigating = false; });
    }
    function unmountPage() {
      epoch++;
      busy = '';
      clearKey();
      answer('cancel');
      try { mounted?.dispose?.(); } catch (error) { console.error('设置页清理失败', error); }
      mounted = page = undefined;
      extension.replaceChildren();
      modelList.replaceChildren();
      list.replaceChildren();
      search.value = modelId.value = '';
      rows = providers = connections = [];
      preferred = current = revision = defaultId = undefined;
    }
    function clear() {
      unmountPage();
      if (dialog.open) dialog.close();
    }
    function showPage(target) {
      unmountPage();
      page = target;
      extension.hidden = !page;
      get('settingsPage').hidden = !!page;
      renderNav();
      if (!page) {
        select();
        return loadProviders();
      }
      try {
        const instance = page.mount({ root: extension, read, actions });
        if (instance?.then) throw Error('设置页必须同步挂载');
        mounted = typeof instance === 'function' ? { dispose: instance } : instance;
      } catch (error) {
        extension.replaceChildren(element('p', `设置页加载失败，${error.message}`));
      }
    }
    function renderNav() {
      if (page && settingsPages.get(page.id) !== page) return showPage();
      nav.replaceChildren(...[undefined, ...settingsPages.values()].map(target => {
        const button = element('button', target?.title ?? '模型');
        button.setAttribute('aria-current', String(page === target));
        button.addEventListener('click', () => {
          if (page !== target) leave(() => showPage(target && settingsPages.get(target.id)));
        });
        return button;
      }));
    }
    settingsListeners.add(renderNav);
    listen(open, 'click', () => {
      if (dialog.open) return;
      dialog.showModal();
      return showPage();
    });
    listen(dialog, 'keydown', event => event.stopPropagation());
    listen(dialog, 'cancel', event => { event.preventDefault(); leave(clear); });
    listen(get('settingsClose'), 'click', () => leave(clear));
    listen(prompt, 'cancel', event => { event.preventDefault(); answer('cancel'); });
    listen(get('settingsCancel'), 'click', () => answer('cancel'));
    listen(get('settingsDiscard'), 'click', () => answer('discard'));
    listen(get('settingsSaveContinue'), 'click', () => answer('save'));
    listen(retry, 'click', loadProviders);
    listen(search, 'input', renderProviders);
    for (const id of ['providerNew', 'providerStart']) listen(get(id), 'click', () => leave(() => {
      search.value = '';
      select();
      name.focus();
    }));
    listen(get('connectionTab'), 'click', () => tab(false));
    listen(modelsTab, 'click', () => tab(true));
    listen(get('modelNew'), 'click', () => { tab(true); modelId.focus(); });
    listen(name, 'input', () => edited());
    listen(filter, 'input', filterModels);
    listen(modelId, 'input', () => edited());
    listen(get('modelAdd'), 'click', addModel);
    listen(modelId, 'keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addModel(); }
    });
    for (const field of [url, protocol, key, noAuth]) {
      listen(field, field === protocol || field === noAuth ? 'change' : 'input', () => {
        if (field === key) keyEndpoint = endpoint()?.href;
        else if (field !== url || (keyEndpoint && keyEndpoint !== endpoint()?.href) || reusable()) clearKey();
        result.textContent = '';
        keyHint();
        edited();
      });
    }
    listen(get('providerKeyChange'), 'click', () => {
      replacing = true;
      keyHint();
      key.focus();
    });
    listen(get('providerKeyCancel'), 'click', () => {
      clearKey();
      result.textContent = '';
      keyHint();
      edited();
    });
    listen(get('providerKeyToggle'), 'click', () => {
      key.type = key.type === 'password' ? 'text' : 'password';
      get('providerKeyToggle').textContent = key.type === 'password' ? '显示' : '隐藏';
    });
    listen(get('providerTest'), 'click', () => discover(true));
    listen(get('providerDiscover'), 'click', () => discover(false));
    listen(get('providerReset'), 'click', () => select(current));
    listen(save, 'click', saveDraft);
    listen(remove, 'click', () => {
      if (!current || busy) return;
      const next = elsewhere();
      const impact = originalDefault()?.providerId !== current.id ? '不影响默认模型。' : next ?
        `默认模型将切换为「${next.providerName} · ${next.displayName || next.modelId}」。` : '删除后将没有默认模型。';
      if (window.confirm(`删除供应商「${current.name}」及其 ${current.models.length} 个模型（已启用 ${current.enabled.length} 个）？${impact}未保存的修改也将丢失，此操作无法撤销。`)) {
        return write({ action: 'delete', id: current.id });
      }
    });
    function ready(snapshot) {
      open.hidden = snapshot.readOnlyDemo;
      open.disabled = !snapshot.ready || snapshot.readOnlyDemo;
    }
    ready(read());
    watch(ready);
    return () => { settingsListeners.delete(renderNav); clear(); nav.replaceChildren(); };
  },
});
