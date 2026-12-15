// SPDX-License-Identifier: MIT

import {
  applyObjectPatchOperations,
  applySnapshotPatch,
  diffObjectPatchFields,
} from "../object-patch.js";

describe("object-patch 共享规则", () => {
  test("applyObjectPatchOperations 按固定顺序分发各字段", () => {
    const calls = [];
    const patch = {
      position: { x: 1, y: 2 },
      transform: { a: 2, b: 0, c: 0, d: 2 },
      property: { width: 3 },
      data: { points: [{ x: 0, y: 0 }] },
      append: { key: "points", items: [{ x: 3, y: 4 }] },
    };

    applyObjectPatchOperations(patch, {
      setPosition: (position) => calls.push(["position", position]),
      setTransform: (transform) => calls.push(["transform", transform]),
      mergeProperty: (property) => calls.push(["property", property]),
      mergeData: (data) => calls.push(["data", data]),
      appendList: (key, items) => calls.push(["append", key, items]),
    });

    expect(calls.map(([name]) => name)).toEqual([
      "position",
      "transform",
      "property",
      "data",
      "append",
    ]);
    expect(calls[4]).toEqual(["append", "points", [{ x: 3, y: 4 }]]);
  });

  test("applySnapshotPatch 合并字段并保持原快照不变", () => {
    const snapshot = {
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 1, color: "#000000" },
      data: { points: [{ x: 0, y: 0 }], label: "old" },
    };

    const next = applySnapshotPatch(snapshot, {
      position: { x: 5, y: 6 },
      transform: { a: 2, b: 0, c: 0, d: 2 },
      property: { width: 3 },
      data: { label: "new" },
      append: { key: "points", items: [{ x: 2, y: 2 }] },
    });

    expect(next).toEqual({
      position: { x: 5, y: 6 },
      transform: { a: 2, b: 0, c: 0, d: 2 },
      property: { width: 3, color: "#000000" },
      data: { label: "new", points: [{ x: 0, y: 0 }, { x: 2, y: 2 }] },
    });
    expect(snapshot.position).toEqual({ x: 0, y: 0 });
    expect(snapshot.data.points).toHaveLength(1);
  });

  test("diffObjectPatchFields 忽略键顺序并只返回变化字段", () => {
    const before = {
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { color: "#000000", width: 2 },
      data: { points: [{ x: 0, y: 0 }], nested: { a: 1, b: 2 } },
    };
    const sameWithDifferentKeyOrder = {
      position: { y: 0, x: 0 },
      transform: { d: 1, c: 0, b: 0, a: 1 },
      property: { width: 2, color: "#000000" },
      data: { nested: { b: 2, a: 1 }, points: [{ y: 0, x: 0 }] },
    };

    expect(diffObjectPatchFields(before, sameWithDifferentKeyOrder)).toEqual([]);
    expect(
      diffObjectPatchFields(before, {
        ...sameWithDifferentKeyOrder,
        position: { x: 1, y: 0 },
        property: { width: 4, color: "#000000" },
      }),
    ).toEqual(["position", "property"]);
  });
});
