/**
 * @file 目标操作激活判定
 * @description 按目标操作与 Undo/Redo 事件流计算记录是否参与板面投影。
 * @module kernel/hit/operation-activation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  OPERATION_TYPES,
  WHITEBOARD_OPERATION_TYPES,
  compareRecords,
  parseOperationId,
} from "./operation.js";

/**
 * 解析 Undo 指向的对象操作 id
 * @param {import("./operation.js").OperationRecord} record - Undo 记录
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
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
 * 判断指定来源的工作记录中是否存在严格位于 undo 与 redo 之间的记录
 * @param {Object[]|undefined} works - 按记录全序排列的白板操作记录
 * @param {Object} undo - Undo 记录
 * @param {Object} redo - Redo 记录
 * @returns {boolean} 是否存在中间工作记录
 * @private
 */
function hasWorkBetween(works, undo, redo) {
  if (!Array.isArray(works) || works.length === 0) return false;
  let lo = 0;
  let hi = works.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareRecords(works[mid], undo) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < works.length && compareRecords(works[lo], redo) < 0;
}

/**
 * 判断记录 earlier 是否在因果上先于记录 later（happened-before）
 * @param {import("./operation.js").OperationRecord} earlier - 前驱候选记录
 * @param {import("./operation.js").OperationRecord} later - 后继候选记录
 * @returns {boolean} earlier 是否因果先于 later
 * @private
 */
function happensBefore(earlier, later) {
  const earlierParts = parseOperationId(earlier?.id);
  const laterParts = parseOperationId(later?.id);
  if (earlierParts === null || laterParts === null) return false;
  const watermark = later?.sourceWatermark;
  if (watermark && typeof watermark === "object" && Object.keys(watermark).length > 0) {
    return (watermark[earlierParts.source] ?? 0) >= earlierParts.n;
  }
  if (Array.isArray(later?.parentIds) && later.parentIds.includes(earlier.id)) return true;
  if (later?.parentId === earlier.id) return true;
  return earlierParts.source === laterParts.source && laterParts.n > earlierParts.n;
}

/**
 * 判断记录是否会与源对象的擦除分裂竞争状态所有权
 * @param {import("./operation.js").OperationRecord} record - 操作记录
 * @returns {boolean} 是否为竞争记录
 * @private
 */
function isSplitCompetitor(record) {
  if (record.type === OPERATION_TYPES.MODIFY_OBJECT) return true;
  if (record.type === OPERATION_TYPES.DELETE_OBJECT) return true;
  return (
    record.type === OPERATION_TYPES.UNCHOOSE_OBJECT &&
    record.discard === true &&
    record.payload?.restoreRef !== undefined
  );
}

/**
 * 抑制在并发冲突中落败的擦除记录及其分裂子对象（含链式分裂与离线后继编辑）
 * @param {import("./operation.js").OperationRecord[]} records - 已按全序排列的操作记录
 * @param {Map<string, boolean>} active - 激活判定表（原地更新）
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
 * @returns {void}
 * @private
 */
