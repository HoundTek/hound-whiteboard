/**
 * @file 白板应然投影
 * @description 以纯序列化数据正放和逆放活动记录，维护对象、trash 与增量状态摘要。
 * @module kernel/projection/derived-board-projection
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  OPERATION_TYPES,
  compareRecords,
  normalizeLayerEdgeChunks,
} from "../hit/operation.js";
import { HashTrie } from "../utils/hash-trie.js";
import { DerivedLayerProjection } from "./derived-layer-projection.js";
import { PersistentDirectedGraph } from "../utils/persistent-directed-graph.js";
import { PersistentMap } from "../utils/persistent-map.js";
import {
  computeStateLeafHash,
  summarizeSnapshotRef,
} from "../hit/blob-store.js";

/**
 * 白板应然投影
 * @description 采用远程记录应用口径，不构造 BoardCore、AOM 或 BasicObject 实例。
 * @class
 * @author Zhou Chenyu
 */
class DerivedBoardProjection {
  /**
   * 存活对象快照
   * @type {PersistentMap}
   * @private
   */
  #objects = new PersistentMap();

  /**
   * trash 条目
   * @type {PersistentMap}
   * @private
   */
  #trash = new PersistentMap();

  /**
   * 对象与 trash 的增量哈希索引
   * @type {HashTrie}
   * @private
   */
  #stateHashes = new HashTrie();

  /**
   * 应然层序投影
   * @type {DerivedLayerProjection}
   * @private
   */
  #layer;

  /**
   * 区块宽度
   * @type {number}
   * @private
   */
  #layerWidth;

  /**
   * 区块高度
   * @type {number}
   * @private
   */
  #layerHeight;

  /**
   * 是否应用层序效果
   * @type {boolean}
   * @private
   */
  #includeLayers;

  /**
   * 外部对象快照回退读取器
   * @type {?(id: string) => Object|undefined}
   * @private
   */
  #fallbackSnapshot;

  /**
   * restore 操作前的历史快照栈
   * @type {Array<Object>}
   * @private
   */
  #restoreHistory = [];

