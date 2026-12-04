/**
 * @file 汇合写入游标
 * @description 由真实父版本 frontier 派生确定性写入 key 与持久化操作集合，不创建虚拟历史版本。
 * @module kernel/hit/join-cursor
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { PersistentOperationSet } from "./operation-set.js";
import { canonicalJson } from "../utils/canonical-json.js";

/**
 * 汇合写入游标
 * @typedef {Object} JoinCursor
 * @property {string} groupId - 所属 follow group id
 * @property {string[]} parentIds - 排序去重后的真实父版本 id
 * @property {string} key - 单父时复用版本 id，其余情况按 group 与父列表派生
 * @property {PersistentOperationSet} operationSet - 真实父版本操作集合的并集
 * @property {string} operationSetRoot - 操作集合根哈希
 */

/**
 * 创建汇合写入游标
 * @param {{groupId?: string, parentIds?: string[], historyGraph: import("./history-graph.js").HistoryGraph}} options - 所属组、父版本 frontier 与历史图
 * @returns {JoinCursor} 不可变汇合游标
 * @throws {Error} groupId 不是非空字符串时抛出
 */
function createJoinCursor({ groupId = "main", parentIds = [], historyGraph }) {
  if (typeof groupId !== "string" || groupId.length === 0) {
    throw new Error("JoinCursor 需要非空 groupId");
  }
  const normalizedParentIds = [...new Set(parentIds)].sort();
  let operationSet = new PersistentOperationSet();
  for (const parentId of normalizedParentIds) {
    operationSet = operationSet.union(historyGraph.getOperationSet(parentId));
  }
  const key = normalizedParentIds.length === 1
    ? normalizedParentIds[0]
    : `join:${canonicalJson([groupId, normalizedParentIds])}`;
  return Object.freeze({
    groupId,
    parentIds: Object.freeze(normalizedParentIds),
    key,
    operationSet,
    operationSetRoot: operationSet.rootHash,
  });
}

export { createJoinCursor };
