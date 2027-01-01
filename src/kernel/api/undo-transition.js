/**
 * @file 撤销/重做过渡记录
 * @description 按目标事件流收集 Undo/Redo 关联的记录与区块，供效果应用前准备驻留。
 * @module kernel/api/undo-transition
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../objects/object-deserializer.js";
import { OPERATION_TYPES, WHITEBOARD_OPERATION_TYPES, compareRecords } from "../hit/operation.js";
import { RectangleRange } from "../range/index.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import {
  getUndoTargetOperationIds,
  resolveOperationActivation,
  resolveUndoRegistry,
} from "../hit/operation-activation.js";

/**
 * 判断记录是否为纯选区边界操作（非 discard 的 choose/unchoose）
 * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
 * @returns {boolean} 是否为纯选区记录
 */
function isPureSelectionRecord(record) {
  return (
    record?.type === OPERATION_TYPES.CHOOSE_OBJECT ||
    (record?.type === OPERATION_TYPES.UNCHOOSE_OBJECT && record.discard !== true)
  );
}

/**
 * 解析缺省撤销的目标代表记录（跳过仅含纯选区边界的分子）
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {import("../hit/operation-set.js").PersistentOperationSet} operationSet - 当前操作集
 * @param {Map<string, boolean>} active - 激活判定表
 * @returns {?import("../hit/operation.js").OperationRecord} 目标记录；无可用目标时为 null
 */
function resolveDefaultUndoTargetRecord(boardCore, operationSet, active) {
  const log = boardCore.operationLog;
  const source = boardCore.hitCommitter.source;
  const records = operationSet.ids().map((id) => log.get(id)).filter(Boolean).sort(compareRecords);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (
      record.source !== source ||
      !WHITEBOARD_OPERATION_TYPES.includes(record.type) ||
      active.get(record.id) !== true
    ) {
      continue;
    }
    if (isPureSelectionRecord(record)) {
      if (!record.molId) continue;
      const activeMembers = log
        .getMoleculeMembers(record.molId)
        .filter((member) => operationSet.has(member.id) && active.get(member.id) === true);
      if (activeMembers.every(isPureSelectionRecord)) continue;
    }
    return record;
  }
  return null;
}

/**
 * 解析一次撤销调用命中的全部活动记录
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {string|{targetOperationIds?: string[], targetMolIds?: string[]}|null|undefined} target - 撤销目标
 * @param {import("../hit/operation-set.js").PersistentOperationSet} operationSet - 当前操作集
 * @param {Map<string, boolean>} active - 激活判定表
 * @returns {import("../hit/operation.js").OperationRecord[]} 按全序排列的目标记录
 */
function resolveUndoTargetRecords(boardCore, target, operationSet, active) {
  const log = boardCore.operationLog;
  if (target !== null && typeof target === "object") {
    const byId = new Map();
    const addIfActive = (record) => {
      if (record && operationSet.has(record.id) && active.get(record.id) === true) {
        byId.set(record.id, record);
      }
    };
    if (Array.isArray(target.targetOperationIds)) {
      for (const id of target.targetOperationIds) addIfActive(log.get(id));
    }
    if (Array.isArray(target.targetMolIds)) {
      for (const molId of target.targetMolIds) {
        if (typeof molId !== "string" || molId === "") continue;
        for (const member of log.getMoleculeMembers(molId)) addIfActive(member);
      }
    }
    return [...byId.values()].sort(compareRecords);
  }
  let record = null;
  if (typeof target === "string") {
    if (operationSet.has(target) && active.get(target) === true) {
      record = log.get(target);
    }
  } else {
    record = resolveDefaultUndoTargetRecord(boardCore, operationSet, active);
  }
  if (!record) return [];
  if (record.molId) {
    return log
      .getMoleculeMembers(record.molId)
      .filter((member) => operationSet.has(member.id) && active.get(member.id) === true)
      .sort(compareRecords);
  }
  return [record];
}

/**
 * 收集撤销会回退的记录
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {string|{targetOperationIds?: string[], targetMolIds?: string[]}} [target] - 显式目标操作 id 或目标集
 * @param {import("../hit/operation-set.js").PersistentOperationSet} [operationSet] - 当前游标操作集，缺省兼容全局合并集
 * @returns {Object[]} 将被回退的记录
 */
function collectUndoTransitionRecords(
  boardCore,
  target,
  operationSet = boardCore.historyGraph.getMergedOperationSet(),
) {
  const log = boardCore.operationLog;
  const active = resolveOperationActivation(operationSet, log);
  return resolveUndoTargetRecords(boardCore, target, operationSet, active);
}

