/**
 * @file Board API RPC 路由表
 * @description
 * RPC 方法名到 BoardApi 调用的映射表，声明各方法的参数解包方式与后置渲染 flush 时机。
 * 供 CoreWorkerRuntime 动态分发，与 BoardApi 公共方法的对应关系由 tests/board-api-routes.test.js 双向校验。
 * @module kernel/api/board-api-routes
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 渲染帧 flush 时机
 * @description
 * 渲染帧 flush 是指将 AOM 动态图的变更应用到渲染管线中，通常由渲染钩子驱动，有以下三种时机：
 * - `"none"`：不调度 flush（查询、AOM 转移等由渲染钩子自行驱动的调用）。
 * - `"sync"`：调用同步返回后立即调度一次渲染帧 flush。
 * - `"async"`：调用返回的 Promise 兑现后调度一次渲染帧 flush。
 * @typedef {"none" | "sync" | "async"} RouteFlushTiming
 */

/**
 * Board API 路由条目
 * @typedef {Object} BoardApiRoute
 * @property {(api: import("./board-api.js").BoardApi, params: Record<string, any>) => *} invoke - 将 RPC 参数解包并调用 BoardApi 对应方法
 * @property {RouteFlushTiming} flush - 调用完成后的渲染帧 flush 时机
 */

/**
 * Board API RPC 路由表
 * @description
 * key 为 RPC 方法名（与 BoardApiRpc 发送的 method 字段一致）。
 * 生命周期方法（createBoard / destroyBoard / createViewport / destroyViewport）
 * 不属于领域分发，由 CoreWorkerRuntime 单独处理，不在本表。
 * @type {Record<string, BoardApiRoute>}
 */
