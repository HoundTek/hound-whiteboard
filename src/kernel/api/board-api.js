/**
 * @file kernel Board API
 * @description
 * BoardApi 是 kernel 侧的统一领域分发层。
 * 接收 BoardCore 实例，组合各子域服务并对外提供对象 CRUD、AOM 操作、历史导航、擦除、查询与命中检测的统一契约。
 * 与 RPC 客户端（bridges/board-api-rpc.js）共享同一契约签名。
 * @module kernel/api/board-api
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { HistoryProjection } from "../projection/history-projection.js";
import { HistoryCursor } from "../hit/history-cursor.js";
import { FollowGroupRegistry } from "../hit/follow-group-registry.js";
import { VersionCheckpointStore } from "../hit/version-checkpoint-store.js";
import { BoardProjection } from "../projection/board-projection.js";
import { BoardApiEraseService } from "./board-api-erase.js";
import { BoardApiRepairService } from "./board-api-repair.js";
import { BoardApiRemoteService } from "./board-api-remote.js";
import { BoardApiMoleculeService } from "./board-api-molecule.js";
import { BoardApiHistoryService } from "./board-api-history.js";
import { BoardApiQueryService } from "./board-api-query.js";
import { BoardApiEffectsService } from "./board-api-effects.js";
import { BoardApiMutationService } from "./board-api-mutation.js";

/**
 * kernel 侧 BoardApi
 * @class
 * @description
 * 直连 BoardCore 的领域 API 门面实现。负责组合并协调八个子域服务
 *（变更/AOM、擦除、分子/超分子、历史导航、远端接入、自愈对账、只读查询、底层效果原语），
 * 对外保持与 {@link ../../types/board-api-types.js} 一致的契约签名。
 * @author Zhou Chenyu
 */
class BoardApi {
  /**
   * BoardCore 实例
   * @type {import("../board/board-core.js").BoardCore}
   * @private
   */
  #boardCore;

  /**
   * 应然与物化投影协调器
   * @type {BoardProjection}
   * @private
   */
  #projection;

  /**
   * 共享历史 DAG
   * @type {import("../hit/history-graph.js").HistoryGraph}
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
   * 历史版本检查点
   * @type {VersionCheckpointStore}
   * @private
   */
  #historyCheckpoints = new VersionCheckpointStore();

  /**
   * 已创建但尚未写入操作日志的本地对象
   * @type {Set<string>}
   * @private
   */
  #pendingObjectCreations = new Set();

  /**
   * 选择前快照表
   * @description 对象 id -> 选择时刻的 serialize() 快照，作修改对象分子的前快照；对象提交或放弃时移除。
   * @type {Map<string, Object>}
   * @private
   */
  #chooseSnapshots = new Map();

  /**
   * 已物化水位表
   * @description 对象 id 出现即表示「实例当前状态 == 最近一次 endMol 物化记录的 after」，
   * commitObjects 凭此跳过重复的修改分子；任何后续实例改动（amendMol/modifyObject 等）使水位失效。
   * @type {Set<string>}
   * @private
   */
  #materializedMarks = new Set();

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
   * 原子化擦除会话与数据切割服务
   * @type {BoardApiEraseService}
   * @private
   */
  #eraseService;

  /**
   * 增量式分子与超分子会话服务
   * @type {BoardApiMoleculeService}
   * @private
   */
  #moleculeService;

  /**
   * 对象变更与 AOM 活动生命周期服务
   * @type {BoardApiMutationService}
   * @private
   */
  #mutationService;

