// 同源可信插件。候选在离屏根同步挂载，成功后才撤掉旧交互。
function createUiPlugins(definitions) {
  const slots = new Map();
  let changing = false, closed = false;
  function change(fn) {
    if (closed) throw new Error("界面已关闭");
    if (changing) throw new Error('禁止在挂载或清理中递归替换插件');
    changing = true;
    try { return fn(); } finally { changing = false; }
  }
  function activate(slot, entry) {
    const { host, base, port } = slot;
    const root = entry === slot.builtin ? base : document.createElement('div');
    const cleanups = [];
    let live = true;
    function cleanup(fn) {
      if (!live || typeof fn !== 'function') throw new TypeError('无效的清理函数');
      cleanups.push(fn);
    }
    function release() {
      live = false;
      for (const fn of cleanups.reverse()) {
        try { fn(); } catch (error) { console.error('插件清理失败', error); }
      }
      if (root !== base) root.remove();
    }
    const actions = Object.freeze(Object.fromEntries(Object.entries(port.actions).map(([key, fn]) =>
      [key, (...args) => { if (live && slot.current === entry) return fn(...args); }])));
    try {
      const dispose = entry.mount(Object.freeze({ root, actions, read: () => live ? port.read() : undefined, cleanup,
        listen(target, event, handler) {
          const wrapped = (...args) => { if (live && slot.current === entry) return handler(...args); };
          cleanup(() => target.removeEventListener(event, wrapped));
          target.addEventListener(event, wrapped);
        },
        watch(handler) {
          if (typeof handler !== 'function') throw new TypeError('需要视图回调');
          const update = () => { if (live && slot.current === entry) handler(port.read()); };
          cleanup(() => slot.updates.delete(update));
          slot.updates.add(update);
        },
      }));
      if (dispose?.then) {
        Promise.resolve(dispose).catch(error => console.error('异步挂载失败', error));
        throw new TypeError('mount 必须同步');
      }
      if (dispose !== undefined) cleanup(dispose);
      if (root !== base) host.append(root);
    } catch (error) { release(); throw error; }
    slot.release?.();
    base.hidden = root !== base;
    slot.current = entry;
    slot.release = release;
  }
  function notify(name) {
    const slot = slots.get(name);
    for (const update of [...slot.updates]) {
      try { update(); } catch (error) { console.error('视图更新失败', error); }
    }
  }
  for (const [name, { mount, port }] of Object.entries(definitions)) {
    const builtin = { id: `builtin.${name}`, mount };
    const host = document.getElementById(`${name}Slot`);
    const base = document.getElementById(`${name}View`);
    const slot = { host, base, builtin, port, stack: [builtin], updates: new Set() };
    slots.set(name, slot);
    change(() => activate(slot, builtin));
    // 只观察保留的投影，插件写自己的根不会触发更新循环。
    if (name !== 'sessions' && typeof MutationObserver !== 'undefined') {
      slot.observer = new MutationObserver(() => notify(name));
      slot.observer.observe(base, { subtree: true, childList: true, characterData: true, attributes: true });
    }
  }
  function register({ slot: name, id, mount }) {
    const slot = slots.get(name);
    if (!slot || typeof id !== 'string' || !id.trim() || typeof mount !== 'function' || slot.stack.some(x => x.id === id)) throw new Error('插件槽位、标识或挂载函数无效');
    const entry = { id, mount };
    change(() => { activate(slot, entry); slot.stack.push(entry); });
    return () => !closed && change(() => {
      const index = slot.stack.indexOf(entry);
      if (index < 0) return;
      slot.stack.splice(index, 1);
      if (slot.current !== entry) return;
      while (slot.stack.length) {
        try { activate(slot, slot.stack.at(-1)); return; }
        catch (error) {
          if (slot.stack.length === 1) throw error;
          slot.stack.pop();
          console.error('跳过无法重新挂载的插件', error);
        }
      }
    });
  }
  const api = Object.freeze({ register, list: () => Array.from(slots, ([slot, s]) => ({ slot, id: s.current.id })) });
  function dispose() {
    if (closed) return;
    closed = true;
    for (const slot of slots.values()) {
      slot.observer?.disconnect();
      slot.release();
      slot.stack.length = 0;
    }
  }
  return { api, notify, dispose };
}
