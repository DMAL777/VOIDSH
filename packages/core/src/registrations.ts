type Entry<T> = { value: T };

/** 同名注册后进先生效；撤销只作用于本次注册，不依赖撤销顺序或值的唯一性。 */
export class ReversibleRegistry<T> {
  readonly #stacks = new Map<string, Entry<T>[]>();
  #revision = 0;

  /** 每次注册或实际撤销（包括非栈顶项）递增一次。 */
  get revision(): number {
    return this.#revision;
  }

  register(name: string, value: T): () => void {
    const stack = this.#stacks.get(name) ?? [];
    const entry = { value };
    stack.push(entry);
    this.#stacks.set(name, stack);
    this.#revision++;
    return () => {
      const index = stack.indexOf(entry);
      if (index < 0) return;
      stack.splice(index, 1);
      if (!stack.length) this.#stacks.delete(name);
      this.#revision++;
    };
  }

  get(name: string): T | undefined {
    return this.#stacks.get(name)?.at(-1)?.value;
  }

  /** 固定当前映射，不克隆工具、函数等值。只暴露读操作，避免冻结 Map 后仍能 set。 */
  snapshot(): ReadonlyMap<string, T> {
    const values = new Map<string, T>();
    for (const [name, stack] of this.#stacks) values.set(name, stack.at(-1)!.value);
    const view: ReadonlyMap<string, T> = {
      size: values.size,
      get: key => values.get(key),
      has: key => values.has(key),
      keys: () => values.keys(),
      values: () => values.values(),
      entries: () => values.entries(),
      [Symbol.iterator]: () => values.entries(),
      forEach(callback, thisArg) {
        for (const [key, value] of values) callback.call(thisArg, value, key, view);
      },
    };
    return Object.freeze(view);
  }
}
