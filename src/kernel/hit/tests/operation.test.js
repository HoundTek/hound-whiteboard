// SPDX-License-Identifier: MIT
import {
  OPERATION_TYPES,
  WHITEBOARD_OPERATION_TYPES,
  makeOperationId,
  parseOperationId,
  compareTimeMarks,
  createAddObjectOperation,
  createModifyObjectOperation,
  createDeleteObjectOperation,
  createChooseObjectOperation,
  createUnchooseObjectOperation,
  createUndoOperation,
  createRedoOperation,
  createBranchGroupOperation,
  validateOperation,
} from "../operation.js";

/** 公共属性样例 */
const BASE_FIELDS = Object.freeze({
  id: "alice/op-3",
  source: "alice",
  time: 1730000000000,
  parentId: "alice/op-2",
});

describe("操作 id", () => {
  test("构造与解析往返一致", () => {
    const id = makeOperationId("alice", 12);
    expect(id).toBe("alice/op-12");
    expect(parseOperationId(id)).toEqual({ source: "alice", n: 12 });
  });

  test("source 含斜杠以外的字符也可解析", () => {
    expect(parseOperationId("user-7/op-0")).toEqual({ source: "user-7", n: 0 });
  });

  test("非法 id 解析为 null", () => {
    expect(parseOperationId("alice-op-1")).toBeNull();
    expect(parseOperationId("")).toBeNull();
    expect(parseOperationId(null)).toBeNull();
    expect(parseOperationId(42)).toBeNull();
  });
});

describe("时间标记比较（时钟环）", () => {
  const at = (time, source) => ({ ...BASE_FIELDS, time, source });

  test("毫秒数决定先后", () => {
    expect(compareTimeMarks(at(100, "bob"), at(200, "alice"))).toBeLessThan(0);
    expect(compareTimeMarks(at(200, "alice"), at(100, "bob"))).toBeGreaterThan(0);
  });

  test("同毫秒按 author 字典序", () => {
    expect(compareTimeMarks(at(100, "alice"), at(100, "bob"))).toBeLessThan(0);
    expect(compareTimeMarks(at(100, "bob"), at(100, "alice"))).toBeGreaterThan(0);
  });

  test("时间标记相同为 0", () => {
    expect(compareTimeMarks(at(100, "alice"), at(100, "alice"))).toBe(0);
  });
});

describe("操作类型分类", () => {
  test("白板操作与历史控制操作使用统一记录模型", () => {
    expect(WHITEBOARD_OPERATION_TYPES).toHaveLength(6);
    expect(Object.values(OPERATION_TYPES)).toHaveLength(10);
    expect(WHITEBOARD_OPERATION_TYPES).not.toContain(OPERATION_TYPES.UNDO);
    expect(WHITEBOARD_OPERATION_TYPES).not.toContain(OPERATION_TYPES.REDO);
    expect(WHITEBOARD_OPERATION_TYPES).not.toContain(OPERATION_TYPES.BRANCH_GROUP);
  });
});

describe("follow group 元数据", () => {
  test("groupId 缺省为 main", () => {
    const record = createRedoOperation({
      ...BASE_FIELDS,
      targetUndoId: "alice/op-2",
    });
    expect(record.groupId).toBe("main");
  });

  test("groupId null 或缺失被拒绝", () => {
    const record = createRedoOperation({
      ...BASE_FIELDS,
      targetUndoId: "alice/op-2",
    });
    for (const groupId of [null, undefined, "", 1, {}, []]) {
      expect(validateOperation({ ...record, groupId })).toContain(
        "groupId 必须是非空字符串",
      );
    }
  });

  test("branch-group 携带来源组与目标版本且无白板效果", () => {
    const record = createBranchGroupOperation({
      ...BASE_FIELDS,
      groupId: "group:alice/op-3",
      originGroupId: "main",
      targetVersionId: "alice/op-2",
    });
    expect(record.type).toBe(OPERATION_TYPES.BRANCH_GROUP);
    expect(record.groupId).toBe("group:alice/op-3");
    expect(record.payload).toEqual({
      originGroupId: "main",
      targetVersionId: "alice/op-2",
    });
    expect(validateOperation(record)).toEqual([]);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });

  test("branch-group 缺目标或来源组非法时被拒绝", () => {
    const missingTarget = createBranchGroupOperation({
      ...BASE_FIELDS,
      groupId: "group:alice/op-3",
      originGroupId: "main",
    });
    expect(validateOperation(missingTarget)).toContain(
      "branch-group 载荷的 targetVersionId 非法：undefined",
    );
    const invalidOrigin = createBranchGroupOperation({
      ...BASE_FIELDS,
      groupId: "group:alice/op-3",
      originGroupId: "",
      targetVersionId: "alice/op-2",
    });
    expect(validateOperation(invalidOrigin)).toContain(
      "branch-group 载荷的 originGroupId 必须是非空字符串",
    );
  });
});

