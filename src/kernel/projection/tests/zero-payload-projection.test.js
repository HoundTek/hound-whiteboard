/**
 * @file 零载荷投影测试
 * @description 验证仅凭薄操作记录（无任何对象几何载荷）即可算出完整 stateHash、layerHash、覆盖区块与静态图。
 * @module kernel/projection/zero-payload-projection-test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { DerivedBoardProjection } from "../derived-board-projection.js";
import {
  createAddObjectOperation,
  createModifyObjectOperation,
  createDeleteObjectOperation,
} from "../../hit/operation.js";
import { computeBlobHash, summarizeSnapshotRef } from "../../hit/blob-store.js";

function strokeSnapshot(id, x0, x1, y = 100) {
  return {
    id,
    type: "StrokeObject",
    position: { x: 0, y: 0 },
    transform: { a: 1, b: 0, c: 0, d: 1 },
    property: { color: "#000000", width: 2, lineCap: "round", lineJoin: "round" },
    data: { points: [{ x: x0, y }, { x: x1, y }] },
  };
}

describe("零载荷 DerivedBoardProjection", () => {
  test("仅凭薄引用（hash + 4 数字 bounds）即可完成正放、修改、删除、逆放与层叠计算", () => {
    const s1Before = strokeSnapshot("s1", 10, 100, 100);
    const s1After = strokeSnapshot("s1", 20, 120, 100);
    const s2 = strokeSnapshot("s2", 50, 50, 50);
    s2.data.points = [{ x: 50, y: 50 }, { x: 50, y: 150 }];

    // 构造只含 ref 的纯薄记录（不携带任何坐标点列）
    const r1 = createAddObjectOperation({
      id: "a/op-1",
      source: "a",
      time: 1,
      chunkId: "1",
      objectId: "s1",
      ref: summarizeSnapshotRef(s1Before),
    });
    const r2 = createAddObjectOperation({
      id: "a/op-2",
      source: "a",
      time: 2,
      parentIds: ["a/op-1"],
      chunkId: "1",
      objectId: "s2",
      ref: summarizeSnapshotRef(s2),
    });
    const r3 = createModifyObjectOperation({
      id: "a/op-3",
      source: "a",
      time: 3,
      parentIds: ["a/op-2"],
      chunkId: "1",
      objectId: "s1",
      properties: ["data"],
      beforeRef: summarizeSnapshotRef(s1Before),
      afterRef: summarizeSnapshotRef(s1After),
    });
    const r4 = createDeleteObjectOperation({
      id: "a/op-4",
      source: "a",
      time: 4,
      parentIds: ["a/op-3"],
      chunkId: "1",
      objectId: "s2",
      ref: summarizeSnapshotRef(s2),
      chunks: [{ chunkId: "1", below: ["s1"], above: [] }],
    });

    // 验证薄记录确实不含任何 data/before/after 快照
    expect(r1.payload.data).toBeUndefined();
    expect(r3.payload.before).toBeUndefined();
    expect(r3.payload.after).toBeUndefined();
    expect(r4.payload.data).toBeUndefined();

    const projection = new DerivedBoardProjection({ width: 800, height: 600 });
    projection.rebuild([r1, r2, r3]);

    expect(projection.getObject("s1")).toEqual({
      location: "objects",
      ref: {
        hash: computeBlobHash(s1After),
        type: "StrokeObject",
        bounds: { left: 20, top: 100, width: 100, height: 0 },
      },
    });
    // s1 与 s2 在 chunk 1 相交，仅凭 bounds 自动建立层叠边 s1 -> s2
    const chunk1Graph = projection.getGraph(1);
    expect(chunk1Graph?.hasEdge("s1", "s2")).toBe(true);
    const hashBeforeDelete = projection.stateHash;

    // 正放删除后 s2 进 trash；逆放删除后 stateHash 与层叠边精确复原
    projection.applyTransition({ removed: [], added: [r4] });
    expect(projection.getObject("s2").location).toBe("trash");
    expect(projection.getObject("s2").ref.hash).toBe(computeBlobHash(s2));

    projection.applyTransition({ removed: [r4], added: [] });
    expect(projection.stateHash).toBe(hashBeforeDelete);
    expect(projection.getGraph(1)?.hasEdge("s1", "s2")).toBe(true);
  });
});
