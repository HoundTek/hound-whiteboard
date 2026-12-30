/**
 * @file 历史版本投影
 * @description 以操作集和增量记录索引计算版本板面，合并时只重算受影响对象与区块。
 * @module kernel/projection/history-projection
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { DerivedBoardProjection } from "./derived-board-projection.js";
import { PersistentOperationSet } from "../hit/operation-set.js";
import { getUndoTargetOperationIds, resolveOperationActivation } from "../hit/operation-activation.js";
import {
  OPERATION_TYPES,
  WHITEBOARD_OPERATION_TYPES,
  compareRecords,
  normalizeLayerEdgeChunks,
} from "../hit/operation.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { intersectsRanges } from "../range/index.js";

/** 分析缓存的最大版本数。 */
const ANALYSIS_CACHE_LIMIT = 32;

/**
 * 历史版本投影器
 * @class
 * @author Zhou Chenyu
 */
class HistoryProjection {
  /**
   * 操作日志
   * @type {import("./operation-log.js").OperationLog}
   * @private
   */
  #log;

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
   * 已建立索引的记录 id
   * @type {Set<string>}
   * @private
   */
  #indexedIds = new Set();

  /**
   * 对象 id 到相关操作 id 的索引
   * @type {Map<string, Set<string>>}
   * @private
   */
  #byObject = new Map();

  /**
   * 区块 id 到相关操作 id 的索引
   * @type {Map<number, Set<string>>}
   * @private
   */
  #byChunk = new Map();

  /**
   * 缺失目标记录 id 到等待重索引记录的映射
   * @type {Map<string, Set<string>>}
   * @private
   */
  #waitingForOperation = new Map();

  /**
   * 未闭合目标超分子 id 到等待重索引记录的映射
   * @type {Map<string, Set<string>>}
   * @private
   */
  #waitingForSupra = new Map();

  /**
   * 新目标到达后等待局部重算的语义记录
   * @type {Set<string>}
   * @private
   */
  #pendingReindexedIds = new Set();

  /**
   * 源对象 id 到其擦除分裂子对象 id 集合的索引
   * @type {Map<string, Set<string>>}
   * @private
   */
  #splitsByOrigin = new Map();

  /**
   * 擦除分裂子对象 id 到其源对象 id 的索引
   * @type {Map<string, string>}
   * @private
   */
  #splitOriginOf = new Map();

  /**
   * operationSetRoot 到投影分析的缓存
   * @type {Map<string, {projection: DerivedBoardProjection, workBySource: Map<string, Object[]>}>}
   * @private
   */
  #analysisCache = new Map();

  /**
   * 构造历史投影器
   * @param {{log: import("./operation-log.js").OperationLog, width?: number, height?: number}} options - 日志与区块边长
   */
  constructor({ log, width = 1024, height = 1024 }) {
    this.#log = log;
    this.#width = width;
    this.#height = height;
    log.onAppend((record) => {
      const reindexedIds = new Set();
      this.#indexedIds.add(record.id);
      this.#indexRecord(record, reindexedIds);
      for (const id of reindexedIds) this.#pendingReindexedIds.add(id);
    });
  }

  /**
   * 从完整操作集计算版本投影
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {DerivedBoardProjection} 版本投影
   */
  project(operationSet) {
    return this.#analysisFor(operationSet).projection;
  }

