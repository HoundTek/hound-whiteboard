/**
 * @file 白板应然层序投影
 * @description 以纯快照几何维护活动记录的覆盖区块、静态层叠图和增量层序摘要。
 * @module kernel/projection/derived-layer-projection
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { OPERATION_TYPES } from "../hit/operation.js";
import { PersistentDirectedGraph } from "../utils/persistent-directed-graph.js";
import { HashTrie } from "../utils/hash-trie.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import {
  addLayerEdgeIfAcyclic,
  applyRecordedLayerEdges,
  stitchUnrecordedEdges,
  updateLayerGraphHash,
} from "../board/layer-edges.js";
import { SnapshotSpatialIndex } from "../hit/snapshot-spatial-index.js";

/**
 * 白板应然层序投影
 * @class
 * @author Zhou Chenyu
 */
class DerivedLayerProjection {
  /**
   * 区块边长
   * @type {number}
   * @private
   */
  #width;

  /**
   * 区块边长
   * @type {number}
   * @private
   */
  #height;

  /**
   * 读取当前对象快照
   * @type {(id: string) => Object|undefined}
   * @private
   */
  #getSnapshot;

  /**
   * 各区块静态图
   * @type {Map<number, PersistentDirectedGraph>}
   * @private
   */
  #graphs = new Map();

  /**
   * 层序哈希索引
   * @type {HashTrie}
   * @private
   */
  #layerHashes = new HashTrie();

  /**
   * 各区块独立的节点层序哈希索引
   * @type {Map<number, HashTrie>}
   * @private
   */
  #graphHashes = new Map();

  /**
   * 对象几何空间索引
   * @type {SnapshotSpatialIndex}
   * @private
   */
  #spatialIndex = new SnapshotSpatialIndex();

  /**
   * 构造层序投影
   * @param {{width: number, height: number, getSnapshot: (id: string) => Object|undefined}} options - 几何与快照来源
   */
  constructor({ width, height, getSnapshot }) {
    this.#width = width;
    this.#height = height;
    this.#getSnapshot = getSnapshot;
  }

  /**
   * 层序根哈希
   * @type {string}
   */
  get layerHash() {
    return this.#layerHashes.rootHash;
  }

  /**
   * 层序哈希索引
   * @returns {HashTrie} 哈希索引
   */
  getLayerHashes() {
    return this.#layerHashes;
  }

  /**
   * 读取区块静态图
   * @param {number} chunkId - 区块 id
   * @returns {DirectedGraph<string>|undefined} 静态图
   */
  getGraph(chunkId) {
    return this.#graphs.get(Number(chunkId));
  }

  /**
   * 导出全部区块静态图
   * @returns {Array<[number, DirectedGraph<string>]>} 图表条目
   */
  getGraphEntries() {
    return [...this.#graphs.entries()];
  }

  /**
   * 创建共享网格结构的空间索引副本
   * @returns {SnapshotSpatialIndex} 空间索引副本
   */
  getSpatialIndex() {
    return this.#spatialIndex.clone();
  }

  /**
   * 读取对象覆盖区块
   * @param {string} objectId - 对象 id
   * @returns {Set<number>} 覆盖区块集合
   */
  getCoverChunks(objectId) {
    const covered = new Set();
    for (const [chunkId, graph] of this.#graphs) {
      if (graph.hasNode(objectId)) covered.add(chunkId);
    }
    return covered;
  }

  /**
   * 替换单个区块的静态图并同步覆盖索引与哈希
   * @param {number} chunkId - 区块 id
   * @param {DirectedGraph<string>|undefined} graph - 新静态图
   * @returns {void}
   */
  replaceGraph(chunkId, graph) {
    if (graph === undefined) {
      this.#graphs.delete(chunkId);
      this.#graphHashes.delete(chunkId);
      this.#layerHashes.delete(String(chunkId));
      return;
    }
    this.#graphs.set(
      chunkId,
      graph instanceof PersistentDirectedGraph ? graph : PersistentDirectedGraph.parse(graph.toArray()),
    );
    for (const objectId of graph.getNodes()) this.#syncSpatial(objectId, this.#rect(objectId));
    this.#syncGraph(chunkId);
  }

