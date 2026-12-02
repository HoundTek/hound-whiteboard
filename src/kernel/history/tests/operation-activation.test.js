// SPDX-License-Identifier: MIT

import { OperationLog } from "../../hit/operation-log.js";
import { PersistentOperationSet } from "../operation-set.js";
import { resolveOperationActivation } from "../operation-activation.js";
import {
  createAddObjectOperation,
  createUndoOperation,
  createRedoOperation,
} from "../../hit/operation.js";

/**
 * 构造增加记录
 * @param {string} source - 来源
 * @param {number} n - 序号
 * @param {number} time - 时间
 * @param {?string} [supraId] - 超分子 id
 * @returns {Object} 操作记录
 */
function add(source, n, time, supraId = null) {
  return createAddObjectOperation({
    id: `${source}/op-${n}`,
    source,
    time,
    supraId,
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

  test("supra 分组不依赖连续位置，整组 Undo/Redo", () => {
    const log = new OperationLog();
    let set = new PersistentOperationSet();
    set = applyAll(log, set, [
      add("a", 1, 100, "a/supra-1"),
      add("b", 1, 150),
      add("a", 2, 200, "a/supra-1"),
      createUndoOperation({
        id: "a/op-3",
        source: "a",
        time: 300,
        targetSupraId: "a/supra-1",
      }),
      redo("a", 4, 400, "a/op-3"),
    ]);
    const active = resolveOperationActivation(set, log);

    expect(active.get("a/op-1")).toBe(true);
    expect(active.get("a/op-2")).toBe(true);
  });
});
