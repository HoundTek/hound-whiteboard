/**
 * @file Board API 历史导航、分支合并与撤销重做服务
 * @description
 * 封装 BoardApi 的版本预览、分支、建组、合并、跟随、恢复、历史查询以及 undo / redo 逻辑，
 * 持有预览板实例与历史视图签名状态。
 * @module kernel/api/board-api-history
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  OPERATION_TYPES,
  compareRecords,
  WHITEBOARD_OPERATION_TYPES,
  INITIAL_VERSION_ID,
  parseOperationId,
} from "../hit/operation.js";
import { FollowGroupRegistry } from "../hit/follow-group-registry.js";
import { PersistentOperationSet } from "../hit/operation-set.js";
import {
  resolveOperationActivation,
  resolveUndoableActivation,
  resolveUndoRegistry,
} from "../hit/operation-activation.js";
import { BoardCore } from "../board/board-core.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { DirectedGraph } from "../utils/directed-graph.js";
import { canonicalJson } from "../utils/canonical-json.js";
import { computeVersionDepths } from "./version-depth.js";

/**
 * BoardApi 历史导航与撤销重做服务
 * @class
 * @description 由 BoardApi 持有并委托执行历史版本操作与撤销重做。
 * @author Zhou Chenyu
 */
class BoardApiHistoryService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 上一次发出的历史视图签名
   * @type {string}
   * @private
   */
  #lastHistoryViewSignature = "";

  /**
   * 历史预览态只读 BoardCore（非预览态为 null）
   * @type {BoardCore | null}
   * @private
   */
  #previewBoardCore = null;

  /**
   * 本地批量提交的投影调和挂起深度
   * @type {number}
   * @private
   */
  #batchReconcileDepth = 0;

  /**
   * 批量提交期间是否累计了待执行的投影调和
   * @type {boolean}
   * @private
   */
  #pendingBatchReconcile = false;

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
    this.#lastHistoryViewSignature = this.currentHistoryViewSignature();
  }

  /**
   * 在批量提交作用域内执行同步回调，将多条记录触发的投影自愈合并到最外层结束时执行一次
   * @template T
   * @param {() => T} fn - 同步提交回调
   * @returns {T} 回调返回值
   */
  runBatchedCommit(fn) {
    this.#batchReconcileDepth += 1;
    try {
      return fn();
    } finally {
      this.#batchReconcileDepth -= 1;
      if (this.#batchReconcileDepth === 0 && this.#pendingBatchReconcile) {
        this.#pendingBatchReconcile = false;
        this.#host.repairService.reconcileStateFromProjection({ allowOpenMols: true });
      }
    }
  }

  /**
   * 读取当前预览只读 BoardCore（非预览态返回 null）
   * @returns {BoardCore | null}
   */
  get previewBoardCore() {
    return this.#previewBoardCore;
  }

  /**
   * 清除预览态只读 BoardCore
   * @returns {void}
   */
  clearPreviewBoardCore() {
    this.#previewBoardCore = null;
  }

  /**
   * 同步更新最新历史视图签名（不触发视图变更事件）
   * @returns {void}
   */
  syncHistoryViewSignature() {
    this.#lastHistoryViewSignature = this.currentHistoryViewSignature();
  }

  /**
   * 读取并校验历史版本
   * @param {string} versionId - 版本 id
   * @returns {Object} 版本节点
   * @private
   */
  requireHistoryVersion(versionId) {
    const version = this.#host.historyGraph.getVersion(versionId);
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
    const version = this.requireHistoryVersion(versionId);
    return this.#host.historyProjection.project(version.operationSet).snapshot();
  }

  /**
   * 将纯数据快照物化到权威 BoardCore
   * @param {Object} snapshot - 完整快照
   * @param {PersistentOperationSet} [operationSet] - 快照对应的操作集
   * @returns {void}
   * @private
   */
  materializeSnapshot(snapshot, operationSet) {
    const boardCore = this.#host.boardCore;
    const affectedChunks = new Set();
    // 部分驻留下对象可能未加载，但覆盖索引仍是「已知对象」来源；按已知集合清理才能换到别的历史快照
    for (const objectId of boardCore.getKnownObjectIds()) {
      this.#host.removeObjectEffect(objectId, affectedChunks);
    }
    boardCore.trash.clear();
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (!chunk?.objectManager) continue;
      chunk.objectManager.staticGraph = new DirectedGraph();
      chunk.objectManager.syncCoverIndexFromGraph();
      affectedChunks.add(chunk);
    }
    boardCore.restoreSession(snapshot);
    this.#host.projection.restoreDerived(snapshot, operationSet);
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
    boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
  }

  /**
   * 物化当前历史游标对应的完整操作集
   * @returns {void}
   * @private
   */
  #materializeCurrentHistory() {
    const operationSet = this.#host.historyCursor.getOperationSet();
    const snapshot = this.#host.historyProjection.project(operationSet).snapshot();
    this.materializeSnapshot(snapshot, operationSet);
  }


  /**
   * 导出可序列化的本地历史游标状态
   * @returns {{groupId: string, viewCursor: Object, writeParentIds: string[], previewing: boolean}} 游标状态
   * @private
   */
  queryCursorState() {
    const viewCursor = this.#host.historyCursor.getViewCursor();
    return {
      groupId: this.#host.historyCursor.groupId,
      viewCursor: {
        groupId: viewCursor.groupId,
        parentIds: [...viewCursor.parentIds],
        key: viewCursor.key,
        operationSetRoot: viewCursor.operationSetRoot,
      },
      writeParentIds: this.#host.historyCursor.getWriteParentIds(),
      previewing: this.#host.historyCursor.previewing,
    };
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
    await this.#host.boardCore.ensureBlobsLoaded(hashes);
  }

  /**
   * 确保目标操作集投影引用的全部 blob 已载入内存 BlobStore
   * @param {PersistentOperationSet} operationSet - 操作集合
   * @returns {Promise<void>}
   * @private
   */
  async #ensureOperationSetBlobsLoaded(operationSet) {
    const projection = this.#host.historyProjection.project(operationSet);
    await this.#ensureSnapshotBlobsLoaded(projection.snapshot());
  }

  /**
   * 以独立只读 BoardCore 预览历史版本
   * @param {string} versionId - 目标版本 id
   * @returns {Promise<{versionId: string, stateHash: string, layerHash: string}>} 预览摘要
   */
  async previewVersion(versionId) {
    const projection = this.#host.historyProjection.project(
      this.requireHistoryVersion(versionId).operationSet,
    );
    const snapshot = projection.snapshot();
    await this.#ensureSnapshotBlobsLoaded(snapshot);
    this.#previewBoardCore = new BoardCore({
      width: this.#host.boardCore.width,
      height: this.#host.boardCore.height,
      source: "__preview__",
      chunkUnload: false,
      blobStore: this.#host.boardCore.blobStore,
    });
    this.#previewBoardCore.restoreSession(snapshot);
    this.#host.historyCursor.preview(versionId);
    this.emitHistoryViewChanged();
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
      this.requireHistoryVersion(versionId).operationSet,
    );
    this.#previewBoardCore = null;
    this.#host.moleculeService.closeOpenMols();
    const originGroupId = options.originGroupId === undefined
      ? this.#host.historyCursor.groupId
      : options.originGroupId;
    const branch = this.#host.boardCore.hitCommitter.commitBranchGroup({
      targetVersionId: versionId,
      originGroupId,
    });
    const needsMaterialize = this.#host.historyCursor.groupId !== branch.groupId;
    this.#host.historyCursor.follow(branch.groupId);
    if (needsMaterialize) this.#materializeCurrentHistory();
    this.emitHistoryViewChanged();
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
    const writeParentIds = this.#host.historyCursor.getWriteParentIds();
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
    this.#host.assertWriteAllowed();
    const parentIds = [...new Set([
      ...this.#host.historyCursor.getWriteParentIds(),
      ...(Array.isArray(versionIds) ? versionIds : []),
    ])].sort();
    let mergedSet = new PersistentOperationSet();
    for (const parentId of parentIds) {
      const version = this.#host.historyGraph.getVersion(parentId);
      if (version) mergedSet = mergedSet.union(version.operationSet);
    }
    await this.#ensureOperationSetBlobsLoaded(mergedSet);
    const merge = this.#host.boardCore.hitCommitter.commitMerge({ parentIds });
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
    this.#host.followGroupRegistry.assertKnownGroup(groupId);
    this.#previewBoardCore = null;
    this.#host.moleculeService.closeOpenMols();
    this.#host.historyCursor.follow(groupId);
    await this.#ensureOperationSetBlobsLoaded(this.#host.historyCursor.getOperationSet());
    this.#materializeCurrentHistory();
    this.emitHistoryViewChanged();
    return {
      groupId: this.#host.historyCursor.groupId,
      viewCursor: this.queryCursorState().viewCursor,
    };
  }

  /**
   * 精确跟随指定组而不重放既有 successor
   * @param {string} groupId - 目标组 id
   * @returns {Promise<{groupId: string, viewCursor: Object}>} 目标组与展示游标
   */
  async refollowGroup(groupId) {
    this.#host.followGroupRegistry.assertKnownGroup(groupId);
    this.#previewBoardCore = null;
    this.#host.moleculeService.closeOpenMols();
    this.#host.historyCursor.refollow(groupId);
    await this.#ensureOperationSetBlobsLoaded(this.#host.historyCursor.getOperationSet());
    this.#materializeCurrentHistory();
    this.emitHistoryViewChanged();
    return {
      groupId: this.#host.historyCursor.groupId,
      viewCursor: this.queryCursorState().viewCursor,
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
    this.#host.moleculeService.closeOpenMols();
    const restore = this.#host.boardCore.hitCommitter.commitRestore({
      targetVersionId: versionId,
      snapshot,
    });
    this.#host.historyCursor.returnToCurrent();
    this.materializeSnapshot(snapshot, this.#host.historyCursor.getOperationSet());
    this.emitHistoryViewChanged();
    return { restoreId: restore.id, targetVersionId: versionId };
  }

  /**
   * 退出独立只读预览并返回当前写入视图
   * @returns {Promise<void>}
   */
  async returnToCurrent() {
    this.#previewBoardCore = null;
    this.#host.historyCursor.returnToCurrent();
    this.emitHistoryViewChanged();
  }

  /**
   * 查询共享历史 DAG、展示节点、可重做 Undo 与本地 cursor
   * @returns {Object} 可序列化的历史视图
   */
  queryHistory() {
    const log = this.#host.boardCore.operationLog;
    const operationSet = this.currentHistoryOperationSet();
    const active = resolveOperationActivation(operationSet, log);
    const versionById = new Map(this.#host.historyGraph.listVersions().map((version) => [version.id, version]));
    const compareVersions = (left, right) => {
      const a = log.get(left.id);
      const b = log.get(right.id);
      if (a && b) return compareRecords(a, b);
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    };
    const versions = [...versionById.values()].sort(compareVersions);
    const depthById = computeVersionDepths(versionById);
    const viewParentIds = this.#host.historyCursor.getViewCursor().parentIds;
    const writeParentIds = this.#host.historyCursor.getWriteParentIds();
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
    const source = this.#host.boardCore.hitCommitter.source;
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
      ...this.queryCursorState(),
    };
  }

  /**
   * 列出全部 follow group 及其真实版本 frontier
   * @returns {Array<{groupId: string, originGroupId: ?string, headIds: string[], branchRecordId: ?string}>} 组快照
   */
  queryGroups() {
    return this.#host.followGroupRegistry.listGroups().map((group) => ({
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
    const viewCursor = this.#host.historyCursor.getViewCursor();
    return {
      groupId: this.#host.historyCursor.groupId,
      viewKey: viewCursor.key,
      viewOperationSetRoot: viewCursor.operationSetRoot,
      previewing: this.#host.historyCursor.previewing,
    };
  }

  /**
   * 计算当前历史视图签名
   * @returns {string} 确定性签名
   * @private
   */
  currentHistoryViewSignature() {
    return canonicalJson(this.#historyViewChangeEvent());
  }

  /**
   * 在实际历史视图切换后通知同步宿主
   * @returns {void}
   * @private
   */
  emitHistoryViewChanged() {
    const event = this.#historyViewChangeEvent();
    const signature = canonicalJson(event);
    if (signature === this.#lastHistoryViewSignature) return;
    this.#lastHistoryViewSignature = signature;
    this.#host.boardCore.activityEventBus.emit("history-view-changed", event);
  }

  /**
   * 按本端日志重算 follow group 注册表与当前游标并同步派生投影
   * @returns {{groupId: string, viewOperationSetRoot: string}} 重算后的视图摘要
   */
  rebuildHistoryCursorFromLog() {
    this.#host.setFollowGroupRegistry(new FollowGroupRegistry({
      log: this.#host.boardCore.operationLog,
      historyGraph: this.#host.historyGraph,
    }));
    this.#host.historyCursor.rebuild(this.#host.followGroupRegistry);
    this.#host.repairService.restoreViewHistoryProjectionFromLog();
    this.emitHistoryViewChanged();
    return this.queryViewDigest();
  }

  /**
   * 查询同步与预览使用的当前视图摘要
   * @returns {{groupId: string, viewOperationSetRoot: string}} 当前组与展示操作集根
   */
  queryViewDigest() {
    return {
      groupId: this.#host.historyCursor.groupId,
      viewOperationSetRoot: this.#host.historyCursor.getViewCursor().operationSetRoot,
    };
  }

  /**
   * 判断操作是否属于当前视图可见的历史操作集
   * @param {string} operationId - 操作或基线版本 id
   * @returns {boolean} 是否兼容当前视图
   */
  hasOperationInView(operationId) {
    if (typeof operationId !== "string") return false;
    return this.#host.historyCursor.getViewCursor().operationSet.has(operationId);
  }


  /**
   * 执行撤销
   * @description 拖动中撤销先闭合本端全部未闭合分子（endMol 物化后再撤，所有操作都有记录）；
   * Undo 指向目标操作或 supraId，激活效果由目标事件流决定并增量反映到白板。
   * @param {string} [targetNodeId] - 显式撤销目标操作 id；缺省时取本端来源最近的活动操作（各撤各的）
   * @returns {{ undone: boolean, targetNodeId: ?string, forcedEndMolIds: string[] }} 撤销结果（含被强制闭合的分子 id 列表）
   */
  undo(targetNodeId) {
    this.#host.assertWriteAllowed();
    const forcedEndMolIds = this.#host.moleculeService.closeOpenMols();
    return { ...this.undoCore(targetNodeId), forcedEndMolIds };
  }

  /**
   * 撤销核心：按目标事件流记录撤销并更新白板效果
   * @description 缺省各撤各的：目标为本端来源最近的活动操作，与全局记录排序末端无关。
   * 显式传 targetNodeId 可撤任意仍参与投影的操作。
   * @param {string} [targetNodeId] - 显式撤销目标操作 id
   * @returns {{ undone: boolean, targetNodeId: ?string }} 撤销结果
   * @private
   */
  undoCore(targetNodeId) {
    const boardCore = this.#host.boardCore;
    const operationSet = this.currentHistoryOperationSet();
    // 撤销目标按 Undo/Redo 基线判定，不跳过被并发擦除分裂抑制的记录，避免误撤更早操作
    const active = resolveUndoableActivation(operationSet, boardCore.operationLog);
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
    this.#host.flushRemoteChoicesNotification();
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
    const source = this.#host.boardCore.hitCommitter.source;
    const operationSet = this.currentHistoryOperationSet();
    const records = operationSet.ids()
      .map((id) => this.#host.boardCore.operationLog.get(id))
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
  currentHistoryOperationSet() {
    return this.#host.historyCursor.getOperationSet();
  }


  /**
   * 执行重做
   * @description 从目标事件流解析本端可重做的撤销，无可重做时不发记录；
   * Redo 携带目标撤销 id，各端按相同事件流求值，目标对象操作恢复参与投影。
   * @returns {{ redone: boolean, targetNodeId: ?string }} 重做结果
   */
  redo() {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const registry = resolveUndoRegistry(this.currentHistoryOperationSet(), boardCore.operationLog);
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
    this.#host.flushRemoteChoicesNotification();
    return { redone: true, targetNodeId: state.targets[0] ?? null };
  }

  /**
   * 计算提交记录的版本上下文
   * @param {string} recordId - 新记录 id
   * @param {string} source - 记录来源
   * @param {Object} [effect={}] - 效果摘要，可显式指定 parentIds 与 groupId
   * @returns {{parentIds: string[], groupId: string, operationSetRoot: string, sourceWatermark: Object<string, number>}} 版本上下文
   */
  versionContextFor(recordId, source, effect = {}) {
    const parentIds = effect.parentIds === undefined
      ? this.#host.historyCursor.getWriteParentIds()
      : [...new Set(effect.parentIds)];
    let operationSet = new PersistentOperationSet();
    const sourceWatermark = new Map();
    for (const parentId of parentIds) {
      const parent = this.requireHistoryVersion(parentId);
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
      groupId: effect.groupId === undefined ? this.#host.historyCursor.groupId : effect.groupId,
      operationSetRoot: operationSet.add(recordId).rootHash,
      sourceWatermark: Object.fromEntries(sourceWatermark),
    };
  }

  /**
   * 响应 OperationLog 新增记录：推进历史 DAG、游标、薄引用索引、活动效果与投影自愈
   * @param {Object} record - 新追加的操作记录
   * @returns {void}
   */
  handleLogAppend(record) {
    const boardCore = this.#host.boardCore;
    const previousGroupId = this.#host.historyCursor.groupId;
    const previousOperationSet = this.#host.historyCursor.getOperationSet();
    this.#host.historyGraph.applyRecord(record);
    this.#host.followGroupRegistry.applyRecord(record);
    this.#host.historyCursor.advanceLocal(record);
    const operationSet = this.#host.historyCursor.getOperationSet();
    const groupChanged = previousGroupId !== this.#host.historyCursor.groupId;
    if (groupChanged) {
      this.#host.moleculeService.abortOpenMols();
      const snapshot = this.#host.historyProjection.project(operationSet).snapshot();
      this.materializeSnapshot(snapshot, operationSet);
    } else if (previousOperationSet.rootHash !== operationSet.rootHash) {
      this.#host.projection.applyHistoryChange({ record, operationSet });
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
    this.#host.effectsService.applyActivityRecord(record);
    if (this.#batchReconcileDepth > 0) {
      this.#pendingBatchReconcile = true;
    } else {
      this.#host.repairService.reconcileStateFromProjection({ allowOpenMols: true });
    }
    if (
      groupChanged ||
      record.type === OPERATION_TYPES.MERGE_VERSION ||
      record.type === OPERATION_TYPES.RESTORE_VERSION
    ) {
      this.emitHistoryViewChanged();
    } else {
      this.syncHistoryViewSignature();
    }
  }

}

export { BoardApiHistoryService };