  /**
   * 创建共享不可变快照的层序副本
   * @param {(id: string) => Object|undefined} [getSnapshot] - 新副本的对象快照读取器
   * @returns {DerivedLayerProjection} 层序副本
   */
  clone(getSnapshot = this.#getSnapshot) {
    const clone = new DerivedLayerProjection({
      width: this.#width,
      height: this.#height,
      getSnapshot,
    });
    for (const [chunkId, graph] of this.#graphs) {
      clone.#graphs.set(chunkId, graph.clone());
    }
    clone.#layerHashes = this.#layerHashes.clone();
    clone.#graphHashes = new Map([...this.#graphHashes].map(([chunkId, index]) => [chunkId, index.clone()]));
    clone.#spatialIndex = this.#spatialIndex.clone();
    return clone;
  }

  /**
   * 清空全部层序状态
   * @returns {void}
   */
  reset() {
    this.#graphs = new Map();
    this.#layerHashes = new HashTrie();
    this.#graphHashes = new Map();
    this.#spatialIndex = new SnapshotSpatialIndex();
  }

  /**
   * 正放一条记录的层序效果
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @param {string} previousLocation - 应用前对象位置
   * @returns {void}
   */
  apply(record, previousLocation) {
    const { type, payload } = record;
    switch (type) {
      case OPERATION_TYPES.ADD_OBJECT:
        if (previousLocation !== "objects") this.#add(payload);
        return;
      case OPERATION_TYPES.MODIFY_OBJECT:
        if (previousLocation === "objects") this.#modify(payload, "after");
        return;
      case OPERATION_TYPES.DELETE_OBJECT:
        this.#remove(payload.objectId);
        return;
      case OPERATION_TYPES.UNCHOOSE_OBJECT:
        if (previousLocation === "objects") {
          if (record.discard === true) {
            this.#syncMembership(payload.objectId);
          }
          if (payload.chunks !== undefined) {
            this.#applyRecordedEdges(payload.objectId, payload.chunks);
            this.#stitch(payload.objectId, payload.chunks, "above");
          }
        }
        return;
      default:
        return;
    }
  }

  /**
   * 逆放一条记录的层序效果
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @param {string} previousLocation - 逆放前对象位置
   * @returns {void}
   */
  revert(record, previousLocation) {
    const { type, payload } = record;
    switch (type) {
      case OPERATION_TYPES.ADD_OBJECT:
        this.#remove(payload.objectId);
        return;
      case OPERATION_TYPES.MODIFY_OBJECT:
        if (previousLocation === "objects") this.#modify(payload, "before");
        return;
      case OPERATION_TYPES.DELETE_OBJECT:
        if (previousLocation === "trash") this.#restore(payload.objectId, payload.chunks);
        return;
      case OPERATION_TYPES.CHOOSE_OBJECT:
        if (previousLocation === "objects" && payload.chunks !== undefined) {
          this.#applyRecordedEdges(payload.objectId, payload.chunks);
          this.#stitch(payload.objectId, payload.chunks, "below");
        }
        return;
      default:
        return;
    }
  }

  /**
   * 应用增加对象效果
   * @param {Object} payload - 增加对象载荷
   * @returns {void}
   * @private
   */
  #add(payload) {
    const rect = this.#rect(payload.objectId);
    this.#syncSpatial(payload.objectId, rect);
    if (!rect) return;
    const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(rect, this.#width, this.#height);
    for (const chunkId of covered) {
      const graph = this.#ensureGraph(chunkId);
      const below = payload.chunks === undefined
        ? this.#intersectingNodes(chunkId, payload.objectId, rect, graph)
        : [];
      if (!graph.hasNode(payload.objectId)) graph.addNodeUnsafe(payload.objectId);
      for (const id of below) {
        if (this.#hasCrossChunkPath(payload.objectId, id)) {
          addLayerEdgeIfAcyclic(graph, payload.objectId, id);
        } else {
          addLayerEdgeIfAcyclic(graph, id, payload.objectId);
        }
      }
      this.#syncGraph(chunkId, new Set([payload.objectId, ...below]));
    }
    if (payload.chunks !== undefined) {
      this.#applyRecordedEdges(payload.objectId, payload.chunks);
      this.#stitch(payload.objectId, payload.chunks, "above");
    }
  }

