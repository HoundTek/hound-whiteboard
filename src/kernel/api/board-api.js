/**
 * @file kernel Board API
 * @description
 * BoardApi 是 kernel 侧的统一领域分发层。
 * 接收 BoardCore 实例，提供对象 CRUD、AOM 操作、查询和命中检测等方法的直接实现。
 * 与 RPC 客户端（bridges/board-api-rpc.js）共享同一契约签名。
 * @module kernel/api/board-api
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../objects/object-deserializer.js";
import {
  applyObjectPatchOperations,
  diffObjectPatchFields,
} from "../objects/object-patch.js";
import {
  ObjectValidationError,
  validateObjectProps,
} from "../objects/object-validation.js";
import {
  OPERATION_TYPES,
  compareRecords,
  WHITEBOARD_OPERATION_TYPES,
  INITIAL_VERSION_ID,
  validateOperation,
  normalizeOperationRecord,
  normalizeLayerEdgeChunks,
  parseOperationId,
  collectRecordBlobHashes,
} from "../hit/operation.js";
import { HistoryGraph } from "../hit/history-graph.js";
import { HistoryProjection } from "../projection/history-projection.js";
import { HistoryCursor } from "../hit/history-cursor.js";
import { FollowGroupRegistry } from "../hit/follow-group-registry.js";
import { PersistentOperationSet } from "../hit/operation-set.js";
import { resolveOperationActivation, resolveUndoRegistry, getUndoTargetOperationIds } from "../hit/operation-activation.js";
import { VersionCheckpointStore } from "../hit/version-checkpoint-store.js";
import { BoardCore, restoreHistoryGraph } from "../board/board-core.js";
import { computeBlobHash, summarizeSnapshotRef } from "../hit/blob-store.js";
import { Matrix, Vector } from "../utils/math.js";
import { canonicalJson } from "../utils/canonical-json.js";
import { BoardProjection } from "../projection/board-projection.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import {
  addLayerEdgeIfAcyclic,
  applyRecordedLayerEdges,
  hashLayerGraph,
  stitchUnrecordedEdges,
} from "../board/layer-edges.js";
import { DirectedGraph } from "../utils/directed-graph.js";
import {
  buildObjectDetails,
  buildObjectSummary,
} from "./object-summary.js";
import { IncrementalIdPool } from "../utils/incremental-id-pool.js";
import { intersectsRanges, RectangleRange } from "../range/index.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { Chunk } from "../chunk/chunk.js";
import { collectRecordChunkIds } from "./undo-transition.js";
import { computeVersionDepths } from "./version-depth.js";
import {
  ANONYMOUS_CHOICE_NAME,
  isValidChoiceName,
} from "../board/active-object-manager.js";
import { BoardApiEraseService } from "./board-api-erase.js";
import { BoardApiRepairService } from "./board-api-repair.js";
import { BoardApiRemoteService } from "./board-api-remote.js";
import { BoardApiMoleculeService } from "./board-api-molecule.js";
import { BoardApiHistoryService } from "./board-api-history.js";
import { BoardApiQueryService } from "./board-api-query.js";
import { BoardApiEffectsService } from "./board-api-effects.js";

/**
 * 判断对象是否已进入 Worker 侧的区块静态图
 * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
 * @param {string} objectId - 对象 id
 * @returns {boolean}
 */
function hasStaticBoardObject(boardCore, objectId) {
  for (const { chunk } of boardCore.chunkLoaded.values()) {
    if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
      return true;
    }
  }
  return false;
}

/**
 * 深拷贝可 JSON 序列化的快照
 * @param {*} value - 快照值
 * @returns {*} 独立快照
 */
function cloneSnapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 比较两条同 ID 记录是否语义相同
 * @param {Object} a - 已入日志记录
 * @param {Object} b - 待接入记录
 * @returns {boolean} 是否一致
 */
function sameOperationRecord(a, b) {
  return canonicalJson(normalizeOperationRecord(a)) === canonicalJson(normalizeOperationRecord(b));
}

/**
 * 归一化对象投影供恢复快照证明比较
 * @param {{location: "objects"|"trash"|"absent", ref?: Object, data?: Object, chunks?: Array}} projection - 对象投影
 * @returns {Object} 可序列化投影
 */
function normalizeProjectionForComparison(projection) {
  const payloadHash =
    projection.ref?.hash ??
    (projection.data !== undefined ? computeBlobHash(projection.data) : undefined);
  return {
    location: projection.location,
    ...(payloadHash === undefined ? {} : { payloadHash }),
    ...(projection.location === "trash"
      ? { chunks: normalizeLayerEdgeChunks(projection.chunks) ?? [] }
      : {}),
  };
}

/**
 * 读取单个对象在静态图中的层序签名
 * @param {Array<[number, Object]>} graphs - 区块图条目
 * @param {string} objectId - 对象 id
 * @returns {Array} 排序后的层序签名
 */
function layerSignatureOf(graphs, objectId) {
  const entries = [];
  for (const [chunkId, graph] of graphs) {
    if (!graph?.hasNode(objectId)) continue;
    entries.push([
      chunkId,
      [...graph.predecessors(objectId)].sort(),
      [...graph.neighbors(objectId)].sort(),
    ]);
  }
  return entries.sort(([left], [right]) => left - right);
}

/**
 * 计算对象当前的世界坐标包围矩形
 * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
 * @returns {import("../range/index.js").RectangleRange | null} 世界包围矩形
 */
function getObjectWorldRect(obj) {
  if (!obj?.position) return null;
  const range = obj.getRange();
  if (!range) return null;
  return RectangleRange.from(range.withPosition(obj.position));
}

/**
 * kernel 侧 BoardApi
 * @class
 * @description
 * 直连 BoardCore 的领域 API 实现。所有方法同步执行（除 hitTest 因区块加载需要异步），
 * 不依赖 PostMessage 或 Worker 传输。
 * 方法签名与 {@link ../../types/board-api-types.js} 定义的 BoardApi 契约一致。
 * @author Zhou Chenyu
 */
class BoardApi {
  /**
   * BoardCore 实例
   * @type {import("../board/board-core.js").BoardCore}
   */
  #boardCore;

  /**
   * 应然与物化投影协调器
   * @type {BoardProjection}
   * @private
   */
  #projection;

  /**
   * 投影自愈与对账服务
   * @type {BoardApiRepairService}
   * @private
   */
  #repairService;

  /**
   * 远端操作接入服务
   * @type {BoardApiRemoteService}
   * @private
   */
  #remoteService;

  /**
   * 已创建但尚未写入操作日志的本地对象
   * @type {Set<string>}
   * @private
   */
  #pendingObjectCreations = new Set();

  /**
   * 共享历史 DAG
   * @type {HistoryGraph}
   * @private
   */
  #historyGraph;

  /**
   * 历史版本投影器
   * @type {HistoryProjection}
   * @private
   */
  #historyProjection;

  /**
   * Follow group 注册表
   * @type {FollowGroupRegistry}
   * @private
   */
  #followGroupRegistry;

  /**
   * 本地历史游标
   * @type {HistoryCursor}
   * @private
   */
  #historyCursor;

  /**
   * 历史导航与撤销重做服务
   * @type {BoardApiHistoryService}
   * @private
   */
  #historyService;

  /**
   * 只读查询与命中检测服务
   * @type {BoardApiQueryService}
   * @private
   */
  #queryService;

  /**
   * 静态图与 AOM 底层效果原语服务
   * @type {BoardApiEffectsService}
   * @private
   */
  #effectsService;

  /**
   * 历史版本检查点
   * @type {VersionCheckpointStore}
   * @private
   */
  #historyCheckpoints = new VersionCheckpointStore();

  /**
   * 原子化擦除会话与数据切割服务
   * @type {BoardApiEraseService}
   * @private
   */
  #eraseService;

  /**
   * 选择前快照表
   * @description 对象 id -> 选择时刻的 serialize() 快照，作修改对象分子的前快照；对象提交或放弃时移除。
   * @type {Map<string, Object>}
   * @private
   */
  #chooseSnapshots = new Map();

  /**
   * 增量式分子与超分子会话服务
   * @type {BoardApiMoleculeService}
   * @private
   */
  #moleculeService;

