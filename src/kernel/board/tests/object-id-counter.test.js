/**
 * @file 对象 id 计数兜底测试
 * @description 验证计数表落后于实际对象时，启动恢复与对象注册会单调推进计数。
 * @module kernel/board/tests/object-id-counter
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BoardCore } from "../board-core.js";
import { createAddObjectOperation, makeOperationId } from "../../hit/operation.js";
import { deserialize } from "../../objects/object-deserializer.js";

/**
 * 构造一笔增加对象记录
 * @param {number} sequence - 记录序号
 * @param {string} objectId - 对象 id
 * @param {?string} parentId - 父记录 id
 * @returns {import("../../hit/operation.js").OperationRecord} 操作记录
 */
function addRecord(sequence, objectId, parentId) {
  return createAddObjectOperation({
    id: makeOperationId("demo", sequence),
    source: "demo",
    time: sequence,
    parentId,
    chunkId: "1",
    objectId,
    data: {
      type: "StrokeObject",
      id: objectId,
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    },
    layerStackSnapshot: [],
  });
}

describe("对象 id 计数兜底", () => {
  test("启动时以日志中的对象 id 推高落后计数", () => {
    const records = [1, 2, 3, 4, 5].map((sequence) =>
      addRecord(sequence, `demo/${sequence}`, sequence === 1 ? null : `demo/op-${sequence - 1}`),
    );

    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      source: "demo",
      hitRecords: records,
      objectIdCounters: { demo: 2 },
    });

    expect(boardCore.getObjectIdCounters().demo).toBe(5);
  });


  test("启动时按日志中的分裂对象 id 推高 Core 分配器，重开不再撞号", () => {
    const records = [
      addRecord(1, "demo/1", null),
      addRecord(2, "demo/core/3", "demo/op-1"),
    ];
    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      source: "demo",
      hitRecords: records,
    });

    expect(boardCore.allocateObjectId("demo")).toBe("demo/core/4");
  });

  test("空来源分裂对象 id 同样推高 Core 分配器", () => {
    const records = [addRecord(1, "core/2", null)];
    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      source: "demo",
      hitRecords: records,
    });

    expect(boardCore.allocateObjectId("")).toBe("core/3");
  });

  test("注册对象实例推高落后计数", () => {
    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      source: "demo",
      objectIdCounters: { demo: 3 },
    });
    const obj = deserialize({
      type: "StrokeObject",
      id: "demo/9",
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    });

    boardCore.registerObjectInstance(obj);

    expect(boardCore.getObjectIdCounters().demo).toBe(9);
  });
});