function suppressConflictingSplits(records, active, log) {
  const splitAdds = records.filter(
    (record) =>
      record.type === OPERATION_TYPES.ADD_OBJECT &&
      record.payload?.splitFrom !== undefined,
  );
  if (splitAdds.length === 0) return;

  const competitorsByObject = new Map();
  for (const record of records) {
    if (!isSplitCompetitor(record)) continue;
    const objectId = record.payload?.objectId;
    if (typeof objectId !== "string") continue;
    const list = competitorsByObject.get(objectId) ?? [];
    list.push(record);
    competitorsByObject.set(objectId, list);
  }

  const suppressedObjectIds = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const splitAdd of splitAdds) {
      if (active.get(splitAdd.id) !== true) continue;
      const { objectId: originId, recordId: eraseRecordId } = splitAdd.payload.splitFrom;
      const eraseRecord = log.get(eraseRecordId);
      const originSuppressed = suppressedObjectIds.has(originId);
      const eraseInactive = !eraseRecord || active.get(eraseRecord.id) !== true;
      let beatenByConcurrent = false;
      if (!originSuppressed && !eraseInactive) {
        const competitors = competitorsByObject.get(originId) ?? [];
        for (const rival of competitors) {
          if (rival.id === eraseRecord.id) continue;
          if (active.get(rival.id) !== true) continue;
          if (happensBefore(eraseRecord, rival)) continue;
          if (
            rival.type === OPERATION_TYPES.DELETE_OBJECT ||
            compareRecords(eraseRecord, rival) < 0
          ) {
            beatenByConcurrent = true;
            break;
          }
        }
      }
      if (originSuppressed || eraseInactive || beatenByConcurrent) {
        active.set(splitAdd.id, false);
        suppressedObjectIds.add(splitAdd.payload.objectId);
        if (
          eraseRecord &&
          (originSuppressed || beatenByConcurrent) &&
          active.get(eraseRecord.id) === true
        ) {
          active.set(eraseRecord.id, false);
        }
        changed = true;
      }
    }
    if (suppressedObjectIds.size > 0) {
      for (const record of records) {
        if (
          WHITEBOARD_OPERATION_TYPES.includes(record.type) &&
          active.get(record.id) === true &&
          suppressedObjectIds.has(record.payload?.objectId)
        ) {
          active.set(record.id, false);
          changed = true;
        }
      }
    }
  }
}

/**
 * 计算仅含 Undo/Redo 阶段的操作记录激活状态（不含并发擦除分裂抑制）
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
 * @param {Map<string, Object[]>} [workBySource] - 各来源按记录全序排列的白板操作记录（可选索引）
 * @param {Map<string, Object>} [undoStatesOut] - 可选 Undo 状态输出表
 * @returns {{ records: Object[], active: Map<string, boolean> }} 排序记录与 Undo/Redo 阶段激活表
 * @private
 */
function _resolveBaseActivation(operationSet, log, workBySource, undoStatesOut) {
  const records = operationSet.ids().map((id) => log.get(id)).filter(Boolean).sort(compareRecords);
  const active = new Map();
  const undoStates = undoStatesOut ?? new Map();
  for (const record of records) {
    if (WHITEBOARD_OPERATION_TYPES.includes(record.type)) {
      if (workBySource === undefined) {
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
      const undo = log.get(record.payload.targetUndoId);
      const washedByWork = state !== undefined && undo !== null &&
        hasWorkBetween(workBySource?.get(state.source), undo, record);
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
  return { records, active };
}

/**
 * 计算操作记录的可撤销基线 active 状态（仅 Undo/Redo 阶段，不受并发擦除分裂抑制影响）
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
 * @param {Map<string, Object[]>} [workBySource] - 各来源按记录全序排列的白板操作记录（可选索引）
 * @param {Map<string, Object>} [undoStatesOut] - 可选 Undo 状态输出表
 * @returns {Map<string, boolean>} 对象操作是否仍处于可撤销基线状态
 */
function resolveUndoableActivation(operationSet, log, workBySource, undoStatesOut) {
  return _resolveBaseActivation(operationSet, log, workBySource, undoStatesOut).active;
}

/**
 * 计算操作记录的 active 状态
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
 * @param {Map<string, Object[]>} [workBySource] - 各来源按记录全序排列的白板操作记录（可选索引）
 * @param {Map<string, Object>} [undoStatesOut] - 可选 Undo 状态输出表
 * @returns {Map<string, boolean>} 对象操作是否参与投影、Redo 是否生效
 */
function resolveOperationActivation(operationSet, log, workBySource, undoStatesOut) {
  const { records, active } = _resolveBaseActivation(operationSet, log, workBySource, undoStatesOut);
  suppressConflictingSplits(records, active, log);
  return active;
}

/**
 * 计算 Undo 登记册状态
 * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 操作集合
 * @param {import("./operation-log.js").OperationLog} log - 操作日志
 * @returns {Map<string, Object>} Undo 状态表
 */
function resolveUndoRegistry(operationSet, log) {
  const states = new Map();
  resolveUndoableActivation(operationSet, log, undefined, states);
  return states;
}

export {
  getUndoTargetOperationIds,
  resolveUndoableActivation,
  resolveOperationActivation,
  resolveUndoRegistry,
};