  /**
   * 已物化水位表
   * @description 对象 id 出现即表示「实例当前状态 == 最近一次 endMol 物化记录的 after」，
   * commitObjects 凭此跳过重复的修改分子；任何后续实例改动（amendMol/modifyObject 等）使水位失效。
   * @type {Set<string>}
   * @private
   */
  #materializedMarks = new Set();

  /**
   * 远程选择注册表变更脏标记
   * @description 远程 choose/unchoose 效果应用时置位（远程活动对象的修改效果亦置位，
   * 装饰需按新几何重绘），合批为一次 remote-activity 事件。
   * @type {boolean}
   * @private
   */
  #remoteChoicesDirty = false;

  /**
   * 远程选择变更涉及的对象 id 集合（随 remote-activity 事件携带）
   * @type {Set<string>}
   * @private
   */
  #remoteChoicesDirtyIds = new Set();

  /**
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {{ onErasePreviewChange?: (state: { affectedIds: string[], previews: Map<string, { surviving: import("../objects/basic-obj.js").BasicObject[] }> }) => void }} [options={}] - 宿主回调选项
   */
  constructor(boardCore, options = {}) {
    const self = this;
    this.#boardCore = boardCore;
    this.#eraseService = new BoardApiEraseService(
      {
        boardCore,
        pendingObjectCreations: this.#pendingObjectCreations,
        assertWriteAllowed: (...args) => this.#assertWriteAllowed(...args),
        beginInternalSupra: (...args) =>
          this.#moleculeService.beginInternalSupra(...args),
        collectHitObjects: (...args) =>
          this.#queryService.collectHitObjects(...args),
        applyObjectPatch: (...args) => this.#applyObjectPatch(...args),
        diffProperties: (...args) => this.#diffProperties(...args),
        captureLayerEdges: (...args) => this.#captureLayerEdges(...args),
        captureZRelations: (...args) =>
          this.#effectsService.captureZRelations(...args),
        rebuildZRelationsAfterSplit: (...args) =>
          this.#effectsService.rebuildZRelationsAfterSplit(...args),
        removeObjectEffect: (...args) =>
          this.#effectsService.removeObjectEffect(...args),
        resolveObjectChunkId: (...args) => this.#resolveObjectChunkId(...args),
        syncObjectCoverChunks: (...args) =>
          this.#effectsService.syncObjectCoverChunks(...args),
        deleteObjects: (...args) => this.deleteObjects(...args),
        refreshMaterializedProjection: (...args) =>
          this.refreshMaterializedProjection(...args),
      },
      options?.onErasePreviewChange ?? null,
    );
    this.#historyGraph = boardCore.historyGraph;
    this.#followGroupRegistry = new FollowGroupRegistry({
      log: boardCore.operationLog,
      historyGraph: this.#historyGraph,
    });
    this.#historyCursor = new HistoryCursor({
      historyGraph: this.#historyGraph,
      registry: this.#followGroupRegistry,
    });
    this.#historyProjection = new HistoryProjection({
      log: boardCore.operationLog,
      width: boardCore.width,
      height: boardCore.height,
    });
    this.#projection = new BoardProjection(boardCore, {
      operationSet: this.#historyCursor.getOperationSet(),
      historyProjection: this.#historyProjection,
      onChunkLoad: (chunkId) => {
        this.#repairService.repairPendingForChunk(chunkId);
      },
    });
    this.#repairService = new BoardApiRepairService({
      boardCore,
      get historyGraph() {
        return self.#historyGraph;
      },
      get historyCursor() {
        return self.#historyCursor;
      },
      get historyProjection() {
        return self.#historyProjection;
      },
      get historyCheckpoints() {
        return self.#historyCheckpoints;
      },
      get projection() {
        return self.#projection;
      },
      pendingObjectCreations: this.#pendingObjectCreations,
      chooseSnapshots: this.#chooseSnapshots,
      materializedMarks: this.#materializedMarks,
      clearPreviewBoardCore: () => {
        this.#historyService.clearPreviewBoardCore();
      },
      addObjectEffect: (...args) => this.#effectsService.addObjectEffect(...args),
      applyObjectPatch: (...args) => this.#applyObjectPatch(...args),
      collectObjectChunks: (...args) =>
        this.#effectsService.collectObjectChunks(...args),
      removeObjectEffect: (...args) =>
        this.#effectsService.removeObjectEffect(...args),
      resolveBlob: (...args) => this.#resolveBlob(...args),
      syncObjectChunkMembership: (...args) =>
        this.#effectsService.syncObjectChunkMembership(...args),
      queryOpenMols: (...args) => this.queryOpenMols(...args),
      rebuildHistoryCursorFromLog: (...args) =>
        this.rebuildHistoryCursorFromLog(...args),
      refreshMaterializedProjection: (...args) =>
        this.refreshMaterializedProjection(...args),
      flushRemoteChoicesNotification: (...args) =>
        this.#flushRemoteChoicesNotification(...args),
      markRemoteChoicesDirtyIfRemoteActive: (...args) =>
        this.#markRemoteChoicesDirtyIfRemoteActive(...args),
    });
    this.#remoteService = new BoardApiRemoteService({
      boardCore,
      get historyGraph() {
        return self.#historyGraph;
      },
      get historyCursor() {
        return self.#historyCursor;
      },
      get projection() {
        return self.#projection;
      },
      flushRemoteChoicesNotification: (...args) =>
        this.#flushRemoteChoicesNotification(...args),
      markRemoteChoicesDirtyIfRemoteActive: (...args) =>
        this.#markRemoteChoicesDirtyIfRemoteActive(...args),
    });
    this.#moleculeService = new BoardApiMoleculeService({
      boardCore,
      get historyCursor() {
        return self.#historyCursor;
      },
      materializedMarks: this.#materializedMarks,
      pendingObjectCreations: this.#pendingObjectCreations,
      assertWriteAllowed: (...args) => this.#assertWriteAllowed(...args),
      applyObjectPatch: (...args) => this.#applyObjectPatch(...args),
      diffProperties: (...args) => this.#diffProperties(...args),
      requireActiveObject: (...args) => this.#requireActiveObject(...args),
      resolveObjectChunkId: (...args) => this.#resolveObjectChunkId(...args),
      currentHistoryOperationSet: (...args) =>
        this.#historyService.currentHistoryOperationSet(...args),
      undoCore: (...args) => this.#historyService.undoCore(...args),
    });
    this.#historyService = new BoardApiHistoryService({
      boardCore,
      get historyGraph() {
        return self.#historyGraph;
      },
      get historyCursor() {
        return self.#historyCursor;
      },
      get historyProjection() {
        return self.#historyProjection;
      },
      get projection() {
        return self.#projection;
      },
      get followGroupRegistry() {
        return self.#followGroupRegistry;
      },
      setFollowGroupRegistry: (registry) => {
        this.#followGroupRegistry = registry;
      },
      get moleculeService() {
        return self.#moleculeService;
      },
      get repairService() {
        return self.#repairService;
      },
      assertWriteAllowed: (...args) => this.#assertWriteAllowed(...args),
      removeObjectEffect: (...args) =>
        this.#effectsService.removeObjectEffect(...args),
      flushRemoteChoicesNotification: (...args) =>
        this.#flushRemoteChoicesNotification(...args),
    });
    this.#queryService = new BoardApiQueryService({
      boardCore,
      get historyService() {
        return self.#historyService;
      },
      getBoardCore: () => this.getBoardCore(),
    });
    this.#effectsService = new BoardApiEffectsService({
      boardCore,
      chooseSnapshots: this.#chooseSnapshots,
      pendingObjectCreations: this.#pendingObjectCreations,
      resolveBlob: (...args) => this.#resolveBlob(...args),
      markRemoteChoicesDirty: (objectId) => {
        this.#remoteChoicesDirty = true;
        this.#remoteChoicesDirtyIds.add(objectId);
      },
    });
    boardCore.setVersionContextProvider(({ recordId, source, effect }) =>
      this.#versionContextFor(recordId, source, effect),
    );
    boardCore.operationLog.onAppend((record) => {
      const previousGroupId = this.#historyCursor.groupId;
      const previousOperationSet = this.#historyCursor.getOperationSet();
      this.#historyGraph.applyRecord(record);
      this.#followGroupRegistry.applyRecord(record);
      this.#historyCursor.advanceLocal(record);
      const operationSet = this.#historyCursor.getOperationSet();
      const groupChanged = previousGroupId !== this.#historyCursor.groupId;
      if (groupChanged) {
        this.#moleculeService.abortOpenMols();
        const snapshot = this.#historyProjection.project(operationSet).snapshot();
        this.#historyService.materializeSnapshot(snapshot, operationSet);
      } else if (previousOperationSet.rootHash !== operationSet.rootHash) {
        this.#projection.applyHistoryChange({ record, operationSet });
      } else {
        return;
      }
      const indexThinRef = (objectId, ref) => {
        if (!objectId || !ref?.hash) return;
        boardCore.setObjectBlobHash(objectId, ref.hash);
        if (typeof ref.type === "string" && ref.type !== "") {
          boardCore.ingestObjectTypes([[objectId, ref.type]]);
        }
        if (
          boardCore.lazyRemoteBlobs &&
          !boardCore.getObjectById(objectId) &&
          boardCore.width > 0 &&
          boardCore.height > 0
        ) {
          let rect = null;
          try {
            rect = getSerializedObjectWorldRect(ref);
          } catch {
            rect = null;
          }
          if (rect) {
            const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
              rect,
              boardCore.width,
              boardCore.height,
            );
            if (covered.size > 0) {
              boardCore.setObjectCoverChunks(objectId, covered);
            }
          }
        }
      };
      if (record.type === OPERATION_TYPES.ADD_OBJECT && record.payload?.ref?.hash) {
        indexThinRef(record.payload.objectId, record.payload.ref);
      } else if (
        record.type === OPERATION_TYPES.MODIFY_OBJECT &&
        record.payload?.afterRef?.hash
      ) {
        indexThinRef(record.payload.objectId, record.payload.afterRef);
      } else if (
        record.type === OPERATION_TYPES.UNCHOOSE_OBJECT &&
        record.discard === true &&
        record.payload?.restoreRef?.hash
      ) {
        indexThinRef(record.payload.objectId, record.payload.restoreRef);
      } else if (record.type === OPERATION_TYPES.DELETE_OBJECT) {
        boardCore.deleteObjectBlobHash(record.payload.objectId);
      }
      this.#applyActivityRecord(record);
      this.#repairService.reconcileStateFromProjection({ allowOpenMols: true });
      if (
        groupChanged ||
        record.type === OPERATION_TYPES.MERGE_VERSION ||
        record.type === OPERATION_TYPES.RESTORE_VERSION
      ) {
        this.#historyService.emitHistoryViewChanged();
      } else {
        this.#historyService.syncHistoryViewSignature();
      }
    });
    if (
      boardCore.chunkLoaded.size > 0 ||
      boardCore.objectLoaded.size > 0 ||
      boardCore.trash.size > 0
    ) {
      this.#repairService.reconcileStateFromProjection({ startup: true });
    }
  }

  /**
   * 计算提交记录的版本上下文
   * @param {string} recordId - 新记录 id
   * @param {string} source - 记录来源
   * @param {Object} [effect={}] - 效果摘要，可显式指定 parentIds 与 groupId
   * @returns {{parentIds: string[], groupId: string, operationSetRoot: string, sourceWatermark: Object<string, number>}} 版本上下文
   * @private
   */
  #versionContextFor(recordId, source, effect = {}) {
    const parentIds = effect.parentIds === undefined
      ? this.#historyCursor.getWriteParentIds()
      : [...new Set(effect.parentIds)];
    let operationSet = new PersistentOperationSet();
    const sourceWatermark = new Map();
    for (const parentId of parentIds) {
      const parent = this.#historyService.requireHistoryVersion(parentId);
      operationSet = operationSet.union(parent.operationSet);
      for (const [parentSource, watermark] of Object.entries(parent.sourceWatermark)) {
        sourceWatermark.set(parentSource, Math.max(
          sourceWatermark.get(parentSource) ?? 0,
          watermark,
        ));
      }
    }
    sourceWatermark.set(source, Math.max(
      sourceWatermark.get(source) ?? 0,
      parseOperationId(recordId)?.n ?? 0,
    ));
    return {
      parentIds,
      groupId: effect.groupId === undefined ? this.#historyCursor.groupId : effect.groupId,
      operationSetRoot: operationSet.add(recordId).rootHash,
      sourceWatermark: Object.fromEntries(sourceWatermark),
    };
  }

  /**
   * 断言当前允许写入
   * @returns {void}
   * @private
   */
  #assertWriteAllowed() {
    if (this.#historyService.previewBoardCore !== null) {
      throw new Error("历史预览为只读，请先返回当前版本、创建分支或恢复版本");
    }
  }

  /**
   * 增量应用 choose/unchoose 及其生效 Undo/Redo 的活动效果
   * @param {Object} record - 操作记录
   * @returns {void}
   * @private
   */
  #applyActivityRecord(record) {
    const affectedChunks = new Set();
    const apply = (type, objectId, source, choice) => {
      if (type === OPERATION_TYPES.CHOOSE_OBJECT) {
        this.#effectsService.enterAomEffect(objectId, affectedChunks, source, choice);
      } else {
        this.#effectsService.leaveAomEffect(objectId, affectedChunks, source);
      }
    };
    if (
      (record.type === OPERATION_TYPES.CHOOSE_OBJECT || record.type === OPERATION_TYPES.UNCHOOSE_OBJECT) &&
      record.source !== this.#boardCore.hitCommitter.source
    ) {
      apply(record.type, record.payload.objectId, record.source, record.payload.choice);
    } else if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
      const operationSet = this.#historyService.currentHistoryOperationSet();
      const active = resolveOperationActivation(operationSet, this.#boardCore.operationLog);
      const registry = resolveUndoRegistry(operationSet, this.#boardCore.operationLog);
      const undo = record.type === OPERATION_TYPES.UNDO ? record : this.#boardCore.operationLog.get(record.payload.targetUndoId);
      if (!undo) return;
      const effective = record.type === OPERATION_TYPES.UNDO
        ? registry.get(record.id)?.effective === true
        : active.get(record.id) === true;
      if (!effective) return;
      const targetIds = getUndoTargetOperationIds(undo, this.#boardCore.operationLog);
      for (const targetId of record.type === OPERATION_TYPES.UNDO ? targetIds.reverse() : targetIds) {
        const target = this.#boardCore.operationLog.get(targetId);
        if (!target) continue;
        if (
          target.type !== OPERATION_TYPES.CHOOSE_OBJECT &&
          target.type !== OPERATION_TYPES.UNCHOOSE_OBJECT
        ) {
          continue;
        }
        const type = record.type === OPERATION_TYPES.UNDO
          ? target.type === OPERATION_TYPES.CHOOSE_OBJECT
            ? OPERATION_TYPES.UNCHOOSE_OBJECT
            : OPERATION_TYPES.CHOOSE_OBJECT
          : target.type;
        apply(type, target.payload.objectId, target.source, target.payload.choice);
      }
    }
    if (affectedChunks.size > 0) {
      this.#boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
  }

  /**
   * 解析对象所在区块 id
   * @description 先扫描已加载区块的静态状态图，未命中时按对象位置与画布尺寸推算；区块 id 统一规范为字符串。
   * @param {string} objectId - 对象 id
   * @returns {string} 区块 id；无法解析时为空串
   * @private
   */
  #resolveObjectChunkId(objectId) {
    const boardCore = this.#boardCore;
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
        return String(chunk.id);
      }
    }
    const obj = boardCore.getObjectById(objectId);
    if (obj?.position && boardCore.width > 0 && boardCore.height > 0) {
      const chunkId = Chunk.worldToChunkId(obj.position, boardCore.width, boardCore.height);
      return chunkId == null ? "" : String(chunkId);
    }
    return "";
  }

  /**
   * 捕获对象在各已加载区块静态图中的层位边
   * @description below = 主体之下的对象（前驱），above = 主体之上的对象（后继）；id 按字典序排序，保证跨端序列化确定。
   * 主体节点不在任何静态图（如创建手势物化时对象仍在 AOM）时返回 undefined——
   * 区别于「在图但无边」的空数组形态：undefined 表示无权威层位可采，消费端回退几何居上。
   * @param {string} objectId - 对象 id
   * @returns {?Array<{chunkId: string, below: string[], above: string[]}>} 层位边集合
   * @private
   */
  #captureLayerEdges(objectId) {
    const chunks = [];
    for (const { chunk } of this.#boardCore.chunkLoaded.values()) {
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph?.hasNode(objectId)) continue;
      chunks.push({
        chunkId: String(chunk.id),
        below: [...graph.predecessors(objectId)].sort(),
        above: [...graph.neighbors(objectId)].sort(),
      });
    }
    return chunks.length > 0 ? chunks : undefined;
  }

  /**
   * 比较前后快照的顶层差异键
   * @param {Object} before - 修改前快照
   * @param {Object} after - 修改后快照
   * @returns {string[]} 涉及属性的集合
   * @private
   */
  #diffProperties(before, after) {
    return diffObjectPatchFields(before, after);
  }

  /**
   * 取当前视图使用的 BoardCore；历史预览时返回独立只读核心
   * @returns {BoardCore} 当前视图核心
   */
  getBoardCore() {
    return this.#historyService.previewBoardCore ?? this.#boardCore;
  }

  /**
   * 在 kernel 侧创建对象实例，注册到 AOM 动态图
   * @param {string} type - 对象类型名
   * @param {import("../types/board-api-types.js").CreateObjectProps} props - 创建属性
   * @returns {string} 新对象的 objectId
   */
  createObject(type, props) {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    const objectId = props?.id;
    if (objectId == null) {
      throw new Error("createObject requires an explicit object id.");
    }
    if (boardCore.isObjectKnown(objectId)) {
      throw new Error(
        `Duplicate object id ${objectId}: an object with this id already exists.`,
      );
    }

    const obj = deserialize({
      type,
      id: objectId,
      position: props?.position ?? { x: 0, y: 0 },
      transform: props?.transform ?? { a: 1, b: 0, c: 0, d: 1 },
      property: { ...(props?.property ?? {}) },
      data: { ...(props?.data ?? {}) },
    });

    this.#effectsService.syncObjectCoverChunks(obj);
    boardCore.registerObjectInstance(obj);
    boardCore.activeObjectManager.add(new Set([obj]));
    this.#pendingObjectCreations.add(objectId);

    return objectId;
  }

  /**
   * 断言对象为活动对象
   * @description 非活动对象不允许更改：想更改一个对象，它必须先经选择进入动态图。
   * @param {string} objectId - 对象 id
   * @returns {import("../objects/basic-obj.js").BasicObject} 对象实例
   * @private
   */
  #requireActiveObject(objectId) {
    const boardCore = this.#boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (!obj) {
      throw new Error(`Object ${objectId} not found.`);
    }
    if (!boardCore.activeObjectManager.isActive(objectId)) {
      throw new Error(`对象 ${objectId} 不是活动对象：更改前须先选择（进入动态图）`);
    }
    return obj;
  }

  /**
   * 把 patch 应用到对象实例
   * @description 内核复合操作通道：不做活动对象准入，供擦除回写等切割效果的原子表达使用。
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
   * @param {import("../types/board-api-types.js").ObjectPatch} patch - 修改 patch
   * @returns {void}
   * @private
   */
  #applyObjectPatch(obj, patch) {
    const boardCore = this.#boardCore;
    applyObjectPatchOperations(patch, {
      setPosition(position) {
        obj.position = new Vector(position.x, position.y);
      },
      setTransform(transform) {
        const { a, b, c, d } = transform;
        obj.setTransform(new Matrix(a, b, c, d));
      },
      mergeProperty(property) {
        obj.setProperty(property);
      },
      mergeData(data) {
        obj.setData(data);
      },
      appendList(key, items) {
        // 列表增量追加（创建手势逐点追点走 amend 的载体）
        obj.appendListItem(key, ...items);
      },
    });
    this.#effectsService.syncObjectCoverChunks(obj);
    boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 修改单个对象的几何/样式属性
   * @description 仅活动对象可更改：对象须先经选择进入动态图。
   * @param {string} objectId - 对象 id
   * @param {import("../types/board-api-types.js").ObjectPatch} patch - 修改 patch
   * @returns {void}
   */
  modifyObject(objectId, patch) {
    this.#assertWriteAllowed();
    this.#applyObjectPatch(this.#requireActiveObject(objectId), patch);
    this.#materializedMarks.delete(objectId);
  }

  /**
   * 批量修改多个对象
   * @description 仅活动对象可更改：对象须先经选择进入动态图。
   * @param {import("../types/board-api-types.js").ObjectPatchEntry[]} patches - 批量 patch
   * @returns {void}
   */
  modifyObjects(patches) {
    this.#assertWriteAllowed();
    const items = Array.isArray(patches) ? patches : [];
    for (const { objectId, patch } of items) {
      if (objectId == null || !patch) continue;
      this.#applyObjectPatch(this.#requireActiveObject(objectId), patch);
      this.#materializedMarks.delete(objectId);
    }
  }

  /**
   * 向对象的列表属性追加元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {any[]} items - 追加的元素集合
   * @returns {void}
   */
  appendListItem(objectId, key, items) {
    this.#assertWriteAllowed();
    const obj = this.#requireActiveObject(objectId);
    obj.appendListItem(key, ...(items ?? []));
    this.#materializedMarks.delete(objectId);
    this.#boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 替换对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @param {any} item - 新元素
   * @returns {void}
   */
  replaceListItem(objectId, key, index, item) {
    this.#assertWriteAllowed();
    const obj = this.#requireActiveObject(objectId);
    obj.replaceListItem(key, index, item);
    this.#materializedMarks.delete(objectId);
    this.#boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 开启一个增量式分子（委托 BoardApiMoleculeService）
   * @param {string[]} objectIds - 分子覆盖的对象 id 列表
   * @param {Object} [options] - 选项
   * @returns {string} 分子 id
   */
  beginMol(objectIds, options = {}) {
    return this.#moleculeService.beginMol(objectIds, options);
  }

  /**
   * 追加分子帧增量（委托 BoardApiMoleculeService）
   * @param {string} molId - 分子 id
   * @param {Record<string, Object>} patchesByObject - 按对象 id 索引的补丁映射
   * @returns {void}
   */
  amendMol(molId, patchesByObject) {
    return this.#moleculeService.amendMol(molId, patchesByObject);
  }

  /**
   * 闭合分子并物化为操作记录（委托 BoardApiMoleculeService）
   * @param {string} molId - 分子 id
   * @returns {boolean} 是否成功闭合
   */
  endMol(molId) {
    return this.#moleculeService.endMol(molId);
  }

  /**
   * 中止分子并回退活体状态（委托 BoardApiMoleculeService）
   * @param {string} molId - 分子 id
   * @returns {boolean} 是否成功中止
   */
  abortMol(molId) {
    return this.#moleculeService.abortMol(molId);
  }

  /**
   * 查询当前进行中的分子列表（委托 BoardApiMoleculeService）
   * @returns {Object[]}
   */
  queryOpenMols() {
    return this.#moleculeService.queryOpenMols();
  }

  /**
   * 查询指定分子自指定序号以来的 amend 历史（委托 BoardApiMoleculeService）
   * @param {string} molId - 分子 id
   * @param {number} [sinceSeq=0] - 起始序号
   * @returns {Object[]}
   */
  queryMolAmendSince(molId, sinceSeq = 0) {
    return this.#moleculeService.queryMolAmendSince(molId, sinceSeq);
  }

  /**
   * 删除对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @returns {void}
   */
  removeListItem(objectId, key, index) {
    this.#assertWriteAllowed();
    const obj = this.#requireActiveObject(objectId);
    obj.removeListItem(key, index);
    this.#boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 永久删除对象集合
   * @description 删除静态对象即删除对象分子操作；指定 supraKey 时进入该超分子，否则同一次删除自成一个超分子。
   * @param {string[]} objectIds - 要删除的对象 id 列表
   * @param {Object} [options] - 删除选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {void}
   */
  deleteObjects(objectIds, options = {}) {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const aom = boardCore.activeObjectManager;
    const activeToDiscard = [];
    const affectedChunks = new Set();
    const deletePayloads = new Map();
    const chunkIds = new Map(
      ids.map((objectId) => [objectId, this.#resolveObjectChunkId(objectId)]),
    );

    for (const objectId of ids) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      // 远程活动对象被来源锁定，本地不可删除
      if (boardCore.activeObjectManager.isRemoteActive(objectId)) continue;

      if (aom.isActive(objectId)) {
        activeToDiscard.push(obj);
      }

      // 删除记录与 trash 条目携带删除时刻的层位边：接收端与跨会话撤销凭以恢复
      const trashChunks = this.#captureLayerEdges(objectId) ?? [];
      for (const { chunk } of boardCore.chunkLoaded.values()) {
        if (!chunk?.objectManager?.staticGraph?.hasNode(objectId)) continue;
        chunk.removeObject(objectId);
        affectedChunks.add(chunk);
      }
      const snapshot = obj.serialize();
      const ref = boardCore.blobStore.put(snapshot);
      boardCore.deleteObjectBlobHash(objectId);
      boardCore.trash.set(objectId, { ref, data: snapshot, chunks: trashChunks });
      // 删除记录携带薄引用与层位边：接收端凭以重建 trash 条目
      deletePayloads.set(objectId, { ref, data: snapshot, chunks: trashChunks });

      boardCore.objectLoaded.delete(objectId);
      this.#pendingObjectCreations.delete(objectId);
      boardCore.unsetObjectCoverChunks(objectId);
      this.#chooseSnapshots.delete(objectId);
    }

    if (activeToDiscard.length > 0) {
      aom.discard(new Set(activeToDiscard));
      this.#emitActivity(
        "unchoose",
        activeToDiscard.map((obj) => obj.id),
      );
    }

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    try {
      for (const objectId of ids) {
        const chunkId = chunkIds.get(objectId);
        const payload = deletePayloads.get(objectId);
        if (chunkId && payload) {
          committer.commitDelete({
            chunkId,
            objectId,
            data: payload.data,
            chunks: payload.chunks,
            supraKey,
          });
        }
      }
    } finally {
      if (internalKey !== null) {
        committer.endSupra(internalKey);
      }
    }

    if (
      affectedChunks.size > 0 &&
      boardCore.aomRenderHooks.requestStaticRender
    ) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
  }

  /**
   * 开启一次原子化橡皮会话（委托 BoardApiEraseService）
   * @param {{ supraKey?: string }} [payload={}] - 会话参数
   * @returns {{ sessionId: string }}
   */
  beginEraseSession(payload = {}) {
    return this.#eraseService.beginEraseSession(payload);
  }

  /**
   * 向活跃橡皮会话追加轨迹并增量更新预览草稿（委托 BoardApiEraseService）
   * @param {Object} [payload={}] - 轨迹载荷
   * @returns {Promise<{ affectedIds: string[], changed: boolean }>}
   */
  appendEraseTrail(payload = {}) {
    return this.#eraseService.appendEraseTrail(payload);
  }

  /**
   * 抬笔一次性提交橡皮会话草稿（委托 BoardApiEraseService）
   * @param {Object} [payload={}] - 提交载荷
   * @returns {Promise<{ deletedIds: string[], modifiedIds: string[], createdIds: string[], records: Object[] }>}
   */
  commitEraseSession(payload = {}) {
    return this.#eraseService.commitEraseSession(payload);
  }

  /**
   * 取消橡皮会话并零残留丢弃草稿（委托 BoardApiEraseService）
   * @param {Object} [payload={}] - 取消载荷
   * @returns {Promise<{ cancelled: boolean }>}
   */
  cancelEraseSession(payload = {}) {
    return this.#eraseService.cancelEraseSession(payload);
  }

  /**
   * 执行单次数据擦除（委托 BoardApiEraseService）
   * @param {Object} payload - 擦除载荷
   * @param {Object} [options={}] - 提交选项
   * @returns {Promise<{ deletedIds: string[], modifiedIds: string[], createdIds: string[], records: Object[] }>}
   */
  eraseData(payload, options = {}) {
    return this.#eraseService.eraseData(payload, options);
  }

  /**
   * 将 AOM 动态图中的对象写回静态图
   * @description commit 边界：首次进入静态图的对象凝聚为增加对象分子，被选择过的静态对象凝聚为
   * 修改对象分子（前快照取自选择时刻）并配对取消选择分子；指定 supraKey 时进入该超分子，否则同一次提交自成一个超分子。
   * @param {string[]} objectIds - 要提交的对象 id 列表
   * @param {Object} [options] - 提交选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {Promise<string[]>} 实际提交的对象 id（缺失的 id 被跳过，供调用方对账）
   */
  async commitObjects(objectIds, options = {}) {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);
    if (objects.length === 0) {
      return [];
    }
    const wasStatic = new Map(
      objects.map((obj) => [obj.id, hasStaticBoardObject(boardCore, obj.id)]),
    );
    const committable = objects.filter((obj) => {
      if (!wasStatic.get(obj.id)) return true;
      // 仅活动对象属于本次提交：pickup 带入的非活动层成员与已回静态层的残留选择
      // 都是幂等空操作，不产生取消选择分子，避免与会话超分子闭合竞态
      if (!boardCore.activeObjectManager.isActive(obj.id)) return false;
      if (this.#chooseSnapshots.has(obj.id)) return true;
      throw new Error(`对象 ${obj.id} 缺选择前快照`);
    });
    if (committable.length === 0) {
      return objects.map((obj) => obj.id);
    }
    // 提交前快照各对象的命名选择（apply 后成员关系即解除，取消选择分子凭以留名）
    const choiceOfObject = new Map(
      committable.map((obj) => [
        obj.id,
        boardCore.activeObjectManager.choiceOf(obj.id),
      ]),
    );
    // 选择前快照在 apply 前取定：apply 等待区块加载期间可能接入远端记录
    // 并清理快照，此时提交语义仍以本端选择时刻的状态为准，避免副作用已发生后再抛错
    const beforeSnapshots = new Map(
      committable
        .filter((obj) => wasStatic.get(obj.id))
        .map((obj) => [obj.id, this.#chooseSnapshots.get(obj.id)]),
    );
    const touchedChunks = new Set();
    for (const obj of committable) this.#effectsService.collectObjectChunks(obj, touchedChunks);
    await boardCore.activeObjectManager.apply(new Set(committable));
    for (const obj of committable) {
      this.#effectsService.collectObjectChunks(obj, touchedChunks);
    }

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    try {
      for (const obj of committable) {
        const chunkId = this.#resolveObjectChunkId(obj.id);
        const after = obj.serialize();
        // apply 已把全部提交对象的层位边写入静态图：逐对象捕获提交后的实际边
        //（同批对象的相互关系已就位），重放/远端凭记录边应用，不经本地重算
        const chunks = this.#captureLayerEdges(obj.id);
        if (wasStatic.get(obj.id)) {
          const before = beforeSnapshots.get(obj.id);
          if (before === undefined) {
            throw new Error(`对象 ${obj.id} 缺选择前快照`);
          }
          const properties = this.#diffProperties(before, after);
          // 无实际差异时不产生修改分子；层位变化由 choose/unchoose 记录的层位边承载
          // 已被 endMol 物化覆盖（已物化水位）的对象不重复产生修改分子，只产取消选择分子
          if (properties.length > 0 && !this.#materializedMarks.has(obj.id)) {
            committer.commitModify({
              chunkId,
              objectId: obj.id,
              properties,
              before,
              after,
              supraKey,
            });
          }
          committer.commitUnchoose({
            chunkId,
            objectId: obj.id,
            supraKey,
            choice: choiceOfObject.get(obj.id),
            chunks,
          });
          this.#chooseSnapshots.delete(obj.id);
          this.#materializedMarks.delete(obj.id);
        } else {
          // 已被 endMol 物化覆盖（已物化水位）的创建不重复产生增加对象分子
          if (this.#materializedMarks.has(obj.id)) continue;
          committer.commitAdd({
            chunkId,
            objectId: obj.id,
            data: after,
            chunks,
            supraKey,
          });
          this.#pendingObjectCreations.delete(obj.id);
        }
      }
    } finally {
      if (internalKey !== null) {
        committer.endSupra(internalKey);
      }
    }
    this.refreshMaterializedProjection({
      objectIds: committable.map((obj) => obj.id),
      chunkIds: [...touchedChunks].map((chunk) => chunk.id),
    });
    this.#emitActivity(
      "commit",
      committable.map((obj) => obj.id),
    );
    return objects.map((obj) => obj.id);
  }

  /**
   * 将对象加入 AOM 动态图
   * @description 静态对象进入 AOM 即选择对象分子操作：捕获选择前快照（修改分子的前快照）并提交记录。
   * 返回的 Promise 在 pickup 完成（对象成为活动对象）后兑现。
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选择选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @param {string} [options.choice] - 命名选择（choice）；缺省落匿名选择
   * @returns {Promise<string[]>} 实际接受的对象 id（缺失对象与远程活动对象被跳过）
   */
  async addActiveObjects(objectIds, options = {}) {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    if (
      options.choice !== undefined &&
      !isValidChoiceName(options.choice)
    ) {
      throw new Error(`非法 choice 名：${options.choice}`);
    }
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean)
      // 远程活动对象被来源锁定，本地不可选择
      .filter((obj) => !boardCore.activeObjectManager.isRemoteActive(obj.id));
    if (objects.length === 0) {
      return [];
    }
    // 已在活动层的对象不再进入 choose：重复 choose 会把同一对象登记进新层，
    // 旧层条目残留，层序与提交边随之失真
    const newlyChosen = objects.filter(
      (obj) => !boardCore.activeObjectManager.isActive(obj.id),
    );
    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    const coveredBeforeChoose = new Map(objects.map((obj) => [
      obj.id,
      new Set((this.#captureLayerEdges(obj.id) ?? []).map((entry) => Number(entry.chunkId))),
    ]));
    try {
      for (const obj of newlyChosen) {
        if (!hasStaticBoardObject(boardCore, obj.id)) continue;
        // 重新选择已退出的对象（如 choose 被撤销后）需重新捕获选择前快照并
        // 产生选择分子，不能以残留快照为由跳过
        this.#chooseSnapshots.set(obj.id, cloneSnapshot(obj.serialize()));
        committer.commitChoose({
          chunkId: this.#resolveObjectChunkId(obj.id),
          objectId: obj.id,
          supraKey,
          choice: options.choice,
          // 提取边：选择不改变静态图，选择时刻的层位边是撤销会话时的恢复依据
          chunks: this.#captureLayerEdges(obj.id),
        });
      }
      if (newlyChosen.length > 0) {
        await boardCore.activeObjectManager.choose(new Set(newlyChosen));
      }
      for (const obj of objects) {
        const covered = coveredBeforeChoose.get(obj.id);
        if (covered?.size > 0) boardCore.setObjectCoverChunks(obj.id, covered);
      }
    } finally {
      if (internalKey !== null) {
        committer.endSupra(internalKey);
      }
    }
    boardCore.activeObjectManager.assignLocalChoice(
      objects.map((obj) => obj.id),
      options.choice ?? ANONYMOUS_CHOICE_NAME,
    );
    // 按当前命名选择分组广播 choose 活动：命名选择各自带名，匿名合并为一条
    const chooseIdsByChoice = new Map();
    for (const obj of objects) {
      const name = boardCore.activeObjectManager.choiceOf(obj.id);
      const key = name ?? "";
      if (!chooseIdsByChoice.has(key)) chooseIdsByChoice.set(key, []);
      chooseIdsByChoice.get(key).push(obj.id);
    }
    for (const [key, ids] of chooseIdsByChoice) {
      this.#emitActivity("choose", ids, key === "" ? undefined : key);
    }
    return objects.map((obj) => obj.id);
  }

  /**
   * 将对象从 AOM 动态图移除
   * @description 静态对象被放弃更改即取消选择分子操作；生于 AOM 的暂存对象不产生记录。
   * 已退出活动层的对象（如 choose 被撤销后的残留选择）丢弃为幂等空操作，不产生记录。
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {void}
   */
  discardActiveObjects(objectIds, options = {}) {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);

    const transientObjectIds = objects.filter(
      (obj) => !hasStaticBoardObject(boardCore, obj.id),
    );

    // 不在 AOM 的对象（choose 被撤销后快照仍在）跳过：不还原快照、不产取消选择分子，
    // 否则残留选择的延迟丢弃会把 unchoose(discard) 泄漏进后续会话的超分子
    const discardable = objects.filter((obj) =>
      boardCore.activeObjectManager.has(obj.id),
    );

    // 放弃前快照各对象的命名选择（discard 后成员关系即解除，取消选择分子凭以留名）
    const choiceOfObject = new Map(
      discardable.map((obj) => [
        obj.id,
        boardCore.activeObjectManager.choiceOf(obj.id),
      ]),
    );
    boardCore.activeObjectManager.discard(new Set(discardable));

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    try {
      for (const obj of discardable) {
        // 放弃更改仅在对象确经选择时产生取消选择分子
        if (this.#chooseSnapshots.has(obj.id)) {
          // 用选择前快照还原实例（choose→modify→discard 链的整体回滚），
          // 否则实例已携带的修改会随失活回到静态层，污染静态图
          const snapshot = this.#chooseSnapshots.get(obj.id);
          this.#applyObjectPatch(obj, {
            position: snapshot.position,
            transform: snapshot.transform,
            property: snapshot.property,
            data: snapshot.data,
          });
          committer.commitUnchoose({
            chunkId: this.#resolveObjectChunkId(obj.id),
            objectId: obj.id,
            supraKey,
            choice: choiceOfObject.get(obj.id),
            // 放弃型闭合标志：对象退出活动层且状态回选择前快照；
            // restore 快照供重放/重做/远端还原（实例的本地还原本路径上方已完成）
            discard: true,
            restore: {
              position: snapshot.position,
              transform: snapshot.transform,
              property: snapshot.property,
              data: snapshot.data,
            },
            // 提交边：discard 写回静态图后的实际层位边（实况如何，记录即如何）
            chunks: this.#captureLayerEdges(obj.id),
          });
          this.#chooseSnapshots.delete(obj.id);
          this.#materializedMarks.delete(obj.id);
        }
      }
    } finally {
      if (internalKey !== null) {
        committer.endSupra(internalKey);
      }
    }

    for (const objectId of transientObjectIds) {
      boardCore.objectLoaded.delete(objectId);
      this.#pendingObjectCreations.delete(objectId);
      boardCore.unsetObjectCoverChunks(objectId);
      boardCore.markObjectRemoved(objectId);
    }
    this.#emitActivity(
      "unchoose",
      objects.map((obj) => obj.id),
    );
  }

  /**
   * 发射本地 AOM 活动事件（ephemeral）
   * @param {"choose"|"unchoose"|"commit"} kind - 事件种类
   * @param {string[]} ids - 对象 id 列表
   * @param {string} [choice] - 命名选择名（choose 事件携带；匿名缺省）
   * @returns {void}
   * @private
   *
   * @description
   * choose/unchoose/commit 记录即时物化入日志（权威路径）；本通道是 ephemeral 的
   * 实时可见与互斥依据，远端凭它即时登记远程活动，日志记录到达后收敛。
   */
  #emitActivity(kind, ids, choice) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    this.#boardCore.activityEventBus.emit("activity", {
      kind,
      ids: [...ids],
      source: this.#boardCore.hitCommitter.source,
      time: Date.now(),
      ...(choice !== undefined ? { choice } : {}),
    });
  }

  /**
   * 应用远程 AOM 活动事件（ephemeral 通道入口）
   * @param {Object|Object[]} events - 远程活动事件（{kind, ids}）
   * @param {string} source - 来源标识
   * @returns {void}
   */
  applyRemoteActivity(events, source) {
    if (typeof source !== "string" || source === "") return;
    const boardCore = this.#boardCore;
    const aom = boardCore.activeObjectManager;
    const list = Array.isArray(events) ? events : [events];
    const changedIds = new Set();
    for (const event of list) {
      const ids = Array.isArray(event?.ids) ? event.ids : [];
      if (ids.length === 0) continue;
      if (event.kind === "choose") {
        aom.applyRemoteChoose(ids, source, event.choice);
      } else if (event.kind === "unchoose" || event.kind === "commit") {
        aom.applyRemoteUnchoose(ids, source);
      }
      for (const id of ids) changedIds.add(id);
    }
    const instances = [...changedIds]
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);
    if (instances.length > 0) {
      aom.requestActiveRender(instances);
    }
    if (changedIds.size > 0) {
      for (const id of changedIds) this.#remoteChoicesDirtyIds.add(id);
      this.#remoteChoicesDirty = true;
      this.#flushRemoteChoicesNotification();
    }
  }

  /**
   * 清理某来源的全部远程活动登记（断线清理入口）
   * @param {string} source - 来源标识
   * @returns {string[]} 被清理的对象 id 列表
   */
  clearRemoteActivity(source) {
    const removed = this.#boardCore.activeObjectManager.clearRemoteActive(source);
    const instances = removed
      .map((id) => this.#boardCore.getObjectById(id))
      .filter(Boolean);
    if (instances.length > 0) {
      this.#boardCore.activeObjectManager.requestActiveRender(instances);
    }
    if (removed.length > 0) {
      for (const id of removed) this.#remoteChoicesDirtyIds.add(id);
      this.#remoteChoicesDirty = true;
      this.#flushRemoteChoicesNotification();
    }
    return removed;
  }

  /**
   * 上报 UI 侧对象 id 池计数
   * @param {string} source - 来源标识
   * @param {number} counter - 已分配的最大计数
   * @returns {boolean} 是否接受（单调取大，回拨不报）
   *
   * @description
   * UI 侧对象 id 池的计数随板元数据持久化，重开板后续种防碰撞。
   */
  reportObjectIdCounter(source, counter) {
    return this.#boardCore.reportObjectIdCounter(source, counter);
  }

  /**
   * 读取 UI 侧对象 id 池计数表
   * @returns {Object<string, number>} 各来源已分配的最大计数
   */
  getObjectIdCounters() {
    return this.#boardCore.getObjectIdCounters();
  }

  /**
   * 创建并提交一个对象（持板侧原子完成 id 分配、创建、提交与计数上报）
   * @param {string} type - 对象类型名
   * @param {Object} [props={}] - 创建属性（position / transform / property / data，不含 id）
   * @returns {Promise<string>} 新对象的 objectId
   * @throws {ObjectValidationError} 创建参数不符合对象契约时抛出
   *
   * @description
   * id 按板身份的对象 id 池续号分配。组合面供非本地前端（CLI / daemon 客户端）使用：
   * 若由客户端先读计数再创建，并发客户端可能取到同一计数而撞 id，故分配必须在持板侧串行完成。
   * 参数校验在分配 id 前完成；commit 失败时回滚半提交的对象注册，避免留下 ghost 对象。
   */
  async addObject(type, props = {}) {
    const validationIssue = validateObjectProps(type, props);
    if (validationIssue !== null) {
      throw new ObjectValidationError(validationIssue);
    }
    const boardCore = this.#boardCore;
    const source = boardCore.hitCommitter.source;
    const counters = boardCore.getObjectIdCounters();
    const pool = new IncrementalIdPool(source, counters[source] ?? 0);
    // 防撞循环：计数可能滞后（远端 ingest 未推进/重开后盘上计数表滞后），
    // 分配后检查对象是否已存在，撞号则续到下一个空位
    let id = pool.allocate();
    while (boardCore.getObjectById(id)) {
      id = pool.allocate();
    }
    this.createObject(type, { ...props, id });
    try {
      // 计数在 commit 的异步让出前上报：并发调用分配时读到已上报的最新计数，避免撞号
      this.reportObjectIdCounter(source, pool.counter);
      await this.commitObjects([id]);
    } catch (error) {
      this.#effectsService.removeObjectEffect(id, new Set());
      throw error;
    }
    return id;
  }

  /**
   * 查询板基本信息与当前游标状态（委托 BoardApiQueryService）
   * @returns {Object}
   */
  queryBoardInfo() {
    return this.#queryService.queryBoardInfo();
  }

  /**
   * 查询所有已知对象摘要列表（委托 BoardApiQueryService）
   * @returns {Object[]}
   */
  queryObjectList() {
    return this.#queryService.queryObjectList();
  }

  /**
   * 查询单个对象完整序列化数据（委托 BoardApiQueryService）
   * @param {string} objectId - 对象 id
   * @returns {Object | null}
   */
  queryObject(objectId) {
    return this.#queryService.queryObject(objectId);
  }

  /**
   * 查询操作日志记录列表（委托 BoardApiQueryService）
   * @param {Object} [options] - 查询选项
   * @returns {Object[]}
   */
  queryOperations(options = {}) {
    return this.#queryService.queryOperations(options);
  }

  /**
   * 预览指定历史版本（委托 BoardApiHistoryService）
   * @param {string} versionId - 版本 id
   * @returns {Promise<Object>}
   */
  async previewVersion(versionId) {
    return this.#historyService.previewVersion(versionId);
  }

  /**
   * 从指定历史版本创建分支组（委托 BoardApiHistoryService）
   * @param {string} versionId - 基准版本 id
   * @param {Object} [options] - 选项
   * @returns {Promise<Object>}
   */
  async branchFromVersion(versionId, options = {}) {
    return this.#historyService.branchFromVersion(versionId, options);
  }

  /**
   * 从指定版本创建独立组（委托 BoardApiHistoryService）
   * @param {string} [versionId] - 基准版本 id
   * @returns {Promise<Object>}
   */
  async createGroup(versionId) {
    return this.#historyService.createGroup(versionId);
  }

  /**
   * 显式合并多个版本（委托 BoardApiHistoryService）
   * @param {string[]} versionIds - 待合并版本 id 列表
   * @returns {Promise<Object>}
   */
  async mergeVersions(versionIds) {
    return this.#historyService.mergeVersions(versionIds);
  }

  /**
   * 切换并跟随指定协作组（委托 BoardApiHistoryService）
   * @param {string} groupId - 协作组 id
   * @returns {Promise<Object>}
   */
  async followGroup(groupId) {
    return this.#historyService.followGroup(groupId);
  }

  /**
   * 重新跟随指定协作组（委托 BoardApiHistoryService）
   * @param {string} groupId - 协作组 id
   * @returns {Promise<Object>}
   */
  async refollowGroup(groupId) {
    return this.#historyService.refollowGroup(groupId);
  }

  /**
   * 恢复到指定历史版本（委托 BoardApiHistoryService）
   * @param {string} versionId - 目标版本 id
   * @returns {Promise<Object>}
   */
  async restoreVersion(versionId) {
    return this.#historyService.restoreVersion(versionId);
  }

  /**
   * 退出历史预览回到当前实时视图（委托 BoardApiHistoryService）
   * @returns {Promise<Object>}
   */
  async returnToCurrent() {
    return this.#historyService.returnToCurrent();
  }

  /**
   * 查询历史 DAG 与游标视图（委托 BoardApiHistoryService）
   * @returns {Object}
   */
  queryHistory() {
    return this.#historyService.queryHistory();
  }

  /**
   * 查询所有协作组摘要（委托 BoardApiHistoryService）
   * @returns {Object[]}
   */
  queryGroups() {
    return this.#historyService.queryGroups();
  }

  /**
   * 查询指定版本下的板面对象摘要（委托 BoardApiHistoryService）
   * @param {string} versionId - 版本 id
   * @returns {Promise<Object[]>}
   */
  async queryVersionObjects(versionId) {
    return this.#historyService.queryVersionObjects(versionId);
  }

  /**
   * 按本端日志重建历史游标并刷新派生投影（委托 BoardApiHistoryService）
   * @returns {{ groupId: string, viewOperationSetRoot: string }}
   */
  rebuildHistoryCursorFromLog() {
    return this.#historyService.rebuildHistoryCursorFromLog();
  }

  /**
   * 查询同步与预览使用的当前视图摘要（委托 BoardApiHistoryService）
   * @returns {{ groupId: string, viewOperationSetRoot: string }}
   */
  queryViewDigest() {
    return this.#historyService.queryViewDigest();
  }

  /**
   * 查询操作是否存在于当前展示视图（委托 BoardApiHistoryService）
   * @param {string} operationId - 操作 id
   * @returns {boolean}
   */
  hasOperationInView(operationId) {
    return this.#historyService.hasOperationInView(operationId);
  }

  /**
   * 批量查询对象摘要（委托 BoardApiQueryService）
   * @param {string[]} ids - 对象 id 列表
   * @returns {Object[]}
   */
  queryObjects(ids) {
    return this.#queryService.queryObjects(ids);
  }

  /**
   * 批量查询对象详情（委托 BoardApiQueryService）
   * @param {string[]} ids - 对象 id 列表
   * @returns {Object[]}
   */
  queryObjectDetails(ids) {
    return this.#queryService.queryObjectDetails(ids);
  }

  /**
   * 查询本地命名选择（委托 BoardApiQueryService）
   * @returns {Object[]}
   */
  queryChoices() {
    return this.#queryService.queryChoices();
  }

  /**
   * 查询远端命名选择（委托 BoardApiQueryService）
   * @returns {Object[]}
   */
  queryRemoteChoices() {
    return this.#queryService.queryRemoteChoices();
  }

  /**
   * 查询规范化操作日志的增量根哈希
   * @returns {string} 日志校验和
   */
  queryLogHash() {
    return this.#boardCore.operationLog.rootHash;
  }

  /**
   * 查询操作集派生的应然层序根哈希
   * @returns {string} 应然层序校验和
   */
  queryDerivedLayerHash() {
    return this.#projection.derivedLayerHash;
  }

  /**
   * 查询实际物化静态图的层序根哈希
   * @returns {string} 物化层序校验和
   */
  queryLayerHash() {
    return this.#projection.layerHash;
  }

  /**
   * 查询操作集派生的应然对象状态根哈希
   * @returns {string} 应然状态校验和
   */
  queryDerivedStateHash() {
    return this.#projection.derivedStateHash;
  }

  /**
   * 重捕实际物化状态
   * @param {{objectIds?: Iterable<string>, chunkIds?: Iterable<number>}} [options] - 定点重捕选项
   * @returns {void}
   */
  refreshMaterializedProjection(options = {}) {
    this.#projection.refreshMaterialized(options);
  }

  /**
   * 等待已排定的物化重捕完成
   * @returns {Promise<void>}
   */
  async flushProjection() {
    await this.#projection.flush();
  }

  /**
   * 从当前操作集重建应然投影（索引失效兜底）
   * @returns {void}
   */
  rebuildDerivedProjection() {
    this.#projection.rebuildDerived();
  }

  /**
   * 查询实际物化对象状态的增量校验和
   * @description 覆盖对象与 trash 的逻辑状态，合法驱逐不删除叶子，因此不依赖全量驻留。
   * @returns {string} 状态校验和
   */
  queryStateHash() {
    return this.#projection.stateHash;
  }

  /**
   * 查询共享历史 DAG 的元数据校验和
   * @returns {string} 历史校验和
   */
  queryHistoryHash() {
    return this.#boardCore.historyGraph.historyHash;
  }

  /**
   * 从内容寻址快照仓按引用解析完整对象快照
   * @param {import("../hit/blob-store.js").ObjectBlobRef|null|undefined} ref - 快照引用
   * @returns {Object|undefined} 完整快照；缺失返回 undefined
   * @private
   */
  #resolveBlob(ref) {
    if (!ref || typeof ref.hash !== "string") return undefined;
    return this.#boardCore.blobStore.get(ref.hash);
  }

  /**
   * 从 OperationLog 全量重建历史图并刷新投影（委托 BoardApiRepairService）
   * @returns {{ repaired: boolean }}
   */
  repairHistoryFromLog() {
    return this.#repairService.repairHistoryFromLog();
  }

  /**
   * 按日志派生投影对账并修补当前板面对象与层级（委托 BoardApiRepairService）
   * @returns {Promise<{ repaired: boolean, repairedObjectIds: string[], repairedLayerChunkIds: number[] }>}
   */
  repairStateFromLog() {
    return this.#repairService.repairStateFromLog();
  }

  /**
   * 远程活动对象几何变化时标记选择装饰待刷新
   * @description 远程 choose/unchoose 之外的变更缝：远程活动对象的修改效果（应用或逆放）
   * 改变对象几何，装饰层须凭 remote-activity 通知重拉对象摘要，对端选中框随记录归位；
   * 非远程活动对象不标记（空操作）。
   * @param {string} objectId - 对象 id
   * @returns {void}
   * @private
   */
  #markRemoteChoicesDirtyIfRemoteActive(objectId) {
    if (!this.#boardCore.activeObjectManager.isRemoteActive(objectId)) return;
    this.#remoteChoicesDirty = true;
    this.#remoteChoicesDirtyIds.add(objectId);
  }

  /**
   * 冲刷远程选择变更通知（awareness 缝）
   * @returns {void}
   * @private
   *
   * @description
   * 远程注册表的全部变更路径（ephemeral 活动、日志回放、断线清理）合批为一次 remote-activity
   * 事件；UI 经 host 桥接收后重新拉取 queryRemoteChoices 刷新选中装饰。
   */
  #flushRemoteChoicesNotification() {
    if (!this.#remoteChoicesDirty) return;
    this.#remoteChoicesDirty = false;
    const ids = [...this.#remoteChoicesDirtyIds];
    this.#remoteChoicesDirtyIds.clear();
    this.#boardCore.activityEventBus.emit("remote-activity", {
      time: Date.now(),
      ids,
    });
  }

  /**
   * 按区块 id 查询对象 id 列表（委托 BoardApiQueryService）
   * @param {number[]} chunkIds - 区块 id 列表
   * @returns {string[]}
   */
  queryChunkObjects(chunkIds) {
    return this.#queryService.queryChunkObjects(chunkIds);
  }

  /**
   * 按世界范围执行命中检测（委托 BoardApiQueryService）
   * @param {Object} rangeLike - 世界范围
   * @param {Object} [options] - 命中选项
   * @returns {Promise<string[]>}
   */
  async hitTest(rangeLike, options = {}) {
    return this.#queryService.hitTest(rangeLike, options);
  }

  /**
   * 开启超分子会话（委托 BoardApiMoleculeService）
   * @param {string} key - 超分子 key
   * @returns {string} 超分子 id
   */
  beginSupra(key) {
    return this.#moleculeService.beginSupra(key);
  }

  /**
   * 闭合超分子会话（委托 BoardApiMoleculeService）
   * @param {string} key - 超分子 key
   * @returns {boolean}
   */
  endSupra(key) {
    return this.#moleculeService.endSupra(key);
  }

  /**
   * 中止超分子会话并撤销已入链成员（委托 BoardApiMoleculeService）
   * @param {string} key - 超分子 key
   * @returns {boolean}
   */
  abortSupra(key) {
    return this.#moleculeService.abortSupra(key);
  }

  /**
   * 撤销最近一次或指定目标操作（委托 BoardApiHistoryService）
   * @param {string} [targetNodeId] - 显式撤销目标操作 id
   * @returns {{ undone: boolean, targetNodeId: ?string, forcedEndMolIds: string[] }}
   */
  undo(targetNodeId) {
    return this.#historyService.undo(targetNodeId);
  }

  /**
   * 重做最近一次已撤销操作（委托 BoardApiHistoryService）
   * @returns {{ redone: boolean, targetNodeId: ?string }}
   */
  redo() {
    return this.#historyService.redo();
  }

  /**
   * 应用远端到达的分子操作记录（委托 BoardApiRemoteService）
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Object} [options] - 可选参数
   * @returns {Promise<{ applied: number, skipped: number, appliedRecords: Object[], viewChanged: boolean }>}
   */
  async applyRemoteOperations(records, options = {}) {
    return this.#remoteService.applyRemoteOperations(records, options);
  }

}

export { BoardApi };
