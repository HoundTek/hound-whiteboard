/**
 * @file 设备图校验器测试
 * @description 验证 dag-validator 的子图结构预检、环检测与服务上下文一致性检查。
 * @author Zhou Chenyu
 */

import {
  validateSubDAGDefinition,
  assertLocalDefAcyclic,
  assertServiceConsistency,
} from "../dag-validator.js";
import { DevicesDAGNode, DevicesDAGEdge } from "../dag-node-edge.js";

describe("dag-validator", () => {
  describe("validateSubDAGDefinition", () => {
    test("合法的菱形无环子图应通过校验", () => {
      const nodes = new Map([
        [0, {}],
        [1, {}],
        [2, {}],
        [3, {}],
      ]);
      const edges = [
        { name: "a", fromNodeId: 0, toNodeId: 1 },
        { name: "b", fromNodeId: 0, toNodeId: 2 },
        { name: "join", fromNodeId: 1, toNodeId: 3 },
        { name: "join", fromNodeId: 2, toNodeId: 3 },
      ];

      expect(() => validateSubDAGDefinition(nodes, edges)).not.toThrow();
    });

    test("空边名、未知节点 id、重复边名、成环均应抛错", () => {
      const nodes = new Map([
        [0, {}],
        [1, {}],
      ]);

      expect(() =>
        validateSubDAGDefinition(nodes, [
          { name: "", fromNodeId: 0, toNodeId: 1 },
        ]),
      ).toThrow(/non-empty string/);

      expect(() =>
        validateSubDAGDefinition(nodes, [
          { name: "e", fromNodeId: 0, toNodeId: 99 },
        ]),
      ).toThrow(/unknown node id/);

      expect(() =>
        validateSubDAGDefinition(nodes, [
          { name: "dup", fromNodeId: 0, toNodeId: 1 },
          { name: "dup", fromNodeId: 0, toNodeId: 1 },
        ]),
      ).toThrow(/Duplicate edge name/);

      expect(() =>
        validateSubDAGDefinition(nodes, [
          { name: "ab", fromNodeId: 0, toNodeId: 1 },
          { name: "ba", fromNodeId: 1, toNodeId: 0 },
        ]),
      ).toThrow(/cycle/);
    });

    test("挂载上下文校验应捕获已挂载工具、既有根节点 handler 与既有出边冲突", () => {
      const tool = { createProcessor: () => () => {} };
      const existingRoot = new DevicesDAGNode(10);
      existingRoot.handler = () => {};
      const child = new DevicesDAGNode(11);
      existingRoot.outEdges.set("taken", new DevicesDAGEdge("taken", existingRoot, child));

      expect(() =>
        validateSubDAGDefinition(new Map([[0, { tool }]]), [], {
          mountedToolInstances: new Set([tool]),
        }),
      ).toThrow(/already mounted/);

      expect(() =>
        validateSubDAGDefinition(new Map([[0, { handler: () => {} }]]), [], {
          rootNodeId: 0,
          targetRootPath: "/vp",
          existingRoot,
        }),
      ).toThrow(/root node already has a handler/);

      const rootOnlyEdges = new DevicesDAGNode(12);
      rootOnlyEdges.outEdges.set("taken", new DevicesDAGEdge("taken", rootOnlyEdges, child));
      expect(() =>
        validateSubDAGDefinition(
          new Map([
            [0, {}],
            [1, {}],
          ]),
          [{ name: "taken", fromNodeId: 0, toNodeId: 1 }],
          {
            rootNodeId: 0,
            targetRootPath: "/vp",
            existingRoot: rootOnlyEdges,
          },
        ),
      ).toThrow(/already exists/);
    });
  });

  describe("assertLocalDefAcyclic", () => {
    test("无环邻接表不抛错，存在三节点环时抛错", () => {
      const nodes = new Map([
        [0, {}],
        [1, {}],
        [2, {}],
      ]);
      const acyclic = new Map([
        [0, new Set([1])],
        [1, new Set([2])],
      ]);
      expect(() => assertLocalDefAcyclic(acyclic, nodes)).not.toThrow();

      const cyclic = new Map([
        [0, new Set([1])],
        [1, new Set([2])],
        [2, new Set([0])],
      ]);
      expect(() => assertLocalDefAcyclic(cyclic, nodes)).toThrow(/cycle/);
    });
  });

  describe("assertServiceConsistency", () => {
    test("兄弟分支声明同名 service 允许通过，祖先与下游声明同名 service 应抛错", () => {
      const root = new DevicesDAGNode(0);
      root.path = "/";
      const left = new DevicesDAGNode(1);
      left.path = "/left";
      left.services = { board: "L" };
      const right = new DevicesDAGNode(2);
      right.path = "/right";
      right.services = { board: "R" };

      root.outEdges.set("left", new DevicesDAGEdge("left", root, left));
      root.outEdges.set("right", new DevicesDAGEdge("right", root, right));

      expect(() => assertServiceConsistency([root, left, right])).not.toThrow();

      const child = new DevicesDAGNode(3);
      child.path = "/left/child";
      child.services = { board: "C" };
      left.outEdges.set("child", new DevicesDAGEdge("child", left, child));

      expect(() =>
        assertServiceConsistency([root, left, right, child]),
      ).toThrow(/Service context key "board" conflicts/);
    });
  });
});