  /**
   * 构造白板应然投影
   * @param {{width?: number, height?: number}} [options] - 区块边长
   */
  constructor({ width = 1024, height = 1024, getSnapshot, includeLayers = true } = {}) {
    this.#layerWidth = width;
    this.#layerHeight = height;
    this.#includeLayers = includeLayers;
    this.#fallbackSnapshot = getSnapshot;
    this.#layer = new DerivedLayerProjection({
      width,
      height,
      getSnapshot: (id) => this.#objects.get(id) ?? this.#fallbackSnapshot?.(id),
    });
  }

  /**
   * 对象状态根哈希
   * @type {string}
   */
  get stateHash() {
    return this.#stateHashes.rootHash;
  }

  /**
   * 层序根哈希
   * @type {string}
   */
  get layerHash() {
    return this.#layer.layerHash;
  }

  /**
   * 层序哈希索引
   * @returns {HashTrie} 哈希索引
   */
  getLayerHashes() {
    return this.#layer.getLayerHashes();
  }

  /**
   * 读取区块静态图
   * @param {number} chunkId - 区块 id
   * @returns {import("../utils/directed-graph.js").DirectedGraph|undefined} 静态图
   */
  getGraph(chunkId) {
    return this.#layer.getGraph(chunkId);
  }

  /**
   * 导出全部区块静态图
   * @returns {Array<[number, import("../utils/directed-graph.js").DirectedGraph]>} 图表条目
   */
  getGraphEntries() {
    return this.#layer.getGraphEntries();
  }

  /**
   * 读取对象覆盖区块
   * @param {string} objectId - 对象 id
   * @returns {Set<number>} 覆盖区块集合
   */
  getCoverChunks(objectId) {
    return this.#layer.getCoverChunks(objectId);
  }

  /**
   * 创建共享网格结构的空间索引副本
   * @returns {import("../hit/snapshot-spatial-index.js").SnapshotSpatialIndex} 空间索引副本
   */
  getSpatialIndex() {
    return this.#layer.getSpatialIndex();
  }

  /**
   * 对象状态哈希索引
   * @returns {HashTrie} 哈希索引
   */
  getStateHashes() {
    return this.#stateHashes;
  }

  /**
   * 读取单个对象投影（零载荷薄引用）
   * @param {string} id - 对象 id
   * @returns {{location: "objects"|"trash"|"absent", ref?: import("../hit/blob-store.js").ObjectBlobRef, chunks?: Array}} 对象投影
   */
  getObject(id) {
    if (this.#objects.has(id)) {
      return { location: "objects", ref: this.#objects.get(id) };
    }
    if (this.#trash.has(id)) {
      const entry = this.#trash.get(id);
      return { location: "trash", ref: entry.ref, chunks: entry.chunks };
    }
    return { location: "absent" };
  }

  /**
   * 导出全部对象与 trash 投影
   * @returns {Array<[string, Object]>} 对象投影条目
   */
  getObjectEntries() {
    const ids = new Set([...this.#objects.keys(), ...this.#trash.keys()]);
    return [...ids].map((id) => [id, this.getObject(id)]);
  }

  /**
   * 导出当前零载荷薄快照
   * @returns {{objects: Array<{id: string, ref: import("../hit/blob-store.js").ObjectBlobRef}>, trash: Array<{id: string, ref: import("../hit/blob-store.js").ObjectBlobRef, chunks: Array}>, chunkMetadataList: Array}} 完整薄快照
   */
  snapshot() {
    return {
      objects: [...this.#objects.entries()].map(([id, ref]) => ({ id, ref })),
      trash: [...this.#trash.entries()].map(([id, entry]) => ({
        id,
        ref: entry.ref,
        chunks: normalizeLayerEdgeChunks(entry.chunks) ?? [],
      })),
      chunkMetadataList: this.getGraphEntries().map(([chunkId, graph]) => ({
        chunkId,
        tierGraph: graph.toArray(),
        objectCoverIndex: [],
        objectTypes: [],
      })),
    };
  }

  /**
   * 从薄快照恢复投影
   * @param {{objects?: Array, trash?: Array, chunkMetadataList?: Array}} snapshot - 完整薄快照
   * @returns {void}
   */
  restore(snapshot) {
    this.#objects = new PersistentMap();
    this.#trash = new PersistentMap();
    this.#stateHashes = new HashTrie();
    this.#layer.reset();
    for (const entry of snapshot.objects ?? []) {
      const id = entry?.id;
      const ref = entry?.ref ?? (entry ? summarizeSnapshotRef(entry) : null);
      if (typeof id === "string" && ref) {
        this.#objects = this.#objects.set(id, ref);
      }
    }
    for (const entry of snapshot.trash ?? []) {
      const id = entry?.id ?? entry?.data?.id;
      const ref = entry?.ref ?? (entry?.data ? summarizeSnapshotRef(entry.data) : null);
      if (typeof id === "string" && ref) {
        this.#trash = this.#trash.set(id, {
          ref,
          chunks: normalizeLayerEdgeChunks(entry.chunks) ?? [],
        });
      }
    }
    for (const metadata of snapshot.chunkMetadataList ?? []) {
      this.#layer.replaceGraph(metadata.chunkId, PersistentDirectedGraph.parse(metadata.tierGraph ?? []));
    }
    for (const id of new Set([...this.#objects.keys(), ...this.#trash.keys()])) {
      this.#syncObject(id);
    }
  }

  /**
   * 替换单个对象投影
   * @param {string} id - 对象 id
   * @param {{location: "objects"|"trash"|"absent", ref?: import("../hit/blob-store.js").ObjectBlobRef, data?: Object, chunks?: Array}} projection - 对象投影
   * @returns {void}
   */
  replaceObject(id, projection) {
    this.#objects = this.#objects.delete(id);
    this.#trash = this.#trash.delete(id);
    const ref =
      projection.ref ??
      (projection.data ? summarizeSnapshotRef(projection.data) : undefined);
    if (projection.location === "objects" && ref) {
      this.#objects = this.#objects.set(id, ref);
    } else if (projection.location === "trash" && ref) {
      this.#trash = this.#trash.set(id, { ref, chunks: projection.chunks ?? [] });
    }
    this.#syncObject(id);
  }

  /**
   * 替换单个区块的静态图
   * @param {number} chunkId - 区块 id
   * @param {import("../utils/directed-graph.js").DirectedGraph|undefined} graph - 静态图
   * @returns {void}
   */
  replaceGraph(chunkId, graph) {
    this.#layer.replaceGraph(chunkId, graph);
  }

  /**
   * 创建共享不可变快照的投影副本
   * @returns {DerivedBoardProjection} 投影副本
   */
  clone() {
    const clone = new DerivedBoardProjection({
      width: this.#layerWidth,
      height: this.#layerHeight,
      includeLayers: this.#includeLayers,
    });
    clone.#objects = this.#objects;
    clone.#trash = this.#trash;
    clone.#stateHashes = this.#stateHashes.clone();
    clone.#layer = this.#layer.clone((id) => clone.#objects.get(id) ?? this.#fallbackSnapshot?.(id));
    clone.#restoreHistory = [...this.#restoreHistory];
    return clone;
  }

  /**
   * 从完整活动记录重建投影
   * @param {import("../hit/operation.js").OperationRecord[]} activeRecords - 活动记录
   * @returns {void}
   */
  rebuild(activeRecords) {
    this.#objects = new PersistentMap();
    this.#trash = new PersistentMap();
    this.#stateHashes = new HashTrie();
    this.#layer.reset();
    this.#restoreHistory = [];
    for (const record of activeRecords) this.#apply(record);
  }

  /**
   * 应用活动记录过渡，并重放仍有效选择的层序主张
   * @param {{removed: import("../hit/operation.js").OperationRecord[], added: import("../hit/operation.js").OperationRecord[], remaining?: import("../hit/operation.js").OperationRecord[]}} change - 操作过渡与前缀记录
   * @returns {void}
   */
  applyTransition({ removed, added, remaining = [] }) {
    const movedObjectIds = new Set(removed
      .filter((record) => record.type === OPERATION_TYPES.MODIFY_OBJECT)
      .map((record) => record.payload.objectId));
    for (let index = removed.length - 1; index >= 0; index -= 1) {
      this.#revert(removed[index]);
    }
    for (const record of remaining) {
      if (
        (record.type === OPERATION_TYPES.CHOOSE_OBJECT || record.type === OPERATION_TYPES.UNCHOOSE_OBJECT) &&
        movedObjectIds.has(record.payload.objectId)
      ) {
        if (record.type === OPERATION_TYPES.CHOOSE_OBJECT) {
          this.#layer.revert(record, this.getObject(record.payload.objectId).location);
        } else {
          this.#layer.apply(record, this.getObject(record.payload.objectId).location);
        }
      }
    }
    for (const record of added) this.#apply(record);
  }

  /**
   * 仅应用活动记录过渡的层序效果
   * @param {{removed: import("../hit/operation.js").OperationRecord[], added: import("../hit/operation.js").OperationRecord[], remaining?: import("../hit/operation.js").OperationRecord[], baseLocations?: Map<string, "objects"|"trash"|"absent">}} change - 操作过渡、前缀记录与基准对象位置
   * @returns {void}
   */
  applyLayerTransition({ removed, added, remaining = [], baseLocations = new Map() }) {
    const locations = new Map(baseLocations);
    const baselineObjectIds = new Set(removed
      .filter((record) => record.type === OPERATION_TYPES.MODIFY_OBJECT)
      .map((record) => record.payload.objectId));
    const forward = [...remaining, ...added]
      .filter((record) => record.type !== OPERATION_TYPES.CHOOSE_OBJECT || baselineObjectIds.has(record.payload.objectId))
      .sort(compareRecords);
    for (let index = removed.length - 1; index >= 0; index -= 1) {
      const record = removed[index];
      const objectId = record.payload?.objectId;
      this.#layer.revert(record, locations.get(objectId) ?? this.getObject(objectId).location);
      if (record.type === OPERATION_TYPES.DELETE_OBJECT) locations.set(objectId, "objects");
      if (record.type === OPERATION_TYPES.ADD_OBJECT) locations.set(objectId, "absent");
    }
    for (const record of forward) {
      const objectId = record.payload?.objectId;
      const location = record.type === OPERATION_TYPES.ADD_OBJECT
        ? "absent"
        : locations.get(objectId) ?? this.getObject(objectId).location;
      if (record.type === OPERATION_TYPES.CHOOSE_OBJECT) {
        this.#layer.revert(record, location);
      } else {
        this.#layer.apply(record, location);
      }
      if (record.type === OPERATION_TYPES.DELETE_OBJECT) {
        locations.set(objectId, "trash");
      } else if (record.type === OPERATION_TYPES.ADD_OBJECT || record.type === OPERATION_TYPES.MODIFY_OBJECT) {
        locations.set(objectId, "objects");
      }
    }
  }

  /**
   * 正放一条记录的对象与层序效果
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {void}
   * @private
   */
  #apply(record) {
    const previousLocation = typeof record.payload?.objectId === "string"
      ? this.getObject(record.payload.objectId).location
      : "absent";
    this.#applyState(record);
    if (this.#includeLayers) this.#layer.apply(record, previousLocation);
  }

  /**
   * 逆放一条记录的对象与层序效果
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {void}
   * @private
   */
  #revert(record) {
    const previousLocation = typeof record.payload?.objectId === "string"
      ? this.getObject(record.payload.objectId).location
      : "absent";
    this.#revertState(record);
    if (this.#includeLayers) this.#layer.revert(record, previousLocation);
  }

  /**
   * 正放一条记录的对象数据效果（零载荷：仅切换 ObjectBlobRef）
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {void}
   * @private
   */
  #applyState(record) {
    const { type, payload } = record;
    switch (type) {
      case OPERATION_TYPES.ADD_OBJECT:
        if (this.#objects.has(payload.objectId)) return;
        this.#objects = this.#objects.set(payload.objectId, payload.ref);
        this.#trash = this.#trash.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      case OPERATION_TYPES.MODIFY_OBJECT:
        if (this.#objects.has(payload.objectId)) {
          this.#objects = this.#objects.set(payload.objectId, payload.afterRef);
          this.#syncObject(payload.objectId);
        } else if (this.#trash.has(payload.objectId)) {
          this.#trash = this.#trash.set(payload.objectId, {
            ...this.#trash.get(payload.objectId),
            ref: payload.afterRef,
          });
          this.#syncObject(payload.objectId);
        }
        return;
      case OPERATION_TYPES.RESTORE_VERSION:
        this.#restoreHistory.push(this.snapshot());
        this.restore(payload.snapshot);
        return;
      case OPERATION_TYPES.DELETE_OBJECT:
        if (!this.#trash.has(payload.objectId)) {
          this.#trash = this.#trash.set(payload.objectId, {
            ref: payload.ref,
            chunks: normalizeLayerEdgeChunks(payload.chunks) ?? [],
          });
        }
        this.#objects = this.#objects.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      case OPERATION_TYPES.UNCHOOSE_OBJECT:
        if (
          record.discard === true &&
          payload.restoreRef !== undefined &&
          this.#objects.has(payload.objectId)
        ) {
          this.#objects = this.#objects.set(payload.objectId, payload.restoreRef);
          this.#syncObject(payload.objectId);
        }
        return;
      default:
        return;
    }
  }

  /**
   * 逆放一条记录的对象数据效果（零载荷：仅切换 ObjectBlobRef）
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {void}
   * @private
   */
  #revertState(record) {
    const { type, payload } = record;
    switch (type) {
      case OPERATION_TYPES.ADD_OBJECT:
        this.#objects = this.#objects.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      case OPERATION_TYPES.MODIFY_OBJECT:
        if (this.#objects.has(payload.objectId)) {
          this.#objects = this.#objects.set(payload.objectId, payload.beforeRef);
          this.#syncObject(payload.objectId);
        } else if (this.#trash.has(payload.objectId)) {
          this.#trash = this.#trash.set(payload.objectId, {
            ...this.#trash.get(payload.objectId),
            ref: payload.beforeRef,
          });
          this.#syncObject(payload.objectId);
        }
        return;
      case OPERATION_TYPES.RESTORE_VERSION:
        this.restore(this.#restoreHistory.pop() ?? {
          objects: [],
          trash: [],
          chunkMetadataList: [],
        });
        return;
      case OPERATION_TYPES.DELETE_OBJECT: {
        const entry = this.#trash.get(payload.objectId);
        if (!entry || this.#objects.has(payload.objectId)) return;
        this.#objects = this.#objects.set(payload.objectId, entry.ref);
        this.#trash = this.#trash.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      }
      default:
        return;
    }
  }

  /**
   * 同步单个对象的状态哈希叶子（O(1) 仅依赖 ref.hash）
   * @param {string} id - 对象 id
   * @returns {void}
   * @private
   */
  #syncObject(id) {
    const projection = this.getObject(id);
    if (projection.location === "absent") {
      this.#stateHashes.delete(id);
      return;
    }
    this.#stateHashes.set(
      id,
      computeStateLeafHash(
        projection.location,
        projection.ref.hash,
        projection.chunks,
      ),
    );
  }
}

export { DerivedBoardProjection };