describe("分子操作记录构造", () => {
  test("公共属性落位与默认值", () => {
    const record = createRedoOperation({ id: "alice/op-3", source: "alice", time: 1, targetUndoId: "alice/op-2" });
    expect(record.parentId).toBeNull();
    expect(record.molId).toBeNull();
    expect(record.discard).toBe(false);
    expect(record.properties).toEqual([]);
    expect(record.payload).toEqual({ targetUndoId: "alice/op-2" });
    expect(record.type).toBe(OPERATION_TYPES.REDO);
  });

  test("增加对象：携带内容寻址 ref 与层位边", () => {
    const record = createAddObjectOperation({
      ...BASE_FIELDS,
      chunkId: "chunk-1",
      objectId: "obj-1",
      data: { type: "stroke", points: [[0, 0], [1, 1]] },
      chunks: [{ chunkId: "chunk-1", below: ["obj-0"], above: [] }],
    });
    expect(record.type).toBe(OPERATION_TYPES.ADD_OBJECT);
    expect(record.payload.chunkId).toBe("chunk-1");
    expect(record.payload.ref.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.payload.ref.type).toBe("stroke");
    expect(record.payload.data).toBeUndefined();
    expect(record.payload.chunks).toEqual([{ chunkId: "chunk-1", below: ["obj-0"], above: [] }]);
  });

  test("修改对象：携带前后 ref，层位边可选（前后两组）", () => {
    const record = createModifyObjectOperation({
      ...BASE_FIELDS,
      properties: ["position"],
      chunkId: "chunk-1",
      objectId: "obj-1",
      before: { x: 0 },
      after: { x: 10 },
      chunks: {
        before: [{ chunkId: "chunk-1", below: [], above: ["obj-0"] }],
        after: [{ chunkId: "chunk-1", below: ["obj-0"], above: [] }],
      },
    });
    expect(record.type).toBe(OPERATION_TYPES.MODIFY_OBJECT);
    expect(record.properties).toEqual(["position"]);
    expect(record.payload.beforeRef.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.payload.afterRef.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.payload.beforeRef.hash).not.toBe(record.payload.afterRef.hash);
    expect(record.payload.before).toBeUndefined();
    expect(record.payload.after).toBeUndefined();
    expect(record.payload.chunks).toEqual({
      before: [{ chunkId: "chunk-1", below: [], above: ["obj-0"] }],
      after: [{ chunkId: "chunk-1", below: ["obj-0"], above: [] }],
    });
  });

  test("删除：携带 ref 与层位边；选择/取消选择：只携带定位信息", () => {
    const deleteRecord = createDeleteObjectOperation({
      ...BASE_FIELDS,
      chunkId: "chunk-1",
      objectId: "obj-1",
      data: { id: "obj-1", type: "StrokeObject" },
      chunks: [{ chunkId: "chunk-1", below: ["obj-0"], above: [] }],
    });
    expect(deleteRecord.payload.chunkId).toBe("chunk-1");
    expect(deleteRecord.payload.objectId).toBe("obj-1");
    expect(deleteRecord.payload.ref.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(deleteRecord.payload.ref.type).toBe("StrokeObject");
    expect(deleteRecord.payload.chunks).toEqual([{ chunkId: "chunk-1", below: ["obj-0"], above: [] }]);
    const fields = { ...BASE_FIELDS, chunkId: "chunk-1", objectId: "obj-1" };
    for (const create of [createChooseObjectOperation, createUnchooseObjectOperation]) {
      const record = create(fields);
      expect(record.payload).toEqual({ chunkId: "chunk-1", objectId: "obj-1" });
    }
  });

  test("旧形态撤销：携带目标操作与旧共享 HEAD 字段", () => {
    const record = createUndoOperation({
      ...BASE_FIELDS,
      targetNodeId: "alice/op-2",
      previousHeadId: "alice/op-2",
    });
    expect(record.type).toBe(OPERATION_TYPES.UNDO);
    expect(record.payload.targetNodeId).toBe("alice/op-2");
    expect(record.payload.previousHeadId).toBe("alice/op-2");
  });

  test("分子批次关联：molId 落位", () => {
    const record = createDeleteObjectOperation({
      ...BASE_FIELDS,
      molId: "alice/mol-9",
      chunkId: "chunk-1",
      objectId: "obj-1",
      data: { id: "obj-1" },
      chunks: [],
    });
    expect(record.molId).toBe("alice/mol-9");
  });

  test("记录可 JSON 序列化往返", () => {
    const record = createModifyObjectOperation({
      ...BASE_FIELDS,
      properties: ["data.points"],
      chunkId: "chunk-1",
      objectId: "obj-1",
      before: { points: [[0, 0]] },
      after: { points: [[0, 0], [1, 1]] },
      chunks: {
        before: [{ chunkId: "chunk-1", below: [], above: [] }],
        after: [{ chunkId: "chunk-1", below: ["obj-0"], above: [] }],
      },
    });
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });
});

describe("validateOperation", () => {
  const validRecords = () => [
    createAddObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", data: {}, chunks: [{ chunkId: "c", below: [], above: [] }] }),
    createModifyObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", before: {}, after: {} }),
    createDeleteObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", data: { id: "o" }, chunks: [] }),
    createChooseObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o" }),
    createUnchooseObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o" }),
    createUndoOperation({ ...BASE_FIELDS, targetNodeId: "alice/op-1", previousHeadId: "alice/op-1" }),
    createRedoOperation({ ...BASE_FIELDS, targetUndoId: "alice/op-2" }),
  ];

  test("白板与历史控制记录均通过校验", () => {
    for (const record of validRecords()) {
      expect(validateOperation(record)).toEqual([]);
    }
  });

  test("非对象记录", () => {
    expect(validateOperation(null)).toHaveLength(1);
    expect(validateOperation("x")).toHaveLength(1);
  });

  test("id 与 source 不一致", () => {
    const record = createRedoOperation({ ...BASE_FIELDS, source: "bob", targetUndoId: "alice/op-1" });
    expect(validateOperation(record)).toContain('id 的 source 段（alice）与 source（bob）不一致');
  });

  test("重做缺 targetUndoId 被拒绝", () => {
    const record = createRedoOperation(BASE_FIELDS);
    expect(validateOperation(record)).toContain("redo 载荷的 targetUndoId 非法：undefined");
  });

  test("未知类型与非法时间", () => {
    const record = { ...createRedoOperation(BASE_FIELDS), type: "nope", time: NaN };
    const errors = validateOperation(record);
    expect(errors).toContain("未知操作类型：nope");
    expect(errors).toContain("time 必须是有限数值");
  });

  test("parentId 与 properties 非法", () => {
    const record = { ...createRedoOperation(BASE_FIELDS), parentId: "bad", properties: [1] };
    const errors = validateOperation(record);
    expect(errors).toContain("parentId 非法：bad");
    expect(errors).toContain("properties 必须是字符串数组");
  });

  test("增加对象缺 ref 或携带非法字段", () => {
    const missing = createAddObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o" });
    expect(validateOperation(missing)).toContain("add-object 载荷缺合法 ref");
    // 旧日志形态（layerStackSnapshot）只读兼容：存在时仍须为字符串数组
    const validAdd = createAddObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", data: {} });
    const legacy = {
      ...validAdd,
      payload: { ...validAdd.payload, layerStackSnapshot: [1] },
    };
    expect(validateOperation(legacy)).toContain("layerStackSnapshot 必须是字符串数组");
    const badChunks = createAddObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", data: {}, chunks: [{ chunkId: "c", below: [1], above: [] }] });
    expect(validateOperation(badChunks).length).toBeGreaterThan(0);
  });

  test("修改对象缺快照引用", () => {
    const record = createModifyObjectOperation({ ...BASE_FIELDS, chunkId: "c", objectId: "o", after: {} });
    expect(validateOperation(record)).toContain("modify-object 载荷缺合法 beforeRef/afterRef");
  });

  test("Undo 缺目标或旧形态缺共享 HEAD 字段时被拒绝", () => {
    const missing = createUndoOperation({ ...BASE_FIELDS });
    expect(validateOperation(missing)).toContain("undo 载荷缺少撤销目标");
    const legacy = createUndoOperation({ ...BASE_FIELDS, targetNodeId: "alice/op-1" });
    expect(validateOperation(legacy)).toContain("undo 载荷的 previousHeadId 非法：undefined");
  });
});

describe("分子批次结构校验", () => {
  test("全部白板操作均可携带 molId", () => {
    const samples = [
      createAddObjectOperation({ ...BASE_FIELDS, molId: "alice/mol-1", chunkId: "c", objectId: "o", data: {} }),
      createModifyObjectOperation({ ...BASE_FIELDS, molId: "alice/mol-1", chunkId: "c", objectId: "o", before: {}, after: {} }),
      createDeleteObjectOperation({ ...BASE_FIELDS, molId: "alice/mol-1", chunkId: "c", objectId: "o", data: { id: "o" }, chunks: [] }),
      createChooseObjectOperation({ ...BASE_FIELDS, molId: "alice/mol-1", chunkId: "c", objectId: "o" }),
      createUnchooseObjectOperation({ ...BASE_FIELDS, molId: "alice/mol-1", chunkId: "c", objectId: "o" }),
    ];
    for (const record of samples) {
      expect(validateOperation(record)).toEqual([]);
    }
  });

  test("Undo 不可携带 molId", () => {
    const record = createUndoOperation({
      id: "alice/op-1",
      source: "alice",
      time: 1,
      molId: "alice/mol-1",
      targetOperationIds: ["alice/op-1"],
    });
    expect(validateOperation(record)).toContain("仅白板操作可携带 molId");
  });
});
