// SPDX-License-Identifier: MIT

import { PersistentDirectedGraph } from "../persistent-directed-graph.js";

describe("PersistentDirectedGraph", () => {
  test("clone 共享结构但节点与边修改互不影响", () => {
    const graph = PersistentDirectedGraph.parse([["a", ["b"]], ["b", []]]);
    const clone = graph.clone();
    clone.addNodeUnsafe("c");
    clone.addEdgeUnsafe("b", "c");
    clone.deleteEdgeUnsafe("a", "b");

    expect(graph.toArray()).toEqual([["a", ["b"]], ["b", []]]);
    expect(clone.toArray()).toEqual([["a", []], ["b", ["c"]], ["c", []]]);

    graph.addNodeUnsafe("d");
    graph.addEdgeUnsafe("a", "d");
    expect(clone.hasNode("d")).toBe(false);
    expect([...graph.neighbors("a")]).toEqual(["b", "d"]);
  });

  test("删除节点同时维护正反向邻接且不修改副本", () => {
    const graph = PersistentDirectedGraph.parse([["a", ["b"]], ["b", ["c"]], ["c", []]]);
    const clone = graph.clone();
    clone.deleteNodeUnsafe("b");

    expect(clone.getNodes()).toEqual(["a", "c"]);
    expect(clone.hasEdge("a", "b")).toBe(false);
    expect(clone.hasEdge("b", "c")).toBe(false);
    expect(graph.getNodes()).toEqual(["a", "b", "c"]);
    expect([...graph.predecessors("b")]).toEqual(["a"]);
    expect([...graph.neighbors("b")]).toEqual(["c"]);
  });
});
