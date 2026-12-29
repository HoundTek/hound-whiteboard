/**
 * @file 历史图拓扑重建
 * @description 按权威操作日志中的版本父依赖拓扑顺序重建共享 HistoryGraph。
 * @module kernel/board/history-graph-restore
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { compareRecords, INITIAL_VERSION_ID } from "../hit/operation.js";

/**
 * 按版本依赖重建共享历史 DAG
 * @param {import("../hit/operation-log.js").OperationLog} operationLog - 已恢复的权威操作日志
 * @param {import("../hit/history-graph.js").HistoryGraph} historyGraph - 待填充的历史图
 * @throws {Error} 父记录缺失或父依赖存在循环时抛出
 * @returns {void}
 */
function restoreHistoryGraph(operationLog, historyGraph) {
  const records = operationLog.toArray().sort(compareRecords);
  const recordById = new Map(records.map((record) => [record.id, record]));
  const dependents = new Map();
  const indegrees = new Map();
  const ready = [];
  for (const record of records) {
    const parentIds = [
      ...new Set(
        record.parentIds ?? (record.parentId ? [record.parentId] : []),
      ),
    ];
    // 内置初始版本不进日志，由 HistoryGraph 构造时自带，视为恒已满足
    const logParentIds = parentIds.filter(
      (parentId) => parentId !== INITIAL_VERSION_ID,
    );
    indegrees.set(record.id, logParentIds.length);
    if (logParentIds.length === 0) ready.push(record.id);
    for (const parentId of logParentIds) {
      if (!recordById.has(parentId)) {
        throw new Error(`版本 ${record.id} 的父记录不存在：${parentId}`);
      }
      const children = dependents.get(parentId) ?? [];
      children.push(record.id);
      dependents.set(parentId, children);
    }
  }

  let previousVersionId = null;
  let processed = 0;
  for (let index = 0; index < ready.length; index += 1) {
    const id = ready[index];
    const record = recordById.get(id);
    const declaredParents =
      record.parentIds ?? (record.parentId ? [record.parentId] : []);
    const parentIds =
      declaredParents.length > 0
        ? declaredParents
        : record.parentId && historyGraph.getVersion(record.parentId)
          ? [record.parentId]
          : previousVersionId === null
            ? [INITIAL_VERSION_ID]
            : [previousVersionId];
    historyGraph.addVersion({
      id,
      parentIds,
      sourceWatermark: record.sourceWatermark ?? {},
      operationSetRoot: record.operationSetRoot ?? undefined,
    });
    previousVersionId = id;
    processed += 1;
    for (const childId of dependents.get(id) ?? []) {
      const remaining = indegrees.get(childId) - 1;
      indegrees.set(childId, remaining);
      if (remaining === 0) ready.push(childId);
    }
  }
  if (processed !== records.length) {
    throw new Error("历史版本父依赖存在循环");
  }
}

export { restoreHistoryGraph };