/**
 * 收集重做会重新应用的记录
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {import("../hit/operation-set.js").PersistentOperationSet} [operationSet] - 当前游标操作集，缺省兼容全局合并集
 * @returns {Object[]} 将被重放的记录
 */
function collectRedoTransitionRecords(
  boardCore,
  operationSet = boardCore.historyGraph.getMergedOperationSet(),
) {
  const log = boardCore.operationLog;
  const source = boardCore.hitCommitter.source;
  const candidates = [...resolveUndoRegistry(operationSet, log)]
    .filter(([, state]) => state.source === source && state.effective && !state.redone && !state.washed)
    .sort(([left], [right]) => compareRecords(log.get(left), log.get(right)));
  const target = candidates.at(-1);
  if (!target) return [];
  return getUndoTargetOperationIds(log.get(target[0]), log)
    .map((id) => log.get(id))
    .filter(Boolean);
}

/**
 * 收集 Undo/Redo 记录点名的目标成员记录
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {Object[]} records - 到达记录
 * @returns {Object[]} 被重放的成员记录
 */
function collectRecordsAffectedByHistoryOperations(boardCore, records) {
  const log = boardCore.operationLog;
  const affected = [];
  for (const record of records) {
    if (record.type !== OPERATION_TYPES.UNDO && record.type !== OPERATION_TYPES.REDO) continue;
    const undo = record.type === OPERATION_TYPES.UNDO
      ? record
      : log.get(record.payload?.targetUndoId);
    if (!undo) continue;
    for (const id of getUndoTargetOperationIds(undo, log)) {
      const target = log.get(id);
      if (target) affected.push(target);
    }
  }
  return affected;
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
 * 收集记录点名的区块
 * @description 取 payload 的 chunkId/chunks、对象覆盖索引，以及 ADD/DELETE/MODIFY
 * 快照几何覆盖的区块；供回放或撤销前做区块级 FullLoad。
 * @param {import("../board/board-core.js").BoardCore} boardCore - 板核心
 * @param {Object[]} records - 操作记录
 * @returns {Set<number>} 区块 id 集合
 */
function collectRecordChunkIds(boardCore, records) {
  const chunkIds = new Set();
  const addChunkId = (value) => {
    const chunkId = Number(value);
    if (Number.isInteger(chunkId) && chunkId > 0) chunkIds.add(chunkId);
  };
  const addChunksEntries = (entries) => {
    for (const entry of entries ?? []) addChunkId(entry?.chunkId);
  };
  const addSnapshotCover = (snapshot) => {
    if (snapshot === undefined || snapshot === null) return;
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    let obj;
    try {
      obj = deserialize(snapshot);
    } catch {
      return;
    }
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    for (const chunkId of ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    )) {
      chunkIds.add(chunkId);
    }
  };

  const collectRecord = (record) => {
    const payload = record?.payload ?? {};
    addChunkId(payload.chunkId);
    const chunks = payload.chunks;
    if (Array.isArray(chunks)) {
      addChunksEntries(chunks);
    } else if (chunks && typeof chunks === "object") {
      addChunksEntries(chunks.before);
      addChunksEntries(chunks.after);
    }
    if (typeof payload.objectId === "string") {
      for (const chunkId of boardCore.getObjectCoverChunks(payload.objectId) ?? []) {
        chunkIds.add(chunkId);
      }
    }
    switch (record?.type) {
      case OPERATION_TYPES.ADD_OBJECT:
      case OPERATION_TYPES.DELETE_OBJECT:
        addSnapshotCover(payload.ref);
        break;
      case OPERATION_TYPES.MODIFY_OBJECT:
        addSnapshotCover(payload.beforeRef);
        addSnapshotCover(payload.afterRef);
        break;
      case OPERATION_TYPES.UNCHOOSE_OBJECT:
        addSnapshotCover(payload.restoreRef);
        break;
      case OPERATION_TYPES.RESTORE_VERSION:
        for (const entry of payload.snapshot?.objects ?? []) {
          addSnapshotCover(entry?.ref ?? entry);
        }
        for (const entry of payload.snapshot?.trash ?? []) {
          addSnapshotCover(entry?.ref ?? entry?.data);
        }
        for (const metadata of payload.snapshot?.chunkMetadataList ?? []) addChunkId(metadata.chunkId);
        break;
      default:
        break;
    }
  };

  for (const record of records) collectRecord(record);
  for (const record of collectRecordsAffectedByHistoryOperations(boardCore, records)) {
    collectRecord(record);
  }
  return chunkIds;
}

export {
  isPureSelectionRecord,
  resolveDefaultUndoTargetRecord,
  resolveUndoTargetRecords,
  collectUndoTransitionRecords,
  collectRedoTransitionRecords,
  collectRecordChunkIds,
};
