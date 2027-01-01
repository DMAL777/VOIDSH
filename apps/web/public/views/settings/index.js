// 配置草稿只属于本次弹窗。密钥不进入 Store，关闭、切换和卸载均清空。
builtinViews.set('settings', {
  mount({ actions, listen, read, watch }) {
    const get = id => document.getElementById(id);
    const open = get('settingsOpen'), dialog = get('settingsDialog'), status = get('settingsStatus');
    const search = get('providerSearch'), list = get('providerList'), editor = get('settingsEditor');
    const name = get('providerName'), url = get('providerUrl'), protocol = get('providerProtocol'), key = get('providerKey');
    const modelId = get('modelId'), modelsTab = get('modelsTab'), modelList = get('modelList');
    const save = get('providerSave'), remove = get('providerDelete'), retry = get('settingsRetry');
    let providers = [], revision, current, models, enabled;
    let epoch = 0, busy = '', dirty = false;
    function note(text, failed = false) {
      status.textContent = text;
      status.classList.toggle('failed', failed);
    }
    function edited() {
      dirty = true;
      if (revision !== undefined) note('有未保存的修改');
    }
    function lock(operation) {
      busy = operation;
      editor.inert = get('settingsProviders').inert = operation === 'write' || operation === 'discover';
      save.disabled = !!operation || revision === undefined;
      retry.hidden = !!operation || revision !== undefined;
      get('providerDiscover').disabled = !!operation;
      get('providerNew').disabled = !!operation || revision === undefined;
      get('settingsClose').disabled = operation === 'write';
    }
    function discard() {
      return !dirty || window.confirm('放弃未保存的修改？');
    }
    function clear() {
      epoch++;
      key.value = search.value = modelId.value = '';
      list.replaceChildren();
      modelList.replaceChildren();
      dirty = false;
      if (dialog.open) dialog.close();
    }
    function close() {
      if (busy !== 'write' && discard()) clear();
    }
    function tab(showModels) {
      get('providerFields').hidden = showModels;
      get('modelFields').hidden = !showModels;
      get('connectionTab').setAttribute('aria-pressed', String(!showModels));
      modelsTab.setAttribute('aria-pressed', String(showModels));
      editor.scrollTop = 0;
    }
    function element(tag, text) {
      const el = document.createElement(tag);
      el.textContent = text;
      return el;
    }
    function renderProviders() {
      const query = search.value.trim().toLowerCase();
      const items = providers.filter(p => [p.name, ...p.models].some(s => s.toLowerCase().includes(query)));
      list.replaceChildren(...items.map(p => {
        const button = document.createElement('button');
        button.append(element('span', p.name), element('small', `${p.enabled.length}/${p.models.length}`));
        button.setAttribute('aria-current', String(current === p));
        button.addEventListener('click', () => {
          if (current !== p && discard()) select(p);
        });
        return button;
      }));
      if (!items.length) list.append(element('small', query ? '没有匹配的供应商' : '暂无供应商'));
    }
    function count() {
      modelsTab.textContent = `聊天模型 · ${enabled.size}/${models.size}`;
    }
    function renderModels() {
      count();
      modelList.replaceChildren(...Array.from(models, id => {
        const row = document.createElement('div'), label = document.createElement('label');
        const check = document.createElement('input'), drop = element('button', '移除');
        check.type = 'checkbox';
        check.checked = enabled.has(id);
        check.addEventListener('change', () => {
          if (check.checked) enabled.add(id); else enabled.delete(id);
          count();
          edited();
        });
        drop.setAttribute('aria-label', `移除模型 ${id}`);
        drop.addEventListener('click', () => {
          models.delete(id);
          enabled.delete(id);
          renderModels();
          edited();
          modelId.focus();
        });
        label.append(check, element('span', id));
        row.append(label, drop);
        return row;
      }));
      if (!models.size) modelList.append(element('small', '暂无模型，可手动添加或从端点获取。'));
    }
    function needsKey() {
      return !current?.hasKey || current.baseUrl !== url.value.trim() || current.protocol !== protocol.value;
    }
    function keyHint() {
      key.placeholder = needsKey() ? '请输入密钥' : '已配置，留空沿用原密钥';
    }
    function select(p) {
      current = p;
      dirty = false;
      get('providerHeading').textContent = p?.name ?? '新增供应商';
      remove.hidden = !p;
      name.value = p?.name ?? '';
      url.value = p?.baseUrl ?? '';
      protocol.value = p?.protocol ?? 'openai-completions';
      key.value = modelId.value = '';
      keyHint();
      models = new Set(p?.models);
      enabled = new Set(p?.enabled);
      tab(false);
      renderProviders();
      renderModels();
      note(p ? '' : '填写连接信息后，可获取或手动添加模型');
    }
    // 关闭后旧读取或发现应答不得污染重新打开的弹窗。
    async function request(operation, text, fetchData, apply) {
      const version = epoch;
      lock(operation);
      note(text);
      try {
        const data = await fetchData();
        if (version === epoch) apply(data);
      } catch (error) {
        if (version !== epoch) return;
        if (operation === 'load') {
          const reason = error.status === 404 ? '当前宿主没有设置接口，请更新并重启 VoidSH' : actions.describeError(error);
          note(`读取失败，草稿可编辑。${reason}`, true);
        } else note(actions.describeError(error), true);
      } finally {
        if (version === epoch) lock('');
      }
    }
    function loadProviders() {
      return request('load', '正在读取供应商…', actions.providers, data => {
        if (!Array.isArray(data?.providers) || !Number.isSafeInteger(data.revision)) throw Error('供应商数据无效');
        providers = data.providers;
        revision = data.revision;
        // 初次请求可能比用户输入慢，重试也不能清空已经填写的字段。
        if (dirty || name.value || url.value || key.value || modelId.value) {
          renderProviders();
          note('已加载供应商，保留当前草稿');
        } else select(providers[0]);
      });
    }
    listen(retry, 'click', loadProviders);
    listen(open, 'click', () => {
      if (dialog.open) return;
      revision = undefined;
      providers = [];
      select();
      dialog.showModal();
      return loadProviders();
    });
    listen(dialog, 'keydown', event => event.stopPropagation());
    listen(dialog, 'cancel', event => { event.preventDefault(); close(); });
    // inert 子树、滚动条及拖选结束都可能命中 dialog，关闭只接受关闭按钮和 Esc。
    listen(get('settingsClose'), 'click', close);
    listen(search, 'input', renderProviders);
    listen(get('providerNew'), 'click', () => {
      if (!discard()) return;
      search.value = '';
      select();
      name.focus();
    });
    listen(get('connectionTab'), 'click', () => tab(false));
    listen(modelsTab, 'click', () => tab(true));
    listen(get('modelNew'), 'click', () => { tab(true); modelId.focus(); });
    for (const field of [name, url, protocol, key]) {
      listen(field, field === protocol ? 'change' : 'input', () => { keyHint(); edited(); });
    }
    function addModel() {
      const id = modelId.value.trim();
      if (!id || models.has(id)) return note(id ? '该模型已存在' : '请输入模型 ID', true);
      models.add(id);
      enabled.add(id);
      modelId.value = '';
      renderModels();
      edited();
      modelId.focus();
    }
    listen(get('modelAdd'), 'click', addModel);
    listen(modelId, 'keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addModel(); }
    });
    function connection(saving) {
      const apiKey = key.value.trim(), baseUrl = url.value.trim();
      const missing = saving && !name.value.trim() ? name : !baseUrl ? url : needsKey() && !apiKey ? key : null;
      if (missing) {
        tab(false);
        missing.focus();
        note(missing === name ? '请输入供应商名称' : missing === url ? '请输入端点地址' : '请为当前地址和协议输入密钥', true);
        return;
      }
      return { id: current?.id, baseUrl, protocol: protocol.value, apiKey: apiKey || undefined };
    }
    listen(get('providerDiscover'), 'click', () => {
      const fields = connection(false);
      if (!fields || busy) return;
      return request('discover', '正在获取模型…', () => actions.discover(fields), data => {
        const before = models.size;
        for (const id of data.models) models.add(id);
        const added = models.size - before;
        if (added) dirty = true;
        renderModels();
        tab(true);
        note(`获取 ${data.models.length} 个模型，新增 ${added} 个。请勾选后保存`);
      });
    });
    function write(fields) {
      if (busy || revision === undefined) return;
      return request('write', '正在更新…', () => actions.change({ ...fields, revision }), data => {
        providers = data.providers;
        revision = data.revision;
        search.value = '';
        select(providers.find(p => p.id === (data.savedId ?? fields.id)) ?? providers[0]);
        note(fields.action === 'delete' ? '已删除供应商' : '已保存，聊天模型已更新');
      });
    }
    listen(save, 'click', () => {
      const fields = connection(true);
      if (fields) return write({ action: 'save', ...fields, name: name.value.trim(), models: [...models], enabled: [...enabled] });
    });
    listen(remove, 'click', () => {
      if (current && window.confirm(`删除供应商「${current.name}」及其所有模型连接？`)) {
        return write({ action: 'delete', id: current.id });
      }
    });
    function ready(snapshot) {
      open.hidden = snapshot.readOnlyDemo;
      open.disabled = !snapshot.ready || snapshot.readOnlyDemo;
    }
    ready(read());
    watch(ready);
    return clear;
  },
});
