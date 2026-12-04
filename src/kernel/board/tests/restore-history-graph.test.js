/**
 * @file 历史 DAG 恢复测试
 * @description 验证 restoreHistoryGraph 对旧版日志的父版本归一化：无父首条记录挂到内置初始版本，后续无父记录按链式恢复。
 * @module kernel/board/tests/restore-history-graph
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

import { OperationLog } from "../../hit/operation-log.js";
import { HistoryGraph } from "../../hit/history-graph.js";
import {
  createRedoOperation,
  INITIAL_VERSION_ID,
  makeOperationId,
} from "../../hit/operation.js";
import { restoreHistoryGraph } from "../board-core.js";

/**
 * 构造一条旧版无父记录（parentId 为 null、不携带 parentIds）
 * @param {string} source - 发起者标识
 * @param {number} n - 操作序号
 * @param {number} time - 毫秒时间标记
 * @returns {import("../../hit/operation.js").OperationRecord} 分子操作记录
 */
const makeLegacyRecord = (source, n, time) => {
  const record = createRedoOperation({
    id: makeOperationId(source, n),
    source,
    time,
    targetUndoId: makeOperationId(source, 0),
  });
  record.parentId = null;
  delete record.parentIds;
  return record;
};

describe("restoreHistoryGraph", () => {
  test("旧版无父首条记录恢复后以初始版本为父版本", () => {
    const log = new OperationLog();
    expect(log.append(makeLegacyRecord("alice", 1, 100))).toEqual([]);
    expect(log.append(makeLegacyRecord("alice", 2, 200))).toEqual([]);

    const graph = new HistoryGraph();
    restoreHistoryGraph(log, graph);

    expect(graph.getVersion("alice/op-1").parentIds).toEqual([INITIAL_VERSION_ID]);
    expect(graph.getVersion("alice/op-2").parentIds).toEqual(["alice/op-1"]);
  });

  test("显式以初始版本为父版本的记录恢复后保持该父版本", () => {
    const log = new OperationLog();
    const record = createRedoOperation({
      id: makeOperationId("alice", 1),
      source: "alice",
      time: 100,
      targetUndoId: makeOperationId("alice", 0),
    });
    record.parentIds = [INITIAL_VERSION_ID];
    expect(log.append(record)).toEqual([]);

    const graph = new HistoryGraph();
    restoreHistoryGraph(log, graph);

    expect(graph.getVersion("alice/op-1").parentIds).toEqual([INITIAL_VERSION_ID]);
  });
});