  /**
   * 应用或逆放修改对象效果
   * @param {Object} payload - 修改对象载荷
   * @param {"before"|"after"} direction - 快照方向
   * @returns {void}
   * @private
   */
  #modify(payload, direction) {
    this.#syncMembership(payload.objectId);
    const chunks = payload.chunks?.[direction];
    if (chunks !== undefined) {
      this.#applyRecordedEdges(payload.objectId, chunks);
      this.#stitch(payload.objectId, chunks, direction === "after" ? "above" : "below");
    }
  }

  /**
   * 从全部静态图移除对象
   * @param {string} objectId - 对象 id
   * @returns {void}
   * @private
   */
  #remove(objectId) {
    const touched = this.getCoverChunks(objectId);
    const affectedByChunk = new Map();
    for (const [chunkId, graph] of this.#graphs) {
      if (graph.hasNode(objectId)) {
        affectedByChunk.set(chunkId, new Set([
          objectId,
          ...(graph.neighborsUnsafe(objectId) ?? []),
          ...graph.predecessors(objectId),
        ]));
        graph.deleteNodeUnsafe(objectId);
        touched.add(chunkId);
      }
    }
    for (const chunkId of touched) {
      this.#syncGraph(chunkId, affectedByChunk.get(chunkId) ?? new Set([objectId]));
    }
    this.#syncSpatial(objectId, null);
  }

  /**
   * 恢复删除对象的层位边
   * @param {string} objectId - 对象 id
   * @param {Array} chunks - 删除时层位边
   * @returns {void}
   * @private
   */
  #restore(objectId, chunks) {
    this.#syncSpatial(objectId, this.#rect(objectId));
    this.#applyRecordedEdges(objectId, chunks);
    this.#stitch(objectId, chunks, "below");
  }

  /**
   * 按记录重写主体边
   * @param {string} objectId - 主体对象 id
   * @param {Array} chunks - 记录层位边
   * @returns {void}
   * @private
   */
  #applyRecordedEdges(objectId, chunks) {
    for (const entry of chunks ?? []) {
      const chunkId = Number(entry.chunkId);
      const graph = this.#ensureGraph(chunkId);
      // 删边会改变两侧节点的邻接表：共享规则返回旧邻居与新邻居，全部重算哈希叶子
      const affected = applyRecordedLayerEdges(graph, objectId, entry);
      this.#syncGraph(chunkId, affected);
    }
  }

  /**
   * 缝合记录之外的相交对象
   * @param {string} objectId - 主体对象 id
   * @param {Array} chunks - 记录层位边
   * @param {"above"|"below"} position - 主体相对方位
   * @returns {void}
   * @private
   */
  #stitch(objectId, chunks, position) {
    const rect = this.#rect(objectId);
    if (!rect) return;
    for (const entry of chunks ?? []) {
      const chunkId = Number(entry.chunkId);
      const graph = this.#graphs.get(chunkId);
      if (!graph?.hasNode(objectId)) continue;
      const changed = stitchUnrecordedEdges(
        graph,
        objectId,
        entry,
        this.#spatialIndex.query(chunkId, rect),
        position,
      );
      const affected = new Set([objectId, ...changed]);
      this.#syncGraph(chunkId, affected);
    }
  }

  /**
   * 按当前几何同步对象覆盖区块
   * @param {string} objectId - 对象 id
   * @returns {void}
   * @private
   */
  #syncMembership(objectId) {
    const rect = this.#rect(objectId);
    this.#syncSpatial(objectId, rect);
    if (!rect) return;
    const next = ChunkObjectManager.calculateCoveredChunkIdsForRange(rect, this.#width, this.#height);
    if (next.size === 0) return;
    const previous = this.getCoverChunks(objectId);
    for (const chunkId of previous) {
      if (next.has(chunkId)) continue;
      const graph = this.#graphs.get(chunkId);
      if (graph?.hasNode(objectId)) {
        const affected = new Set([
          objectId,
          ...(graph.neighborsUnsafe(objectId) ?? []),
          ...graph.predecessors(objectId),
        ]);
        graph.deleteNodeUnsafe(objectId);
        this.#syncGraph(chunkId, affected);
      }
    }
    for (const chunkId of next) {
      const graph = this.#ensureGraph(chunkId);
      if (graph.hasNode(objectId)) {
        this.#syncGraph(chunkId, new Set([objectId]));
        continue;
      }
      const below = this.#intersectingNodes(chunkId, objectId, rect, graph);
      graph.addNodeUnsafe(objectId);
      for (const id of below) {
        if (this.#hasCrossChunkPath(objectId, id)) {
          addLayerEdgeIfAcyclic(graph, objectId, id);
        } else {
          addLayerEdgeIfAcyclic(graph, id, objectId);
        }
      }
      this.#syncGraph(chunkId, new Set([objectId, ...below]));
    }
  }

  /**
   * 判断跨全部区块静态图是否存在 from ⇝ to 的有向路径
   * @description 防止对象跨入新区块时写入与既有区块相反的层序边导致跨区块环。
   * @param {string} from - 起点对象 id
   * @param {string} to - 终点对象 id
   * @returns {boolean} 是否存在路径
   * @private
   */
  #hasCrossChunkPath(from, to) {
    if (from === to) return true;
    const stack = [from];
    const visited = new Set([from]);
    while (stack.length > 0) {
      const current = stack.pop();
      for (const graph of this.#graphs.values()) {
        if (!graph.hasNode(current)) continue;
        for (const next of graph.neighborsUnsafe(current) ?? []) {
          if (next === to) return true;
          if (!visited.has(next)) {
            visited.add(next);
            stack.push(next);
          }
        }
      }
    }
    return false;
  }

  /**
   * 读取对象世界包围矩形
   * @param {string} objectId - 对象 id
   * @returns {import("../range/index.js").RectangleRange|null} 世界包围矩形
   * @private
   */
  #rect(objectId) {
    const snapshot = this.#getSnapshot(objectId);
    return snapshot ? getSerializedObjectWorldRect(snapshot) : null;
  }

  /**
   * 查询区块内与对象几何相交的图节点
   * @param {number} chunkId - 区块 id
   * @param {string} objectId - 主体对象 id
   * @param {import("../range/index.js").RectangleRange} rect - 主体矩形
   * @param {PersistentDirectedGraph} graph - 区块静态图
   * @returns {string[]} 相交的其他节点 id
   * @private
   */
  #intersectingNodes(chunkId, objectId, rect, graph) {
    return [...this.#spatialIndex.query(chunkId, rect)]
      .filter((id) => id !== objectId && graph.hasNode(id));
  }

  /**
   * 同步对象的几何空间索引
   * @param {string} objectId - 对象 id
   * @param {import("../range/index.js").RectangleRange|null} rect - 当前世界矩形
   * @returns {void}
   * @private
   */
  #syncSpatial(objectId, rect) {
    this.#spatialIndex.delete(objectId);
    if (!rect) return;
    for (const chunkId of ChunkObjectManager.calculateCoveredChunkIdsForRange(rect, this.#width, this.#height)) {
      this.#spatialIndex.replace(objectId, chunkId, rect);
    }
  }

  /**
   * 取得或创建区块静态图
   * @param {number} chunkId - 区块 id
   * @returns {DirectedGraph<string>} 静态图
   * @private
   */
  #ensureGraph(chunkId) {
    let graph = this.#graphs.get(chunkId);
    if (graph === undefined) {
      graph = new PersistentDirectedGraph();
      this.#graphs.set(chunkId, graph);
    }
    return graph;
  }

  /**
   * 同步单个区块的图哈希
   * @param {number} chunkId - 区块 id
   * @param {Set<string>} [affectedIds] - 变化对象及相邻对象 id；缺省为全量替换
   * @returns {void}
   * @private
   */
  #syncGraph(chunkId, affectedIds) {
    const graph = this.#graphs.get(chunkId);
    if (!graph || graph.getNodes().length === 0) {
      this.#graphs.delete(chunkId);
      this.#graphHashes.delete(chunkId);
      this.#layerHashes.delete(String(chunkId));
      return;
    }
    const graphIndex = this.#graphHashes.get(chunkId) ?? new HashTrie();
    if (affectedIds === undefined) {
      updateLayerGraphHash(graphIndex, graph, chunkId, graph.getNodes());
    } else {
      const changedIds = new Set(affectedIds);
      for (const objectId of [...changedIds]) {
        if (!graph.hasNode(objectId)) continue;
        for (const id of graph.neighborsUnsafe(objectId) ?? []) changedIds.add(id);
        for (const id of graph.predecessors(objectId)) changedIds.add(id);
      }
      updateLayerGraphHash(graphIndex, graph, chunkId, changedIds);
    }
    this.#graphHashes.set(chunkId, graphIndex);
    this.#layerHashes.set(String(chunkId), graphIndex.rootHash);
  }
}

export { DerivedLayerProjection };
