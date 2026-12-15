/**
 * @file 层位边写入
 * @description 提供静态层叠图共享的无环层位边写入规则。
 * @module kernel/board/layer-edges
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { canonicalJson } from "../utils/canonical-json.js";
import { hashString } from "../utils/hash.js";
import { HashTrie } from "../utils/hash-trie.js";

/**
 * 计算静态层叠图的确定性内容哈希
 * @param {import("../utils/directed-graph.js").DirectedGraph<string>} graph - 静态状态图
 * @returns {string} 图内容哈希
 */
function hashLayerGraph(graph, chunkId = 0) {
  const index = new HashTrie();
  updateLayerGraphHash(index, graph, chunkId, graph.getNodes());
  return index.rootHash;
}

/**
 * 增量更新区块内指定对象的层序哈希叶子
 * @param {HashTrie} index - 层序哈希索引
 * @param {import("../utils/directed-graph.js").DirectedGraph<string>} graph - 静态状态图
 * @param {number} chunkId - 区块 id
 * @param {Iterable<string>} objectIds - 发生变化的对象及相邻对象 id
 * @returns {void}
 */
function updateLayerGraphHash(index, graph, chunkId, objectIds) {
  for (const objectId of objectIds) {
    const key = `${chunkId}\u0000${objectId}`;
    if (!graph.hasNode(objectId)) {
      index.delete(key);
      continue;
    }
    const neighbors = [...(graph.neighborsUnsafe(objectId) ?? [])].sort();
    index.set(key, hashString(canonicalJson([objectId, neighbors])));
  }
}

/**
 * 在静态状态图中加边（防御成环）
 * @description 记录边与缝合边理论上不成环；过渡中间态偏离时以可达性检查兜底。
 * @param {import("../utils/directed-graph.js").DirectedGraph<string>} graph - 静态状态图
 * @param {string} from - 起点（在下者）
 * @param {string} to - 终点（在上者）
 * @returns {boolean} 是否实际写入
 */
function addLayerEdgeIfAcyclic(graph, from, to) {
  if (from === to || !graph.hasNode(from) || !graph.hasNode(to)) return false;
  if (graph.hasEdge(from, to)) return false;
  const stack = [to];
  const visited = new Set([to]);
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === from) return false;
    for (const next of graph.neighborsUnsafe(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  graph.addEdgeUnsafe(from, to);
  return true;
}

/**
 * 将一条记录携带的层位边写入静态图
 * @description 清空主体旧边后按 below/above 重写；返回需要重算层序哈希的节点集合（含旧邻居与新邻居）。
 * @param {import("../utils/directed-graph.js").DirectedGraph<string>} graph - 静态状态图
 * @param {string} objectId - 主体对象 id
 * @param {{below?: Iterable<string>, above?: Iterable<string>}} entry - 记录层位边条目
 * @returns {Set<string>} 受影响节点集合
 */
function applyRecordedLayerEdges(graph, objectId, entry) {
  if (!graph.hasNode(objectId)) graph.addNodeUnsafe(objectId);
  const affected = new Set([objectId]);
  for (const id of graph.neighborsUnsafe(objectId) ?? []) affected.add(id);
  for (const id of graph.predecessors(objectId)) affected.add(id);
  graph.deleteAllEdgesOfNode(objectId);
  for (const id of entry?.below ?? []) {
    addLayerEdgeIfAcyclic(graph, id, objectId);
    affected.add(id);
  }
  for (const id of entry?.above ?? []) {
    addLayerEdgeIfAcyclic(graph, objectId, id);
    affected.add(id);
  }
  return affected;
}

/**
 * 缝合记录之外的相交对象层位边
 * @description 跳过主体自身、记录已覆盖对象与图中不存在的节点，按方位写入无环层位边。
 * @param {import("../utils/directed-graph.js").DirectedGraph<string>} graph - 静态状态图
 * @param {string} objectId - 主体对象 id
 * @param {{below?: Iterable<string>, above?: Iterable<string>}} entry - 记录层位边条目
 * @param {Iterable<string>} candidateIds - 候选相交对象 id
 * @param {"above"|"below"} position - 主体相对候选对象的方位
 * @returns {Set<string>} 实际新增边涉及的变化节点集合
 */
function stitchUnrecordedEdges(graph, objectId, entry, candidateIds, position) {
  const changed = new Set();
  if (!graph.hasNode(objectId)) return changed;
  const recorded = new Set([
    ...(entry?.below ?? []),
    ...(entry?.above ?? []),
  ]);
  for (const nodeId of candidateIds) {
    if (nodeId === objectId || recorded.has(nodeId) || !graph.hasNode(nodeId)) continue;
    const [from, to] = position === "above" ? [nodeId, objectId] : [objectId, nodeId];
    if (addLayerEdgeIfAcyclic(graph, from, to)) {
      changed.add(from);
      changed.add(to);
    }
  }
  return changed;
}

export {
  addLayerEdgeIfAcyclic,
  applyRecordedLayerEdges,
  hashLayerGraph,
  stitchUnrecordedEdges,
  updateLayerGraphHash,
};
