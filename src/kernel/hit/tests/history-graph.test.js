// SPDX-License-Identifier: MIT

import { HistoryGraph } from "../history-graph.js";
import { BoardCore } from "../../board/board-core.js";
import { createAddObjectOperation } from "../operation.js";
import { PersistentOperationSet } from "../operation-set.js";

/**
 * 创建带版本根的新增记录
 * @param {string} source - 来源
 * @param {number} time - 时间标记
 * @param {Object} [parent] - 父版本记录
 * @returns {Object} 操作记录
 */
function createVersionedAdd(source, time, parent) {
  const id = `${source}/op-1`;
  let operationSet = new PersistentOperationSet();
  if (parent) operationSet = operationSet.add(parent.id);
  return createAddObjectOperation({
    id,
    source,
    time,
    parentId: parent?.id ?? null,
    parentIds: parent ? [parent.id] : [],
    operationSetRoot: operationSet.add(id).rootHash,
    chunkId: "1",
    objectId: `${source}/object`,
    data: {
      id: `${source}/object`,
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    },
  });
}

describe("HistoryGraph", () => {
  test("同 source 回旧版分支不包含中间操作", () => {
    const graph = new HistoryGraph();
    for (let n = 1; n <= 10; n += 1) {
      graph.addVersion({
        id: `alice/op-${n}`,
        parentIds: n === 1 ? [] : [`alice/op-${n - 1}`],
        sourceWatermark: { alice: n },
      });
    }
    const branch = graph.addVersion({
      id: "alice/op-11",
      parentIds: ["alice/op-3"],
      sourceWatermark: { alice: 11 },
    });

    expect(branch.operationSet.ids()).toEqual([
      "alice/op-1",
      "alice/op-11",
      "alice/op-2",
      "alice/op-3",
    ]);
    expect(branch.operationSet.has("alice/op-4")).toBe(false);
    expect(branch.operationSetRoot).toBe(branch.operationSet.rootHash);
  });

  test("多父合并幂等且父顺序不影响操作集", () => {
    const graph = new HistoryGraph();
    graph.addVersion({ id: "a/op-1", parentIds: [], sourceWatermark: { a: 1 } });
    graph.addVersion({ id: "b/op-1", parentIds: [], sourceWatermark: { b: 1 } });
    const merged = graph.mergeVersions({
      id: "m/op-1",
      parentIds: ["a/op-1", "b/op-1"],
      sourceWatermark: { a: 1, b: 1, m: 1 },
    });
    const duplicate = graph.mergeVersions({
      id: "m/op-1",
      parentIds: ["b/op-1", "a/op-1"],
      sourceWatermark: { m: 1, b: 1, a: 1 },
    });

    expect(duplicate).toBe(merged);
    expect(merged.operationSet.ids()).toEqual(["a/op-1", "b/op-1", "m/op-1"]);
  });

  test("独立版本到达顺序不影响 historyHash", () => {
    const left = new HistoryGraph();
    const right = new HistoryGraph();
    const first = { id: "a/op-1", parentIds: [], sourceWatermark: { a: 1 } };
    const second = { id: "b/op-1", parentIds: [], sourceWatermark: { b: 1 } };
    left.addVersion(first);
    left.addVersion(second);
    right.addVersion(second);
    right.addVersion(first);

    expect(right.historyHash).toBe(left.historyHash);
  });

  test("同 id 不同父列表与操作集根均被拒绝且不污染图", () => {
    const graph = new HistoryGraph();
    const base = { id: "a/op-1", parentIds: [], sourceWatermark: { a: 1 } };
    graph.addVersion(base);
    const other = { id: "x/op-1", parentIds: [], sourceWatermark: { x: 1 } };
    graph.addVersion(other);

    expect(() => graph.applyRecord({
      id: "a/op-1",
      parentIds: ["x/op-1"],
      operationSetRoot: null,
    })).toThrow("父列表冲突");
    expect(() => graph.applyRecord({
      id: "a/op-1",
      parentIds: [],
      operationSetRoot: "bad-root",
    })).toThrow("操作集根不匹配");
    expect(graph.getVersion("a/op-1").parentIds).toEqual([]);
    expect(graph.historyHash).toBe((() => {
      const expected = new HistoryGraph();
      expected.addVersion(base);
      expected.addVersion(other);
      return expected.historyHash;
    })());
  });

  test("父版本缺失时拒绝落地", () => {
    const graph = new HistoryGraph();
    expect(() => graph.addVersion({
      id: "a/op-1",
      parentIds: ["a/op-0"],
      sourceWatermark: { a: 1 },
    })).toThrow("父版本不存在");
  });

  test("声明操作集根不匹配时拒绝且不污染合并集", () => {
    const graph = new HistoryGraph();
    expect(() => graph.applyRecord({
      id: "a/op-1",
      parentIds: [],
      operationSetRoot: "bad-root",
    })).toThrow("操作集根不匹配");
    expect(graph.getVersion("a/op-1")).toBeUndefined();
    expect(graph.getMergedOperationSet().has("a/op-1")).toBe(false);

    const accepted = graph.applyRecord({ id: "a/op-1", parentIds: [] });
    expect(accepted.operationSet.ids()).toEqual(["a/op-1"]);
  });

  test("重开时跨来源子记录全序先于父记录仍按依赖建图", () => {
    const parent = createVersionedAdd("z", 100);
    const child = createVersionedAdd("a", 100, parent);

    const boardCore = new BoardCore({ source: "reopen", hitRecords: [parent, child] });
    const restored = boardCore.historyGraph.getVersion("a/op-1");
    expect(restored.parentIds).toEqual(["z/op-1"]);
    expect(restored.operationSet.ids()).toEqual(["a/op-1", "z/op-1"]);
    expect(restored.operationSetRoot).toBe(child.operationSetRoot);
  });
});
