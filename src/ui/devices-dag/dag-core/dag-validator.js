/**
 * @file 设备图结构与服务不变量校验器
 * @description
 * 提供子图定义预检、定义内无环检查与全图静态服务上下文一致性校验。
 * 供 {@link DevicesDAG} 挂载路径与 {@link DevicesDAGNode.createGraph} 独立图路径共用，
 * 保证两条构建路径遵循同一套结构不变量。
 * @module ui/devices-dag/dag-core/dag-validator
 * @author Zhou Chenyu
 */

import { isPlainObject } from "./dag-utils.js";
import { hasOwnKeys } from "./dag-context.js";

/**
 * 检查子图定义内部是否成环（三色 DFS）
 * @param {Map<number, Set<number>>} localAdjacency - 定义内邻接表（局部 id → 后继局部 id）
 * @param {Map<number, import("../dag-type.js").SubDAGNodeDefinition>|undefined} nodes - 节点定义表
 * @throws {Error} 子图定义内部存在环路时抛出
 * @returns {void}
 */
function assertLocalDefAcyclic(localAdjacency, nodes) {
  if (!nodes) return;

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  /**
   * DFS 节点染色表
   * @type {Map<number, number>}
   */
  const color = new Map();

  /**
   * 递归探测回边
   * @param {number} id - 局部节点 id
   * @returns {boolean} 发现回边（成环）返回 true
   */
  const visit = (id) => {
    color.set(id, GRAY);
    for (const next of localAdjacency.get(id) ?? []) {
      const nextColor = color.get(next) ?? WHITE;
      if (nextColor === GRAY) return true;
      if (nextColor === WHITE && visit(next)) return true;
    }
    color.set(id, BLACK);
    return false;
  };

  for (const id of nodes.keys()) {
    if ((color.get(id) ?? WHITE) === WHITE && visit(id)) {
      throw new Error(`Sub-dag definition contains a cycle.`);
    }
  }
}

/**
 * 校验结构化子图定义（零副作用预检）
 * @description
 * 在产生任何节点/边副作用之前校验子图定义的结构不变量：
 * - 边名必须是非空字符串，且两端局部节点 id 必须存在
 * - 同一源节点的边名不得重复（包含与既有挂载点出边的冲突）
 * - 子图定义内部不得成环
 * - 传入挂载上下文时，校验 `def.tool` 未重复挂载、既有根节点未被重复覆盖 handler
 * @param {Map<number, import("../dag-type.js").SubDAGNodeDefinition>|undefined} nodes - 节点定义表
 * @param {import("../dag-type.js").SubDAGEdgeDefinition[]} [edges=[]] - 边定义列表
 * @param {Object} [options={}] - 可选的 DAG 挂载上下文校验参数
 * @param {number} [options.rootNodeId=0] - 子图根节点局部 id
 * @param {string} [options.targetRootPath="/"] - 目标挂载根路径（用于错误信息）
 * @param {import("./dag-node-edge.js").DevicesDAGNode|null} [options.existingRoot=null] - 挂载目标处已存在的节点
 * @param {Set<import("../tools/tool.js").Tool>|null} [options.mountedToolInstances=null] - DAG 已挂载工具实例表
 * @throws {Error} 任一结构或挂载约束不满足时抛出
 * @returns {void}
 */
function validateSubDAGDefinition(nodes, edges = [], options = {}) {
  const {
    rootNodeId = 0,
    targetRootPath = "/",
    existingRoot = null,
    mountedToolInstances = null,
  } = options;

  if (nodes && (mountedToolInstances || existingRoot)) {
    for (const [localId, nodeDef] of nodes) {
      if (!nodeDef) continue;
      if (
        mountedToolInstances &&
        nodeDef.tool &&
        mountedToolInstances.has(nodeDef.tool)
      ) {
        throw new Error(
          `Tool instance is already mounted in this DAG (sub-dag node ${localId}). A tool instance cannot be mounted more than once.`,
        );
      }
      if (
        localId === rootNodeId &&
        existingRoot?.handler &&
        (nodeDef.handler != null || nodeDef.tool)
      ) {
        throw new Error(
          `Cannot mount sub-dag at "${targetRootPath}": root node already has a handler.`,
        );
      }
    }
  }

  /**
   * 定义内邻接表（局部 id → 后继局部 id）
   * @type {Map<number, Set<number>>}
   */
  const localAdjacency = new Map();
  /**
   * 定义内边名表（局部 id → 已用边名）
   * @type {Map<number, Set<string>>}
   */
  const edgeNamesBySource = new Map();

  for (const edgeDef of edges) {
    const { name, fromNodeId, toNodeId } = edgeDef ?? {};
    if (typeof name !== "string" || !name) {
      throw new Error(`Sub-dag edge name must be a non-empty string.`);
    }
    if (!nodes?.has(fromNodeId) || !nodes?.has(toNodeId)) {
      throw new Error(
        `Sub-dag edge "${name}" references unknown node id (${fromNodeId} → ${toNodeId}).`,
      );
    }
    if (fromNodeId === rootNodeId && existingRoot?.outEdges.has(name)) {
      throw new Error(
        `Edge "${name}" already exists from node at "${targetRootPath}".`,
      );
    }
    const names = edgeNamesBySource.get(fromNodeId) ?? new Set();
    if (names.has(name)) {
      throw new Error(
        `Duplicate edge name "${name}" from sub-dag node ${fromNodeId}.`,
      );
    }
    names.add(name);
    edgeNamesBySource.set(fromNodeId, names);

    const targets = localAdjacency.get(fromNodeId) ?? new Set();
    targets.add(toNodeId);
    localAdjacency.set(fromNodeId, targets);
  }

  assertLocalDefAcyclic(localAdjacency, nodes);
}

/**
 * 检查全图静态服务上下文无键冲突
 * @description
 * 同一服务 key 不得被存在可达关系的两个节点重复声明
 * （dispatch 时服务沿路径累积，重复声明会导致运行时合并冲突）。
 * 无环图中等价于：对每个声明非空 `services` 的节点，其可达下游不得声明同名 key。
 * @param {Iterable<import("./dag-node-edge.js").DevicesDAGNode>} nodesIterable - 全图节点集合
 * @throws {Error} 发现可达路径上存在同名服务键冲突时抛出
 * @returns {void}
 */
function assertServiceConsistency(nodesIterable) {
  for (const source of nodesIterable) {
    if (!isPlainObject(source.services) || !hasOwnKeys(source.services)) {
      continue;
    }

    const visited = new Set([source.id]);
    const stack = [];
    for (const edge of source.outEdges.values()) {
      stack.push(edge.target);
    }

    while (stack.length > 0) {
      const node = stack.pop();
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      if (isPlainObject(node.services) && hasOwnKeys(node.services)) {
        for (const key in node.services) {
          if (
            Object.prototype.hasOwnProperty.call(node.services, key) &&
            Object.prototype.hasOwnProperty.call(source.services, key)
          ) {
            throw new Error(
              `Service context key "${key}" conflicts: declared at "${source.path ?? `#${source.id}`}" and again at reachable "${node.path ?? `#${node.id}`}".`,
            );
          }
        }
      }
      for (const edge of node.outEdges.values()) {
        stack.push(edge.target);
      }
    }
  }
}

export {
  assertLocalDefAcyclic,
  validateSubDAGDefinition,
  assertServiceConsistency,
};
