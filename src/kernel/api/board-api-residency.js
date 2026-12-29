/**
 * @file Board API 路由驻留准备
 * @description 在 RPC 路由调用前按参数确保对象/区块已驻留，并在调用后释放临时加载。
 * @module kernel/api/board-api-residency
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BOARD_API_ROUTES } from "./board-api-routes.js";
import { collectRecordBlobHashes } from "../hit/operation.js";
import { PersistentOperationSet } from "../hit/operation-set.js";
import {
  collectRecordChunkIds,
  collectRedoTransitionRecords,
  collectUndoTransitionRecords,
} from "./undo-transition.js";

/**
 * 需要按对象 id 准备驻留的 route
 * @type {Record<string, (params: Object) => string[]|undefined>}
 */
const OBJECT_ROUTES = {
  queryObject: (params) => [params.objectId],
  queryObjects: (params) => (params?.residentOnly === true ? [] : params.ids),
  queryObjectDetails: (params) => params.ids,
  deleteObjects: (params) => params.objectIds,
  addActiveObjects: (params) => params.objectIds,
  discardActiveObjects: (params) => params.objectIds,
  commitObjects: (params) => params.objectIds,
  modifyObject: (params) => [params.objectId],
  modifyObjects: (params) =>
    (params.patches ?? []).map((entry) => entry?.objectId),
  appendListItem: (params) => [params.objectId],
  replaceListItem: (params) => [params.objectId],
  removeListItem: (params) => [params.objectId],
};

/**
 * 为过渡记录准备区块驻留与缺失快照
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {Object[]} records - 过渡记录
 * @param {{ loadChunks?: boolean }} [options={}] - 驻留选项；loadChunks=false 时仅补齐缺失快照
 * @returns {Promise<(() => void)|null>} 释放函数；缓存/无需加载时为 null
 */
async function ensureTransitionResident(
  boardCore,
  records,
  { loadChunks = true } = {},
) {
  if (records.length === 0) return null;
  const hashes = new Set();
  for (const record of records) {
    for (const hash of collectRecordBlobHashes(record)) hashes.add(hash);
  }
  if (typeof boardCore.ensureBlobsLoaded === "function") {
    await boardCore.ensureBlobsLoaded(hashes);
  }
  if (
    !loadChunks ||
    (typeof boardCore.memoryMode === "function" && boardCore.memoryMode())
  ) {
    return null;
  }
  const chunkIds = collectRecordChunkIds(boardCore, records);
  return boardCore.ensureChunksResident(
    [...chunkIds],
    "route-transition",
  );
}

/**
 * 按 route 准备驻留
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {string} route - RPC route 名
 * @param {Object} [params={}] - RPC 参数
 * @param {import("../hit/operation-set.js").PersistentOperationSet} [operationSet] - 当前游标操作集
 * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
 */
async function prepareRouteResidency(boardCore, route, params = {}, operationSet) {
  if (boardCore === null || boardCore === undefined) return null;
  const isMemoryMode =
    typeof boardCore.memoryMode === "function" && boardCore.memoryMode();
  const loadChunks = !isMemoryMode;
  if (route === "undo") {
    return ensureTransitionResident(
      boardCore,
      collectUndoTransitionRecords(boardCore, params.targetNodeId, operationSet),
      { loadChunks },
    );
  }
  if (route === "redo") {
    return ensureTransitionResident(
      boardCore,
      collectRedoTransitionRecords(boardCore, operationSet),
      { loadChunks },
    );
  }
  if (route === "abortSupra") {
    // 超分子成员可能已随视口卸载离开内存；中止会逐个逆放成员记录，先按记录点名区块准备驻留
    const supraId = boardCore.hitCommitter?.getSupraId?.(params.key);
    if (!supraId) return null;
    return ensureTransitionResident(
      boardCore,
      boardCore.operationLog?.getSupraIdMembers?.(supraId) ?? [],
      { loadChunks },
    );
  }
  if (route === "repairHistoryFromLog") {
    // 历史恢复可能涉及当前驻留之外的记录；修复是低频路径，按日志准备区块
    return ensureTransitionResident(
      boardCore,
      boardCore.operationLog?.toJSON?.() ?? [],
      { loadChunks },
    );
  }
  if (isMemoryMode) {
    return null;
  }
  if (route === "queryObjectList") {
    await boardCore.ensureObjectTypeIndex();
    return null;
  }
  if (route === "queryChunkObjects") {
    await boardCore.ensureChunkMetadata(params.chunkIds ?? []);
    return null;
  }

  if (route === "queryObjects" && params?.residentOnly === true) {
    return null;
  }

  const resolveObjectIds = OBJECT_ROUTES[route];
  if (resolveObjectIds !== undefined) {
    const objectIds = resolveObjectIds(params) ?? [];
    return boardCore.ensureObjectsResident(objectIds, `route:${route}`);
  }
  return null;
}

/**
 * 调用 RPC route（先准备驻留，再执行，最后释放）
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {import("./board-api.js").BoardApi} api - BoardApi 实例
 * @param {string} route - RPC route 名
 * @param {Object} [params={}] - RPC 参数
 * @returns {Promise<*>} 调用结果
 */
async function invokeBoardApiRoute(boardCore, api, route, params = {}) {
  const entry = BOARD_API_ROUTES[route];
  if (!entry) {
    throw new Error(`未知 route：${route}`);
  }
  let operationSet;
  if (route === "undo" || route === "redo") {
    const writeParentIds = api.queryHistory?.().writeParentIds;
    if (Array.isArray(writeParentIds)) {
      operationSet = new PersistentOperationSet();
      for (const parentId of writeParentIds) {
        operationSet = operationSet.union(boardCore.historyGraph.getOperationSet(parentId));
      }
    }
  }
  const release = await prepareRouteResidency(boardCore, route, params, operationSet);
  try {
    const result = await entry.invoke(api, params);
    if (
      (route === "undo" ||
        route === "redo" ||
        route === "repairHistoryFromLog" ||
        route === "repairStateFromLog") &&
      typeof api.collectMissingDerivedBlobHashes === "function" &&
      typeof boardCore.ensureBlobsLoaded === "function"
    ) {
      const missing = api.collectMissingDerivedBlobHashes();
      if (Array.isArray(missing) && missing.length > 0) {
        await boardCore.ensureBlobsLoaded(missing);
        api.repairStateFromLog?.();
      }
    }
    return result;
  } finally {
    release?.();
  }
}

export {
  OBJECT_ROUTES,
  prepareRouteResidency,
  invokeBoardApiRoute,
};
