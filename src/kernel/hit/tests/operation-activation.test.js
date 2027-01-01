// SPDX-License-Identifier: MIT

import { OperationLog } from "../operation-log.js";
import { PersistentOperationSet } from "../operation-set.js";
import { resolveOperationActivation, resolveUndoableActivation } from "../operation-activation.js";
import {
  createAddObjectOperation,
  createDeleteObjectOperation,
  createModifyObjectOperation,
  createUndoOperation,
  createRedoOperation,
} from "../operation.js";

/**
 * 构造增加记录
 * @param {string} source - 来源
 * @param {number} n - 序号
 * @param {number} time - 时间
 * @param {?string} [molId] - 分子 id
 * @returns {Object} 操作记录
 */
function add(source, n, time, molId = null) {
  return createAddObjectOperation({
    id: `${source}/op-${n}`,
    source,
    time,
    molId,
    chunkId: "1",
    objectId: `${source}/${n}`,
    data: {},
  });
}

/**
 * 构造 Undo 记录
 * @param {string} source - 来源
 * @param {number} n - 序号
 * @param {number} time - 时间
 * @param {string[]} targetOperationIds - 目标操作 id
 * @returns {Object} 操作记录
 */
function undo(source, n, time, targetOperationIds) {
  return createUndoOperation({
    id: `${source}/op-${n}`,
    source,
    time,
    targetOperationIds,
  });
}

/**
 * 构造 Redo 记录
 * @param {string} source - 来源
 * @param {number} n - 序号
 * @param {number} time - 时间
 * @param {string} targetUndoId - 目标 Undo id
 * @returns {Object} 操作记录
 */
function redo(source, n, time, targetUndoId) {
  return createRedoOperation({
    id: `${source}/op-${n}`,
    source,
    time,
    targetUndoId,
  });
}

/**
 * 将记录加入日志和集合
 * @param {OperationLog} log - 日志
 * @param {PersistentOperationSet} set - 操作集合
 * @param {Object[]} records - 操作记录
 * @returns {PersistentOperationSet} 新集合
 */
function applyAll(log, set, records) {
  let result = set;
  for (const record of records) {
    log.append(record);
    result = result.add(record.id);
  }
  return result;
}

describe("目标操作的 active 判定", () => {
  test("重复 Undo 被吸收，Redo 只恢复生效 Undo", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    const records = [
      add("a", 1, 100),
      undo("a", 2, 200, ["a/op-1"]),
      undo("a", 3, 300, ["a/op-1"]),
      redo("a", 4, 400, "a/op-2"),
      redo("a", 5, 500, "a/op-3"),
    ];
    set = applyAll(log, set, records);
    const active = resolveOperationActivation(set, log);

    expect(active.get("a/op-1")).toBe(true);
    expect(active.get("a/op-2")).toBe(false);
    expect(active.get("a/op-3")).toBe(false);
    expect(active.get("a/op-4")).toBe(true);
    expect(active.get("a/op-5")).toBe(false);
  });

  test("同源新工作洗刷 Redo，远端新工作不洗刷", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [add("a", 1, 100), undo("a", 2, 200, ["a/op-1"]), add("a", 3, 300)]);
    let active = resolveOperationActivation(set, log);
    expect(active.get("a/op-1")).toBe(false);
    expect(active.get("a/op-4") ?? false).toBe(false);

    const otherLog = new OperationLog();
    let otherSet = new PersistentOperationSet();
    otherSet = applyAll(otherLog, otherSet, [
      add("a", 1, 100),
      undo("a", 2, 200, ["a/op-1"]),
      add("b", 1, 300),
      redo("a", 3, 400, "a/op-2"),
    ]);
    active = resolveOperationActivation(otherSet, otherLog);
    expect(active.get("a/op-1")).toBe(true);
  });

  test("显式多目标 Undo 不依赖连续位置，整组 Undo/Redo", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      add("a", 1, 100, "a/mol-1"),
      add("b", 1, 150),
      add("a", 2, 200, "a/mol-1"),
      createUndoOperation({
        id: "a/op-3",
        source: "a",
        time: 300,
        targetOperationIds: ["a/op-1", "a/op-2"],
      }),
      redo("a", 4, 400, "a/op-3"),
    ]);
    const active = resolveOperationActivation(set, log);

    expect(active.get("a/op-1")).toBe(true);
    expect(active.get("a/op-2")).toBe(true);
  });
});

