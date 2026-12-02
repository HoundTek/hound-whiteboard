/**
 * @file 白板应然投影
 * @description 以纯序列化数据正放和逆放活动记录，维护对象、trash 与增量状态摘要。
 * @module kernel/projection/derived-board-projection
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { OPERATION_TYPES, compareRecords } from "../hit/operation.js";
import { HashTrie } from "../utils/hash-trie.js";
import { hashString } from "../utils/hash.js";
import { canonicalJson } from "../utils/canonical-json.js";
import { DerivedLayerProjection } from "./derived-layer-projection.js";
import { PersistentDirectedGraph } from "../utils/persistent-directed-graph.js";
import { PersistentMap } from "../utils/persistent-map.js";

/**
 * 将快照补丁合并到纯数据快照
 * @param {Object} snapshot - 原快照
 * @param {Object} patch - 快照补丁
 * @returns {Object} 新快照
 * @private
 */
function patchSnapshot(snapshot, patch) {
  const next = { ...snapshot };
  if (patch.position != null) next.position = { ...patch.position };
  if (patch.transform != null) next.transform = { ...patch.transform };
  if (patch.property != null) next.property = { ...snapshot.property, ...patch.property };
  if (patch.data != null) next.data = { ...snapshot.data, ...patch.data };
  if (typeof patch.append?.key === "string") {
    const key = patch.append.key;
    next.data = {
      ...next.data,
      [key]: [...(next.data[key] ?? []), ...(patch.append.items ?? [])],
    };
  }
  return next;
}

/**
 * 归一化 trash 层位边为可序列化数组
 * @param {Array} chunks - 层位边集合
 * @returns {Array} 归一化层位边
 * @private
 */
function normalizeChunks(chunks) {
  return (chunks ?? []).map((entry) => ({
    ...entry,
    below: [...(entry.below ?? [])],
    above: [...(entry.above ?? [])],
  }));
}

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
   * @returns {import("../history/snapshot-spatial-index.js").SnapshotSpatialIndex} 空间索引副本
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
   * 读取单个对象投影
   * @param {string} id - 对象 id
   * @returns {{location: "objects"|"trash"|"absent", data?: Object, chunks?: Array}} 对象投影
   */
  getObject(id) {
    if (this.#objects.has(id)) {
      return { location: "objects", data: this.#objects.get(id) };
    }
    if (this.#trash.has(id)) {
      const entry = this.#trash.get(id);
      return { location: "trash", data: entry.data, chunks: entry.chunks };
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
   * 导出当前纯数据快照
   * @returns {{objects: Object[], trash: Object[], chunkMetadataList: Array}} 完整快照
   */
  snapshot() {
    return {
      objects: [...this.#objects.values()],
      trash: [...this.#trash.values()].map((entry) => ({
        data: entry.data,
        chunks: normalizeChunks(entry.chunks),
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
   * 从纯数据快照恢复投影
   * @param {{objects?: Object[], trash?: Object[], chunkMetadataList?: Array}} snapshot - 完整快照
   * @returns {void}
   */
  restore(snapshot) {
    this.#objects = new PersistentMap();
    this.#trash = new PersistentMap();
    this.#stateHashes = new HashTrie();
    this.#layer.reset();
    for (const data of snapshot.objects ?? []) {
      this.#objects = this.#objects.set(data.id, data);
    }
    for (const entry of snapshot.trash ?? []) {
      this.#trash = this.#trash.set(entry.data.id, {
        data: entry.data,
        chunks: normalizeChunks(entry.chunks),
      });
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
   * @param {{location: "objects"|"trash"|"absent", data?: Object, chunks?: Array}} projection - 对象投影
   * @returns {void}
   */
  replaceObject(id, projection) {
    this.#objects = this.#objects.delete(id);
    this.#trash = this.#trash.delete(id);
    if (projection.location === "objects") {
      this.#objects = this.#objects.set(id, projection.data);
    } else if (projection.location === "trash") {
      this.#trash = this.#trash.set(id, { data: projection.data, chunks: projection.chunks ?? [] });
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
   * 正放一条记录的对象数据效果
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {void}
   * @private
   */
  #applyState(record) {
    const { type, payload } = record;
    switch (type) {
      case OPERATION_TYPES.ADD_OBJECT:
        if (this.#objects.has(payload.objectId)) return;
        this.#objects = this.#objects.set(payload.objectId, payload.data);
        this.#trash = this.#trash.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      case OPERATION_TYPES.MODIFY_OBJECT:
        if (this.#objects.has(payload.objectId)) {
          this.#objects = this.#objects.set(
            payload.objectId,
            patchSnapshot(this.#objects.get(payload.objectId), payload.after),
          );
          this.#syncObject(payload.objectId);
        } else if (this.#trash.has(payload.objectId)) {
          this.#trash = this.#trash.set(payload.objectId, {
            ...this.#trash.get(payload.objectId),
            data: payload.after,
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
            data: payload.data,
            chunks: normalizeChunks(payload.chunks),
          });
        }
        this.#objects = this.#objects.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      case OPERATION_TYPES.UNCHOOSE_OBJECT:
        if (record.discard === true && payload.restore !== undefined && this.#objects.has(payload.objectId)) {
          this.#objects = this.#objects.set(
            payload.objectId,
            patchSnapshot(this.#objects.get(payload.objectId), payload.restore),
          );
          this.#syncObject(payload.objectId);
        }
        return;
      default:
        return;
    }
  }

  /**
   * 逆放一条记录的对象数据效果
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
          this.#objects = this.#objects.set(
            payload.objectId,
            patchSnapshot(this.#objects.get(payload.objectId), payload.before),
          );
          this.#syncObject(payload.objectId);
        } else if (this.#trash.has(payload.objectId)) {
          this.#trash = this.#trash.set(payload.objectId, {
            ...this.#trash.get(payload.objectId),
            data: payload.before,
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
        this.#objects = this.#objects.set(payload.objectId, entry.data);
        this.#trash = this.#trash.delete(payload.objectId);
        this.#syncObject(payload.objectId);
        return;
      }
      default:
        return;
    }
  }

  /**
   * 同步单个对象的状态哈希叶子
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
    const value = projection.location === "objects"
      ? { location: "objects", data: projection.data }
      : { location: "trash", data: projection.data, chunks: projection.chunks };
    this.#stateHashes.set(id, hashString(canonicalJson(value)));
  }
}

export { DerivedBoardProjection };
