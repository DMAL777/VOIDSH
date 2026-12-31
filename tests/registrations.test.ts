import assert from "node:assert/strict";
import test from "node:test";
import { ReversibleRegistry } from "@voidsh/core";

test("同名覆盖、乱序撤销、重复撤销和重新注册", () => {
  const registry = new ReversibleRegistry<string>();
  assert.equal(registry.revision, 0);
  const base = registry.register("read", "base");
  const middle = registry.register("read", "A");
  const top = registry.register("read", "B");
  assert.equal(registry.revision, 3);
  middle();
  middle();
  assert.equal(registry.revision, 4);
  assert.equal(registry.get("read"), "B");
  top();
  assert.equal(registry.get("read"), "base");
  base();
  assert.equal(registry.get("read"), undefined);
  assert.equal(registry.snapshot().size, 0);
  registry.register("read", "new");
  base();
  assert.equal(registry.get("read"), "new");
  assert.equal(registry.revision, 7);
});

test("相同引用多次注册，按各自句柄精确撤销", () => {
  const registry = new ReversibleRegistry<() => string>();
  const shared = () => "共享";
  const first = registry.register("x", shared);
  registry.register("x", () => "中层");
  const last = registry.register("x", shared);
  first();
  assert.equal(registry.get("x"), shared);
  last();
  assert.equal(registry.get("x")?.(), "中层");
});

test("快照隔离后续变动，迭代与 forEach 均不暴露可写 Map", () => {
  const registry = new ReversibleRegistry<number | undefined>();
  const remove = registry.register("a", 0);
  registry.register("b", undefined);
  const snapshot = registry.snapshot();
  remove();
  registry.register("b", 1);
  registry.register("c", 2);
  assert.equal(snapshot.size, 2);
  assert.equal(snapshot.get("a"), 0);
  assert.ok(snapshot.has("b"));
  assert.deepEqual([...snapshot.keys()], ["a", "b"]);
  assert.deepEqual([...snapshot.values()], [0, undefined]);
  assert.deepEqual([...snapshot.entries()], [["a", 0], ["b", undefined]]);
  assert.deepEqual([...registry.snapshot()], [["b", 1], ["c", 2]]);
  assert.ok(Object.isFrozen(snapshot));
  const receiver = {};
  snapshot.forEach(function (this: object, value, key, map) {
    assert.equal(this, receiver);
    assert.equal(map, snapshot);
    assert.equal(value, map.get(key));
    assert.ok(!("set" in map));
  }, receiver);
});
