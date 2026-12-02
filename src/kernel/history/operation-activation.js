/**
 * @file 目标操作激活判定
 * @description 按目标操作与 Undo/Redo 事件流计算记录是否参与板面投影。
 * @module kernel/history/operation-activation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { OPERATION_TYPES, WHITEBOARD_OPERATION_TYPES, compareRecords } from "../hit/operation.js";

/**
 * 解析 Undo 指向的对象操作 id
 * @param {import("../hit/operation.js").OperationRecord} record - Undo 记录
 * @param {import("../hit/operation-log.js").OperationLog} log - 操作日志
 * @returns {string[]} 目标操作 id
 */
function getUndoTargetOperationIds(record, log) {
  const ids = new Set(record.payload?.targetOperationIds ?? []);
  if (record.payload?.targetNodeId) ids.add(record.payload.targetNodeId);
  if (record.payload?.targetSupraId) {
    for (const member of log.getSupraIdMembers(record.payload.targetSupraId)) {
      ids.add(member.id);
    }
  }
  return [...ids];
}

/**
 * 计算操作记录的 active 状态
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("../hit/operation-log.js").OperationLog} log - 操作日志
 * @param {Map<string, import("../hit/operation.js").OperationRecord>} [latestWorkBySource] - 各来源最新对象工作（可选优化索引）
 * @param {Map<string, Object>} [undoStatesOut] - 可选 Undo 状态输出表
 * @returns {Map<string, boolean>} 对象操作是否参与投影、Redo 是否生效
 */
function resolveOperationActivation(operationSet, log, latestWorkBySource, undoStatesOut) {
  const records = operationSet.ids().map((id) => log.get(id)).filter(Boolean).sort(compareRecords);
  const active = new Map();
  const undoStates = undoStatesOut ?? new Map();
  for (const record of records) {
    if (WHITEBOARD_OPERATION_TYPES.includes(record.type)) {
      if (latestWorkBySource === undefined) {
        for (const [undoId, state] of undoStates) {
          const undo = log.get(undoId);
          if (
            state.source === record.source &&
            !state.redone &&
            compareRecords(record, undo) > 0
          ) {
            state.washed = true;
          }
        }
      }
      active.set(record.id, true);
      continue;
    }
    if (record.type === OPERATION_TYPES.UNDO) {
      const targets = getUndoTargetOperationIds(record, log);
      const effective = targets.some((id) => active.get(id) === true);
      for (const id of targets) active.set(id, false);
      undoStates.set(record.id, {
        source: record.source,
        targets,
        effective,
        redone: false,
        washed: false,
      });
      active.set(record.id, false);
      continue;
    }
    if (record.type === OPERATION_TYPES.REDO) {
      const state = undoStates.get(record.payload.targetUndoId);
      const latestWork = latestWorkBySource?.get(state?.source);
      const undo = log.get(record.payload.targetUndoId);
      const washedByWork = latestWork !== undefined && undo !== null &&
        compareRecords(latestWork, undo) > 0 && compareRecords(latestWork, record) < 0;
      const effective = state !== undefined && state.effective && !state.redone && !state.washed && !washedByWork;
      if (effective) {
        for (const id of state.targets) active.set(id, true);
        state.redone = true;
      }
      active.set(record.id, effective);
      continue;
    }
    active.set(record.id, false);
  }
  return active;
}

/**
 * 计算 Undo 登记册状态
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("../hit/operation-log.js").OperationLog} log - 操作日志
 * @returns {Map<string, Object>} Undo 状态表
 */
function resolveUndoRegistry(operationSet, log) {
  const states = new Map();
  resolveOperationActivation(operationSet, log, undefined, states);
  return states;
}

export { getUndoTargetOperationIds, resolveOperationActivation, resolveUndoRegistry };