describe("擦除分裂并发冲突抑制", () => {
  test("并发 modify 胜出时抑制落败的擦除 modify 及其 splitFrom 子对象", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
      createModifyObjectOperation({
        id: "b/op-1", source: "b", time: 20, chunkId: "1", objectId: "s1",
        properties: ["position"], before: {}, after: {}, sourceWatermark: { a: 1, b: 1 },
      }),
    ]);
    const active = resolveOperationActivation(set, log);
    expect(active.get("a/op-2")).toBe(false);
    expect(active.get("a/op-3")).toBe(false);
    expect(active.get("b/op-1")).toBe(true);
  });

  test("因果后继 modify（watermark 含擦除序号）不会抑制 splitFrom 子对象", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
      createModifyObjectOperation({
        id: "b/op-1", source: "b", time: 20, chunkId: "1", objectId: "s1",
        properties: ["position"], before: {}, after: {}, sourceWatermark: { a: 3, b: 1 },
      }),
    ]);
    const active = resolveOperationActivation(set, log);
    expect(active.get("a/op-2")).toBe(true);
    expect(active.get("a/op-3")).toBe(true);
    expect(active.get("b/op-1")).toBe(true);
  });

  test("并发 delete 无论时间早晚均抑制擦除 modify 及其 splitFrom 子对象", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createDeleteObjectOperation({
        id: "b/op-1", source: "b", time: 5, chunkId: "1", objectId: "s1",
        data: {}, chunks: [], sourceWatermark: { a: 1, b: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
    ]);
    const active = resolveOperationActivation(set, log);
    expect(active.get("b/op-1")).toBe(true);
    expect(active.get("a/op-2")).toBe(false);
    expect(active.get("a/op-3")).toBe(false);
  });

  test("链式离线分裂与对落败分裂子的后续编辑被传递抑制", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
      createModifyObjectOperation({
        id: "a/op-4", source: "a", time: 11, chunkId: "1", objectId: "a/core/1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 4 },
      }),
      createAddObjectOperation({
        id: "a/op-5", source: "a", time: 11, chunkId: "1", objectId: "a/core/2", data: {},
        splitFrom: { objectId: "a/core/1", recordId: "a/op-4" }, sourceWatermark: { a: 5 },
      }),
      createDeleteObjectOperation({
        id: "a/op-6", source: "a", time: 12, chunkId: "1", objectId: "a/core/2",
        data: {}, chunks: [], sourceWatermark: { a: 6 },
      }),
      createModifyObjectOperation({
        id: "b/op-1", source: "b", time: 20, chunkId: "1", objectId: "s1",
        properties: ["position"], before: {}, after: {}, sourceWatermark: { a: 1, b: 1 },
      }),
    ]);
    const active = resolveOperationActivation(set, log);
    expect(active.get("b/op-1")).toBe(true);
    for (const id of ["a/op-2", "a/op-3", "a/op-4", "a/op-5", "a/op-6"]) {
      expect(active.get(id)).toBe(false);
    }
  });

  test("撤销胜出并发记录后落败擦除与 splitFrom 子对象复活，重做后再次抑制", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
      createModifyObjectOperation({
        id: "b/op-1", source: "b", time: 20, chunkId: "1", objectId: "s1",
        properties: ["position"], before: {}, after: {}, sourceWatermark: { a: 1, b: 1 },
      }),
      createUndoOperation({
        id: "b/op-2", source: "b", time: 30, targetOperationIds: ["b/op-1"],
        sourceWatermark: { a: 1, b: 2 },
      }),
    ]);
    const afterUndo = resolveOperationActivation(set, log);
    expect(afterUndo.get("b/op-1")).toBe(false);
    expect(afterUndo.get("a/op-2")).toBe(true);
    expect(afterUndo.get("a/op-3")).toBe(true);

    const redoRecord = createRedoOperation({
      id: "b/op-3", source: "b", time: 40, targetUndoId: "b/op-2",
      sourceWatermark: { a: 1, b: 3 },
    });
    log.append(redoRecord);
    const afterRedo = resolveOperationActivation(set.add(redoRecord.id), log);
    expect(afterRedo.get("b/op-1")).toBe(true);
    expect(afterRedo.get("a/op-2")).toBe(false);
    expect(afterRedo.get("a/op-3")).toBe(false);
  });

  test("被并发抑制的擦除与 splitFrom 子对象在 resolveUndoableActivation 中仍可作为撤销目标", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, chunkId: "1", objectId: "s1", data: {},
        sourceWatermark: { a: 1 },
      }),
      createModifyObjectOperation({
        id: "a/op-2", source: "a", time: 10, chunkId: "1", objectId: "s1",
        properties: ["data"], before: {}, after: {}, sourceWatermark: { a: 2 },
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 10, chunkId: "1", objectId: "a/core/1", data: {},
        splitFrom: { objectId: "s1", recordId: "a/op-2" }, sourceWatermark: { a: 3 },
      }),
      createModifyObjectOperation({
        id: "b/op-1", source: "b", time: 20, chunkId: "1", objectId: "s1",
        properties: ["position"], before: {}, after: {}, sourceWatermark: { a: 1, b: 1 },
      }),
    ]);
    const projected = resolveOperationActivation(set, log);
    const undoable = resolveUndoableActivation(set, log);
    expect(projected.get("a/op-2")).toBe(false);
    expect(projected.get("a/op-3")).toBe(false);
    expect(undoable.get("a/op-2")).toBe(true);
    expect(undoable.get("a/op-3")).toBe(true);

    // 显式撤销后两者在基线激活表中也转为 false
    const undoA = createUndoOperation({
      id: "a/op-4", source: "a", time: 30, targetOperationIds: ["a/op-2", "a/op-3"],
      sourceWatermark: { a: 4, b: 1 },
    });
    log.append(undoA);
    const afterUndoA = resolveUndoableActivation(set.add(undoA.id), log);
    expect(afterUndoA.get("a/op-2")).toBe(false);
    expect(afterUndoA.get("a/op-3")).toBe(false);
  });
});
