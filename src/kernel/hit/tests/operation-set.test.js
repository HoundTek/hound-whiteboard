// SPDX-License-Identifier: MIT

import { PersistentOperationSet } from "../operation-set.js";

describe("PersistentOperationSet", () => {
  test("插入顺序不影响根，旧版本保持不变", () => {
    const empty = new PersistentOperationSet();
    const first = empty.add("a/op-1");
    const second = first.add("a/op-2");
    const other = empty.add("a/op-2").add("a/op-1");

    expect(second.rootHash).toBe(other.rootHash);
    expect(first.ids()).toEqual(["a/op-1"]);
    expect(second.ids()).toEqual(["a/op-1", "a/op-2"]);
    expect(second.has("a/op-2")).toBe(true);
    expect(second.has("a/op-3")).toBe(false);
    expect(second.add("a/op-2")).toBe(second);
  });

  test("difference 只返回新增 id，并跳过共享子树", () => {
    const base = new PersistentOperationSet().add("a/op-1").add("a/op-2");
    const next = base.add("a/op-3").add("b/op-1");
    expect(next.difference(base)).toEqual(["a/op-3", "b/op-1"]);
    expect(base.difference(next)).toEqual([]);
  });

  test("union 共享未变结构且满足交换律和幂等", () => {
    const base = new PersistentOperationSet();
    const left = base.add("a/op-1").add("a/op-2");
    const right = base.add("b/op-1").add("a/op-2");
    const merged = left.union(right);

    expect(merged.ids()).toEqual(["a/op-1", "a/op-2", "b/op-1"]);
    expect(merged.rootHash).toBe(right.union(left).rootHash);
    expect(merged.union(left).rootHash).toBe(merged.rootHash);
    expect(left.ids()).toEqual(["a/op-1", "a/op-2"]);
  });
});