  /**
   * 以已有版本为底座，只重算新操作影响的对象与区块
   * @param {Object} baseVersion - 基线版本
   * @param {PersistentOperationSet} incomingSet - 合并后的操作集合
   * @param {{onLayerObjects?: (objectIds: Set<string>) => void}} [options] - 层序影响范围回调
   * @returns {DerivedBoardProjection} 合并投影
   */
  projectChangedObjects(baseVersion, incomingSet, { onLayerObjects } = {}) {
    const reindexedIds = new Set(this.#pendingReindexedIds);
    this.#pendingReindexedIds.clear();
    for (const id of this.#ensureIndexed(incomingSet)) reindexedIds.add(id);
    const baseSet = baseVersion.operationSet;
    const baseAnalysis = this.#analysisFor(baseSet);
    const workBySource = new Map(
      [...baseAnalysis.workBySource].map(([source, works]) => [source, [...works]]),
    );
    const objectIds = new Set();
    const incomingRecords = [];
    for (const id of incomingSet.difference(baseSet)) {
      const record = this.#log.get(id);
      if (!record) continue;
      incomingRecords.push(record);
      this.#collectObjectsForWork(workBySource, record);
      for (const objectId of this.#objectIdsForRecord(record)) objectIds.add(objectId);
    }
    for (const id of reindexedIds) {
      const record = this.#log.get(id);
      if (!record) continue;
      incomingRecords.push(record);
      this.#collectObjectsForWork(workBySource, record);
      for (const objectId of this.#objectIdsForRecord(record)) objectIds.add(objectId);
    }
    const crossesRestoreBaseline = baseAnalysis.latestRestore !== null && incomingRecords
      .some((record) => compareRecords(record, baseAnalysis.latestRestore) < 0);
    if (
      crossesRestoreBaseline ||
      incomingRecords.some((record) => this.#touchesRestoreRecord(record))
    ) {
      return this.#analysisFor(incomingSet).projection;
    }
    const expandedObjectIds = this.#expandSplitLineage(objectIds);
    for (const id of expandedObjectIds) objectIds.add(id);
    const stateObjectIds = new Set(objectIds);
    this.#includeLayerDependencies(objectIds, baseAnalysis.projection, incomingRecords, baseAnalysis.spatialIndex);
    onLayerObjects?.(objectIds);
    const layerTransition = this.#layerTransitionsForObjects(
      objectIds,
      baseSet,
      incomingSet,
      baseAnalysis.workBySource,
      workBySource,
      baseAnalysis.latestRestore,
    );
    if (
      [...layerTransition.removed, ...layerTransition.added, ...layerTransition.remaining]
        .some((record) => record.type === OPERATION_TYPES.RESTORE_VERSION) ||
      layerTransition.removed.length > 0 ||
      layerTransition.remaining.length > 0
    ) {
      return this.#analysisFor(incomingSet).projection;
    }
    const result = baseAnalysis.projection.clone();
    for (const objectId of stateObjectIds) {
      result.replaceObject(
        objectId,
        this.#analysisForObject(objectId, incomingSet, workBySource, baseAnalysis.latestRestore),
      );
    }
    result.applyLayerTransition(layerTransition);
    const spatialIndex = result.getSpatialIndex();
    this.#cacheAnalysis(incomingSet.rootHash, {
      projection: result,
      workBySource,
      spatialIndex,
      latestRestore: baseAnalysis.latestRestore,
    });
    return result;
  }

  /**
   * 补齐记录显式邻居、图边与几何相交对象的层序依赖
   * @param {Set<string>} objectIds - 直接受影响对象 id
   * @param {DerivedBoardProjection} baseProjection - 基准投影
   * @param {Object[]} records - 新增或重索引记录
   * @param {SnapshotSpatialIndex} spatialIndex - 基准空间索引
   * @returns {void}
   * @private
   */
  #includeLayerDependencies(objectIds, baseProjection, records, spatialIndex) {
    const snapshots = [];
    for (const record of records) {
      snapshots.push(
        record.payload?.ref,
        record.payload?.beforeRef,
        record.payload?.afterRef,
        record.payload?.restoreRef,
      );
      if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
        const undo = record.type === OPERATION_TYPES.UNDO
          ? record
          : this.#log.get(record.payload.targetUndoId);
        if (undo) {
          for (const targetId of getUndoTargetOperationIds(undo, this.#log)) {
            const target = this.#log.get(targetId);
            snapshots.push(
              target?.payload?.ref,
              target?.payload?.beforeRef,
              target?.payload?.afterRef,
              target?.payload?.restoreRef,
            );
          }
        }
      }
      const chunks = record.payload?.chunks;
      const entries = Array.isArray(chunks) ? chunks : [...(chunks?.before ?? []), ...(chunks?.after ?? [])];
      for (const entry of entries) {
        for (const id of entry.below ?? []) objectIds.add(id);
        for (const id of entry.above ?? []) objectIds.add(id);
      }
    }
    for (const snapshot of snapshots) {
      if (!snapshot) continue;
      let rect;
      try {
        rect = getSerializedObjectWorldRect(snapshot);
      } catch {
        // 属性 patch 不包含完整几何时，仅使用显式区块字段
        continue;
      }
      if (!rect) continue;
      const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(rect, this.#width, this.#height);
      for (const chunkId of covered) {
        for (const objectId of spatialIndex.query(chunkId, rect)) {
          if (objectIds.has(objectId)) continue;
          const otherRect = getSerializedObjectWorldRect(baseProjection.getObject(objectId).ref);
          if (otherRect && intersectsRanges(rect, otherRect)) objectIds.add(objectId);
        }
      }
    }
    const graphs = baseProjection.getGraphEntries();
    for (const objectId of objectIds) {
      for (const [, graph] of graphs) {
        if (!graph.hasNode(objectId)) continue;
        for (const id of graph.neighbors(objectId)) objectIds.add(id);
        for (const id of graph.predecessors(objectId)) objectIds.add(id);
      }
    }
  }

  /**
   * 计算受影响对象的层序激活差异
   * @param {Set<string>} objectIds - 受影响对象 id
   * @param {PersistentOperationSet} baseSet - 基准操作集合
   * @param {PersistentOperationSet} incomingSet - 合并操作集合
   * @param {Map<string, Object[]>} baseWorkBySource - 基准来源工作记录索引
   * @param {Map<string, Object[]>} workBySource - 合并来源工作记录索引
   * @param {?Object} [latestRestore=null] - 基准集合中最新生效的 restore-version 记录
   * @returns {{removed: Object[], added: Object[], remaining: Object[], baseLocations: Map<string, "objects"|"trash"|"absent">}} 层序过渡与基准对象位置
   * @private
   */
  #layerTransitionsForObjects(
    objectIds,
    baseSet,
    incomingSet,
    baseWorkBySource,
    workBySource,
    latestRestore = null,
  ) {
    const removed = [];
    const added = [];
    const remaining = [];
    let needsRemaining = false;
    const seenIds = new Set();
    for (const objectId of objectIds) {
      const baseEvents = this.#eventsForObjectLineage(objectId, baseSet);
      const incomingEvents = this.#eventsForObjectLineage(objectId, incomingSet);
      const baseActive = resolveOperationActivation(baseEvents, this.#log, baseWorkBySource);
      const incomingActive = resolveOperationActivation(incomingEvents, this.#log, workBySource);
      const ownIds = this.#byObject.get(objectId);
      for (const id of incomingEvents.ids()) {
        if (seenIds.has(id) || !ownIds?.has(id)) continue;
        seenIds.add(id);
        const record = this.#log.get(id);
        if (!record) continue;
        if (latestRestore !== null && compareRecords(record, latestRestore) <= 0) continue;
        const wasActive = baseEvents.has(id) && baseActive.get(id) === true;
        const isActive = incomingActive.get(id) === true;
        if (wasActive !== isActive) {
          (isActive ? added : removed).push(record);
          if (!isActive && record.type === OPERATION_TYPES.MODIFY_OBJECT) needsRemaining = true;
        }
        if (
          isActive &&
          wasActive === isActive &&
          WHITEBOARD_OPERATION_TYPES.includes(record.type)
        ) {
          remaining.push(record);
        }
      }
    }
    for (const records of [removed, added, remaining]) records.sort(compareRecords);
    const additionsAreLatest = added.length === 0 || remaining.length === 0 ||
      compareRecords(added[0], remaining.at(-1)) > 0;
    if (!needsRemaining && additionsAreLatest) remaining.length = 0;
    const baseLocations = new Map([...objectIds].map((objectId) => [
      objectId,
      this.#analysisFor(baseSet).projection.getObject(objectId).location,
    ]));
    return { removed, added, remaining, baseLocations };
  }

  /**
   * 从检查点和尾部操作恢复版本投影
   * @param {{versionId: string, operationSet: PersistentOperationSet, operationSetRoot: string, projection: DerivedBoardProjection}} checkpoint - 检查点
   * @param {Object[]} tailOperations - 检查点之后的操作记录
   * @returns {DerivedBoardProjection} 恢复后的投影
   */
  repairFrom(checkpoint, tailOperations) {
    if (checkpoint.operationSet.rootHash !== checkpoint.operationSetRoot) {
      throw new Error(`检查点操作集根不匹配：${checkpoint.versionId}`);
    }
    if (tailOperations.length === 0) return checkpoint.projection.clone();
    let fullSet = checkpoint.operationSet;
    for (const record of tailOperations) fullSet = fullSet.add(record.id);
    return this.projectChangedObjects({ operationSet: checkpoint.operationSet }, fullSet);
  }

  /**
   * 取得或创建完整版本分析
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {{projection: DerivedBoardProjection, workBySource: Map<string, Object[]>}} 分析结果
   * @private
   */
  #analysisFor(operationSet) {
    const cached = this.#analysisCache.get(operationSet.rootHash);
    if (cached !== undefined) return cached;
    this.#ensureIndexed(operationSet);
    const records = this.#recordsForSet(operationSet);
    const active = resolveOperationActivation(operationSet, this.#log);
    const activeRecords = records.filter((record) =>
      WHITEBOARD_OPERATION_TYPES.includes(record.type) && active.get(record.id) === true,
    );
    const projection = new DerivedBoardProjection({ width: this.#width, height: this.#height });
    projection.rebuild(activeRecords);
    const workBySource = new Map();
    for (const record of records) this.#collectObjectsForWork(workBySource, record);
    const spatialIndex = projection.getSpatialIndex();
    const latestRestore = activeRecords
      .filter((record) => record.type === OPERATION_TYPES.RESTORE_VERSION)
      .at(-1) ?? null;
    const analysis = { projection, workBySource, spatialIndex, latestRestore };
    this.#cacheAnalysis(operationSet.rootHash, analysis);
    return analysis;
  }

  /**
   * 判断记录是否为 restore-version 或直接撤销/重做某个 restore-version
   * @param {Object} record - 操作记录
   * @returns {boolean} 是否触及恢复基线记录
   * @private
   */
  #touchesRestoreRecord(record) {
    if (record.type === OPERATION_TYPES.RESTORE_VERSION) return true;
    if (record.type !== OPERATION_TYPES.UNDO && record.type !== OPERATION_TYPES.REDO) {
      return false;
    }
    const undo = record.type === OPERATION_TYPES.UNDO
      ? record
      : this.#log.get(record.payload.targetUndoId);
    if (!undo) return false;
    for (const targetId of getUndoTargetOperationIds(undo, this.#log)) {
      if (this.#log.get(targetId)?.type === OPERATION_TYPES.RESTORE_VERSION) {
        return true;
      }
    }
    return false;
  }

  /**
   * 从恢复基线快照中提取单个对象的初始投影
   * @param {Object} restoreRecord - restore-version 记录
   * @param {string} objectId - 对象 id
   * @returns {{location: "objects"|"trash"|"absent", ref?: Object, data?: Object, chunks?: Array}} 基线对象投影
   * @private
   */
  #snapshotObjectFromRestore(restoreRecord, objectId) {
    const snapshot = restoreRecord.payload?.snapshot;
    for (const entry of snapshot?.objects ?? []) {
      if (entry?.id !== objectId) continue;
      if (entry.ref) return { location: "objects", ref: entry.ref };
      return { location: "objects", data: entry };
    }
    for (const entry of snapshot?.trash ?? []) {
      const id = entry?.id ?? entry?.data?.id;
      if (id !== objectId) continue;
      const chunks = normalizeLayerEdgeChunks(entry.chunks) ?? [];
      if (entry.ref) return { location: "trash", ref: entry.ref, chunks };
      if (entry.data) return { location: "trash", data: entry.data, chunks };
    }
    return { location: "absent" };
  }

  /**
   * 展开对象集合的擦除分裂血缘连通分量（源对象 ↔ 分裂子对象）
   * @param {Iterable<string>} seedObjectIds - 初始对象 id 集合
   * @returns {Set<string>} 包含全部相关源对象与分裂子对象的集合
   * @private
   */
  #expandSplitLineage(seedObjectIds) {
    const visited = new Set();
    const queue = [];
    for (const id of seedObjectIds) {
      if (visited.has(id)) continue;
      visited.add(id);
      if (this.#splitsByOrigin.has(id) || this.#splitOriginOf.has(id)) {
        queue.push(id);
      }
    }
    while (queue.length > 0) {
      const current = queue.pop();
      const parentId = this.#splitOriginOf.get(current);
      if (parentId !== undefined && !visited.has(parentId)) {
        visited.add(parentId);
        queue.push(parentId);
      }
      const children = this.#splitsByOrigin.get(current);
      if (children) {
        for (const childId of children) {
          if (!visited.has(childId)) {
            visited.add(childId);
            queue.push(childId);
          }
        }
      }
    }
    return visited;
  }

  /**
   * 收集对象及其擦除分裂血缘在指定操作集中的全部事件
   * @param {string} objectId - 对象 id
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {PersistentOperationSet} 血缘事件集合
   * @private
   */
  #eventsForObjectLineage(objectId, operationSet) {
    const lineage = this.#expandSplitLineage([objectId]);
    let events = new PersistentOperationSet();
    for (const memberId of lineage) {
      for (const id of this.#byObject.get(memberId) ?? []) {
        if (operationSet.has(id)) events = events.add(id);
      }
    }
    return events;
  }

  /**
   * 计算单个对象的最终投影
   * @param {string} objectId - 对象 id
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @param {Map<string, Object[]>} workBySource - 各来源工作记录索引
   * @param {?Object} [latestRestore=null] - 最新生效的 restore-version 基线记录
   * @returns {Object} 对象投影
   * @private
   */
  #analysisForObject(objectId, operationSet, workBySource, latestRestore = null) {
    const events = this.#eventsForObjectLineage(objectId, operationSet);
    const active = resolveOperationActivation(events, this.#log, workBySource);
    const records = [...(this.#byObject.get(objectId) ?? [])]
      .filter((id) => operationSet.has(id))
      .map((id) => this.#log.get(id))
      .filter(Boolean)
      .filter((record) => WHITEBOARD_OPERATION_TYPES.includes(record.type) && active.get(record.id) === true)
      .filter((record) => latestRestore === null || compareRecords(record, latestRestore) > 0)
      .sort(compareRecords);
    const projection = new DerivedBoardProjection({
      width: this.#width,
      height: this.#height,
      includeLayers: false,
    });
    if (latestRestore !== null) {
      projection.replaceObject(objectId, this.#snapshotObjectFromRestore(latestRestore, objectId));
      projection.applyTransition({ removed: [], added: records });
    } else {
      projection.rebuild(records);
    }
    return projection.getObject(objectId);
  }

  /**
   * 重算单个区块的静态图
   * @param {number} chunkId - 区块 id
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @param {Map<string, Object[]>} workBySource - 各来源工作记录索引
   * @returns {import("../utils/directed-graph.js").DirectedGraph|undefined} 静态图
   * @private
   */
  #analysisForChunk(chunkId, operationSet, workBySource) {
    let events = new PersistentOperationSet();
    for (const id of this.#byChunk.get(chunkId) ?? []) {
      if (operationSet.has(id)) events = events.add(id);
    }
    const active = resolveOperationActivation(events, this.#log, workBySource);
    const records = events.ids()
      .map((id) => this.#log.get(id))
      .filter(Boolean)
      .filter((record) => WHITEBOARD_OPERATION_TYPES.includes(record.type) && active.get(record.id) === true)
      .sort(compareRecords);
    const projection = new DerivedBoardProjection({
      width: this.#width,
      height: this.#height,
      getSnapshot: (objectId) => this.#analysisForObject(objectId, operationSet, workBySource).ref,
    });
    projection.rebuild(records);
    return projection.getGraph(chunkId);
  }

  /**
   * 导出操作集中的排序记录
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {Object[]} 操作记录
   * @private
   */
  #recordsForSet(operationSet) {
    return operationSet.ids().map((id) => this.#log.get(id)).filter(Boolean).sort(compareRecords);
  }

  /**
   * 缓存版本分析
   * @param {string} rootHash - 操作集根哈希
   * @param {{projection: DerivedBoardProjection, workBySource: Map<string, Object[]>}} analysis - 分析结果
   * @returns {void}
   * @private
   */
  #cacheAnalysis(rootHash, analysis) {
    this.#analysisCache.delete(rootHash);
    this.#analysisCache.set(rootHash, analysis);
    if (this.#analysisCache.size > ANALYSIS_CACHE_LIMIT) {
      this.#analysisCache.delete(this.#analysisCache.keys().next().value);
    }
  }

  /**
   * 为操作集补齐增量索引
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {Set<string>} 因新目标到达而需要重新求值的记录 id
   * @private
   */
  #ensureIndexed(operationSet) {
    const reindexedIds = new Set();
    for (const id of operationSet.ids()) {
      if (this.#indexedIds.has(id)) continue;
      const record = this.#log.get(id);
      if (!record) continue;
      this.#indexedIds.add(id);
      this.#indexRecord(record, reindexedIds);
    }
    return reindexedIds;
  }

  /**
   * 为一条记录建立对象与区块索引，并唤醒等待该记录的语义目标
   * @param {Object} record - 操作记录
   * @param {Set<string>} reindexedIds - 被唤醒的记录 id 集合
   * @returns {void}
   * @private
   */
  #indexRecord(record, reindexedIds) {
    for (const objectId of this.#objectIdsForRecord(record)) {
      const ids = this.#byObject.get(objectId) ?? new Set();
      ids.add(record.id);
      this.#byObject.set(objectId, ids);
    }
    for (const chunkId of this.#chunkIdsForRecord(record)) {
      const ids = this.#byChunk.get(chunkId) ?? new Set();
      ids.add(record.id);
      this.#byChunk.set(chunkId, ids);
    }
    if (record.type === OPERATION_TYPES.ADD_OBJECT && record.payload?.splitFrom) {
      const { objectId: originId, recordId: eraseRecordId } = record.payload.splitFrom;
      const splitId = record.payload.objectId;
      if (typeof originId === "string" && typeof splitId === "string") {
        const children = this.#splitsByOrigin.get(originId) ?? new Set();
        children.add(splitId);
        this.#splitsByOrigin.set(originId, children);
        this.#splitOriginOf.set(splitId, originId);
      }
      if (typeof eraseRecordId === "string" && !this.#log.has(eraseRecordId)) {
        this.#addWaitingRecord(this.#waitingForOperation, eraseRecordId, record.id);
      }
    }
    this.#reindexWaiting(this.#waitingForOperation, record.id, reindexedIds, true);
    const supraId = record.type === OPERATION_TYPES.CLOSE_SUPRA
      ? record.payload.supraId
      : record.supraId;
    if (typeof supraId === "string") {
      this.#reindexWaiting(
        this.#waitingForSupra,
        supraId,
        reindexedIds,
        record.type === OPERATION_TYPES.CLOSE_SUPRA,
      );
    }
    if (record.type !== OPERATION_TYPES.UNDO && record.type !== OPERATION_TYPES.REDO) return;
    const undo = record.type === OPERATION_TYPES.UNDO
      ? record
      : this.#log.get(record.payload.targetUndoId);
    if (!undo) {
      this.#addWaitingRecord(this.#waitingForOperation, record.payload.targetUndoId, record.id);
      return;
    }
    for (const targetId of getUndoTargetOperationIds(undo, this.#log)) {
      if (!this.#log.has(targetId)) {
        this.#addWaitingRecord(this.#waitingForOperation, targetId, record.id);
      }
    }
    if (typeof undo.payload?.targetSupraId === "string") {
      if (this.#log.getSupraClose(undo.payload.targetSupraId) === null) {
        this.#addWaitingRecord(this.#waitingForSupra, undo.payload.targetSupraId, record.id);
      }
    }
  }

  /**
   * 登记一条等待目标到达后重索引的记录
   * @param {Map<string, Set<string>>} waiting - 反向等待索引
   * @param {string} targetId - 目标记录或超分子 id
   * @param {string} recordId - 等待记录 id
   * @returns {void}
   * @private
   */
  #addWaitingRecord(waiting, targetId, recordId) {
    if (typeof targetId !== "string" || targetId === "") return;
    const ids = waiting.get(targetId) ?? new Set();
    ids.add(recordId);
    waiting.set(targetId, ids);
  }

  /**
   * 重建等待当前目标的记录索引
   * @param {Map<string, Set<string>>} waiting - 反向等待索引
   * @param {string} targetId - 已到达的目标 id
   * @param {Set<string>} reindexedIds - 被唤醒的记录 id 集合
   * @param {boolean} remove - 是否移除该目标的等待项
   * @returns {void}
   * @private
   */
  #reindexWaiting(waiting, targetId, reindexedIds, remove) {
    const ids = waiting.get(targetId);
    if (ids === undefined) return;
    if (remove) waiting.delete(targetId);
    for (const id of ids) {
      const record = this.#log.get(id);
      if (!record) continue;
      reindexedIds.add(id);
      this.#indexRecord(record, reindexedIds);
    }
  }

  /**
   * 读取记录直接及语义关联的对象 id
   * @param {Object} record - 操作记录
   * @returns {Set<string>} 对象 id 集合
   * @private
   */
  #objectIdsForRecord(record) {
    const ids = new Set();
    if (typeof record.payload?.objectId === "string") ids.add(record.payload.objectId);
    if (record.type === OPERATION_TYPES.RESTORE_VERSION) {
      for (const entry of record.payload.snapshot?.objects ?? []) {
        if (typeof entry?.id === "string") ids.add(entry.id);
      }
      for (const entry of record.payload.snapshot?.trash ?? []) {
        const id = entry?.id ?? entry?.data?.id;
        if (typeof id === "string") ids.add(id);
      }
    }
    if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
      const undo = record.type === OPERATION_TYPES.UNDO ? record : this.#log.get(record.payload.targetUndoId);
      if (undo) {
        for (const targetId of getUndoTargetOperationIds(undo, this.#log)) {
          const target = this.#log.get(targetId);
          if (typeof target?.payload?.objectId === "string") ids.add(target.payload.objectId);
        }
      }
    }
    return ids;
  }

  /**
   * 读取记录直接及语义关联的区块 id
   * @param {Object} record - 操作记录
   * @returns {Set<number>} 区块 id 集合
   * @private
   */
  #chunkIdsForRecord(record) {
    const ids = new Set();
    const add = (value) => {
      const id = Number(value);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    };
    add(record.payload?.chunkId);
    const addChunks = (chunks) => {
      for (const entry of chunks ?? []) add(entry.chunkId);
    };
    if (Array.isArray(record.payload?.chunks)) {
      addChunks(record.payload.chunks);
    } else if (record.payload?.chunks && typeof record.payload.chunks === "object") {
      addChunks(record.payload.chunks.before);
      addChunks(record.payload.chunks.after);
    }
    for (const refOrSnapshot of [
      record.payload?.ref,
      record.payload?.beforeRef,
      record.payload?.afterRef,
      record.payload?.restoreRef,
    ]) {
      if (!refOrSnapshot) continue;
      try {
        const rect = getSerializedObjectWorldRect(refOrSnapshot);
        if (!rect) continue;
        for (const id of ChunkObjectManager.calculateCoveredChunkIdsForRange(rect, this.#width, this.#height)) {
          ids.add(id);
        }
      } catch {
        // 缺少几何范围时仅使用显式区块字段
      }
    }
    if (record.type === OPERATION_TYPES.RESTORE_VERSION) {
      for (const metadata of record.payload.snapshot?.chunkMetadataList ?? []) add(metadata.chunkId);
    }
    if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
      const undo = record.type === OPERATION_TYPES.UNDO ? record : this.#log.get(record.payload.targetUndoId);
      if (undo) {
        for (const targetId of getUndoTargetOperationIds(undo, this.#log)) {
          const target = this.#log.get(targetId);
          if (target) {
            for (const id of this.#chunkIdsForRecord(target)) ids.add(id);
          }
        }
      }
    }
    return ids;
  }

  /**
   * 记录各来源白板操作的工作时间线
   * @param {Map<string, Object[]>} workBySource - 来源到按记录全序排列的工作记录列表
   * @param {Object} record - 操作记录
   * @returns {void}
   * @private
   */
  #collectObjectsForWork(workBySource, record) {
    if (!WHITEBOARD_OPERATION_TYPES.includes(record.type)) return;
    const works = workBySource.get(record.source) ?? [];
    if (works.length === 0) {
      works.push(record);
      workBySource.set(record.source, works);
      return;
    }
    const tail = works[works.length - 1];
    const tailOrder = compareRecords(tail, record);
    if (tailOrder === 0 || tail.id === record.id) return;
    if (tailOrder < 0) {
      works.push(record);
      return;
    }
    let lo = 0;
    let hi = works.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareRecords(works[mid], record) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (works[lo]?.id === record.id) return;
    works.splice(lo, 0, record);
  }
}

export { HistoryProjection };
