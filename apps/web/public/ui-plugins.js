// 可选视图按脚本加载顺序登记，缺少脚本或专属根时不装配。
const builtinViews = new Map();
// 同源可信插件。候选在离屏根同步挂载，成功后才撤掉旧交互。
function createUiPlugins(store, actions) {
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
          cleanup(store.subscribe(slot.name, () => {
            if (live && slot.current === entry) handler(port.read());
          }));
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
    if (base) base.hidden = root !== base;
    slot.current = entry;
    slot.release = release;
  }
  for (const name of Object.keys(actions)) {
    const mount = builtinViews.get(name)?.mount;
    const host = document.getElementById(name + 'Slot');
    const base = document.getElementById(name + 'View');
    if (!host) continue;
    // 空槽保留公开动作与订阅，最后一个替代实现卸载后恢复为空。
    const builtin = base && mount ? { id: 'builtin.' + name, mount } : { id: null, mount() {} };
    const port = { read: store.snapshots[name], actions: actions[name] };
    const slot = { name, host, base, builtin, port, stack: [builtin] };
    slots.set(name, slot);
    change(() => activate(slot, builtin));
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
  const api = Object.freeze({ register, list: () => Array.from(slots, ([slot, s]) => ({ slot, id: s.current.id })).filter(view => view.id !== null) });
  function dispose() {
    if (closed) return;
    closed = true;
    for (const slot of slots.values()) {
      slot.release();
      slot.stack.length = 0;
    }
  }
  return { api, dispose };
}

// 同源网页命令。只公开名称和说明，执行入口由聊天提交统一控制。
function createSlashCommands() {
  const entries = new Map();
  function registerCommand(name, { description, handler }) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(name) || entries.has(name) ||
        typeof description !== 'string' || typeof handler !== 'function') throw new Error('命令名重复或定义无效');
    const entry = { name, description, handler };
    entries.set(name, entry);
    return () => { if (entries.get(name) === entry) entries.delete(name); };
  }
  const list = () => Array.from(entries.values(), ({ name, description }) => ({ name, description }));
  return { registerCommand, list, get: name => entries.get(name) };
}
