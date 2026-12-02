// SPDX-License-Identifier: MIT

import { PersistentMap } from "../persistent-map.js";

describe("PersistentMap", () => {
  test("set 保留旧版本并按键排序，delete 不影响其他版本", () => {
    const empty = new PersistentMap();
    const first = empty.set("a", { x: 1 });
    const second = first.set("b", { x: 2 }).set("c", { x: 3 });
    const removed = second.delete("b");

    expect(empty.size).toBe(0);
    expect(first.get("a")).toEqual({ x: 1 });
    expect(first.has("b")).toBe(false);
    expect([...second.keys()]).toEqual(["a", "b", "c"]);
    expect([...second.values()]).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
    expect([...second.entries()]).toEqual([["a", { x: 1 }], ["b", { x: 2 }], ["c", { x: 3 }]]);
    expect(second.size).toBe(3);
    expect(removed.has("b")).toBe(false);
    expect(second.has("b")).toBe(true);
    expect(first.get("a")).toEqual({ x: 1 });
  });

  test("同值写入与不存在删除复用当前实例", () => {
    const value = { shared: true };
    const first = new PersistentMap().set("a", value);
    expect(first.set("a", value)).toBe(first);
    expect(first.delete("missing")).toBe(first);
  });
});