  /**
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {{ onErasePreviewChange?: (state: { affectedIds: string[], previews: Map<string, { surviving: import("../objects/basic-obj.js").BasicObject[] }> }) => void }} [options={}] - 宿主回调选项
   */
  constructor(boardCore, options = {}) {
    const self = this;
    this.#boardCore = boardCore;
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
      onChunkLoad: (chunkId) => this.#repairService.repairPendingForChunk(chunkId),
    });

    const assertWriteAllowed = () => this.#assertWriteAllowed();
    const resolveBlob = (ref) => this.#resolveBlob(ref);

    this.#effectsService = new BoardApiEffectsService({
      boardCore,
      chooseSnapshots: this.#chooseSnapshots,
      materializedMarks: this.#materializedMarks,
      pendingObjectCreations: this.#pendingObjectCreations,
      resolveBlob,
      currentHistoryOperationSet: () =>
        this.#historyService.currentHistoryOperationSet(),
      markRemoteChoicesDirty: (objectId) =>
        this.#mutationService.markRemoteChoicesDirty(objectId),
    });

    this.#mutationService = new BoardApiMutationService({
      boardCore,
      pendingObjectCreations: this.#pendingObjectCreations,
      chooseSnapshots: this.#chooseSnapshots,
      materializedMarks: this.#materializedMarks,
      get effectsService() {
        return self.#effectsService;
      },
      get moleculeService() {
        return self.#moleculeService;
      },
      assertWriteAllowed,
      commitObjects: (...args) => this.commitObjects(...args),
      runBatchedCommit: (fn) => this.#historyService.runBatchedCommit(fn),
      refreshMaterializedProjection: (opts) =>
        this.refreshMaterializedProjection(opts),
    });

    this.#eraseService = new BoardApiEraseService(
      {
        boardCore,
        pendingObjectCreations: this.#pendingObjectCreations,
        assertWriteAllowed,
        resolveBatchMolId: (molId) => this.#moleculeService.resolveBatchMolId(molId),
        runBatchedCommit: (fn) => this.#historyService.runBatchedCommit(fn),
        collectHitObjects: (...args) =>
          this.#queryService.collectHitObjects(...args),
        applyObjectPatch: (...args) =>
          this.#mutationService.applyObjectPatch(...args),
        diffProperties: (...args) =>
          this.#mutationService.diffProperties(...args),
        captureLayerEdges: (...args) =>
          this.#effectsService.captureLayerEdges(...args),
        captureZRelations: (...args) =>
          this.#effectsService.captureZRelations(...args),
        rebuildZRelationsAfterSplit: (...args) =>
          this.#effectsService.rebuildZRelationsAfterSplit(...args),
        removeObjectEffect: (...args) =>
          this.#effectsService.removeObjectEffect(...args),
        resolveObjectChunkId: (...args) =>
          this.#effectsService.resolveObjectChunkId(...args),
        syncObjectCoverChunks: (...args) =>
          this.#effectsService.syncObjectCoverChunks(...args),
        deleteObjects: (...args) => this.deleteObjects(...args),
        refreshMaterializedProjection: (opts) =>
          this.refreshMaterializedProjection(opts),
      },
      options?.onErasePreviewChange ?? null,
    );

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
      clearPreviewBoardCore: () => this.#historyService.clearPreviewBoardCore(),
      addObjectEffect: (...args) =>
        this.#effectsService.addObjectEffect(...args),
      applyObjectPatch: (...args) =>
        this.#mutationService.applyObjectPatch(...args),
      collectObjectChunks: (...args) =>
        this.#effectsService.collectObjectChunks(...args),
      removeObjectEffect: (...args) =>
        this.#effectsService.removeObjectEffect(...args),
      resolveBlob,
      syncObjectChunkMembership: (...args) =>
        this.#effectsService.syncObjectChunkMembership(...args),
      queryOpenMols: () => this.queryOpenMols(),
      rebuildHistoryCursorFromLog: () => this.rebuildHistoryCursorFromLog(),
      refreshMaterializedProjection: (opts) =>
        this.refreshMaterializedProjection(opts),
      flushRemoteChoicesNotification: () =>
        this.#mutationService.flushRemoteChoicesNotification(),
      markRemoteChoicesDirtyIfRemoteActive: (id) =>
        this.#mutationService.markRemoteChoicesDirtyIfRemoteActive(id),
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
      flushRemoteChoicesNotification: () =>
        this.#mutationService.flushRemoteChoicesNotification(),
      markRemoteChoicesDirtyIfRemoteActive: (id) =>
        this.#mutationService.markRemoteChoicesDirtyIfRemoteActive(id),
    });

    this.#moleculeService = new BoardApiMoleculeService({
      boardCore,
      get historyCursor() {
        return self.#historyCursor;
      },
      materializedMarks: this.#materializedMarks,
      pendingObjectCreations: this.#pendingObjectCreations,
      assertWriteAllowed,
      applyObjectPatch: (...args) =>
        this.#mutationService.applyObjectPatch(...args),
      diffProperties: (...args) =>
        this.#mutationService.diffProperties(...args),
      requireActiveObject: (...args) =>
        this.#mutationService.requireActiveObject(...args),
      resolveObjectChunkId: (...args) =>
        this.#effectsService.resolveObjectChunkId(...args),
      currentHistoryOperationSet: () =>
        this.#historyService.currentHistoryOperationSet(),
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
      get effectsService() {
        return self.#effectsService;
      },
      assertWriteAllowed,
      removeObjectEffect: (...args) =>
        this.#effectsService.removeObjectEffect(...args),
      flushRemoteChoicesNotification: () =>
        this.#mutationService.flushRemoteChoicesNotification(),
    });

    this.#queryService = new BoardApiQueryService({
      boardCore,
      get historyService() {
        return self.#historyService;
      },
      getBoardCore: () => this.getBoardCore(),
    });

    boardCore.setVersionContextProvider(({ recordId, source, effect }) =>
      this.#historyService.versionContextFor(recordId, source, effect),
    );
    boardCore.operationLog.onAppend((record) =>
      this.#historyService.handleLogAppend(record),
    );
    if (
      boardCore.chunkLoaded.size > 0 ||
      boardCore.objectLoaded.size > 0 ||
      boardCore.trash.size > 0
    ) {
      this.#repairService.reconcileStateFromProjection({ startup: true });
    }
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
   * 获取底层 BoardCore 实例（预览态返回只读投影板）
   * @returns {import("../board/board-core.js").BoardCore}
   */
  getBoardCore() {
    return this.#historyService.previewBoardCore ?? this.#boardCore;
  }

  // ==================== 对象变更与 AOM 生命周期 ====================

  /**
   * 在 kernel 侧创建对象实例并注册到 AOM 动态图
   * @param {string} type - 对象类型名
   * @param {import("../types/board-api-types.js").CreateObjectProps} props - 创建属性
   * @returns {string} 新对象的 objectId
   */
  createObject(type, props) {
    return this.#mutationService.createObject(type, props);
  }

  /**
   * 创建并提交一个对象
   * @param {string} type - 对象类型名
   * @param {Object} [props={}] - 创建属性
   * @param {Object} [options={}] - 提交选项（如 molId）
   * @returns {Promise<string>} 新对象的 objectId
   */
  async addObject(type, props = {}, options = {}) {
    return this.#mutationService.addObject(type, props, options);
  }

  /**
   * 修改单个活动对象的几何或样式属性
   * @param {string} objectId - 对象 id
   * @param {import("../types/board-api-types.js").ObjectPatch} patch - 修改 patch
   * @returns {void}
   */
  modifyObject(objectId, patch) {
    return this.#mutationService.modifyObject(objectId, patch);
  }

  /**
   * 批量修改多个活动对象
   * @param {import("../types/board-api-types.js").ObjectPatchEntry[]} patches - 批量 patch
   * @returns {void}
   */
  modifyObjects(patches) {
    return this.#mutationService.modifyObjects(patches);
  }

  /**
   * 向活动对象的列表属性追加元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {any[]} items - 追加的元素集合
   * @returns {void}
   */
  appendListItem(objectId, key, items) {
    return this.#mutationService.appendListItem(objectId, key, items);
  }

  /**
   * 替换活动对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @param {any} item - 新元素
   * @returns {void}
   */
  replaceListItem(objectId, key, index, item) {
    return this.#mutationService.replaceListItem(objectId, key, index, item);
  }

  /**
   * 删除活动对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @returns {void}
   */
  removeListItem(objectId, key, index) {
    return this.#mutationService.removeListItem(objectId, key, index);
  }

  /**
   * 永久删除对象集合
   * @param {string[]} objectIds - 要删除的对象 id 列表
   * @param {Object} [options] - 删除选项
   * @returns {void}
   */
  deleteObjects(objectIds, options = {}) {
    return this.#mutationService.deleteObjects(objectIds, options);
  }

  /**
   * 将 AOM 动态图中的对象写回静态图
   * @param {string[]} objectIds - 要提交的对象 id 列表
   * @param {Object} [options] - 提交选项
   * @returns {Promise<string[]>} 实际提交的对象 id
   */
  async commitObjects(objectIds, options = {}) {
    return this.#mutationService.commitObjects(objectIds, options);
  }

  /**
   * 将对象加入 AOM 动态图
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选择选项
   * @returns {Promise<string[]>} 实际接受的对象 id
   */
  async addActiveObjects(objectIds, options = {}) {
    return this.#mutationService.addActiveObjects(objectIds, options);
  }

  /**
   * 将对象从 AOM 动态图移除
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选项
   * @returns {void}
   */
  discardActiveObjects(objectIds, options = {}) {
    return this.#mutationService.discardActiveObjects(objectIds, options);
  }

  /**
   * 应用远程 AOM 活动事件
   * @param {Object|Object[]} events - 远程活动事件
   * @param {string} source - 来源标识
   * @returns {void}
   */
  applyRemoteActivity(events, source) {
    return this.#mutationService.applyRemoteActivity(events, source);
  }

  /**
   * 清理某来源的全部远程活动登记
   * @param {string} source - 来源标识
   * @returns {string[]} 被清理的对象 id 列表
   */
  clearRemoteActivity(source) {
    return this.#mutationService.clearRemoteActivity(source);
  }

  /**
   * 上报 UI 侧对象 id 池计数
   * @param {string} source - 来源标识
   * @param {number} counter - 已分配的最大计数
   * @returns {boolean} 是否接受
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

  // ==================== 分子与超分子会话 ====================

  /**
   * 开启一个增量式分子
   * @param {string[]} objectIds - 分子覆盖的对象 id 列表
   * @param {Object} [options] - 选项
   * @returns {string} 分子 id
   */
  beginMol(objectIds, options = {}) {
    return this.#moleculeService.beginMol(objectIds, options);
  }

  /**
   * 追加分子帧增量
   * @param {string} molId - 分子 id
   * @param {Record<string, Object>} patchesByObject - 按对象 id 索引的补丁映射
   * @returns {void}
   */
  amendMol(molId, patchesByObject) {
    return this.#moleculeService.amendMol(molId, patchesByObject);
  }

  /**
   * 闭合分子并物化为操作记录
   * @param {string} molId - 分子 id
   * @returns {boolean} 是否成功闭合
   */
  endMol(molId) {
    return this.#moleculeService.endMol(molId);
  }

  /**
   * 中止分子并回退活体状态
   * @param {string} molId - 分子 id
   * @returns {boolean} 是否成功中止
   */
  abortMol(molId) {
    return this.#moleculeService.abortMol(molId);
  }

  /**
   * 查询当前进行中的分子列表
   * @returns {Object[]}
   */
  queryOpenMols() {
    return this.#moleculeService.queryOpenMols();
  }

  /**
   * 查询指定分子自指定序号以来的 amend 历史
   * @param {string} molId - 分子 id
   * @param {number} [sinceSeq=0] - 起始序号
   * @returns {Object[]}
   */
  queryMolAmendSince(molId, sinceSeq = 0) {
    return this.#moleculeService.queryMolAmendSince(molId, sinceSeq);
  }

  /**
   * 分配一个分子批次 id
   * @returns {string} 分子 id
   */
  allocateMolId() {
    return this.#moleculeService.allocateMolId();
  }

  // ==================== 橡皮擦除与数据切割 ====================

  /**
   * 开启一次原子化橡皮会话
   * @param {Object} [payload={}] - 会话参数
   * @returns {{ sessionId: string }}
   */
  beginEraseSession(payload = {}) {
    return this.#eraseService.beginEraseSession(payload);
  }

  /**
   * 向活跃橡皮会话追加轨迹并增量更新预览草稿
   * @param {Object} [payload={}] - 轨迹载荷
   * @returns {Promise<{ affectedIds: string[], changed: boolean }>}
   */
  appendEraseTrail(payload = {}) {
    return this.#eraseService.appendEraseTrail(payload);
  }

  /**
   * 抬笔一次性提交橡皮会话草稿
   * @param {Object} [payload={}] - 提交载荷
   * @returns {Promise<{ deletedIds: string[], modifiedIds: string[], createdIds: string[], records: Object[] }>}
   */
  commitEraseSession(payload = {}) {
    return this.#eraseService.commitEraseSession(payload);
  }

  /**
   * 取消橡皮会话并零残留丢弃草稿
   * @param {Object} [payload={}] - 取消载荷
   * @returns {Promise<{ cancelled: boolean }>}
   */
  cancelEraseSession(payload = {}) {
    return this.#eraseService.cancelEraseSession(payload);
  }

  /**
   * 执行单次数据擦除
   * @param {Object} payload - 擦除载荷
   * @param {Object} [options={}] - 提交选项
   * @returns {Promise<{ deletedIds: string[], modifiedIds: string[], createdIds: string[], records: Object[] }>}
   */
  eraseData(payload, options = {}) {
    return this.#eraseService.eraseData(payload, options);
  }

  // ==================== 历史导航与撤销重做 ====================

  /**
   * 预览指定历史版本
   * @param {string} versionId - 版本 id
   * @returns {Promise<Object>}
   */
  async previewVersion(versionId) {
    return this.#historyService.previewVersion(versionId);
  }

  /**
   * 从指定历史版本创建分支组
   * @param {string} versionId - 基准版本 id
   * @param {Object} [options] - 选项
   * @returns {Promise<Object>}
   */
  async branchFromVersion(versionId, options = {}) {
    return this.#historyService.branchFromVersion(versionId, options);
  }

  /**
   * 从指定版本创建独立组
   * @param {string} [versionId] - 基准版本 id
   * @returns {Promise<Object>}
   */
  async createGroup(versionId) {
    return this.#historyService.createGroup(versionId);
  }

  /**
   * 显式合并多个版本
   * @param {string[]} versionIds - 待合并版本 id 列表
   * @returns {Promise<Object>}
   */
  async mergeVersions(versionIds) {
    return this.#historyService.mergeVersions(versionIds);
  }

  /**
   * 切换并跟随指定协作组
   * @param {string} groupId - 协作组 id
   * @returns {Promise<Object>}
   */
  async followGroup(groupId) {
    return this.#historyService.followGroup(groupId);
  }

  /**
   * 重新跟随指定协作组
   * @param {string} groupId - 协作组 id
   * @returns {Promise<Object>}
   */
  async refollowGroup(groupId) {
    return this.#historyService.refollowGroup(groupId);
  }

  /**
   * 恢复到指定历史版本
   * @param {string} versionId - 目标版本 id
   * @returns {Promise<Object>}
   */
  async restoreVersion(versionId) {
    return this.#historyService.restoreVersion(versionId);
  }

  /**
   * 退出历史预览回到当前实时视图
   * @returns {Promise<Object>}
   */
  async returnToCurrent() {
    return this.#historyService.returnToCurrent();
  }

  /**
   * 查询历史 DAG 与游标视图
   * @returns {Object}
   */
  queryHistory() {
    return this.#historyService.queryHistory();
  }

  /**
   * 查询所有协作组摘要
   * @returns {Object[]}
   */
  queryGroups() {
    return this.#historyService.queryGroups();
  }

  /**
   * 查询指定版本下的板面对象摘要
   * @param {string} versionId - 版本 id
   * @returns {Promise<Object[]>}
   */
  async queryVersionObjects(versionId) {
    return this.#historyService.queryVersionObjects(versionId);
  }

  /**
   * 按本端日志重建历史游标并刷新派生投影
   * @returns {{ groupId: string, viewOperationSetRoot: string }}
   */
  rebuildHistoryCursorFromLog() {
    return this.#historyService.rebuildHistoryCursorFromLog();
  }

  /**
   * 查询同步与预览使用的当前视图摘要
   * @returns {{ groupId: string, viewOperationSetRoot: string }}
   */
  queryViewDigest() {
    return this.#historyService.queryViewDigest();
  }

  /**
   * 查询操作是否存在于当前展示视图
   * @param {string} operationId - 操作 id
   * @returns {boolean}
   */
  hasOperationInView(operationId) {
    return this.#historyService.hasOperationInView(operationId);
  }

  /**
   * 查询本端当前默认可撤销的实质操作摘要
   * @returns {?{ id: string, molId: ?string, type: string }} 最新可撤销记录摘要；无目标时为 null
   */
  queryLatestUndoableOperation() {
    return this.#historyService.queryLatestUndoableOperation();
  }

  /**
   * 撤销最近一次或指定目标操作
   * @param {string|{targetOperationIds?: string[], targetMolIds?: string[]}} [target] - 显式撤销目标
   * @returns {{ undone: boolean, targetNodeId: ?string, targetOperationIds: string[], forcedEndMolIds: string[] }}
   */
  undo(target) {
    return this.#historyService.undo(target);
  }

  /**
   * 重做最近一次已撤销操作
   * @returns {{ redone: boolean, targetNodeId: ?string }}
   */
  redo() {
    return this.#historyService.redo();
  }

  // ==================== 只读查询与命中检测 ====================

  /**
   * 查询板基本信息与当前游标状态
   * @returns {Object}
   */
  queryBoardInfo() {
    return this.#queryService.queryBoardInfo();
  }

  /**
   * 查询所有已知对象摘要列表
   * @returns {Object[]}
   */
  queryObjectList() {
    return this.#queryService.queryObjectList();
  }

  /**
   * 查询单个对象完整序列化数据
   * @param {string} objectId - 对象 id
   * @returns {Object | null}
   */
  queryObject(objectId) {
    return this.#queryService.queryObject(objectId);
  }

  /**
   * 查询操作日志记录列表
   * @param {Object} [options] - 查询选项
   * @returns {Object[]}
   */
  queryOperations(options = {}) {
    return this.#queryService.queryOperations(options);
  }

  /**
   * 批量查询对象摘要
   * @param {string[]} ids - 对象 id 列表
   * @returns {Object[]}
   */
  queryObjects(ids) {
    return this.#queryService.queryObjects(ids);
  }

  /**
   * 批量查询对象详情
   * @param {string[]} ids - 对象 id 列表
   * @returns {Object[]}
   */
  queryObjectDetails(ids) {
    return this.#queryService.queryObjectDetails(ids);
  }

  /**
   * 查询本地命名选择
   * @returns {Object[]}
   */
  queryChoices() {
    return this.#queryService.queryChoices();
  }

  /**
   * 查询本端所有活动对象 id（含匿名选择与命名选择）
   * @returns {string[]}
   */
  queryActiveObjectIds() {
    return this.#queryService.queryActiveObjectIds();
  }

  /**
   * 查询远端命名选择
   * @returns {Object[]}
   */
  queryRemoteChoices() {
    return this.#queryService.queryRemoteChoices();
  }

  /**
   * 按区块 id 查询对象 id 列表
   * @param {number[]} chunkIds - 区块 id 列表
   * @returns {string[]}
   */
  queryChunkObjects(chunkIds) {
    return this.#queryService.queryChunkObjects(chunkIds);
  }

  /**
   * 按世界范围执行命中检测
   * @param {Object} rangeLike - 世界范围
   * @param {Object} [options] - 命中选项
   * @returns {Promise<string[]>}
   */
  async hitTest(rangeLike, options = {}) {
    return this.#queryService.hitTest(rangeLike, options);
  }

  // ==================== 投影校验、自愈与远端同步 ====================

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
   * 查询实际物化对象状态的增量校验和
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
   * 从 OperationLog 全量重建历史图并刷新投影
   * @returns {{ repaired: boolean }}
   */
  repairHistoryFromLog() {
    return this.#repairService.repairHistoryFromLog();
  }

  /**
   * 收集当前应然投影分歧对象在本地 BlobStore 中缺失的快照哈希
   * @returns {string[]} 缺失的 blob 哈希列表
   */
  collectMissingDerivedBlobHashes() {
    return this.#repairService.collectMissingDerivedBlobHashes();
  }

  /**
   * 按日志派生投影对账并修补当前板面对象与层级
   * @returns {Promise<{ repaired: boolean, repairedObjectIds: string[], repairedLayerChunkIds: number[] }>}
   */
  repairStateFromLog() {
    return this.#repairService.repairStateFromLog();
  }

  /**
   * 应用远端到达的分子操作记录
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Object} [options] - 可选参数
   * @returns {Promise<{ applied: number, skipped: number, appliedRecords: Object[], viewChanged: boolean }>}
   */
  async applyRemoteOperations(records, options = {}) {
    return this.#remoteService.applyRemoteOperations(records, options);
  }
}

export { BoardApi };
