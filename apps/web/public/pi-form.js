// Pi 表单渲染组件（普通浏览器脚本，沿用 client.js 的顶层函数全局模式）。
// createPiForm(root, submit) -> { show(request|null) }
// 只负责渲染与取值：网络、轮询、过期与视图切换由调用方接线。
// 所有文本一律经 textContent / value 写入，不拼接 HTML 字符串（验收：文本安全）。
function createPiForm(root, submit) {
  // current 持有当前渲染的表单状态；切换请求时整体重建，旧状态因 current !== state 自然失效。
  let current = null;

  function make(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function setBusy(state, busy) {
    state.busy = busy;
    for (const el of state.controls) el.disabled = busy;
  }

  function showError(state, error) {
    if (!state.errorEl) {
      state.errorEl = make('div', 'pi-form-error');
      state.box.append(state.errorEl);
    }
    state.errorEl.textContent = `提交失败：${error?.message ?? error ?? '网络不可用'}（可重试）`;
  }

  function doSubmit(state, value) {
    // 防双击：pending 期间的重复点击直接忽略；已切换走的表单也不再动作。
    if (current !== state || state.busy) return;
    setBusy(state, true);
    if (state.errorEl) state.errorEl.textContent = '';
    const request = state.request;
    // 同步调用 submit；同步抛错也按失败处理。
    let outcome;
    try {
      outcome = Promise.resolve(submit(request, value));
    } catch (error) {
      outcome = Promise.reject(error);
    }
    outcome.then(
      () => {
        // 成功：保持禁用，等调用方 show(null) 或 show(下一条) 更新；切换后 current !== state，旧回调不碰新表单。
      },
      (error) => {
        if (current !== state) return;
        setBusy(state, false);
        showError(state, error);
      },
    );
  }

  function makeButton(label, onClick) {
    const btn = make('button', 'pi-form-btn', label);
    btn.addEventListener('click', onClick);
    return btn;
  }

  function build(request) {
    root.replaceChildren();
    const box = make('div', 'pi-form');
    const state = { request, titleEl: null, messageEl: null, box, controls: [], busy: false, errorEl: null };
    const titleEl = make('div', 'pi-form-title', request.title);
    state.titleEl = titleEl;
    box.append(titleEl);

    if (request.kind === 'confirm') {
      const msg = make('div', 'pi-form-message', request.message ?? '');
      state.messageEl = msg;
      box.append(msg);
      const ok = makeButton('确认', () => doSubmit(state, true));
      const no = makeButton('否', () => doSubmit(state, false));
      const cancel = makeButton('取消', () => doSubmit(state, null));
      state.controls.push(ok, no, cancel);
      box.append(ok, no, cancel);
    } else if (request.kind === 'select') {
      const sel = document.createElement('select');
      sel.className = 'pi-form-select';
      for (const option of request.options ?? []) {
        const item = document.createElement('option');
        item.value = option;
        item.textContent = option;
        sel.append(item);
      }
      // prefill 只有在选项里才回落选中，避免塞进非法值。
      if (typeof request.prefill === 'string' && (request.options ?? []).includes(request.prefill)) sel.value = request.prefill;
      const send = makeButton('提交', () => doSubmit(state, sel.value));
      const cancel = makeButton('取消', () => doSubmit(state, null));
      state.controls.push(sel, send, cancel);
      box.append(sel, send, cancel);
    } else {
      const editor = request.kind === 'editor';
      const field = document.createElement(editor ? 'textarea' : 'input');
      if (!editor) field.type = 'text';
      field.className = 'pi-form-field';
      if (request.placeholder) field.placeholder = request.placeholder;
      if (typeof request.prefill === 'string') field.value = request.prefill;
      const send = makeButton('提交', () => doSubmit(state, field.value));
      const cancel = makeButton('取消', () => doSubmit(state, null));
      state.controls.push(field, send, cancel);
      box.append(field, send, cancel);
    }

    root.append(box);
    current = state;
  }

  function show(request) {
    if (request && current && current.request.id === request.id && current.request.sessionId === request.sessionId) {
      // 相同 id：只更新静态文案，不重建 —— 保留用户已输入的内容（验收：相同 id 不抹输入）。
      current.request = request;
      current.titleEl.textContent = request.title;
      if (current.messageEl) current.messageEl.textContent = request.message ?? '';
      return;
    }
    if (!request) {
      root.replaceChildren();
      current = null;
      return;
    }
    build(request);
  }

  return { show };
}