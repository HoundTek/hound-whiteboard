// SPDX-License-Identifier: MIT

import { DirectedGraph } from "../../utils/directed-graph.js";
import { applyRecordedLayerEdges, stitchUnrecordedEdges } from "../layer-edges.js";

describe("layer-edges 共享规则", () => {
  test("applyRecordedLayerEdges 清旧边按 below/above 重写并返回新旧邻居", () => {
    const graph = new DirectedGraph();
    for (const id of ["subject", "oldBelow", "oldAbove", "newBelow", "newAbove"]) {
      graph.addNodeUnsafe(id);
    }
    graph.addEdgeUnsafe("oldBelow", "subject");
    graph.addEdgeUnsafe("subject", "oldAbove");

    const affected = applyRecordedLayerEdges(graph, "subject", {
      below: ["newBelow"],
      above: ["newAbove"],
    });

    expect(graph.hasEdge("oldBelow", "subject")).toBe(false);
    expect(graph.hasEdge("subject", "oldAbove")).toBe(false);
    expect(graph.hasEdge("newBelow", "subject")).toBe(true);
    expect(graph.hasEdge("subject", "newAbove")).toBe(true);
    expect(affected).toEqual(
      new Set(["subject", "oldBelow", "oldAbove", "newBelow", "newAbove"]),
    );
  });

  test("applyRecordedLayerEdges 忽略主体自环", () => {
    const graph = new DirectedGraph();
    graph.addNodeUnsafe("subject");

    applyRecordedLayerEdges(graph, "subject", {
      below: ["subject"],
      above: ["subject"],
    });

    expect(graph.hasEdge("subject", "subject")).toBe(false);
  });

  test("stitchUnrecordedEdges 按 above 方向缝合并过滤主体、记录内与缺失节点", () => {
    const graph = new DirectedGraph();
    for (const id of ["subject", "recorded", "candidate"]) graph.addNodeUnsafe(id);
    const entry = { below: ["recorded"], above: [] };

    const changed = stitchUnrecordedEdges(
      graph,
      "subject",
      entry,
      ["subject", "recorded", "candidate", "missing"],
      "above",
    );

    expect(graph.hasEdge("candidate", "subject")).toBe(true);
    expect(graph.hasEdge("subject", "recorded")).toBe(false);
    expect(graph.hasEdge("subject", "candidate")).toBe(false);
    expect(graph.hasEdge("subject", "missing")).toBe(false);
    expect(changed).toEqual(new Set(["candidate", "subject"]));
  });

  test("stitchUnrecordedEdges 拒绝成环的层位边", () => {
    const graph = new DirectedGraph();
    graph.addNodeUnsafe("a");
    graph.addNodeUnsafe("b");
    graph.addEdgeUnsafe("a", "b");

    const changed = stitchUnrecordedEdges(
      graph,
      "b",
      { below: [], above: [] },
      ["a"],
      "below",
    );

    expect(graph.hasEdge("a", "b")).toBe(true);
    expect(graph.hasEdge("b", "a")).toBe(false);
    expect(changed.size).toBe(0);
  });

  test("stitchUnrecordedEdges 按 below 方向缝合", () => {
    const graph = new DirectedGraph();
    graph.addNodeUnsafe("subject");
    graph.addNodeUnsafe("candidate");

    const changed = stitchUnrecordedEdges(
      graph,
      "subject",
      { below: [], above: [] },
      ["candidate"],
      "below",
    );

    expect(graph.hasEdge("subject", "candidate")).toBe(true);
    expect(graph.hasEdge("candidate", "subject")).toBe(false);
    expect(changed).toEqual(new Set(["subject", "candidate"]));
  });
});