const BOARD_API_ROUTES = {
  /**
   * 创建对象并注册到 AOM 动态图
   */
  createObject: {
    invoke: (api, p) => api.createObject(p.type, p.props),
    flush: "none",
  },

  /**
   * 创建并提交一个对象（持板侧原子完成 id 分配）
   */
  addObject: {
    invoke: (api, p) =>
      p.options !== undefined
        ? api.addObject(p.type, p.props, p.options)
        : api.addObject(p.type, p.props),
    flush: "sync",
  },

  /**
   * 查询板概要信息
   */
  queryBoardInfo: {
    invoke: (api) => api.queryBoardInfo(),
    flush: "none",
  },

  /**
   * 列出活动与 trash 对象
   */
  queryObjectList: {
    invoke: (api) => api.queryObjectList(),
    flush: "none",
  },

  /**
   * 查询单个对象的序列化数据
   */
  queryObject: {
    invoke: (api, p) => api.queryObject(p.objectId),
    flush: "none",
  },

  /**
   * 查询操作日志记录明细
   */
  queryOperations: {
    invoke: (api, p) => api.queryOperations(p),
    flush: "none",
  },

  /**
   * 以独立只读 BoardCore 预览历史版本
   */
  previewVersion: {
    invoke: (api, p) => api.previewVersion(p.versionId),
    flush: "sync",
  },

  /**
   * 从指定历史版本创建后续写入分支
   */
  branchFromVersion: {
    invoke: (api, p) => api.branchFromVersion(p.versionId),
    flush: "sync",
  },

  /**
   * 从指定或当前唯一版本创建独立 follow group
   */
  createGroup: {
    invoke: (api, p) => api.createGroup(p.versionId),
    flush: "sync",
  },

  /**
   * 将当前 frontier 与显式版本合并为一条历史版本
   */
  mergeVersions: {
    invoke: (api, p) => api.mergeVersions(p.versionIds),
    flush: "sync",
  },

  /**
   * 跟随指定组及其确定性 successor 链
   */
  followGroup: {
    invoke: (api, p) => api.followGroup(p.groupId),
    flush: "sync",
  },

  /**
   * 精确跟随指定组而不重放既有 successor
   */
  refollowGroup: {
    invoke: (api, p) => api.refollowGroup(p.groupId),
    flush: "sync",
  },

  /**
   * 在当前写入位置追加恢复历史版本记录
   */
  restoreVersion: {
    invoke: (api, p) => api.restoreVersion(p.versionId),
    flush: "sync",
  },

  /**
   * 退出独立只读预览并返回当前写入视图
   */
  returnToCurrent: {
    invoke: (api) => api.returnToCurrent(),
    flush: "sync",
  },

  /**
   * 查询共享历史 DAG 与本地 cursor
   */
  queryHistory: {
    invoke: (api) => api.queryHistory(),
    flush: "none",
  },

  /**
   * 列出全部 follow group 与真实版本 frontier
   */
  queryGroups: {
    invoke: (api) => api.queryGroups(),
    flush: "none",
  },

  /**
   * 查询指定历史版本的纯数据快照
   */
  queryVersionObjects: {
    invoke: (api, p) => api.queryVersionObjects(p.versionId),
    flush: "none",
  },

  /**
   * 修改单个对象的几何/样式属性
   */
  modifyObject: {
    invoke: (api, p) => api.modifyObject(p.objectId, p.patch),
    flush: "sync",
  },

  /**
   * 批量修改多个对象
   */
  modifyObjects: {
    invoke: (api, p) => api.modifyObjects(p.patches),
    flush: "sync",
  },

  /**
   * 向对象的列表属性追加元素
   */
  appendListItem: {
    invoke: (api, p) => api.appendListItem(p.objectId, p.key, p.items),
    flush: "sync",
  },

  /**
   * 替换对象列表属性中指定索引的元素
   */
  replaceListItem: {
    invoke: (api, p) => api.replaceListItem(p.objectId, p.key, p.index, p.item),
    flush: "sync",
  },

  /**
   * 删除对象列表属性中指定索引的元素
   */
  removeListItem: {
    invoke: (api, p) => api.removeListItem(p.objectId, p.key, p.index),
    flush: "sync",
  },

  /**
   * 永久删除对象集合
   */
  deleteObjects: {
    invoke: (api, p) => api.deleteObjects(p.objectIds, p.options),
    flush: "sync",
  },

  /**
   * 按橡皮轨迹擦除命中对象的数据
   */
  eraseData: {
    invoke: (api, p) => api.eraseData(p, p.options),
    flush: "async",
  },

  /**
   * 开启原子橡皮会话
   */
  beginEraseSession: {
    invoke: (api, p) => api.beginEraseSession(p),
    flush: "none",
  },

  /**
   * 向原子橡皮会话追加轨迹段（仅更新草稿与预览）
   */
  appendEraseTrail: {
    invoke: (api, p) => api.appendEraseTrail(p),
    flush: "async",
  },

  /**
   * 原子提交橡皮会话
   */
  commitEraseSession: {
    invoke: (api, p) => api.commitEraseSession(p),
    flush: "async",
  },

  /**
   * 取消橡皮会话并丢弃草稿
   */
  cancelEraseSession: {
    invoke: (api, p) => api.cancelEraseSession(p),
    flush: "async",
  },

  /**
   * 将 AOM 动态图中的对象写回静态图
   */
  commitObjects: {
    invoke: (api, p) => api.commitObjects(p.objectIds, p.options),
    flush: "none",
  },

  /**
   * 将对象加入 AOM 动态图
   */
  addActiveObjects: {
    invoke: (api, p) => api.addActiveObjects(p.objectIds, p.options),
    flush: "none",
  },

  /**
   * 将对象从 AOM 动态图移除
   */
  discardActiveObjects: {
    invoke: (api, p) => api.discardActiveObjects(p.objectIds, p.options),
    flush: "none",
  },

  /**
   * 按 id 查询对象摘要
   */
  queryObjects: {
    invoke: (api, p) => api.queryObjects(p.ids),
    flush: "none",
  },

  /**
   * 按 id 查询对象详情（调试用胖返回体）
   */
  queryObjectDetails: {
    invoke: (api, p) => api.queryObjectDetails(p.ids),
    flush: "none",
  },

  /**
   * 列出本端的命名选择
   */
  queryChoices: {
    invoke: (api) => api.queryChoices(),
    flush: "none",
  },

  /**
   * 查询本端所有活动对象 id（含匿名与命名选择）
   */
  queryActiveObjectIds: {
    invoke: (api) => api.queryActiveObjectIds(),
    flush: "none",
  },

  /**
   * 列出全部远程命名选择（awareness 查询面）
   */
  queryRemoteChoices: {
    invoke: (api) => api.queryRemoteChoices(),
    flush: "none",
  },

  /**
   * 上报 UI 侧对象 id 池计数
   */
  reportObjectIdCounter: {
    invoke: (api, p) => api.reportObjectIdCounter(p.source, p.counter),
    flush: "none",
  },

  /**
   * 读取 UI 侧对象 id 池计数表
   */
  getObjectIdCounters: {
    invoke: (api) => api.getObjectIdCounters(),
    flush: "none",
  },

  /**
   * 应用远程 AOM 活动事件
   */
  applyRemoteActivity: {
    invoke: (api, p) => api.applyRemoteActivity(p.events, p.source),
    flush: "none",
  },

  /**
   * 清理某来源的全部远程活动登记
   */
  clearRemoteActivity: {
    invoke: (api, p) => api.clearRemoteActivity(p.source),
    flush: "none",
  },

  /**
   * 按区块查询对象 id
   */
  queryChunkObjects: {
    invoke: (api, p) => api.queryChunkObjects(p.chunkIds),
    flush: "none",
  },

  /**
   * 在合并视图上执行命中查询
   */
  hitTest: {
    invoke: (api, p) => api.hitTest(p.range, p.mode),
    flush: "none",
  },

  /**
   * 查询本端当前默认可撤销的实质操作摘要
   */
  queryLatestUndoableOperation: {
    invoke: (api) => api.queryLatestUndoableOperation(),
    flush: "none",
  },

  /**
   * 执行撤销
   */
  undo: {
    invoke: (api, p) => api.undo(p?.target ?? p?.targetNodeId ?? undefined),
    flush: "sync",
  },

  /**
   * 执行重做
   */
  redo: {
    invoke: (api) => api.redo(),
    flush: "sync",
  },

  /**
   * 应用远端到达的分子操作记录
   */
  applyRemoteOperations: {
    invoke: (api, p) => api.applyRemoteOperations(p.records),
    flush: "async",
  },

  /**
   * 分配一个分子批次 id
   */
  allocateMolId: {
    invoke: (api) => api.allocateMolId(),
    flush: "none",
  },

  /**
   * 开启一个增量式分子（手势 begin，捕获 before 快照）
   */
  beginMol: {
    invoke: (api, p) => api.beginMol(p.objectIds, p.options),
    flush: "none",
  },

  /**
   * 对进行中的分子施加增量修正（手势的每帧）
   */
  amendMol: {
    invoke: (api, p) => api.amendMol(p.molId, p.patchesByObject),
    flush: "sync",
  },

  /**
   * 定稿一个增量式分子（end-amend 物化上链）
   */
  endMol: {
    invoke: (api, p) => api.endMol(p.molId),
    flush: "sync",
  },

  /**
   * 中止一个增量式分子（丢弃 amend 流，实例还原到手势起点）
   */
  abortMol: {
    invoke: (api, p) => api.abortMol(p.molId),
    flush: "sync",
  },

  /**
   * 查询本端未闭合的增量式分子清单（断线重连对账用）
   */
  queryOpenMols: {
    invoke: (api) => api.queryOpenMols(),
    flush: "none",
  },

  /**
   * 取指定分子在给定 seq 水位之后的 amend 段（断线重连对账重发用）
   */
  queryMolAmendSince: {
    invoke: (api, p) => api.queryMolAmendSince(p.molId, p.sinceSeq),
    flush: "none",
  },

  /**
   * 查询规范化操作日志的增量根哈希（同步 digest 用）
   */
  queryLogHash: {
    invoke: (api) => api.queryLogHash(),
    flush: "none",
  },

  /**
   * 查询操作集派生的应然层序根哈希
   */
  queryDerivedLayerHash: {
    invoke: (api) => api.queryDerivedLayerHash(),
    flush: "none",
  },

  /**
   * 查询实际物化静态图的层序根哈希
   */
  queryLayerHash: {
    invoke: (api) => api.queryLayerHash(),
    flush: "none",
  },

  /**
   * 查询操作集派生的应然对象状态根哈希
   */
  queryDerivedStateHash: {
    invoke: (api) => api.queryDerivedStateHash(),
    flush: "none",
  },

  /**
   * 重捕实际物化状态（调试与显式失效处理）
   */
  refreshMaterializedProjection: {
    invoke: (api, options) => api.refreshMaterializedProjection(options),
    flush: "none",
  },

  /**
   * 等待已排定的物化重捕完成
   */
  flushProjection: {
    invoke: (api) => api.flushProjection(),
    flush: "none",
  },

  /**
   * 从当前操作集重建应然投影（索引失效兜底）
   */
  rebuildDerivedProjection: {
    invoke: (api) => api.rebuildDerivedProjection(),
    flush: "none",
  },

  /**
   * 计算对象状态的确定性校验和（同步 digest 用）
   */
  queryStateHash: {
    invoke: (api) => api.queryStateHash(),
    flush: "none",
  },

  /**
   * 按本端日志重算 follow group 注册表与当前游标
   */
  rebuildHistoryCursorFromLog: {
    invoke: (api) => api.rebuildHistoryCursorFromLog(),
    flush: "none",
  },

  /**
   * 查询同步与预览使用的当前视图摘要
   */
  queryViewDigest: {
    invoke: (api) => api.queryViewDigest(),
    flush: "none",
  },

  /**
   * 判断操作是否属于当前视图的历史操作集
   */
  hasOperationInView: {
    invoke: (api, p) => api.hasOperationInView(p.operationId),
    flush: "none",
  },

  /**
   * 查询共享历史 DAG 的元数据校验和
   */
  queryHistoryHash: {
    invoke: (api) => api.queryHistoryHash(),
    flush: "none",
  },

  /**
   * 从最近检查点恢复历史投影并局部调和物化状态
   */
  repairHistoryFromLog: {
    invoke: (api) => api.repairHistoryFromLog(),
    flush: "sync",
  },


  /**
   * 收集当前应然投影分歧对象在本地 BlobStore 中缺失的快照哈希
   */
  collectMissingDerivedBlobHashes: {
    invoke: (api) => api.collectMissingDerivedBlobHashes(),
    flush: "none",
  },

  /**
   * 从操作集派生投影局部修复物化对象与静态图（效果层分歧自愈）
   */
  repairStateFromLog: {
    invoke: (api) => api.repairStateFromLog(),
    flush: "sync",
  },
};

export { BOARD_API_ROUTES };
