// SPDX-License-Identifier: MIT

import { createJoinCursor } from "../join-cursor.js";
import { HistoryGraph } from "../history-graph.js";
import { INITIAL_VERSION_ID } from "../operation.js";

/**
 * 添加测试版本
 * @param {HistoryGraph} graph - 历史图
 * @param {string} id - 版本 id
 * @param {string[]} [parentIds=[]] - 父版本 id
 * @returns {Object} 版本节点
 */
function addVersion(graph, id, parentIds = []) {
  return graph.addVersion({ id, parentIds, sourceWatermark: {} });
}

describe("JoinCursor", () => {
  test("单节点游标复用 versionId 并读取真实操作集", () => {
    const graph = new HistoryGraph();
    addVersion(graph, "main/op-1");
    addVersion(graph, "main/op-2", ["main/op-1"]);

    const cursor = createJoinCursor({
      groupId: "main",
      parentIds: ["main/op-2"],
      historyGraph: graph,
    });

    expect(cursor.key).toBe("main/op-2");
    expect(cursor.parentIds).toEqual(["main/op-2"]);
    expect(cursor.operationSet.ids()).toEqual(["main/op-1", "main/op-2"]);
    expect(cursor.operationSetRoot).toBe(cursor.operationSet.rootHash);
  });

  test("两个父节点的 key 与操作集不依赖父顺序且不生成虚拟版本", () => {
    const graph = new HistoryGraph();
    addVersion(graph, "main/op-1");
    addVersion(graph, "a/op-2", ["main/op-1"]);
    addVersion(graph, "b/op-2", ["main/op-1"]);

    const left = createJoinCursor({
      groupId: "main",
      parentIds: ["b/op-2", "a/op-2"],
      historyGraph: graph,
    });
    const right = createJoinCursor({
      groupId: "main",
      parentIds: ["a/op-2", "b/op-2", "a/op-2"],
      historyGraph: graph,
    });

    expect(left.parentIds).toEqual(["a/op-2", "b/op-2"]);
    expect(left.key).toBe(right.key);
    expect(left.key).not.toBe("a/op-2");
    expect(left.operationSet.ids()).toEqual(["a/op-2", "b/op-2", "main/op-1"]);
    expect(left.operationSetRoot).toBe(right.operationSetRoot);
    expect(left.operationSet.has(left.key)).toBe(false);
    expect(graph.getVersion(left.key)).toBeUndefined();
    expect(graph.listVersions().map((version) => version.id)).toEqual([
      INITIAL_VERSION_ID,
      "main/op-1",
      "a/op-2",
      "b/op-2",
    ]);
  });

  test("空 frontier 产生空操作集且 key 按 group 确定性派生", () => {
    const graph = new HistoryGraph();
    const left = createJoinCursor({ groupId: "main", parentIds: [], historyGraph: graph });
    const right = createJoinCursor({ groupId: "main", parentIds: [], historyGraph: graph });
    const other = createJoinCursor({ groupId: "other", parentIds: [], historyGraph: graph });

    expect(left.parentIds).toEqual([]);
    expect(left.operationSet.ids()).toEqual([]);
    expect(left.operationSetRoot).toBe(right.operationSetRoot);
    expect(left.key).toBe(right.key);
    expect(other.key).not.toBe(left.key);
    // 除内置初始版本外不产生其他版本
    expect(graph.listVersions().map((version) => version.id)).toEqual([INITIAL_VERSION_ID]);
  });

  test("多父 key 区分 group 但操作集保持相同", () => {
    const graph = new HistoryGraph();
    addVersion(graph, "a/op-1");
    addVersion(graph, "b/op-1");

    const main = createJoinCursor({
      groupId: "main",
      parentIds: ["a/op-1", "b/op-1"],
      historyGraph: graph,
    });
    const other = createJoinCursor({
      groupId: "other",
      parentIds: ["b/op-1", "a/op-1"],
      historyGraph: graph,
    });

    expect(main.key).not.toBe(other.key);
    expect(main.operationSetRoot).toBe(other.operationSetRoot);
    expect(main.operationSet.ids()).toEqual(["a/op-1", "b/op-1"]);
  });
});
