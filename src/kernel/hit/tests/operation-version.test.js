// SPDX-License-Identifier: MIT

import {
  OPERATION_TYPES,
  createMergeVersionOperation,
  normalizeOperationRecord,
  validateOperation,
} from "../operation.js";

describe("版本元数据", () => {
  test("merge-version 保留父版本与同步水位", () => {
    const record = createMergeVersionOperation({
      id: "a/op-2",
      source: "a",
      time: 100,
      parentIds: ["a/op-1", "b/op-1"],
      operationSetRoot: "1234abcd",
      sourceWatermark: { a: 2, b: 1 },
      groupId: "group:a/op-2",
    });

    expect(record.type).toBe(OPERATION_TYPES.MERGE_VERSION);
    expect(record.parentIds).toEqual(["a/op-1", "b/op-1"]);
    expect(record.operationSetRoot).toBe("1234abcd");
    expect(record.sourceWatermark).toEqual({ a: 2, b: 1 });
    expect(record.groupId).toBe("group:a/op-2");
    expect(validateOperation(record)).toEqual([]);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });

  test("旧 parentId 只读归一为 parentIds", () => {
    const normalized = normalizeOperationRecord({ parentId: "a/op-1" });
    expect(normalized.parentIds).toEqual(["a/op-1"]);
    expect(normalized.operationSetRoot).toBeNull();
    expect(normalized.sourceWatermark).toEqual({});
    expect(normalized.groupId).toBe("main");
  });

  test("归一化保留显式 null groupId", () => {
    expect(normalizeOperationRecord({ groupId: null }).groupId).toBeNull();
  });
});
