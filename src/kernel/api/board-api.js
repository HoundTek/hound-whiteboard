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

/**
 * 数据擦除粗筛的范围余量（世界单位）
 * @description 覆盖笔画宽度等对象自身渲染留白；宽度超过该余量的对象可能在粗筛阶段被遗漏。
 * @type {number}
 */
const ERASE_COARSE_MARGIN = 64;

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
   * 等待相关区块 FULL 加载后修复的对象投影
   * @type {Map<string, Object>}
   * @private
   */
  #pendingObjectRepairs = new Map();

  /**
   * 已创建但尚未写入操作日志的本地对象
   * @type {Set<string>}
   * @private
   */
  #pendingObjectCreations = new Set();

  /**
   * 等待区块元数据加载后修复的层序投影
   * @type {Map<number, DirectedGraph|undefined>}
   * @private
   */
  #pendingLayerRepairs = new Map();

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
   * 最近一次已通知或普通推进的历史视图签名
   * @type {string|undefined}
   * @private
   */
  #lastHistoryViewSignature;

  /**
   * 独立只读预览 BoardCore
   * @type {BoardCore|null}
   * @private
   */
  #previewBoardCore = null;

  /**
   * 历史版本检查点
   * @type {VersionCheckpointStore}
   * @private
   */
  #historyCheckpoints = new VersionCheckpointStore();

  /**
   * 数据擦除的串行队列
   * @description
   * eraseData 是异步读写：粗筛候选可能挂起等待区块加载，之后才切割与提交。
   * 工具侧按轨迹段 fire-and-forget，若并发执行，后到的调用持有的候选快照
   * 早于前序调用提交的分裂对象，会对新对象漏擦。串行队列保证每条调用的
   * 快照、切割与提交都发生在前一条完成之后。
   * @type {Promise<void>}
   * @private
   */
  #eraseDataQueue = Promise.resolve();

  /**
   * 进行中的原子橡皮会话表
   * @description
   * sessionId -> 草稿态会话；手势期间只更新内存草稿与预览，不改静态图也不写 OperationLog，
   * 抬笔 commitEraseSession 时对每个受影响对象一次性落最终记录，cancelEraseSession 零残留回滚。
   * @type {Map<string, { sessionId: string, source: string, radius: number, drafts: Map<string, { surviving: import("../objects/basic-obj.js").BasicObject[] }>, affectedIds: Set<string> }>}
   * @private
   */
  #eraseSessions = new Map();

  /**
   * 橡皮会话单调序号
   * @type {number}
   * @private
   */
  #eraseSessionSeq = 0;

  /**
   * 橡皮预览变更监听器（由宿主挂载，用于驱动本机区段级条纹渲染与远端对象级 awareness 广播）
   * @type {?((state: { affectedIds: string[], previews: Map<string, { surviving: import("../objects/basic-obj.js").BasicObject[] }> }) => void)}
   * @private
   */
  #onErasePreviewChange = null;

  /**
   * 选择前快照表
   * @description 对象 id -> 选择时刻的 serialize() 快照，作修改对象分子的前快照；对象提交或放弃时移除。
   * @type {Map<string, Object>}
   * @private
   */
  #chooseSnapshots = new Map();

  /**
   * 进行中的增量式分子表
   * @description molId -> 分子状态（supraKey 归属、逐对象 before 快照与序列水位）；
   * amend 流的唯一载体，endMol 物化或 abortMol 丢弃后移除。原子（帧增量）永不落盘。
   * @type {Map<string, { supraKey: ?string, create: boolean, objects: Map<string, { before: ?Object, create: ?Object }>, seq: number, history: Array<{seq: number, entries: Object[]}>, groupId: string, baseParentIds: string[] }>}
   * @private
   */
  #mols = new Map();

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
    this.#boardCore = boardCore;
    this.#onErasePreviewChange =
      typeof options?.onErasePreviewChange === "function"
        ? options.onErasePreviewChange
        : null;
    this.#historyGraph = boardCore.historyGraph;
    this.#followGroupRegistry = new FollowGroupRegistry({
      log: boardCore.operationLog,
      historyGraph: this.#historyGraph,
    });
    this.#historyCursor = new HistoryCursor({
      historyGraph: this.#historyGraph,
      registry: this.#followGroupRegistry,
    });
    this.#lastHistoryViewSignature = this.#currentHistoryViewSignature();
    this.#historyProjection = new HistoryProjection({
      log: boardCore.operationLog,
      width: boardCore.width,
      height: boardCore.height,
    });
    this.#projection = new BoardProjection(boardCore, {
      operationSet: this.#historyCursor.getOperationSet(),
      historyProjection: this.#historyProjection,
      onChunkLoad: (chunkId) => {
        this.#repairPendingObjectsForChunk(chunkId);
        this.#repairPendingLayerForChunk(chunkId);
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
        this.#abortOpenMols();
        const snapshot = this.#historyProjection.project(operationSet).snapshot();
        this.#materializeSnapshot(snapshot, operationSet);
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
      this.#reconcileStateFromProjection({ allowOpenMols: true });
      if (
        groupChanged ||
        record.type === OPERATION_TYPES.MERGE_VERSION ||
        record.type === OPERATION_TYPES.RESTORE_VERSION
      ) {
        this.#emitHistoryViewChanged();
      } else {
        this.#lastHistoryViewSignature = this.#currentHistoryViewSignature();
      }
    });
    if (
      boardCore.chunkLoaded.size > 0 ||
      boardCore.objectLoaded.size > 0 ||
      boardCore.trash.size > 0
    ) {
      this.#reconcileStateFromProjection({ startup: true });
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
      const parent = this.#requireHistoryVersion(parentId);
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
   * 读取并校验历史版本
   * @param {string} versionId - 版本 id
   * @returns {Object} 版本节点
   * @private
   */
  #requireHistoryVersion(versionId) {
    const version = this.#historyGraph.getVersion(versionId);
    if (version === undefined) throw new Error(`历史版本不存在：${versionId}`);
    return version;
  }

  /**
   * 获取历史版本纯数据快照
   * @param {string} versionId - 版本 id
   * @returns {Object} 完整快照
   * @private
   */
  #snapshotOf(versionId) {
    const version = this.#requireHistoryVersion(versionId);
    return this.#historyProjection.project(version.operationSet).snapshot();
  }

  /**
   * 将纯数据快照物化到权威 BoardCore
   * @param {Object} snapshot - 完整快照
   * @param {PersistentOperationSet} [operationSet] - 快照对应的操作集
   * @returns {void}
   * @private
   */
  #materializeSnapshot(snapshot, operationSet) {
    const boardCore = this.#boardCore;
    const affectedChunks = new Set();
    // 部分驻留下对象可能未加载，但覆盖索引仍是「已知对象」来源；按已知集合清理才能换到别的历史快照
    for (const objectId of boardCore.getKnownObjectIds()) {
      this.#removeObjectEffect(objectId, affectedChunks);
    }
    boardCore.trash.clear();
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (!chunk?.objectManager) continue;
      chunk.objectManager.staticGraph = new DirectedGraph();
      chunk.objectManager.syncCoverIndexFromGraph();
      affectedChunks.add(chunk);
    }
    boardCore.restoreSession(snapshot);
    this.#projection.restoreDerived(snapshot, operationSet);
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
    boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
  }

  /**
   * 闭合本端全部在途增量式分子
   * @returns {void}
   * @private
   */
  #closeOpenMols() {
    for (const molId of [...this.#mols.keys()]) this.endMol(molId);
  }

  /**
   * 中止本端全部在途增量式分子
   * @description 用于远端记录触发的历史群组迁移，丢弃无法跨群组延续的未提交手势。
   * @returns {void}
   * @private
   */
  #abortOpenMols() {
    for (const molId of [...this.#mols.keys()]) this.#abortMolInternal(molId);
  }

  /**
   * 物化当前历史游标对应的完整操作集
   * @returns {void}
   * @private
   */
  #materializeCurrentHistory() {
    const operationSet = this.#historyCursor.getOperationSet();
    const snapshot = this.#historyProjection.project(operationSet).snapshot();
    this.#materializeSnapshot(snapshot, operationSet);
  }

  /**
   * 断言当前允许写入
   * @returns {void}
   * @private
   */
  #assertWriteAllowed() {
    if (this.#previewBoardCore !== null) {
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
        this.#enterAomEffect(objectId, affectedChunks, source, choice);
      } else {
        this.#leaveAomEffect(objectId, affectedChunks, source);
      }
    };
    if (
      (record.type === OPERATION_TYPES.CHOOSE_OBJECT || record.type === OPERATION_TYPES.UNCHOOSE_OBJECT) &&
      record.source !== this.#boardCore.hitCommitter.source
    ) {
      apply(record.type, record.payload.objectId, record.source, record.payload.choice);
    } else if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
      const operationSet = this.#currentHistoryOperationSet();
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
    return this.#previewBoardCore ?? this.#boardCore;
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

    this.#syncObjectCoverChunks(obj);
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
    this.#syncObjectCoverChunks(obj);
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
   * 开启一个增量式分子（手势 begin）
   * @description 逐对象捕获 before 快照并分配 molId；分子进行中只产生 amend 流（原子，永不落盘），
   * endMol 时折叠物化为分子记录。对象须在活动层（准入不变式）。
   * @param {string[]} objectIds - 分子覆盖的对象 id 列表
   * @param {Object} [options] - 选项
   * @param {string} [options.supraKey] - 归属的超分子 key（须已开启）
   * @param {boolean} [options.create] - 创建型分子（before 为 null，endMol 物化为 add-object 记录）
   * @returns {string} 分子 id
   * @throws {Error} 对象不是活动对象、对象列表为空或指定的超分子未开启时抛出
   */
  beginMol(objectIds, options = {}) {
    const ids = Array.isArray(objectIds) ? objectIds : [];
    if (ids.length === 0) {
      throw new Error("beginMol 需要至少一个对象");
    }
    const boardCore = this.#boardCore;
    if (
      options.supraKey !== undefined &&
      !boardCore.hitCommitter.hasSupra(options.supraKey)
    ) {
      throw new Error(`超分子 ${options.supraKey} 未开启（分子无法指定进入）`);
    }
    const objects = new Map();
    for (const objectId of ids) {
      const obj = this.#requireActiveObject(objectId);
      objects.set(objectId, {
        before: options.create === true ? null : cloneSnapshot(obj.serialize()),
        create: options.create === true ? cloneSnapshot(obj.serialize()) : null,
      });
    }
    const molId = boardCore.hitCommitter.allocateMolId();
    const baseParentIds = this.#historyCursor.getWriteParentIds();
    this.#mols.set(molId, {
      supraKey: options.supraKey ?? null,
      create: options.create === true,
      objects,
      seq: 0,
      history: [],
      groupId: this.#historyCursor.groupId,
      baseParentIds,
    });
    this.#emitAmend({
      kind: "begin-mol",
      molId,
      entries: [...objects].map(([objectId, state]) => {
        const entry = { objectId, before: state.before };
        if (state.create !== null) {
          entry.create = state.create;
        }
        return entry;
      }),
    });
    return molId;
  }

  /**
   * 对进行中的分子施加增量修正（原子载体；手势的每帧）
   * @description 补丁即时应用到活动层实例（本地渲染与 amend 流的数据源），不产生记录；
   * 对已关闭的分子幂等空操作（RPC 竞态防护）。
   * @param {string} molId - 分子 id
   * @param {Object<string, import("../types/board-api-types.js").ObjectPatch>} patchesByObject - 对象 id -> 修改 patch
   * @returns {boolean} 分子是否仍在进行中
   */
  amendMol(molId, patchesByObject) {
    this.#assertWriteAllowed();
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    const entries = [];
    for (const [objectId, patch] of Object.entries(patchesByObject ?? {})) {
      if (!mol.objects.has(objectId) || !patch) continue;
      this.#applyObjectPatch(this.#requireActiveObject(objectId), patch);
      this.#materializedMarks.delete(objectId);
      entries.push({ objectId, patch });
    }
    if (entries.length > 0) {
      mol.seq += 1;
      // 保留全量 amend 历史（断线重连对账重放用），endMol/abortMol 时随分子清理
      mol.history.push({ seq: mol.seq, entries });
      this.#emitAmend({ kind: "amend", molId, seq: mol.seq, entries });
    }
    return true;
  }

  /**
   * 定稿一个增量式分子（end-amend）：折叠为分子记录，即时物化上链
   * @description 逐对象取当前实例快照为 after，生成 modify-object（创建型为 add-object）记录：
   * 每对象一条、同 molId、带 supraId；多对象手势在树上归并为一个分子节点。
   * 无实际差异的对象不产生记录。对已关闭的分子幂等空操作。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否仍在进行中（false 表示本就未开启或已关闭）
   */
  endMol(molId) {
    this.#assertWriteAllowed();
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    this.#mols.delete(molId);
    const boardCore = this.#boardCore;
    const committer = boardCore.hitCommitter;
    for (const [objectId, state] of mol.objects) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      const chunkId = this.#resolveObjectChunkId(objectId);
      const after = obj.serialize();
      if (state.before === null) {
        // 创建型物化：主体仍在 AOM 未入静态图，无权威层位边可采（省略 chunks，重放按后到者居上）
        committer.commitAdd({
          chunkId,
          objectId,
          data: after,
          supraKey: mol.supraKey ?? undefined,
          molId,
        });
        this.#pendingObjectCreations.delete(objectId);
        // 创建型物化水位：后续 commitObjects 凭此跳过重复的增加对象分子
        this.#materializedMarks.add(objectId);
        continue;
      }
      const properties = this.#diffProperties(state.before, after);
      if (properties.length === 0) continue;
      // 手势修改的层位变化由配对的 choose/unchoose 记录承载，分子记录不携带层位边
      committer.commitModify({
        chunkId,
        objectId,
        properties,
        before: state.before,
        after,
        supraKey: mol.supraKey ?? undefined,
        molId,
      });
      this.#materializedMarks.add(objectId);
    }
    this.#emitAmend({
      kind: "end-mol",
      molId,
      groupId: mol.groupId,
      baseParentIds: mol.baseParentIds,
    });
    return true;
  }

  /**
   * 中止一个增量式分子：丢弃 amend 流，实例还原到手势起点，不产生记录
   * @description 创建型分子的中止移除暂存对象。对已关闭的分子幂等空操作。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否曾在进行中
   */
  abortMol(molId) {
    this.#assertWriteAllowed();
    return this.#abortMolInternal(molId);
  }

  /**
   * 中止增量式分子的内部实现
   * @description 不做写权限守卫，供公开 abortMol 与远端群组迁移清理共用。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否曾在进行中
   * @private
   */
  #abortMolInternal(molId) {
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    this.#mols.delete(molId);
    const boardCore = this.#boardCore;
    for (const [objectId, state] of mol.objects) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      if (state.before === null) {
        // 创建型中止：暂存对象随分子一并移除（尚未物化，无需记录）
        boardCore.activeObjectManager.discard(new Set([obj]));
        boardCore.objectLoaded.delete(objectId);
        this.#pendingObjectCreations.delete(objectId);
        boardCore.unsetObjectCoverChunks(objectId);
        boardCore.markObjectRemoved(objectId);
        continue;
      }
      this.#applyObjectPatch(obj, {
        position: state.before.position,
        transform: state.before.transform,
        property: state.before.property,
        data: state.before.data,
      });
    }
    this.#emitAmend({
      kind: "abort-mol",
      molId,
      groupId: mol.groupId,
      baseParentIds: mol.baseParentIds,
    });
    return true;
  }

  /**
   * 查询本端未闭合的增量式分子清单（断线重连对账用）
   * @returns {Array<{ molId: string, source: string, groupId: string, baseParentIds: string[], supraKey: ?string, create: boolean, seq: number, entries: Array<{ objectId: string, before: ?Object }> }>} 未闭合分子清单
   */
  queryOpenMols() {
    const list = [];
    for (const [molId, mol] of this.#mols) {
      list.push({
        molId,
        supraKey: mol.supraKey,
        create: mol.create,
        seq: mol.seq,
        source: this.#boardCore.hitCommitter.source,
        groupId: mol.groupId,
        baseParentIds: [...mol.baseParentIds],
        entries: [...mol.objects].map(([objectId, state]) => ({
          objectId,
          before: state.before,
        })),
      });
    }
    return list;
  }

  /**
   * 取指定分子在给定 seq 水位之后的 amend 段（断线重连对账重发用）
   * @param {string} molId - 分子 id
   * @param {number} [sinceSeq=0] - 对端已持有的 seq 水位
   * @returns {?{ molId: string, source: string, groupId: string, baseParentIds: string[], supraKey: ?string, create: boolean, seq: number, entries: Array<{ objectId: string, before: ?Object }>, amends: Array<{ seq: number, entries: Array<{ objectId: string, patch: Object }> }> }} 重发载荷；分子不存在时为 null
   */
  queryMolAmendSince(molId, sinceSeq = 0) {
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return null;
    }
    return {
      molId,
      supraKey: mol.supraKey,
      create: mol.create,
      seq: mol.seq,
      source: this.#boardCore.hitCommitter.source,
      groupId: mol.groupId,
      baseParentIds: [...mol.baseParentIds],
      entries: [...mol.objects].map(([objectId, state]) => {
        const entry = { objectId, before: state.before };
        if (state.create !== null) {
          entry.create = state.create;
        }
        return entry;
      }),
      amends: mol.history.filter((frame) => frame.seq > sinceSeq),
    };
  }

  /**
   * 发射 amend 事件（分子生命周期：begin-mol / amend / end-mol / abort-mol）
   * @param {Object} message - amend 消息
   * @returns {void}
   * @private
   */
  #emitAmend(message) {
    const mol = this.#mols.get(message.molId);
    const groupId = mol === undefined ? message.groupId : mol.groupId;
    const baseParentIds = mol === undefined ? message.baseParentIds : mol.baseParentIds;
    this.#boardCore.activityEventBus.emit("amend", {
      ...message,
      source: this.#boardCore.hitCommitter.source,
      groupId,
      baseParentIds: Array.isArray(baseParentIds) ? [...baseParentIds] : [],
    });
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
      options.supraKey === undefined ? this.#beginInternalSupra() : null;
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
   * 捕获对象的层级关系快照
   * @description 覆盖各区块静态状态图的出边集与入边集，以及 AOM 层归属（层静态图或层动态集合）。
   * @param {string} objectId - 对象 id
   * @returns {Object} 层级关系快照
   * @private
   */
  #captureZRelations(objectId) {
    const boardCore = this.#boardCore;
    const chunks = [];
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph?.hasNode(objectId)) continue;
      chunks.push({
        chunk,
        graph,
        out: new Set(graph.neighbors(objectId)),
        in: new Set(graph.predecessors(objectId)),
      });
    }
    let layerMembership = null;
    const layer = boardCore.activeObjectManager.onLayer.get(objectId);
    if (layer?.activeObjects.has(objectId)) {
      layerMembership = { layer, kind: "active" };
    } else if (layer?.inactiveGraph.hasNode(objectId)) {
      layerMembership = {
        layer,
        kind: "inactive",
        out: new Set(layer.inactiveGraph.neighbors(objectId)),
        in: new Set(layer.inactiveGraph.predecessors(objectId)),
      };
    }
    return { chunks, layerMembership };
  }

  /**
   * 擦除分裂后重建层级关系
   * @description 按橡皮文档「分裂段的层级关系重建」执行：静态状态图对快照邻居集增量 re-hit-test
   * （分裂段继承有效边、原对象删失交边），层归属由 #inheritLayerMembership 继承。
   * @param {string} originId - 被擦除对象 id（首段回写后与原对象同一 id）
   * @param {string[]} splitIds - 分裂段 id 列表
   * @param {Object} zSnapshot - #captureZRelations 的层级关系快照
   * @returns {Set<Object>} 发生边变更的区块集合
   * @private
   */
  #rebuildZRelationsAfterSplit(originId, splitIds, zSnapshot) {
    const boardCore = this.#boardCore;
    const correctedChunks = new Set();
    // 世界包围矩形
    const rectOf = (id) => getObjectWorldRect(boardCore.getObjectById(id));
    const originCoveredChunks = boardCore.getObjectCoverChunks(originId) ?? new Set();
    for (const { chunk, graph, out, in: incoming } of zSnapshot.chunks) {
      let dirty = false;
      // 回缩后不再覆盖该区块的原对象退出静态图，避免残留幽灵节点被写入层位边记录
      if (!originCoveredChunks.has(chunk.id) && graph.hasNode(originId)) {
        graph.deleteNode(originId);
        dirty = true;
      }
      // 分裂段直接经 chunk.addObject 原地入图（不经 AOM apply 置顶），此处直接按相交继承原边方向
      for (const splitId of splitIds) {
        const splitCovered = boardCore.getObjectCoverChunks(splitId);
        if (splitCovered?.has(chunk.id) && !graph.hasNode(splitId)) {
          const splitObj = boardCore.getObjectById(splitId);
          if (splitObj) {
            chunk.addObject(splitObj);
            dirty = true;
          }
        }
      }
      for (const neighborId of new Set([...out, ...incoming])) {
        if (!graph.hasNode(neighborId)) continue;
        const neighborRect = rectOf(neighborId);
        if (!neighborRect) continue;
        // 原对象（首段回写）失交删边
        if (graph.hasNode(originId)) {
          const originRect = rectOf(originId);
          if (originRect && !intersectsRanges(originRect, neighborRect)) {
            if (graph.hasEdge(originId, neighborId)) {
              graph.deleteEdge(originId, neighborId);
              dirty = true;
            }
            if (graph.hasEdge(neighborId, originId)) {
              graph.deleteEdge(neighborId, originId);
              dirty = true;
            }
          }
        }
        // 分裂段按相交继承原边方向
        for (const splitId of splitIds) {
          if (!graph.hasNode(splitId)) continue;
          const splitRect = rectOf(splitId);
          if (!splitRect || !intersectsRanges(splitRect, neighborRect)) continue;
          if (out.has(neighborId) && !graph.hasEdge(splitId, neighborId)) {
            graph.addEdge(splitId, neighborId);
            dirty = true;
          }
          if (incoming.has(neighborId) && !graph.hasEdge(neighborId, splitId)) {
            graph.addEdge(neighborId, splitId);
            dirty = true;
          }
        }
      }
      if (dirty) {
        correctedChunks.add(chunk);
      }
    }
    this.#inheritLayerMembership(splitIds, zSnapshot.layerMembership);
    return correctedChunks;
  }

  /**
   * 分裂段继承原对象的层归属
   * @description 层静态图整体复制出边与入边（层位继承），层动态集合直接加入；
   * 分裂段先离开出生时注册的顶层。
   * @param {string[]} splitIds - 分裂段 id 列表
   * @param {?Object} layerMembership - #captureZRelations 捕获的层归属
   * @returns {void}
   * @private
   */
  #inheritLayerMembership(splitIds, layerMembership) {
    if (!layerMembership || splitIds.length === 0) return;
    const aom = this.#boardCore.activeObjectManager;
    const { layer, kind } = layerMembership;
    for (const splitId of splitIds) {
      aom.removeObjectFromLayer(splitId);
      if (kind === "inactive") {
        aom.unregisterTrackedActiveObject(splitId);
        const graph = layer.inactiveGraph;
        if (!graph.hasNode(splitId)) {
          graph.addNode(splitId);
        }
        for (const neighborId of layerMembership.out) {
          if (graph.hasNode(neighborId) && !graph.hasEdge(splitId, neighborId)) {
            graph.addEdge(splitId, neighborId);
          }
        }
        for (const neighborId of layerMembership.in) {
          if (graph.hasNode(neighborId) && !graph.hasEdge(neighborId, splitId)) {
            graph.addEdge(neighborId, splitId);
          }
        }
      } else {
        layer.activeObjects.add(splitId);
      }
      aom.onLayer.set(splitId, layer);
    }
    aom.requestActiveRender(
      splitIds.map((id) => this.#boardCore.getObjectById(id)).filter(Boolean),
    );
  }

  /**
   * 通知宿主与渲染层橡皮预览态已变化
   * @returns {void}
   * @private
   */
  #notifyErasePreviewChanged() {
    if (!this.#onErasePreviewChange) return;
    const previews = new Map();
    for (const session of this.#eraseSessions.values()) {
      for (const [objectId, draft] of session.drafts.entries()) {
        previews.set(objectId, { surviving: [...draft.surviving] });
      }
    }
    this.#onErasePreviewChange({
      affectedIds: [...previews.keys()],
      previews,
    });
  }

  /**
   * 开启原子橡皮会话
   * @description 仅建立内存草稿态，不修改静态图，不写入 OperationLog。
   * @param {{ source?: string, radius?: number }} [payload={}] - 会话参数
   * @returns {{ sessionId: string }} 会话标识
   */
  beginEraseSession(payload = {}) {
    this.#assertWriteAllowed();
    this.#eraseSessionSeq += 1;
    const sessionId = `erase-session/${this.#eraseSessionSeq}`;
    this.#eraseSessions.set(sessionId, {
      sessionId,
      source: typeof payload?.source === "string" ? payload.source : "",
      radius: Number.isFinite(payload?.radius) && payload.radius > 0 ? payload.radius : 0,
      drafts: new Map(),
      affectedIds: new Set(),
    });
    return { sessionId };
  }

  /**
   * 向原子橡皮会话追加一段轨迹（仅更新草稿态与预览，不改正式对象与日志）
   * @param {{ sessionId: string, points: Array<{x: number, y: number}>, radius?: number }} payload - 轨迹段参数
   * @returns {Promise<{ affectedIds: string[] }>} 当前会话累计受影响对象 id 列表
   */
  appendEraseTrail(payload = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performAppendEraseTrail(payload));
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 串行执行追加橡皮轨迹草稿计算
   * @param {{ sessionId: string, points: Array<{x: number, y: number}>, radius?: number }} payload - 轨迹段参数
   * @returns {Promise<{ affectedIds: string[] }>}
   * @private
   */
  async #performAppendEraseTrail(payload) {
    const session = this.#eraseSessions.get(payload?.sessionId);
    if (!session) {
      return { affectedIds: [] };
    }
    const points = Array.isArray(payload?.points) ? payload.points : [];
    const radius =
      Number.isFinite(payload?.radius) && payload.radius > 0
        ? payload.radius
        : session.radius;
    if (points.length === 0 || radius <= 0) {
      return { affectedIds: [...session.affectedIds] };
    }

    const boardCore = this.#boardCore;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const margin = radius + ERASE_COARSE_MARGIN;
    const minX = Math.min(...xs) - margin;
    const minY = Math.min(...ys) - margin;
    const maxX = Math.max(...xs) + margin;
    const maxY = Math.max(...ys) + margin;
    const queryRange = new RectangleRange(
      minX,
      minY,
      maxX - minX,
      maxY - minY,
    );

    const candidateIds = await this.#collectHitObjects(boardCore, queryRange);
    const release = await boardCore.ensureObjectsResident(
      candidateIds,
      "route:appendEraseTrail",
    );
    let previewChanged = false;
    try {
      for (const objectId of candidateIds) {
        const obj = boardCore.getObjectById(objectId);
        if (!obj) continue;
        if (typeof obj.isErasable !== "function" || !obj.isErasable()) continue;
        if (typeof obj.eraseData !== "function") continue;
        if (
          boardCore.activeObjectManager.isActive(objectId) ||
          boardCore.activeObjectManager.isRemoteActive(objectId)
        ) {
          continue;
        }

        const existingDraft = session.drafts.get(objectId);
        const currentClones = existingDraft
          ? existingDraft.surviving
          : [deserialize(obj.serialize())];
        if (currentClones.length === 0) continue;

        let objectHit = false;
        const nextClones = [];
        for (const clone of currentClones) {
          const eraseResult = clone.eraseData(points, radius);
          if (eraseResult == null) {
            nextClones.push(clone);
            continue;
          }
          if (eraseResult.kind !== "delete" && eraseResult.kind !== "replace") {
            throw new Error(`对象 ${objectId} 的 eraseData 返回了非法结果`);
          }
          objectHit = true;
          if (eraseResult.kind === "delete") {
            continue;
          }
          const patch =
            eraseResult.patch && typeof eraseResult.patch === "object"
              ? eraseResult.patch
              : {};
          this.#applyObjectPatch(clone, patch);
          nextClones.push(clone);

          const splits = Array.isArray(eraseResult.splits)
            ? eraseResult.splits
            : [];
          if (splits.length > 0) {
            const serialized = clone.serialize();
            for (const splitDesc of splits) {
              const splitData =
                splitDesc?.data && typeof splitDesc.data === "object"
                  ? { ...serialized.data, ...splitDesc.data }
                  : { ...serialized.data };
              nextClones.push(
                deserialize({
                  type: splitDesc?.type ?? serialized.type,
                  id: serialized.id,
                  position: splitDesc?.position ?? serialized.position,
                  transform: splitDesc?.transform ?? serialized.transform,
                  property: splitDesc?.property
                    ? { ...serialized.property, ...splitDesc.property }
                    : { ...serialized.property },
                  data: splitData,
                }),
              );
            }
          }
        }

        if (objectHit) {
          session.drafts.set(objectId, { surviving: nextClones });
          session.affectedIds.add(objectId);
          previewChanged = true;
        }
      }
    } finally {
      release?.();
    }

    if (previewChanged) {
      this.#notifyErasePreviewChanged();
    }
    return { affectedIds: [...session.affectedIds] };
  }

  /**
   * 原子提交橡皮会话：将累计草稿一次性落盘，每个受影响对象最多产 1 条最终记录
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>}
   */
  commitEraseSession(payload = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performCommitEraseSession(payload));
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 串行执行橡皮会话原子提交
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>}
   * @private
   */
  async #performCommitEraseSession(payload) {
    const result = { modified: [], created: [], deleted: [] };
    const session = this.#eraseSessions.get(payload?.sessionId);
    if (!session) return result;
    this.#eraseSessions.delete(session.sessionId);
    this.#notifyErasePreviewChanged();

    if (session.affectedIds.size === 0) {
      return result;
    }

    const boardCore = this.#boardCore;
    const affectedIds = [...session.affectedIds];
    const release = await boardCore.ensureObjectsResident(
      affectedIds,
      "route:commitEraseSession",
    );
    const internalKey = this.#beginInternalSupra();
    try {
      const modifiedStaticObjects = [];
      const previousWorldRects = new Map();
      const splitRebuilds = [];
      const modifiedInfos = [];
      const logSizeBefore = boardCore.operationLog.size;
      const createdIds = [];
      const appliedModifyInfos = [];

      try {
        for (const objectId of affectedIds) {
          const obj = boardCore.getObjectById(objectId);
          if (!obj) continue;
          if (
            boardCore.activeObjectManager.isActive(objectId) ||
            boardCore.activeObjectManager.isRemoteActive(objectId)
          ) {
            continue;
          }
          const draft = session.drafts.get(objectId);
          if (!draft) continue;

          if (draft.surviving.length === 0) {
            result.deleted.push(objectId);
            continue;
          }

          const zSnapshot = this.#captureZRelations(objectId);
          const previousWorldRect = getObjectWorldRect(obj);
          if (previousWorldRect) {
            previousWorldRects.set(objectId, previousWorldRect);
          }
          const beforeErase = obj.serialize();
          const primarySerialized = draft.surviving[0].serialize();
          this.#applyObjectPatch(obj, {
            position: primarySerialized.position,
            transform: primarySerialized.transform,
            property: primarySerialized.property,
            data: primarySerialized.data,
          });
          const afterErase = obj.serialize();
          const properties = this.#diffProperties(beforeErase, afterErase);
          modifiedInfos.push({
            objectId,
            beforeErase,
            zSnapshot,
            properties: properties.length > 0 ? properties : ["data"],
          });
          appliedModifyInfos.push({ objectId, beforeErase });
          result.modified.push(objectId);
          modifiedStaticObjects.push(obj);

          const splitIds = [];
          for (let i = 1; i < draft.surviving.length; i += 1) {
            const splitSnapshot = draft.surviving[i].serialize();
            let newObjectId = boardCore.allocateObjectId(session.source);
            while (
              boardCore.isObjectKnown(newObjectId) ||
              boardCore.trash.has(newObjectId)
            ) {
              newObjectId = boardCore.allocateObjectId(session.source);
            }
            const splitObj = deserialize({
              ...splitSnapshot,
              id: newObjectId,
            });
            this.#syncObjectCoverChunks(splitObj);
            boardCore.registerObjectInstance(splitObj);
            this.#pendingObjectCreations.add(newObjectId);
            createdIds.push(newObjectId);
            boardCore.trash.delete(newObjectId);
            const splitCovered =
              boardCore.getObjectCoverChunks(newObjectId) ?? new Set();
            for (const chunkId of splitCovered) {
              const chunk =
                boardCore.chunkLoaded.get(chunkId)?.chunk ??
                boardCore.getChunkById(chunkId);
              if (!chunk) continue;
              chunk.addObject(splitObj);
              if (!boardCore.chunkLoaded.has(chunk.id)) {
                boardCore.chunkLoaded.set(chunk.id, {
                  chunk,
                  fullLoadedCount: 0,
                  tempLoadedCount: 0,
                });
              }
            }
            splitIds.push(newObjectId);
            result.created.push(newObjectId);
          }
          splitRebuilds.push({ originId: objectId, splitIds, zSnapshot });
        }

        const correctedChunks = new Set();
        for (const { originId, splitIds, zSnapshot } of splitRebuilds) {
          for (const chunk of this.#rebuildZRelationsAfterSplit(
            originId,
            splitIds,
            zSnapshot,
          )) {
            correctedChunks.add(chunk);
          }
        }

        if (result.deleted.length > 0) {
          this.deleteObjects(result.deleted, { supraKey: internalKey });
        }

        const splitLayerEdges = new Map(
          result.created.map((splitId) => [
            splitId,
            this.#captureLayerEdges(splitId),
          ]),
        );
        const committer = boardCore.hitCommitter;
        for (const { objectId, beforeErase, zSnapshot, properties } of modifiedInfos) {
          const obj = boardCore.getObjectById(objectId);
          if (!obj) continue;
          committer.commitModify({
            chunkId: this.#resolveObjectChunkId(objectId),
            objectId,
            properties,
            before: beforeErase,
            after: obj.serialize(),
            chunks: {
              before: zSnapshot.chunks.map((entry) => ({
                chunkId: String(entry.chunk.id),
                below: [...entry.in],
                above: [...entry.out],
              })),
              after: this.#captureLayerEdges(objectId),
            },
            supraKey: internalKey,
          });
        }
        for (const splitId of result.created) {
          const obj = boardCore.getObjectById(splitId);
          if (!obj) continue;
          committer.commitAdd({
            chunkId: this.#resolveObjectChunkId(splitId),
            objectId: splitId,
            data: obj.serialize(),
            chunks: splitLayerEdges.get(splitId),
            supraKey: internalKey,
          });
          this.#pendingObjectCreations.delete(splitId);
        }

        this.refreshMaterializedProjection({
          objectIds: [
            ...new Set([...result.modified, ...result.created, ...result.deleted]),
          ],
          chunkIds: [...boardCore.chunkLoaded.keys()],
        });

        if (correctedChunks.size > 0) {
          boardCore.aomRenderHooks.requestStaticRender([...correctedChunks]);
        }
        if (modifiedStaticObjects.length > 0) {
          boardCore.aomRenderHooks.requestStaticRenderForObjects(
            modifiedStaticObjects,
            [],
            previousWorldRects,
          );
        }
      } catch (error) {
        if (boardCore.operationLog.size === logSizeBefore) {
          for (const objectId of [...createdIds].reverse()) {
            this.#pendingObjectCreations.delete(objectId);
            const created = boardCore.getObjectById(objectId);
            if (created && boardCore.activeObjectManager.has(objectId)) {
              boardCore.activeObjectManager.discard(new Set([created]));
            }
            this.#removeObjectEffect(objectId, new Set());
          }
          for (const { objectId, beforeErase } of appliedModifyInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            this.#applyObjectPatch(obj, {
              position: beforeErase.position,
              transform: beforeErase.transform,
              property: beforeErase.property,
              data: beforeErase.data,
            });
          }
        }
        throw error;
      }
    } finally {
      boardCore.hitCommitter.endSupra(internalKey);
      release?.();
    }
    return result;
  }

  /**
   * 取消橡皮会话：直接丢弃草稿并清理预览，不触碰静态图与 OperationLog
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ cancelled: boolean }>}
   */
  cancelEraseSession(payload = {}) {
    const run = this.#eraseDataQueue.then(() => {
      const existed = this.#eraseSessions.delete(payload?.sessionId);
      if (existed) {
        this.#notifyErasePreviewChanged();
      }
      return { cancelled: existed };
    });
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 按橡皮轨迹擦除命中对象的数据
   * @description
   * 数据擦除的 Core 侧统一入口。调用进入串行队列依次执行，返回的 Promise
   * 在本次调用（含队列等待）完成后兑现。
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @param {Object} [options] - 擦除选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key（缺省本次调用自成一个超分子）
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   */
  eraseData(payload, options = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performEraseData(payload, options.supraKey));
    this.#eraseDataQueue = run.catch(() => { });
    return run;
  }

  /**
   * 执行单次数据擦除
   * @description
   * 粗筛命中 → 过滤 → 逐对象 eraseData 精确切割，
   * 按剩余点段分流（整笔删除 / 首段回写 / 其余段分裂新建并提交静态图）。
   * 分裂对象的 id 从 Core 侧分配器表按来源取用。
   *
   * 过滤规则：仅处理 isErasable() 为 true 且不是活动对象的对象——
   * 已被选中的对象不能被擦除，与选择逻辑的互斥一致；
   * 非活动层成员（被 pickup 一并纳入 AOM）与静态对象均可擦除。
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   * @private
   */
  async #performEraseData(payload, supraKey) {
    // 一次 FD 擦除 = 修改对象（回写首段）+ 增加对象（分裂段）+ 删除对象（整笔擦没）的有序组合
    const internalKey = supraKey === undefined ? this.#beginInternalSupra() : null;
    try {
      return await this.#performEraseDataInner(payload, supraKey ?? internalKey);
    } finally {
      if (internalKey !== null) {
        this.#boardCore.hitCommitter.endSupra(internalKey);
      }
    }
  }

  /**
   * 单次数据擦除的内部实现
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @param {string} supraKey - 内部超分子 key
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   * @private
   */
  async #performEraseDataInner(payload, supraKey) {
    const boardCore = this.#boardCore;
    const points = Array.isArray(payload?.points) ? payload.points : [];
    const radius = Number.isFinite(payload?.radius) ? payload.radius : 0;
    const source = typeof payload?.source === "string" ? payload.source : "";

    const result = { modified: [], created: [], deleted: [] };
    if (points.length === 0 || radius <= 0) {
      return result;
    }

    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const margin = radius + ERASE_COARSE_MARGIN;
    const minX = Math.min(...xs) - margin;
    const minY = Math.min(...ys) - margin;
    const maxX = Math.max(...xs) + margin;
    const maxY = Math.max(...ys) + margin;
    const queryRange = new RectangleRange(
      minX,
      minY,
      maxX - minX,
      maxY - minY,
    );

    const candidateIds = await this.#collectHitObjects(boardCore, queryRange);

    const release = await boardCore.ensureObjectsResident(
      candidateIds,
      "route:eraseData",
    );
    try {
      const modifiedStaticObjects = [];
      const previousWorldRects = new Map();
      const splitRebuilds = [];
      const modifiedInfos = [];
      const plans = [];
      for (const objectId of candidateIds) {
        const obj = boardCore.getObjectById(objectId);
        if (!obj) continue;
        if (typeof obj.isErasable !== "function" || !obj.isErasable()) continue;
        if (typeof obj.eraseData !== "function") continue;
        // 已被选中的对象（本地或远程活动对象）不能被擦除
        if (
          boardCore.activeObjectManager.isActive(objectId) ||
          boardCore.activeObjectManager.isRemoteActive(objectId)
        ) {
          continue;
        }
        const eraseResult = obj.eraseData(points, radius);
        if (eraseResult == null) continue;
        if (
          eraseResult.kind !== "delete" &&
          eraseResult.kind !== "replace"
        ) {
          throw new Error(`对象 ${objectId} 的 eraseData 返回了非法结果`);
        }
        plans.push({ objectId, obj, eraseResult });
      }
      const logSizeBefore = boardCore.operationLog.size;
      const createdIds = [];
      const appliedModifyInfos = [];
      try {
        for (const { objectId, obj, eraseResult } of plans) {
          if (eraseResult.kind === "delete") {
            result.deleted.push(objectId);
            continue;
          }
          const patch =
            eraseResult.patch && typeof eraseResult.patch === "object"
              ? eraseResult.patch
              : {};
          const splits = Array.isArray(eraseResult.splits)
            ? eraseResult.splits
            : [];
          const zSnapshot = this.#captureZRelations(objectId);
          const previousWorldRect = getObjectWorldRect(obj);
          if (previousWorldRect) {
            previousWorldRects.set(objectId, previousWorldRect);
          }
          const beforeErase = obj.serialize();
          // 内核复合操作通道：擦除回写是切割效果的原子表达，非用户更改，不经活动对象准入
          this.#applyObjectPatch(obj, patch);
          const patchedProperties = Object.keys(patch).filter(
            (key) => patch[key] !== undefined,
          );
          // 记录延迟到层位边重建完毕后统一物化：modify 携带前后层位边，分裂段 add 携带重建后的实际边
          modifiedInfos.push({
            objectId,
            beforeErase,
            zSnapshot,
            properties:
              patchedProperties.length > 0 ? patchedProperties : ["data"],
          });
          appliedModifyInfos.push({ objectId, beforeErase });
          result.modified.push(objectId);
          modifiedStaticObjects.push(obj);

          if (splits.length > 0) {
            const serialized = obj.serialize();
            const splitIds = [];
            for (const splitDesc of splits) {
              let newObjectId = boardCore.allocateObjectId(source);
              while (
                boardCore.isObjectKnown(newObjectId) ||
                boardCore.trash.has(newObjectId)
              ) {
                newObjectId = boardCore.allocateObjectId(source);
              }
              const splitData =
                splitDesc?.data && typeof splitDesc.data === "object"
                  ? { ...serialized.data, ...splitDesc.data }
                  : { ...serialized.data };
              const splitObj = deserialize({
                type: splitDesc?.type ?? serialized.type,
                id: newObjectId,
                position: splitDesc?.position ?? serialized.position,
                transform: splitDesc?.transform ?? serialized.transform,
                property: splitDesc?.property
                  ? { ...serialized.property, ...splitDesc.property }
                  : { ...serialized.property },
                data: splitData,
              });
              this.#syncObjectCoverChunks(splitObj);
              boardCore.registerObjectInstance(splitObj);
              this.#pendingObjectCreations.add(newObjectId);
              createdIds.push(newObjectId);
              boardCore.trash.delete(newObjectId);
              // 原地写入覆盖区块静态图（不置顶、不经 AOM apply 绕路）
              const splitCovered = boardCore.getObjectCoverChunks(newObjectId) ?? new Set();
              for (const chunkId of splitCovered) {
                const chunk =
                  boardCore.chunkLoaded.get(chunkId)?.chunk ??
                  boardCore.getChunkById(chunkId);
                if (!chunk) continue;
                chunk.addObject(splitObj);
                if (!boardCore.chunkLoaded.has(chunk.id)) {
                  boardCore.chunkLoaded.set(chunk.id, {
                    chunk,
                    fullLoadedCount: 0,
                    tempLoadedCount: 0,
                  });
                }
              }
              splitIds.push(newObjectId);
              result.created.push(newObjectId);
            }
            splitRebuilds.push({ originId: objectId, splitIds, zSnapshot });
          } else {
            splitRebuilds.push({ originId: objectId, splitIds: [], zSnapshot });
          }
        }

        const correctedChunks = new Set();
        for (const { originId, splitIds, zSnapshot } of splitRebuilds) {
          for (const chunk of this.#rebuildZRelationsAfterSplit(originId, splitIds, zSnapshot)) {
            correctedChunks.add(chunk);
          }
        }

        if (result.deleted.length > 0) {
          this.deleteObjects(result.deleted, { supraKey });
        }

        // 层位边重建完毕，先锁定分裂段层位边再物化记录：
        // 避免 commitModify 触发的投影调和把尚未 commitAdd 的分裂段提前洗掉
        const splitLayerEdges = new Map(
          result.created.map((splitId) => [splitId, this.#captureLayerEdges(splitId)]),
        );
        const committer = boardCore.hitCommitter;
        for (const { objectId, beforeErase, zSnapshot, properties } of modifiedInfos) {
          const obj = boardCore.getObjectById(objectId);
          if (!obj) continue;
          committer.commitModify({
            chunkId: this.#resolveObjectChunkId(objectId),
            objectId,
            properties,
            before: beforeErase,
            after: obj.serialize(),
            chunks: {
              before: zSnapshot.chunks.map((entry) => ({
                chunkId: String(entry.chunk.id),
                below: [...entry.in],
                above: [...entry.out],
              })),
              after: this.#captureLayerEdges(objectId),
            },
            supraKey,
          });
        }
        for (const splitId of result.created) {
          const obj = boardCore.getObjectById(splitId);
          if (!obj) continue;
          committer.commitAdd({
            chunkId: this.#resolveObjectChunkId(splitId),
            objectId: splitId,
            data: obj.serialize(),
            chunks: splitLayerEdges.get(splitId),
            supraKey,
          });
          this.#pendingObjectCreations.delete(splitId);
        }

        this.refreshMaterializedProjection({
          objectIds: [...new Set([...result.modified, ...result.created, ...result.deleted])],
          chunkIds: [...boardCore.chunkLoaded.keys()],
        });

        if (correctedChunks.size > 0) {
          boardCore.aomRenderHooks.requestStaticRender([...correctedChunks]);
        }
        if (modifiedStaticObjects.length > 0) {
          boardCore.aomRenderHooks.requestStaticRenderForObjects(
            modifiedStaticObjects,
            [],
            previousWorldRects,
          );
        }
      } catch (error) {
        if (boardCore.operationLog.size === logSizeBefore) {
          for (const objectId of [...createdIds].reverse()) {
            const created = boardCore.getObjectById(objectId);
            if (created && boardCore.activeObjectManager.has(objectId)) {
              boardCore.activeObjectManager.discard(new Set([created]));
            }
            this.#removeObjectEffect(objectId, new Set());
          }
          for (const { objectId, beforeErase } of appliedModifyInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            this.#applyObjectPatch(obj, {
              position: beforeErase.position,
              transform: beforeErase.transform,
              property: beforeErase.property,
              data: beforeErase.data,
            });
          }
        }
        throw error;
      }
    } finally {
      release?.();
    }
    return result;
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
    for (const obj of committable) this.#collectObjectChunks(obj, touchedChunks);
    await boardCore.activeObjectManager.apply(new Set(committable));
    for (const obj of committable) {
      this.#collectObjectChunks(obj, touchedChunks);
    }

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined ? this.#beginInternalSupra() : null;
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
      options.supraKey === undefined ? this.#beginInternalSupra() : null;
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
      options.supraKey === undefined ? this.#beginInternalSupra() : null;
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
      this.#removeObjectEffect(id, new Set());
      throw error;
    }
    return id;
  }

  /**
   * 查询板概要信息（meta、日志规模、历史与本地 cursor、对象与 trash 计数）
   * @returns {Object} 板概要
   */
  queryBoardInfo() {
    const boardCore = this.#boardCore;
    const meta = boardCore.collectSessionMeta();
    return {
      boardConfig: meta.boardConfig,
      records: boardCore.operationLog.size,
      historyHash: boardCore.historyGraph.historyHash,
      ...this.#queryCursorState(),
      objects: boardCore.getKnownObjectIds().size,
      trash: boardCore.trash.size,
      coreIdCounters: meta.coreIdCounters,
      objectIdCounters: meta.objectIdCounters,
    };
  }

  /**
   * 导出可序列化的本地历史游标状态
   * @returns {{groupId: string, viewCursor: Object, writeParentIds: string[], previewing: boolean}} 游标状态
   * @private
   */
  #queryCursorState() {
    const viewCursor = this.#historyCursor.getViewCursor();
    return {
      groupId: this.#historyCursor.groupId,
      viewCursor: {
        groupId: viewCursor.groupId,
        parentIds: [...viewCursor.parentIds],
        key: viewCursor.key,
        operationSetRoot: viewCursor.operationSetRoot,
      },
      writeParentIds: this.#historyCursor.getWriteParentIds(),
      previewing: this.#historyCursor.previewing,
    };
  }

  /**
   * 列出活动与 trash 对象
   * @returns {{objects: Array<{id: string, type: string}>, trash: string[]}} 对象清单
   */
  queryObjectList() {
    const boardCore = this.getBoardCore();
    return {
      objects: boardCore.getKnownObjectEntries().map((entry) => ({
        id: entry.id,
        type: entry.type ?? "Unknown",
      })),
      trash: [...boardCore.trash.keys()],
    };
  }

  /**
   * 查询单个对象的序列化数据
   * @param {string} objectId - 对象 id
   * @returns {Object|null} 序列化数据；对象不存在时为 null
   */
  queryObject(objectId) {
    return this.getBoardCore().getObjectById(objectId)?.serialize() ?? null;
  }

  /**
   * 查询操作日志记录明细
   * @description 过滤先于 limit：先按来源/类型筛选，再取末尾 limit 条（最新侧）。
   * @param {Object} [options] - 查询选项
   * @param {string} [options.source] - 按记录来源过滤
   * @param {string} [options.type] - 按分子操作类型过滤
   * @param {number} [options.limit] - 仅保留末尾 N 条
   * @returns {Array<Object>} 操作记录数组（含 id、type、source、time、parentId、supraOpId、molId、supraId、discard、properties、payload）
   */
  queryOperations(options = {}) {
    let records = this.#boardCore.operationLog.toJSON();
    if (typeof options.source === "string" && options.source !== "") {
      records = records.filter((record) => record.source === options.source);
    }
    if (typeof options.type === "string" && options.type !== "") {
      records = records.filter((record) => record.type === options.type);
    }
    if (Number.isInteger(options.limit) && options.limit > 0) {
      records = records.slice(-options.limit);
    }
    return records;
  }

  /**
   * 确保快照集合引用的全部 blob 已载入内存 BlobStore
   * @param {{objects?: Array, trash?: Array}} snapshot - 投影快照
   * @returns {Promise<void>}
   * @private
   */
  async #ensureSnapshotBlobsLoaded(snapshot) {
    const hashes = new Set();
    for (const entry of snapshot?.objects ?? []) {
      if (entry?.ref?.hash) hashes.add(entry.ref.hash);
    }
    for (const entry of snapshot?.trash ?? []) {
      if (entry?.ref?.hash) hashes.add(entry.ref.hash);
    }
    await this.#boardCore.ensureBlobsLoaded(hashes);
  }

  /**
   * 确保目标操作集投影引用的全部 blob 已载入内存 BlobStore
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {Promise<void>}
   * @private
   */
  async #ensureOperationSetBlobsLoaded(operationSet) {
    const projection = this.#historyProjection.project(operationSet);
    await this.#ensureSnapshotBlobsLoaded(projection.snapshot());
  }

  /**
   * 以独立只读 BoardCore 预览历史版本
   * @param {string} versionId - 目标版本 id
   * @returns {Promise<{versionId: string, stateHash: string, layerHash: string}>} 预览摘要
   */
  async previewVersion(versionId) {
    const projection = this.#historyProjection.project(
      this.#requireHistoryVersion(versionId).operationSet,
    );
    const snapshot = projection.snapshot();
    await this.#ensureSnapshotBlobsLoaded(snapshot);
    this.#previewBoardCore = new BoardCore({
      width: this.#boardCore.width,
      height: this.#boardCore.height,
      source: "__preview__",
      chunkUnload: false,
      blobStore: this.#boardCore.blobStore,
    });
    this.#previewBoardCore.restoreSession(snapshot);
    this.#historyCursor.preview(versionId);
    this.#emitHistoryViewChanged();
    return {
      versionId,
      stateHash: projection.stateHash,
      layerHash: projection.layerHash,
    };
  }

  /**
   * 从指定历史版本创建真实 follow group 分支
   * @param {string} versionId - 目标版本 id
   * @param {{originGroupId?: ?string}} [options={}] - 建组选项；originGroupId 缺省为当前组
   * @returns {Promise<{branchId: string, groupId: string, targetVersionId: string}>} 分支结果
   */
  async branchFromVersion(versionId, options = {}) {
    await this.#ensureOperationSetBlobsLoaded(
      this.#requireHistoryVersion(versionId).operationSet,
    );
    this.#previewBoardCore = null;
    this.#closeOpenMols();
    const originGroupId = options.originGroupId === undefined
      ? this.#historyCursor.groupId
      : options.originGroupId;
    const branch = this.#boardCore.hitCommitter.commitBranchGroup({
      targetVersionId: versionId,
      originGroupId,
    });
    const needsMaterialize = this.#historyCursor.groupId !== branch.groupId;
    this.#historyCursor.follow(branch.groupId);
    if (needsMaterialize) this.#materializeCurrentHistory();
    this.#emitHistoryViewChanged();
    return {
      branchId: branch.id,
      groupId: branch.groupId,
      targetVersionId: versionId,
    };
  }

  /**
   * 从指定或当前唯一版本创建独立 follow group，不迁移 origin follower
   * @param {string} [versionId] - 目标版本 id；缺省使用当前唯一写入版本
   * @returns {Promise<{branchId: string, groupId: string, targetVersionId: string}>} 建组结果
   */
  async createGroup(versionId) {
    const writeParentIds = this.#historyCursor.getWriteParentIds();
    const targetVersionId = versionId ??
      (writeParentIds.length === 1 ? writeParentIds[0] : undefined);
    if (targetVersionId === undefined) {
      throw new Error(
        writeParentIds.length > 1
          ? "当前写入位置有多个父版本，请先显式 merge 再创建协作组"
          : "当前没有可创建协作组的版本，请先完成一个操作",
      );
    }
    return this.branchFromVersion(targetVersionId, { originGroupId: null });
  }

  /**
   * 将当前写入 frontier 与显式版本合并为一条真实历史版本
   * @param {string[]} versionIds - 显式合并的版本 id
   * @returns {Promise<{mergeId: string, parentIds: string[], groupId: string}>} 合并结果
   */
  async mergeVersions(versionIds) {
    this.#assertWriteAllowed();
    const parentIds = [...new Set([
      ...this.#historyCursor.getWriteParentIds(),
      ...(Array.isArray(versionIds) ? versionIds : []),
    ])].sort();
    let mergedSet = new PersistentOperationSet();
    for (const parentId of parentIds) {
      const version = this.#historyGraph.getVersion(parentId);
      if (version) mergedSet = mergedSet.union(version.operationSet);
    }
    await this.#ensureOperationSetBlobsLoaded(mergedSet);
    const merge = this.#boardCore.hitCommitter.commitMerge({ parentIds });
    return {
      mergeId: merge.id,
      parentIds: [...merge.parentIds],
      groupId: merge.groupId,
    };
  }

  /**
   * 跟随指定组及其确定性 successor 链
   * @param {string} groupId - 起始组 id
   * @returns {Promise<{groupId: string, viewCursor: Object}>} 当前组与展示游标
   */
  async followGroup(groupId) {
    this.#followGroupRegistry.assertKnownGroup(groupId);
    this.#previewBoardCore = null;
    this.#closeOpenMols();
    this.#historyCursor.follow(groupId);
    await this.#ensureOperationSetBlobsLoaded(this.#historyCursor.getOperationSet());
    this.#materializeCurrentHistory();
    this.#emitHistoryViewChanged();
    return {
      groupId: this.#historyCursor.groupId,
      viewCursor: this.#queryCursorState().viewCursor,
    };
  }

  /**
   * 精确跟随指定组而不重放既有 successor
   * @param {string} groupId - 目标组 id
   * @returns {Promise<{groupId: string, viewCursor: Object}>} 目标组与展示游标
   */
  async refollowGroup(groupId) {
    this.#followGroupRegistry.assertKnownGroup(groupId);
    this.#previewBoardCore = null;
    this.#closeOpenMols();
    this.#historyCursor.refollow(groupId);
    await this.#ensureOperationSetBlobsLoaded(this.#historyCursor.getOperationSet());
    this.#materializeCurrentHistory();
    this.#emitHistoryViewChanged();
    return {
      groupId: this.#historyCursor.groupId,
      viewCursor: this.#queryCursorState().viewCursor,
    };
  }

  /**
   * 在当前写入位置追加恢复历史版本记录
   * @param {string} versionId - 目标历史版本 id
   * @returns {Promise<{restoreId: string, targetVersionId: string}>} 恢复结果
   */
  async restoreVersion(versionId) {
    const snapshot = this.#snapshotOf(versionId);
    await this.#ensureSnapshotBlobsLoaded(snapshot);
    this.#previewBoardCore = null;
    this.#closeOpenMols();
    const restore = this.#boardCore.hitCommitter.commitRestore({
      targetVersionId: versionId,
      snapshot,
    });
    this.#historyCursor.returnToCurrent();
    this.#materializeSnapshot(snapshot, this.#historyCursor.getOperationSet());
    this.#emitHistoryViewChanged();
    return { restoreId: restore.id, targetVersionId: versionId };
  }

  /**
   * 退出独立只读预览并返回当前写入视图
   * @returns {Promise<void>}
   */
  async returnToCurrent() {
    this.#previewBoardCore = null;
    this.#historyCursor.returnToCurrent();
    this.#emitHistoryViewChanged();
  }

  /**
   * 查询共享历史 DAG、展示节点、可重做 Undo 与本地 cursor
   * @returns {Object} 可序列化的历史视图
   */
  queryHistory() {
    const log = this.#boardCore.operationLog;
    const operationSet = this.#currentHistoryOperationSet();
    const active = resolveOperationActivation(operationSet, log);
    const versionById = new Map(this.#historyGraph.listVersions().map((version) => [version.id, version]));
    const compareVersions = (left, right) => {
      const a = log.get(left.id);
      const b = log.get(right.id);
      if (a && b) return compareRecords(a, b);
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    };
    const versions = [...versionById.values()].sort(compareVersions);
    const depthById = computeVersionDepths(versionById);
    const viewParentIds = this.#historyCursor.getViewCursor().parentIds;
    const writeParentIds = this.#historyCursor.getWriteParentIds();
    const nodes = versions.map((version) => {
      const record = log.get(version.id);
      const isInitial = version.id === INITIAL_VERSION_ID;
      const whiteboard = record && WHITEBOARD_OPERATION_TYPES.includes(record.type);
      // 初始版本不是日志记录，空操作集在语义上属于每个视图
      const inView = isInitial ? true : operationSet.has(version.id);
      return {
        id: version.id,
        parentId: version.parentIds[0] ?? null,
        parentIds: [...version.parentIds],
        depth: depthById.get(version.id) ?? 1,
        type: isInitial ? "init" : record?.discard === true ? `${record.type}(discard)` : record?.type ?? null,
        molId: record?.molId ?? null,
        supraId: record?.supraId ?? null,
        source: record?.source ?? null,
        groupId: record?.groupId ?? "main",
        inView,
        active: whiteboard ? inView && active.get(version.id) === true : null,
        isView: viewParentIds.includes(version.id),
        isWrite: writeParentIds.includes(version.id),
      };
    });
    const source = this.#boardCore.hitCommitter.source;
    const redoStack = [...resolveUndoRegistry(operationSet, log)]
      .filter(([, state]) => state.source === source && state.effective && !state.redone && !state.washed)
      .sort(([left], [right]) => {
        const a = log.get(left);
        const b = log.get(right);
        return a && b ? compareRecords(a, b) : left < right ? -1 : 1;
      })
      .map(([undoId, state]) => ({ undoId, targetId: state.targets[0] ?? null }));
    return {
      versions: versions.map((version) => ({
        id: version.id,
        parentIds: [...version.parentIds],
        operationSetRoot: version.operationSetRoot,
        operationIds: version.operationSet.ids(),
        sourceWatermark: { ...version.sourceWatermark },
      })),
      nodes,
      activeOperationIds: nodes
        .filter((node) => node.active === true && WHITEBOARD_OPERATION_TYPES.includes(log.get(node.id)?.type))
        .map((node) => node.id),
      redoStack,
      ...this.#queryCursorState(),
    };
  }

  /**
   * 列出全部 follow group 及其真实版本 frontier
   * @returns {Array<{groupId: string, originGroupId: ?string, headIds: string[], branchRecordId: ?string}>} 组快照
   */
  queryGroups() {
    return this.#followGroupRegistry.listGroups().map((group) => ({
      groupId: group.groupId,
      originGroupId: group.originGroupId,
      headIds: [...group.headIds],
      branchRecordId: group.branchRecord?.id ?? null,
    }));
  }

  /**
   * 查询指定历史版本的纯数据快照
   * @param {string} versionId - 版本 id
   * @returns {{versionId: string, objects: Object[], trash: Object[]}} 版本对象与 trash 数据
   */
  queryVersionObjects(versionId) {
    const snapshot = this.#snapshotOf(versionId);
    return {
      versionId,
      objects: snapshot.objects ?? [],
      trash: snapshot.trash ?? [],
    };
  }

  /**
   * 导出当前历史视图切换事件的负载
   * @returns {{groupId: string, viewKey: string, viewOperationSetRoot: string, previewing: boolean}} 视图事件负载
   * @private
   */
  #historyViewChangeEvent() {
    const viewCursor = this.#historyCursor.getViewCursor();
    return {
      groupId: this.#historyCursor.groupId,
      viewKey: viewCursor.key,
      viewOperationSetRoot: viewCursor.operationSetRoot,
      previewing: this.#historyCursor.previewing,
    };
  }

  /**
   * 计算当前历史视图签名
   * @returns {string} 确定性签名
   * @private
   */
  #currentHistoryViewSignature() {
    return canonicalJson(this.#historyViewChangeEvent());
  }

  /**
   * 在实际历史视图切换后通知同步宿主
   * @returns {void}
   * @private
   */
  #emitHistoryViewChanged() {
    const event = this.#historyViewChangeEvent();
    const signature = canonicalJson(event);
    if (signature === this.#lastHistoryViewSignature) return;
    this.#lastHistoryViewSignature = signature;
    this.#boardCore.activityEventBus.emit("history-view-changed", event);
  }

  /**
   * 按本端日志重算 follow group 注册表与当前游标并同步派生投影
   * @returns {{groupId: string, viewOperationSetRoot: string}} 重算后的视图摘要
   */
  rebuildHistoryCursorFromLog() {
    this.#followGroupRegistry = new FollowGroupRegistry({
      log: this.#boardCore.operationLog,
      historyGraph: this.#historyGraph,
    });
    this.#historyCursor.rebuild(this.#followGroupRegistry);
    this.#restoreViewHistoryProjectionFromLog();
    this.#emitHistoryViewChanged();
    return this.queryViewDigest();
  }

  /**
   * 查询同步与预览使用的当前视图摘要
   * @returns {{groupId: string, viewOperationSetRoot: string}} 当前组与展示操作集根
   */
  queryViewDigest() {
    return {
      groupId: this.#historyCursor.groupId,
      viewOperationSetRoot: this.#historyCursor.getViewCursor().operationSetRoot,
    };
  }

  /**
   * 判断操作是否属于当前视图可见的历史操作集
   * @param {string} operationId - 操作或基线版本 id
   * @returns {boolean} 是否兼容当前视图
   */
  hasOperationInView(operationId) {
    if (typeof operationId !== "string") return false;
    return this.#historyCursor.getViewCursor().operationSet.has(operationId);
  }

  /**
   * 按 id 查询对象摘要
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../types/types.js").ObjectSummary[]} 对象摘要列表
   */
  queryObjects(ids) {
    return this.#collectObjects(ids).map((obj) =>
      buildObjectSummary(this.getBoardCore(), obj),
    );
  }

  /**
   * 按 id 查询对象详情
   * @description
   * 在摘要之外带回几何数据快照、属性快照、引用计数与覆盖区块，供调试与命令行诊断。
   * 返回体会随几何复杂度增长（一条笔迹带完整点数组），不得用在框选、手势等高频路径。
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../types/types.js").ObjectDetails[]} 对象详情列表
   */
  queryObjectDetails(ids) {
    return this.#collectObjects(ids).map((obj) =>
      buildObjectDetails(this.getBoardCore(), obj),
    );
  }

  /**
   * 按 id 收集已驻留对象
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../objects/basic-obj.js").BasicObject[]} 存在的对象
   * @private
   */
  #collectObjects(ids) {
    const boardCore = this.getBoardCore();
    const idList = Array.isArray(ids) ? ids : [];
    return idList
      .map((objectId) => boardCore.getObjectById(objectId))
      .filter(Boolean);
  }

  /**
   * 列出本端的命名选择
   * @returns {{ name: string, ids: string[] }[]} 命名选择列表（匿名选择不暴露）
   *
   * @description
   * AOM 注册表是命名选择的权威状态：列出的对象必然在活动集中，不存在与影子状态漂移的问题。
   */
  queryChoices() {
    return this.#boardCore.activeObjectManager.queryLocalChoices();
  }

  /**
   * 列出全部远程命名选择（awareness 查询面）
   * @returns {{ source: string, name: string|undefined, ids: string[] }[]} 远程选择列表（匿名为 name undefined）
   *
   * @description
   * 远程注册表经 ephemeral 活动事件、日志回放与断线清理三路维护；UI 选中装饰据此按来源着色。
   */
  queryRemoteChoices() {
    return this.#boardCore.activeObjectManager.queryRemoteChoices();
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
   * 找出本地活动中尚未提交、不能被日志派生态覆盖的对象
   * @returns {Set<string>} 受保护对象 id 集合
   * @private
   */
  #uncommittedLocalObjectIds() {
    const protectedIds = new Set(this.#pendingObjectCreations);
    for (const hold of this.#boardCore.activeObjectManager.queryLocalActivity()) {
      for (const objectId of hold.ids) {
        if (this.#materializedMarks.has(objectId)) continue;
        const obj = this.#boardCore.getObjectById(objectId);
        if (!obj) continue;
        const before = this.#chooseSnapshots.get(objectId);
        if (
          !hasStaticBoardObject(this.#boardCore, objectId) ||
          before === undefined ||
          canonicalJson(before) !== canonicalJson(obj.serialize())
        ) {
          protectedIds.add(objectId);
        }
      }
    }
    return protectedIds;
  }

  /**
   * 从权威日志重建共享 DAG，再按当前展示 JoinCursor 恢复投影并局部调和物化状态
   * @description 独立预览目标不再属于权威 DAG 时退出预览并返回 current。
   * @returns {{repaired: boolean, fixedIds: string[]}} 修复结果
   */
  repairHistoryFromLog() {
    if (
      this.queryOpenMols().length > 0 ||
      this.#uncommittedLocalObjectIds().size > 0
    ) {
      return { repaired: false, fixedIds: [] };
    }
    const restored = new HistoryGraph();
    restoreHistoryGraph(this.#boardCore.operationLog, restored);
    this.#historyGraph.replaceWith(restored);
    const viewCursor = this.#historyCursor.getViewCursor();
    if (
      this.#historyCursor.previewing &&
      viewCursor.parentIds.some((id) => this.#historyGraph.getVersion(id) === undefined)
    ) {
      this.#previewBoardCore = null;
      this.#historyCursor.returnToCurrent();
    }
    this.rebuildHistoryCursorFromLog();
    return this.#reconcileStateFromProjection();
  }

  /**
   * 从当前展示 JoinCursor 的检查点恢复应然投影
   * @returns {void}
   * @private
   */
  #restoreViewHistoryProjectionFromLog() {
    const viewCursor = this.#historyCursor.getViewCursor();
    const operationSet = viewCursor.operationSet;
    let checkpoint = this.#historyCheckpoints.get(viewCursor.key);
    if (checkpoint === undefined || checkpoint.operationSetRoot !== viewCursor.operationSetRoot) {
      checkpoint = this.#historyCheckpoints.put(
        viewCursor.key,
        this.#historyProjection.project(operationSet),
        operationSet,
      );
    }
    const projection = this.#historyProjection.repairFrom(checkpoint, []);
    this.#projection.restoreDerived(projection.snapshot(), operationSet);
    this.#flushRemoteChoicesNotification();
  }

  /**
   * 从应然投影修复物化状态（效果层分歧自愈）
   * @description 比较应然与物化哈希索引，只调和分歧对象；不创建 scratch 核心或重放全日志。
   * 独立历史预览先按展示 JoinCursor 恢复应然投影。未提交本地修改逐项保护，合法未驻留对象延期到对应区块 FULL 加载后修复。
   * @param {{startup?: boolean}} [options={}] - 修复选项；startup 启用恢复快照的 committed 证明
   * @returns {{ repaired: boolean, fixedIds: string[] }} 修复结果；repaired=false 表示被门拒绝或无分歧
   */
  repairStateFromLog({ startup = false } = {}) {
    if (this.#historyCursor.previewing) return this.repairHistoryFromLog();
    return this.#reconcileStateFromProjection({ startup });
  }

  /**
   * 找出无法由全量 committed projection 证明的恢复快照对象
   * @returns {Set<string>} 需要保留的未证明对象 id
   * @private
   */
  #unprovenRestoredObjectIds() {
    const boardCore = this.#boardCore;
    const committed = this.#historyProjection.project(
      this.#historyGraph.getMergedOperationSet(),
    );
    const committedGraphs = committed.getGraphEntries();
    const restoredGraphs = [...boardCore.chunkLoaded.values()]
      .map(({ chunk }) => [chunk.id, chunk.objectManager?.staticGraph]);
    const ids = new Set([...boardCore.objectLoaded.keys(), ...boardCore.trash.keys()]);
    for (const [, graph] of restoredGraphs) {
      for (const id of graph?.getNodes() ?? []) ids.add(id);
    }
    const unproven = new Set();
    for (const id of ids) {
      const live = boardCore.getObjectById(id);
      const trash = boardCore.trash.get(id);
      if (live || trash) {
        const restored = live
          ? { location: "objects", data: live.serialize() }
          : {
              location: "trash",
              ref: trash.ref,
              ...(trash.data === undefined ? {} : { data: trash.data }),
              chunks: trash.chunks ?? [],
            };
        if (canonicalJson(normalizeProjectionForComparison(restored)) !==
          canonicalJson(normalizeProjectionForComparison(committed.getObject(id)))) {
          unproven.add(id);
          continue;
        }
      }
      if (canonicalJson(layerSignatureOf(restoredGraphs, id)) !==
        canonicalJson(layerSignatureOf(committedGraphs, id))) {
        unproven.add(id);
      }
    }
    return unproven;
  }

  /**
   * 调和当前应然投影与物化状态
   * @param {{allowOpenMols?: boolean, startup?: boolean}} [options={}] - 调和选项；startup 保护无法证明的恢复快照
   * @returns {{ repaired: boolean, fixedIds: string[] }} 修复结果
   * @private
   */
  #reconcileStateFromProjection({ allowOpenMols = false, startup = false } = {}) {
    const boardCore = this.#boardCore;
    if (!allowOpenMols && this.queryOpenMols().length > 0) {
      return { repaired: false, fixedIds: [] };
    }
    const affectedChunks = new Set();
    const fixedIds = new Set();
    const protectedIds = this.#uncommittedLocalObjectIds();
    if (startup) {
      for (const id of this.#unprovenRestoredObjectIds()) protectedIds.add(id);
    }
    const objectIds = this.#projection.diffStateKeys();
    for (const id of objectIds) {
      if (protectedIds.has(id)) {
        this.#pendingObjectRepairs.delete(id);
        continue;
      }
      const changed = this.#reconcileObjectFromProjection(
        id,
        this.#projection.getDerivedObject(id),
        affectedChunks,
      );
      if (changed) fixedIds.add(id);
    }
    this.refreshMaterializedProjection({
      objectIds: objectIds.filter((id) => !protectedIds.has(id)),
    });
    const chunkIds = this.#projection.diffLayerKeys();
    for (const chunkId of chunkIds) {
      const changed = this.#reconcileLayerFromProjection(
        chunkId,
        this.#projection.getDerivedGraph(chunkId),
        affectedChunks,
        true,
        protectedIds,
        startup,
      );
      if (changed) fixedIds.add(`chunk:${chunkId}`);
    }
    this.refreshMaterializedProjection({ chunkIds });
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
    const repaired = fixedIds.size > 0;
    if (repaired) {
      boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
    }
    return { repaired, fixedIds: [...fixedIds] };
  }

  /**
   * 按应然投影调和单个区块静态图
   * @param {number} chunkId - 区块 id
   * @param {DirectedGraph|undefined} expectedGraph - 应然静态图
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合
   * @param {boolean} [deferUnloaded=true] - 是否允许延期未加载区块
   * @param {Set<string>} [protectedIds] - 尚未提交、需要保留的本地对象 id
   * @param {boolean} [preserveProtectedMembership=false] - 是否保留未证明对象的恢复图成员关系
   * @returns {boolean} 是否实际重写静态图
   * @private
   */
  #reconcileLayerFromProjection(chunkId, expectedGraph, affectedChunks, deferUnloaded = true, protectedIds = new Set(), preserveProtectedMembership = false) {
    const boardCore = this.#boardCore;
    const chunk = boardCore.getChunkById(chunkId);
    const manager = chunk?.objectManager;
    if (!manager?.staticGraph) {
      const preserveChunk = preserveProtectedMembership && [...protectedIds].some((id) =>
        expectedGraph?.hasNode(id) ||
        boardCore.getObjectCoverChunks(id)?.has(chunkId) ||
        boardCore.trash.get(id)?.chunks?.some((entry) => entry.chunkId === chunkId)
      );
      if (deferUnloaded && expectedGraph && !preserveChunk) {
        this.#pendingLayerRepairs.set(chunkId, expectedGraph);
      }
      return false;
    }
    this.#pendingLayerRepairs.delete(chunkId);
    const graph = manager.staticGraph;
    // derived 投影包含已提交的活动对象节点与层位边：按应然图修复可恢复撤销后
    // 丢失的静态边，同时保持 AOM 活动层状态不变。未入日志的本地创建由
    // protectedIds 保护，不会被层序修复提前写回静态图。
    const nextGraph = expectedGraph
      ? DirectedGraph.parse(expectedGraph.toArray())
      : new DirectedGraph();
    for (const objectId of protectedIds) {
      if (!graph.hasNode(objectId)) {
        if (nextGraph.hasNode(objectId)) {
          nextGraph.deleteNodeUnsafe(objectId);
        }
        continue;
      }
      if (!preserveProtectedMembership && this.#projection.getDerivedObject(objectId).location !== "absent") {
        continue;
      }
      if (!nextGraph.hasNode(objectId)) nextGraph.addNodeUnsafe(objectId);
      for (const below of graph.predecessors(objectId)) {
        if (nextGraph.hasNode(below)) addLayerEdgeIfAcyclic(nextGraph, below, objectId);
      }
      for (const above of graph.neighbors(objectId)) {
        if (nextGraph.hasNode(above)) addLayerEdgeIfAcyclic(nextGraph, objectId, above);
      }
    }
    const currentHash = graph.getNodes().length > 0 ? hashLayerGraph(graph) : undefined;
    const expectedHash = nextGraph.getNodes().length > 0 ? hashLayerGraph(nextGraph) : undefined;
    if (currentHash === expectedHash) return false;
    for (const objectId of graph.getNodes()) {
      if (nextGraph.hasNode(objectId)) continue;
      const covered = boardCore.getObjectCoverChunks(objectId);
      covered?.delete(chunkId);
      if (covered?.size === 0) boardCore.unsetObjectCoverChunks(objectId);
    }
    manager.staticGraph = nextGraph;
    manager.syncCoverIndexFromGraph();
    affectedChunks.add(chunk);
    return true;
  }

  /**
   * 在区块元数据加载后应用延期层序修复
   * @param {number} chunkId - 区块 id
   * @returns {void}
   * @private
   */
  #repairPendingLayerForChunk(chunkId) {
    if (!this.#pendingLayerRepairs.has(chunkId)) return;
    const affectedChunks = new Set();
    const changed = this.#reconcileLayerFromProjection(
      chunkId,
      this.#pendingLayerRepairs.get(chunkId),
      affectedChunks,
      false,
      this.#uncommittedLocalObjectIds(),
    );
    if (!changed) return;
    this.refreshMaterializedProjection({ chunkIds: [chunkId] });
    this.#boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    this.#boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
  }

  /**
   * 按薄引用从 BoardCore.blobStore 解析完整对象快照
   * @param {import("../hit/blob-store.js").ObjectBlobRef} [ref] - 轻量对象引用
   * @returns {Object|undefined}
   * @private
   */
  #resolveBlob(ref) {
    if (!ref || typeof ref.hash !== "string") return undefined;
    return this.#boardCore.blobStore.get(ref.hash);
  }

  /**
   * 按应然投影调和单个对象
   * @param {string} id - 对象 id
   * @param {{location: "objects"|"trash"|"absent", ref?: import("../hit/blob-store.js").ObjectBlobRef, data?: Object, chunks?: Array}} expected - 应然投影
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合
   * @param {boolean} [deferNonresident=true] - 是否允许延期未驻留对象
   * @returns {boolean} 是否实际修改了活体或 trash
   * @private
   */
  #reconcileObjectFromProjection(id, expected, affectedChunks, deferNonresident = true) {
    const boardCore = this.#boardCore;
    const live = boardCore.getObjectById(id);
    const expectedRef =
      expected.ref ??
      (expected.data ? summarizeSnapshotRef(expected.data) : undefined);
    const expectedData =
      expected.data ?? (expectedRef ? this.#resolveBlob(expectedRef) : undefined);
    if (deferNonresident && expected.location === "objects" && !live) {
      let deferMissing = boardCore.isObjectLegallyUnloaded(id);
      if (boardCore.trash.has(id) && !boardCore.memoryMode()) {
        const covered = new Set(boardCore.getObjectCoverChunks(id) ?? []);
        if (covered.size === 0) {
          const rect = getSerializedObjectWorldRect(expectedRef ?? expectedData);
          if (rect) {
            for (const chunkId of ChunkObjectManager.calculateCoveredChunkIdsForRange(
              rect,
              boardCore.width,
              boardCore.height,
            )) {
              covered.add(chunkId);
            }
          }
        }
        deferMissing = covered.size > 0 && [...covered].every((chunkId) => {
          const chunk = boardCore.getChunkById(chunkId);
          return !chunk?.isLoad || chunk.isTempLoad;
        });
      }
      if (deferMissing) {
        if (expectedRef) boardCore.setObjectBlobHash(id, expectedRef.hash);
        this.#pendingObjectRepairs.set(id, expected);
        return false;
      }
    }
    this.#pendingObjectRepairs.delete(id);
    let changed = false;
    if (expected.location === "objects") {
      if (expectedRef) boardCore.setObjectBlobHash(id, expectedRef.hash);
      if (live && expectedRef && computeBlobHash(live.serialize()) === expectedRef.hash) {
        if (boardCore.trash.delete(id)) changed = true;
        return changed;
      }
      if (!expectedData) {
        // 载荷尚未到达本端 BlobStore 时保持待补齐状态，不误删已有对象
        this.#pendingObjectRepairs.set(id, expected);
        return false;
      }
      if (live) {
        const previousCoverChunks = new Set(boardCore.getObjectCoverChunks(id) ?? []);
        this.#collectObjectChunks(live, affectedChunks);
        live.property = { ...expectedData.property };
        live.data = {};
        this.#applyObjectPatch(live, expectedData);
        this.#collectObjectChunks(live, affectedChunks);
        this.#syncObjectChunkMembership(live, affectedChunks, previousCoverChunks);
        if (boardCore.activeObjectManager.isActive(id) && this.#chooseSnapshots.has(id)) {
          this.#chooseSnapshots.set(id, cloneSnapshot(expectedData));
        }
        this.#markRemoteChoicesDirtyIfRemoteActive(id);
      } else {
        this.#addObjectEffect({ objectId: id, data: expectedData, ref: expectedRef }, affectedChunks);
      }
      boardCore.trash.delete(id);
      return true;
    }
    if (expected.location === "trash") {
      if (live) {
        this.#removeObjectEffect(id, affectedChunks);
        changed = true;
      }
      boardCore.deleteObjectBlobHash(id);
      const current = boardCore.trash.get(id);
      const normalizedChunks = normalizeLayerEdgeChunks(expected.chunks) ?? [];
      const currentHash = current?.ref?.hash ?? (current?.data ? computeBlobHash(current.data) : null);
      if (
        current &&
        expectedRef &&
        currentHash === expectedRef.hash &&
        canonicalJson(normalizeLayerEdgeChunks(current.chunks) ?? []) ===
          canonicalJson(normalizedChunks)
      ) {
        return changed;
      }
      boardCore.trash.set(id, {
        ref: expectedRef,
        ...(expectedData ? { data: expectedData } : {}),
        chunks: normalizedChunks,
      });
      return true;
    }
    if (live) {
      this.#removeObjectEffect(id, affectedChunks);
      changed = true;
    }
    boardCore.deleteObjectBlobHash(id);
    if (boardCore.trash.delete(id)) changed = true;
    return changed;
  }

  /**
   * 在区块 FULL 加载后应用延期对象修复
   * @param {number} chunkId - 区块 id
   * @returns {void}
   * @private
   */
  #repairPendingObjectsForChunk(chunkId) {
    if (this.#pendingObjectRepairs.size === 0) return;
    const boardCore = this.#boardCore;
    const chunk = boardCore.chunkLoaded.get(chunkId)?.chunk;
    if (!chunk?.isLoad || chunk.isTempLoad) return;
    const affectedChunks = new Set();
    const repairedIds = [];
    for (const [id, expected] of this.#pendingObjectRepairs) {
      const covered = new Set(boardCore.getObjectCoverChunks(id) ?? []);
      if (!covered.has(chunkId) && expected.location === "objects") {
        const rect = getSerializedObjectWorldRect(expected.ref ?? expected.data);
        if (rect) {
          for (const coveredId of ChunkObjectManager.calculateCoveredChunkIdsForRange(
            rect,
            boardCore.width,
            boardCore.height,
          )) {
            covered.add(coveredId);
          }
        }
      }
      if (!covered.has(chunkId)) continue;
      if (this.#reconcileObjectFromProjection(id, expected, affectedChunks, false)) {
        repairedIds.push(id);
      } else {
        this.#pendingObjectRepairs.delete(id);
      }
    }
    if (repairedIds.length > 0) {
      this.refreshMaterializedProjection({ objectIds: repairedIds });
      boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
    }
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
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
   * 按区块查询对象 id
   * @param {number[]} chunkIds - 区块 id 列表
   * @returns {string[]} 对象 id 列表
   */
  queryChunkObjects(chunkIds) {
    const boardCore = this.getBoardCore();
    const ids = Array.isArray(chunkIds) ? chunkIds : [];
    const seen = new Set();

    for (const chunkId of ids) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk?.objectManager?.staticGraph) continue;
      for (const objectId of chunk.objectManager.staticGraph.getNodes()) {
        seen.add(objectId);
      }
    }

    return [...seen];
  }

  /**
   * 在合并视图上执行命中查询
   * @param {import("../range/range.js").Range | import("../types/types.js").Rect} range - 命中范围
   * @param {string} [mode] - 命中模式
   * @returns {Promise<string[]>} 命中的 objectId 列表
   */
  async hitTest(range, mode) {
    const boardCore = this.getBoardCore();

    let queryRange;
    if (range instanceof RectangleRange) {
      queryRange = range;
    } else if (typeof range?.left === "number") {
      queryRange = RectangleRange.fromRectLike(range);
    } else {
      queryRange = range;
    }
    if (!queryRange) return [];

    return this.#collectHitObjects(boardCore, queryRange);
  }

  /**
   * 收集与查询范围相交的对象 id
   * @description
   * 若查询范围覆盖未加载或仅临时加载的区块，会先 FullLoad 使对象实例就绪，
   * 执行命中检测后销毁 loader 释放引用。
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {RectangleRange} queryRange - 查询范围
   * @returns {Promise<string[]>} 命中的对象 id 列表
   * @private
   */
  async #collectHitObjects(boardCore, queryRange) {
    let chunkIds;
    let loader;
    if (
      boardCore.width > 0 &&
      boardCore.height > 0 &&
      typeof queryRange.left === "number"
    ) {
      chunkIds = ChunkObjectManager.calculateCoveredChunkIdsForRange(
        queryRange,
        boardCore.width,
        boardCore.height,
      );
      const chunksToLoad = [...chunkIds]
        .map((id) => boardCore.getChunkById(id))
        .filter((chunk) => chunk && (chunk.isTempLoad || !chunk.isLoad));

      if (chunksToLoad.length > 0) {
        loader = await boardCore.loadChunksAndWaitComplete(
          chunksToLoad,
          `hit-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        );
      }
    }

    const hits = this.#runHitTest(boardCore, queryRange, chunkIds);
    loader?.destroy(300);
    return hits;
  }

  /**
   * 在当前已加载对象中执行命中检测
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {RectangleRange} queryRange - 查询范围
   * @param {Set<number>} [chunkIds] - 查询范围覆盖的区块 id 集合，用于粗筛
   * @returns {string[]}
   * @private
   */
  #runHitTest(boardCore, queryRange, chunkIds) {
    const hits = [];

    for (const [objectId] of boardCore.objectLoaded) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;

      if (chunkIds) {
        const coverChunks = boardCore.getObjectCoverChunks(objectId);
        if (coverChunks && !this.#chunkSetsOverlap(coverChunks, chunkIds)) {
          continue;
        }
      }

      const worldRange = obj.getRange()?.withPosition(obj.position);
      if (!worldRange) continue;

      if (intersectsRanges(worldRange, queryRange)) {
        hits.push(objectId);
      }
    }

    return hits;
  }

  /**
   * 判断两个区块 id 集合是否有交集
   * @param {Set<number>} a - 集合 a
   * @param {Set<number>} b - 集合 b
   * @returns {boolean}
   * @private
   */
  #chunkSetsOverlap(a, b) {
    const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
    for (const id of smaller) {
      if (larger.has(id)) return true;
    }
    return false;
  }

  /**
   * 开启一个超分子
   * @description 开启期间指定该 key 的增加节点类提交即时物化上链（记录携带 supraId）；
   * endSupra(key) 追加 close-supra 记录，聚合撤销按 supraId 展开全部成员。
   * 未指定 key 的提交永远独立成录。谁开启谁关闭。
   * @param {string} key - 超分子 key（调用方提供的会话标识，可跨通道序列化）
   * @returns {void}
   */
  beginSupra(key) {
    this.#assertWriteAllowed();
    this.#boardCore.hitCommitter.beginSupra(key);
  }

  /**
   * 闭合一个超分子：先闭合其下未闭合的分子（endMol 物化），再追加 close-supra 记录
   * @param {string} key - 超分子 key
   * @returns {void}
   */
  endSupra(key) {
    this.#assertWriteAllowed();
    // 防御 RPC 乱序：amend 流先于闭合记录定稿
    for (const [molId, mol] of [...this.#mols]) {
      if (mol.supraKey === key) {
        this.endMol(molId);
      }
    }
    this.#boardCore.hitCommitter.endSupra(key);
  }

  /**
   * 中止一个超分子：丢弃其下未闭合分子（还原实例），并逐个撤销仍参与投影的已物化成员
   * @description 异常路径语义（组件卸载等）：产生撤销动作；没有活动成员可撤销时
   * 退化为纯句柄清理，不产生任何记录。
   * @param {string} key - 超分子 key
   * @returns {void}
   */
  abortSupra(key) {
    this.#assertWriteAllowed();
    for (const [molId, mol] of [...this.#mols]) {
      if (mol.supraKey === key) {
        this.abortMol(molId);
      }
    }
    const supraId = this.#boardCore.hitCommitter.abortSupra(key);
    const operationSet = this.#currentHistoryOperationSet();
    const active = resolveOperationActivation(operationSet, this.#boardCore.operationLog);
    const records = operationSet.ids()
      .map((id) => this.#boardCore.operationLog.get(id))
      .filter(Boolean)
      .sort(compareRecords);
    for (const record of records.reverse()) {
      if (record.supraId === supraId && active.get(record.id) === true) {
        this.#undoCore(record.id);
      }
    }
  }

  /**
   * 内部匿名超分子序号
   * @type {number}
   * @private
   */
  #internalSupraSeq = 0;

  /**
   * 开启一个内部匿名超分子并返回其 key
   * @description 单次复合调用（提交/删除/擦除等）的内部成组用，调用方在 finally 中闭合。
   * @returns {string} 内部超分子 key
   * @private
   */
  #beginInternalSupra() {
    this.#internalSupraSeq += 1;
    const key = `__board/${this.#internalSupraSeq}`;
    this.#boardCore.hitCommitter.beginSupra(key);
    return key;
  }

  /**
   * 执行撤销
   * @description 拖动中撤销先闭合本端全部未闭合分子（endMol 物化后再撤，所有操作都有记录）；
   * Undo 指向目标操作或 supraId，激活效果由目标事件流决定并增量反映到白板。
   * @param {string} [targetNodeId] - 显式撤销目标操作 id；缺省时取本端来源最近的活动操作（各撤各的）
   * @returns {{ undone: boolean, targetNodeId: ?string, forcedEndMolIds: string[] }} 撤销结果（含被强制闭合的分子 id 列表）
   */
  undo(targetNodeId) {
    this.#assertWriteAllowed();
    const forcedEndMolIds = [];
    for (const molId of [...this.#mols.keys()]) {
      if (this.endMol(molId)) {
        forcedEndMolIds.push(molId);
      }
    }
    return { ...this.#undoCore(targetNodeId), forcedEndMolIds };
  }

  /**
   * 撤销核心：按目标事件流记录撤销并更新白板效果
   * @description 缺省各撤各的：目标为本端来源最近的活动操作，与全局记录排序末端无关。
   * 显式传 targetNodeId 可撤任意仍参与投影的操作。
   * @param {string} [targetNodeId] - 显式撤销目标操作 id
   * @returns {{ undone: boolean, targetNodeId: ?string }} 撤销结果
   * @private
   */
  #undoCore(targetNodeId) {
    const boardCore = this.#boardCore;
    const operationSet = this.#currentHistoryOperationSet();
    const active = resolveOperationActivation(operationSet, boardCore.operationLog);
    const targetId = this.#resolveHistoryUndoTarget(targetNodeId, active);
    if (targetId === null) {
      return { undone: false, targetNodeId: null };
    }
    const target = boardCore.operationLog.get(targetId);
    const close = target?.supraId
      ? boardCore.operationLog.getSupraClose(target.supraId)
      : null;
    const hasClosedSupra = close !== null && operationSet.has(close.id);
    if (hasClosedSupra) {
      boardCore.hitCommitter.commitUndo({ targetSupraId: target.supraId });
    } else if (target?.molId) {
      boardCore.hitCommitter.commitUndo({
        targetOperationIds: boardCore.operationLog.getMoleculeMembers(target.molId).map((record) => record.id),
      });
    } else {
      boardCore.hitCommitter.commitUndo({ targetOperationIds: [targetId] });
    }
    this.#flushRemoteChoicesNotification();
    return { undone: true, targetNodeId: targetId };
  }

  /**
   * 解析历史撤销目标
   * @param {?string} targetNodeId - 显式目标操作 id
   * @param {Map<string, boolean>} active - active 状态表
   * @returns {?string} 目标操作 id
   * @private
   */
  #resolveHistoryUndoTarget(targetNodeId, active) {
    if (targetNodeId !== undefined && targetNodeId !== null) {
      return active.get(targetNodeId) === true ? targetNodeId : null;
    }
    const source = this.#boardCore.hitCommitter.source;
    const operationSet = this.#currentHistoryOperationSet();
    const records = operationSet.ids()
      .map((id) => this.#boardCore.operationLog.get(id))
      .filter(Boolean)
      .sort(compareRecords);
    for (const record of records.reverse()) {
      if (
        record.source === source &&
        WHITEBOARD_OPERATION_TYPES.includes(record.type) &&
        active.get(record.id) === true
      ) {
        return record.id;
      }
    }
    return null;
  }

  /**
   * 获取当前写入版本的完整操作集
   * @returns {PersistentOperationSet} 当前操作集
   * @private
   */
  #currentHistoryOperationSet() {
    return this.#historyCursor.getOperationSet();
  }

  /**
   * 按对象当前几何同步覆盖区块索引
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
   * @returns {void}
   * @private
   */
  #syncObjectCoverChunks(obj) {
    let rect;
    try {
      rect = getObjectWorldRect(obj);
    } catch {
      // 初始空点列等未就绪几何暂不建立覆盖索引
      this.#boardCore.unsetObjectCoverChunks(obj.id);
      return;
    }
    if (!rect) {
      this.#boardCore.unsetObjectCoverChunks(obj.id);
      return;
    }
    this.#boardCore.setObjectCoverChunks(
      obj.id,
      ChunkObjectManager.calculateCoveredChunkIdsForRange(
        rect,
        this.#boardCore.width,
        this.#boardCore.height,
      ),
    );
  }

  /**
   * 收集对象覆盖的已加载区块（渲染失效用）
   * @param {import("../objects/basic-obj.js").BasicObject} object - 对象实例
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #collectObjectChunks(object, affectedChunks) {
    const boardCore = this.#boardCore;
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    const rect = getObjectWorldRect(object);
    if (!rect) return;
    const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    for (const chunkId of covered) {
      const chunk = boardCore.getChunkById(chunkId);
      if (chunk) {
        affectedChunks.add(chunk);
      }
    }
  }

  /**
   * 同步对象的区块归属（远端修改/逆放跨区块移动时调用）
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例（补丁已应用）
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {Set<number>} [previousCoverChunks] - 补丁前的覆盖区块集合（缺省读当前覆盖索引）
   * @returns {void}
   * @private
   *
   * @description
   * 按对象当前几何重算覆盖区块，与覆盖索引（权威副本）比较后迁移静态图节点：
   * 退出不再覆盖的区块、加入新覆盖的区块（below 取相交节点，与增加对象效果同款）。
   * AOM 成员的归属由 AOM 自己管理，不在此同步。
   */
  #syncObjectChunkMembership(obj, affectedChunks, previousCoverChunks = null) {
    const boardCore = this.#boardCore;
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    if (boardCore.activeObjectManager.has(obj.id)) return;
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    const next = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    if (next.size === 0) return;
    const prev = previousCoverChunks ?? boardCore.getObjectCoverChunks(obj.id) ?? new Set();
    for (const chunkId of prev) {
      if (next.has(chunkId)) continue;
      const chunk = boardCore.getChunkById(chunkId);
      if (chunk?.objectManager?.staticGraph?.hasNode(obj.id)) {
        chunk.removeObject(obj.id);
        affectedChunks.add(chunk);
      }
    }
    for (const chunkId of next) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk) continue;
      const graph = chunk.objectManager?.staticGraph;
      if (graph?.hasNode(obj.id)) continue;
      const below = graph
        ? graph.getNodes().filter((nodeId) => {
            const nodeRect = getObjectWorldRect(boardCore.getObjectById(nodeId));
            return nodeRect && intersectsRanges(rect, nodeRect);
          })
        : [];
      chunk.addObject(obj, below, []);
      boardCore.registerObjectInstance(obj);
      affectedChunks.add(chunk);
    }
    // chunk.removeObject 会顺带清掉覆盖索引条目，统一在最后重写
    boardCore.setObjectCoverChunks(obj.id, next);
  }

  /**
   * 增加对象效果：重建实例并写入覆盖区块
   * @description 层位边以记录为准（发送端提交时刻的实际写边，含橡皮分裂的层位继承）；
   * 旧记录未携带时回退几何派生——按后到者居上写入相交区块。
   * @param {Object} payload - 增加对象分子载荷
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #addObjectEffect(payload, affectedChunks) {
    const boardCore = this.#boardCore;
    if (boardCore.getObjectById(payload.objectId)) return;
    const snapshot = this.#resolveBlob(payload.ref);
    if (!snapshot) return;
    let obj;
    try {
      obj = deserialize(snapshot);
    } catch (error) {
      // 毒记录降级：记录已入日志即视为接入完成，不可反序列化的载荷跳过效果并告警留痕；
      // 不抛出——协调器捕获重试会对已入日志的记录再 append，造成「id 序号不连续」死循环
      console.warn(
        `[board-api] 跳过不可反序列化的增加对象载荷（${String(payload.objectId)}）：${error?.message ?? error}`,
      );
      return;
    }
    const ref = payload.ref ?? boardCore.blobStore.put(snapshot);
    boardCore.setObjectBlobHash(obj.id, ref.hash);
    boardCore.registerObjectInstance(obj);
    // 不变量：对象在垍即无 trash 条目（重放/重插入自愈僵尸条目）
    boardCore.trash.delete(payload.objectId);
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    this.#collectObjectChunks(obj, affectedChunks);
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    boardCore.setObjectCoverChunks(obj.id, covered);
    if (payload.chunks !== undefined) {
      // 节点先按覆盖区块就位（不设边），层位边以记录为准
      for (const chunkId of covered) {
        const chunk = boardCore.getChunkById(chunkId);
        if (!chunk) continue;
        chunk.addObject(obj);
      }
      this.#applyRecordedLayerEdges(payload.objectId, payload.chunks, affectedChunks);
      // 缝合：此刻在册但记录时刻不在静态图的相交对象（trash 中或会话中），新对象居上
      this.#stitchUnrecordedIntersections(obj, payload.chunks, affectedChunks, "above");
      return;
    }
    for (const chunkId of covered) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk) continue;
      const graph = chunk.objectManager?.staticGraph;
      const below = graph
        ? graph.getNodes().filter((nodeId) => {
          const nodeRect = getObjectWorldRect(boardCore.getObjectById(nodeId));
          return nodeRect && intersectsRanges(rect, nodeRect);
        })
        : [];
      chunk.addObject(obj, below, []);
    }
  }

  /**
   * 静默移除对象（不产生记录）
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #removeObjectEffect(objectId, affectedChunks) {
    const boardCore = this.#boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (obj) {
      this.#collectObjectChunks(obj, affectedChunks);
    }
    this.#chooseSnapshots.delete(objectId);
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
        chunk.removeObject(objectId);
      }
    }
    const aom = boardCore.activeObjectManager;
    if (aom.onLayer.get(objectId)) {
      aom.removeObjectFromLayer(objectId);
      aom.unregisterTrackedActiveObject(objectId);
    }
    if (aom.isRemoteActive(objectId)) {
      aom.revokeRemoteActive(objectId);
      this.#remoteChoicesDirty = true;
      this.#remoteChoicesDirtyIds.add(objectId);
    }
    boardCore.objectLoaded.delete(objectId);
    this.#pendingObjectCreations.delete(objectId);
    boardCore.unsetObjectCoverChunks(objectId);
    boardCore.markObjectRemoved(objectId);
  }

  /**
   * 将修改快照滚入 trash 条目
   * @param {string} objectId - 对象 id
   * @param {Object} [snapshot] - 全量快照（after 或 before）
   * @returns {boolean} 是否写入了 trash 快照
   * @private
   *
   * @description
   * 对象在 trash 中时修改效果不落活对象而落 trash 快照：乱序下先删后改的场景恢复时与链上重放一致。
   */
  #patchTrashSnapshot(objectId, snapshot) {
    const entry = this.#boardCore.trash.get(objectId);
    if (!entry || snapshot === undefined || snapshot === null) return false;
    entry.data = JSON.parse(JSON.stringify(snapshot));
    return true;
  }

  /**
   * 删除对象效果：以记录载荷重建 trash 条目并移除对象
   * @param {Object} payload - 删除载荷（chunkId/objectId/data/chunks）
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   *
   * @description
   * trash 条目以记录携带的作者端快照与层位边为准，各端重建结果一致；本地路径已建条目时跳过。
   */
  #deleteObjectEffect(payload, affectedChunks) {
    const boardCore = this.#boardCore;
    if (!boardCore.trash.has(payload.objectId)) {
      const data = this.#resolveBlob(payload.ref);
      const ref = payload.ref;
      boardCore.trash.set(payload.objectId, {
        ref,
        ...(data ? { data } : {}),
        // 层位边统一为数组形态（与本地删除路径的 trash 条目一致，状态校验和跨端可比）
        chunks: (payload.chunks ?? []).map((entry) => ({
          chunkId: entry.chunkId,
          below: [...(entry.below ?? [])],
          above: [...(entry.above ?? [])],
        })),
      });
    }
    boardCore.deleteObjectBlobHash(payload.objectId);
    this.#removeObjectEffect(payload.objectId, affectedChunks);
  }

  /**
   * 应用记录携带的层位边（after 语义）
   * @description 清主体在各记录区块的旧边，按记录写回（过滤已不存在的节点）——
   * 重放/远端/重做的层位效果以记录为准，不经本地几何重算：复制的是效果而非重执行。
   * 写边时同步对象覆盖索引；记录区块未加载时告警并跳过（加载后由后续对账收敛）。
   * @param {string} objectId - 对象 id
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #applyRecordedLayerEdges(objectId, chunksEntries, affectedChunks) {
    const boardCore = this.#boardCore;
    const touchedChunkIds = new Set();
    for (const entry of chunksEntries ?? []) {
      const chunkId = Number(entry.chunkId);
      const chunk = boardCore.getChunkById(chunkId);
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph) {
        console.warn(
          `[board-api] 层位边目标区块未加载，已跳过：对象 ${objectId}，区块 ${String(entry.chunkId)}`,
        );
        continue;
      }
      applyRecordedLayerEdges(graph, objectId, entry);
      touchedChunkIds.add(chunk.id);
      affectedChunks?.add(chunk);
    }
    if (touchedChunkIds.size > 0) {
      const coveredChunkIds = boardCore.getObjectCoverChunks(objectId);
      const nextChunkIds = new Set(coveredChunkIds ?? []);
      for (const chunkId of touchedChunkIds) {
        nextChunkIds.add(chunkId);
      }
      boardCore.setObjectCoverChunks(objectId, nextChunkIds);
    }
  }

  /**
   * 缝合记录之外的相交对象（后到者居上）
   * @description 记录时刻不在静态图中的对象（trash 中或会话中）不可能出现在记录的层位边里；
   * 它们与主体的相对方位按「后到者居上」补齐：较晚物化的一方居上。
   * AOM 成员的层位边由其自身会话的记录管理，不参与缝合。
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 主体对象实例
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 记录携带的层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @param {"above"|"below"} position - 主体相对缝合对象的方位：正放新增为 above（新对象居上），历史恢复为 below
   * @returns {void}
   * @private
   */
  #stitchUnrecordedIntersections(obj, chunksEntries, affectedChunks, position) {
    const boardCore = this.#boardCore;
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    const aom = boardCore.activeObjectManager;
    for (const entry of chunksEntries ?? []) {
      const chunk = boardCore.getChunkById(Number(entry.chunkId));
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph) {
        console.warn(
          `[board-api] 缝合目标区块未加载，已跳过：对象 ${obj.id}，区块 ${String(entry.chunkId)}`,
        );
        continue;
      }
      if (!graph.hasNode(obj.id)) continue;
      const candidates = [];
      for (const nodeId of graph.getNodes()) {
        if (nodeId === obj.id || aom.has(nodeId)) continue;
        const nodeObj = boardCore.getObjectById(nodeId);
        if (!nodeObj) {
          console.warn(
            `[board-api] 缝合时相交对象不可用，已跳过：主体 ${obj.id}，对象 ${nodeId}`,
          );
          continue;
        }
        const nodeRect = getObjectWorldRect(nodeObj);
        if (!nodeRect || !intersectsRanges(rect, nodeRect)) continue;
        candidates.push(nodeId);
      }
      if (stitchUnrecordedEdges(graph, obj.id, entry, candidates, position).size > 0) {
        affectedChunks?.add(chunk);
      }
    }
  }

  /**
   * 恢复历史层位边并缝合（before 语义）
   * @description 写回记录边后，对不在记录中的当前相交对象补「主体居下」边——
   * 这些对象在该历史时刻之后物化，按后到者居上缝合。
   * @param {string} objectId - 对象 id
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #restoreRecordedLayerEdges(objectId, chunksEntries, affectedChunks) {
    const boardCore = this.#boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (!obj) return;
    this.#applyRecordedLayerEdges(objectId, chunksEntries, affectedChunks);
    this.#stitchUnrecordedIntersections(obj, chunksEntries, affectedChunks, "below");
  }

  /**
   * 从回收站恢复被删除的对象及其层位边
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #restoreDeletedObjectEffect(objectId, affectedChunks) {
    const boardCore = this.#boardCore;
    const entry = boardCore.trash.get(objectId);
    if (!entry || boardCore.getObjectById(objectId)) return;
    const data = entry.data ?? this.#resolveBlob(entry.ref);
    if (!data) return;
    let obj;
    try {
      obj = deserialize(data);
    } catch (error) {
      // 与 #addObjectEffect 同款降级：毒快照跳过效果并告警，不阻断日志回放
      console.warn(
        `[board-api] 跳过不可反序列化的回收站快照（${objectId}）：${error?.message ?? error}`,
      );
      return;
    }
    const ref = entry.ref ?? boardCore.blobStore.put(data);
    boardCore.setObjectBlobHash(obj.id, ref.hash);
    boardCore.registerObjectInstance(obj);
    this.#collectObjectChunks(obj, affectedChunks);
    // 恢复删除时刻的层位边；删除窗口期创建（或当时仍在会话中）的相交对象按后到者居上缝合
    this.#restoreRecordedLayerEdges(objectId, entry.chunks, affectedChunks);
    boardCore.trash.delete(objectId);
  }

  /**
   * 进入动态图效果：对象成为活动对象
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {string} [source] - 记录来源；与本端不同则登记远程活动而非本地活动
   * @param {string} [choice] - 记录携带的命名选择名；缺省为匿名选择
   * @returns {void}
   * @private
   */
  #enterAomEffect(objectId, affectedChunks, source, choice) {
    const boardCore = this.#boardCore;
    const obj = boardCore.getObjectById(objectId);
    const aom = boardCore.activeObjectManager;
    // 远程 choose：登记远程活动（锁定 + 可见），不进本地活动集
    if (source !== undefined && source !== boardCore.hitCommitter.source) {
      aom.applyRemoteChoose([objectId], source, choice);
      this.#remoteChoicesDirty = true;
      this.#remoteChoicesDirtyIds.add(objectId);
      if (obj) this.#collectObjectChunks(obj, affectedChunks);
      return;
    }
    if (!obj || aom.isActive(objectId)) return;
    this.#collectObjectChunks(obj, affectedChunks);
    // 回放再激活（撤销 unchoose / 重做 choose）补捕选择前快照：快照在 commit/discard
    // 时已删除，缺失会让后续 commitObjects 抛错；须在 add 前判断（add 后对象离开静态图）。
    // 仅缺失时补捕：重做 choose 时原快照仍有效（首次选择时刻的状态），不得覆盖
    if (
      hasStaticBoardObject(boardCore, objectId) &&
      !this.#chooseSnapshots.has(objectId)
    ) {
      this.#chooseSnapshots.set(objectId, cloneSnapshot(obj.serialize()));
    }
    // 本地选择优先：撤销该对象的远程活动登记（并发 choose 冲突按链序收敛）
    aom.revokeRemoteActive(objectId);
    aom.add(new Set([obj]));
    // 回放恢复本地命名选择标签（匿名选择不记 choice，落匿名桶）
    aom.assignLocalChoice([objectId], choice ?? ANONYMOUS_CHOICE_NAME);
  }

  /**
   * 离开动态图效果：对象退出活动状态
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {string} [source] - 记录来源；与本端不同则注销远程活动登记
   * @returns {void}
   * @private
   */
  #leaveAomEffect(objectId, affectedChunks, source) {
    const boardCore = this.#boardCore;
    const obj = boardCore.getObjectById(objectId);
    const aom = boardCore.activeObjectManager;
    // 远程 unchoose：注销远程活动登记（按来源与对象完备，无需指定 choice）
    if (source !== undefined && source !== boardCore.hitCommitter.source) {
      aom.applyRemoteUnchoose([objectId], source);
      this.#remoteChoicesDirty = true;
      this.#remoteChoicesDirtyIds.add(objectId);
      if (obj) this.#collectObjectChunks(obj, affectedChunks);
      return;
    }
    if (!obj || !aom.has(objectId)) return;
    this.#collectObjectChunks(obj, affectedChunks);
    aom.discard(new Set([obj]));
  }

  /**
   * 执行重做
   * @description 从目标事件流解析本端可重做的撤销，无可重做时不发记录；
   * Redo 携带目标撤销 id，各端按相同事件流求值，目标对象操作恢复参与投影。
   * @returns {{ redone: boolean, targetNodeId: ?string }} 重做结果
   */
  redo() {
    this.#assertWriteAllowed();
    const boardCore = this.#boardCore;
    const registry = resolveUndoRegistry(this.#currentHistoryOperationSet(), boardCore.operationLog);
    const source = boardCore.hitCommitter.source;
    const candidates = [...registry.entries()]
      .filter(([, state]) => state.source === source && state.effective && !state.redone && !state.washed)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const target = candidates.at(-1);
    if (target === undefined) {
      return { redone: false, targetNodeId: null };
    }
    const [targetUndoId, state] = target;
    boardCore.hitCommitter.commitRedo({ targetUndoId });
    this.#flushRemoteChoicesNotification();
    return { redone: true, targetNodeId: state.targets[0] ?? null };
  }

  /**
   * 应用远端到达的分子操作记录
   * @description 同步插件的入口：先校验/去重并注入可选快照字典、确保记录点名的区块共驻留，
   * 再追加到 OperationLog。HistoryGraph、FollowGroupRegistry、当前 cursor 与投影按追加顺序
   * 更新当前组白板，目标事件的反向索引负责唤醒迟到 Undo/Redo 的关联记录。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Object} [options] - 可选参数
   * @param {Record<string, Object>|Map<string, Object>|Iterable<[string, Object]>} [options.blobs] - 随记录附带的快照映射
   * @returns {Promise<{ applied: number }>} 应用条数
   */
  async applyRemoteOperations(records, options = {}) {
    const list = this.#filterIncomingRecords(records);
    if (options?.blobs !== undefined) {
      this.#boardCore.blobStore.ingestObjectMap(options.blobs);
    }
    const release = await this.#ensureRecordsCoResident(list);
    try {
      return this.#applyIncomingRecords(list);
    } finally {
      release?.();
    }
  }

  /**
   * 校验远端记录并过滤已存在的重复项
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {import("../hit/operation.js").OperationRecord[]} 待写入记录
   * @private
   */
  #filterIncomingRecords(records) {
    const log = this.#boardCore.operationLog;
    const input = Array.isArray(records) ? records : [];
    const list = [];
    const stagedHistory = this.#historyGraph.clone();
    for (const record of input) {
      const errors = validateOperation(record);
      if (errors.length > 0) {
        throw new Error(errors.join("；"));
      }
      const existing = log.get(record.id);
      if (existing !== null) {
        if (!sameOperationRecord(existing, record)) {
          throw new Error(`记录 id 内容冲突：${record.id}`);
        }
        continue;
      }
      stagedHistory.applyRecord(record);
      list.push(record);
    }
    return list;
  }

  /**
   * 零载荷预演远端批次应用后的当前视图活对象终态，仅收集最终真正需要拉取的 blob 哈希
   * @description 跳过历史被覆盖快照、已删除/trash 对象、已撤销缺席对象与其他组记录；
   * 当 BoardCore.lazyRemoteBlobs 开启时，进一步只拉取覆盖了已 FULL 驻留视口区块的活对象快照。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 待接入远端记录
   * @returns {Set<string>} 需要立刻补齐的 blob 哈希集合
   * @private
   */
  #collectRequiredBatchBlobHashes(records) {
    const boardCore = this.#boardCore;
    const log = boardCore.operationLog;
    const incomingById = new Map();
    for (const record of records) incomingById.set(record.id, record);
    const overlayLog = {
      get: (id) => incomingById.get(id) ?? log.get(id),
      has: (id) => incomingById.has(id) || log.has(id),
      toArray: () => [...log.toArray(), ...records],
      onAppend: () => () => {},
      getSupraIdMembers: (supraId) => {
        const base = log.getSupraIdMembers(supraId);
        const extra = records.filter((record) => record.supraId === supraId);
        return extra.length === 0 ? base : [...base, ...extra];
      },
      getSupraClose: (supraId) =>
        records.find(
          (record) =>
            record.type === OPERATION_TYPES.CLOSE_SUPRA &&
            record.payload?.supraId === supraId,
        ) ?? log.getSupraClose(supraId),
      getSupraMembers: (supraOpId) => {
        const base = log.getSupraMembers(supraOpId);
        const extra = records.filter((record) => record.supraOpId === supraOpId);
        return extra.length === 0 ? base : [...base, ...extra];
      },
    };
    const stagedHistory = this.#historyGraph.clone();
    for (const record of records) {
      stagedHistory.applyRecord(record);
    }
    const stagedRegistry = new FollowGroupRegistry({
      log: overlayLog,
      historyGraph: stagedHistory,
    });
    const stagedCursor = new HistoryCursor({
      historyGraph: stagedHistory,
      registry: stagedRegistry,
      groupId: this.#historyCursor.groupId,
    });
    const targetOpSet = stagedCursor.getOperationSet();
    if (targetOpSet.rootHash === this.#historyCursor.getOperationSet().rootHash) {
      return new Set();
    }
    const projection = new HistoryProjection({
      log: overlayLog,
      width: boardCore.width,
      height: boardCore.height,
    }).project(targetOpSet);
    const snapshot = projection.snapshot();
    const hashes = new Set();
    for (const entry of snapshot.objects ?? []) {
      const hash = entry?.ref?.hash;
      if (!hash || boardCore.blobStore.has(hash)) continue;
      if (boardCore.lazyRemoteBlobs) {
        let covered = null;
        if (boardCore.width > 0 && boardCore.height > 0) {
          try {
            const rect = getSerializedObjectWorldRect(entry.ref);
            if (rect) {
              covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
                rect,
                boardCore.width,
                boardCore.height,
              );
            }
          } catch {
            covered = null;
          }
        }
        if (!covered || covered.size === 0) {
          covered = boardCore.getObjectCoverChunks(entry.id);
        }
        const touchesFullChunk =
          covered !== null &&
          covered !== undefined &&
          [...covered].some((chunkId) => {
            const chunk = boardCore.getChunkById(chunkId);
            return Boolean(chunk?.isLoad && !chunk.isTempLoad);
          });
        if (!touchesFullChunk) continue;
      }
      hashes.add(hash);
    }
    return hashes;
  }

  /**
   * 确保记录点名的区块共驻留并按需补齐终态所需 blob
   * @description 区块级 FullLoad（有驻留缓存时交给缓存），
   * 加载完成后校验重放前置条件，失败时在写日志前抛出。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   * @private
   */
  async #ensureRecordsCoResident(records) {
    if (records.length === 0) return null;
    const boardCore = this.#boardCore;
    const hashes = this.#collectRequiredBatchBlobHashes(records);
    await boardCore.ensureBlobsLoaded(hashes);
    if (boardCore.lazyRemoteBlobs) {
      return null;
    }
    const chunkIds = collectRecordChunkIds(boardCore, records);
    const release = await boardCore.ensureChunksResident(
      [...chunkIds],
      "record-residency",
    );
    try {
      this.#assertRecordsCoResident(records, chunkIds);
    } catch (error) {
      release?.();
      throw error;
    }
    return release;
  }

  /**
   * 校验记录重放的前置驻留条件
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Set<number>} chunkIds - 记录点名的区块 id
   * @returns {void}
   * @throws {Error} 区块未能共驻留，或纯应用批次的 MODIFY 目标不可达时抛出
   * @private
   */
  #assertRecordsCoResident(records, chunkIds) {
    const boardCore = this.#boardCore;
    for (const chunkId of chunkIds) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk?.objectManager?.staticGraph) {
        throw new Error(`远端回放前区块 ${chunkId} 未能共驻留`);
      }
    }

    const hasStateTransition = records.some(
      (record) =>
        record.type === OPERATION_TYPES.UNDO ||
        record.type === OPERATION_TYPES.REDO ||
        record.type === OPERATION_TYPES.RESTORE_VERSION,
    );
    if (hasStateTransition) return;

    const addedObjectIds = new Set();
    for (const record of records) {
      const objectId = record?.payload?.objectId;
      if (record.type === OPERATION_TYPES.ADD_OBJECT) {
        if (typeof objectId === "string") addedObjectIds.add(objectId);
        continue;
      }
      if (record.type !== OPERATION_TYPES.MODIFY_OBJECT) continue;
      if (typeof objectId !== "string" || addedObjectIds.has(objectId)) {
        continue;
      }
      // 非当前视图的记录只入共享日志、不物化，目标对象无需驻留
      if (!this.#affectsCurrentView(record)) continue;
      if (!boardCore.getObjectById(objectId) && !boardCore.trash.has(objectId)) {
        // restore 基线或撤销可合法使目标对象缺席；投影会忽略作用于缺席对象的 MODIFY
        if (this.#projection.getDerivedObject(objectId).location === "absent") continue;
        throw new Error(
          `远端回放前对象 ${objectId} 既非驻留也不在 trash（区块 ${String(
            record?.payload?.chunkId ?? "?",
          )}）`,
        );
      }
    }
  }

  /**
   * 判断记录是否会物化进当前展示视图
   * @description 只有与当前组相同的记录才物化；其他组记录只入共享日志。
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {boolean} 是否影响当前视图
   * @private
   */
  #affectsCurrentView(record) {
    return record.groupId === this.#historyCursor.groupId;
  }

  /**
   * 将已校验的记录写入日志并应用效果
   * @param {import("../hit/operation.js").OperationRecord[]} list - 待写入记录
   * @returns {{ applied: number }} 应用条数
   * @private
   */
  #applyIncomingRecords(list) {
    const boardCore = this.#boardCore;
    const log = boardCore.operationLog;
    const groups = [];
    const bySupra = new Map();
    for (const record of list) {
      if (record.supraOpId == null) {
        groups.push([record]);
      } else {
        let group = bySupra.get(record.supraOpId);
        if (group === undefined) {
          group = [];
          bySupra.set(record.supraOpId, group);
          groups.push(group);
        }
        group.push(record);
      }
    }
    for (const group of groups) {
      for (const record of group) {
        const errors = log.append(record);
        if (errors.length > 0) {
          throw new Error(errors.join("；"));
        }
        boardCore.hitCommitter.observeRemoteTime(record);
        // 远端 add-object 推进对象 id 计数（单调取大）：
        // 同 source 双写端（GUI 直连 + daemon 托管的 CLI add）各自从计数续号，
        // 不推进则 daemon 侧从 0 分配与 GUI 已创建对象撞号
        if (record.type === "add-object") {
          const objectId = record?.payload?.objectId;
          if (typeof objectId === "string") {
            const slash = objectId.lastIndexOf("/");
            const seq = Number(objectId.slice(slash + 1));
            if (slash > 0 && Number.isInteger(seq)) {
              boardCore.reportObjectIdCounter(objectId.slice(0, slash), seq);
            }
          }
        }
      }
    }
    // 链过渡可能含远程 choose/unchoose 效果：合批冲刷一次变更通知
    this.#flushRemoteChoicesNotification();
    const applied = list.length;
    if (applied > 0) {
      // 远程文档变化：UI 工具凭此清理本地失效选中（幽灵选择）
      this.#boardCore.activityEventBus.emit("hit-changed", {
        time: Date.now(),
      });
    }
    return { applied };
  }

  /**
   * 同步应用远端记录（调用方负责共驻留预热）
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {{ applied: number }} 应用条数
   * @private
   */
  #applyRemoteOperationsCore(records) {
    return this.#applyIncomingRecords(this.#filterIncomingRecords(records));
  }

}

export { BoardApi };
