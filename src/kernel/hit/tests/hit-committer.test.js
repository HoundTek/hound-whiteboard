// SPDX-License-Identifier: MIT
import { OperationLog } from "../operation-log.js";
import { HitCommitter } from "../hit-committer.js";

/**
 * 构造日志与提交器
 * @param {number[]} [times] - 依次注入的物理时间
 * @returns {{ log: OperationLog, committer: HitCommitter }} 测试上下文
 */
const setup = (times = [1000]) => {
  const log = new OperationLog();
  let tick = 0;
  const committer = new HitCommitter({
    source: "alice",
    log,
    now: () => times[Math.min(tick++, times.length - 1)],
  });
  committer.setVersionContextProvider(({ recordId, source, effect = {} }) => {
    const parent = log.toArray().at(-1);
    return {
      parentIds: effect.parentIds ?? (parent ? [parent.id] : []),
      groupId: effect.groupId === undefined ? "main" : effect.groupId,
      operationSetRoot: null,
      sourceWatermark: { ...parent?.sourceWatermark, [source]: Number(recordId.split("-").at(-1)) },
    };
  });
  return { log, committer };
};

/**
 * 增加对象效果摘要
 * @param {string} objectId - 对象 id
 * @returns {Object} 效果摘要
 */
const addEffect = (objectId) => ({
  chunkId: "1",
  objectId,
  data: { type: "StrokeObject" },
  layerStackSnapshot: [objectId],
});

/**
 * 修改效果摘要
 * @param {string} objectId - 对象 id
 * @param {Object} before - 前快照
 * @param {Object} after - 后快照
 * @param {string[]} [properties] - 涉及属性
 * @returns {Object} 效果摘要
 */
const modifyEffect = (objectId, before, after, properties = ["data"]) => ({
  chunkId: "1",
  objectId,
  properties,
  before,
  after,
  layerStackSnapshot: [objectId],
});

/**
 * 选择/取消选择效果摘要
 * @param {string} objectId - 对象 id
 * @returns {Object} 效果摘要
 */
const chooseEffect = (objectId) => ({ chunkId: "1", objectId });

/**
 * 日志记录的类型序列
 * @param {OperationLog} log - 操作日志
 * @returns {string[]} 类型序列
 */
const types = (log) => log.toArray().map((record) => record.type);

describe("发射管线", () => {
  test("记录公共属性：id 递增、时间注入、父版本来自上下文", () => {
    const { log, committer } = setup([100, 200]);
    const first = committer.commitAdd(addEffect("obj-1"));
    expect(first).toMatchObject({ id: "alice/op-1", source: "alice", time: 100, parentId: null });
    expect(first.molId).toBeNull();
    expect(first.supraId).toBeNull();
    expect(first.discard).toBe(false);
    const second = committer.commitAdd(addEffect("obj-2"));
    expect(second.id).toBe("alice/op-2");
    expect(second.time).toBe(200);
    expect(second.parentId).toBe("alice/op-1");
    expect(second.parentIds).toEqual(["alice/op-1"]);
    expect(log.size).toBe(2);
  });

  test("时间标记单调：物理时间回拨时钳制", () => {
    const { committer } = setup([100, 50]);
    committer.commitAdd(addEffect("obj-1"));
    expect(committer.commitAdd(addEffect("obj-2")).time).toBe(100);
  });

  test("各操作类型的载荷透传", () => {
    const { committer } = setup();
    const modify = committer.commitModify({
      chunkId: "1",
      objectId: "obj-1",
      properties: ["position"],
      before: { x: 0 },
      after: { x: 1 },
      layerStackSnapshot: ["obj-1"],
    });
    expect(modify.type).toBe("modify-object");
    expect(committer.blobStore.get(modify.payload.beforeRef.hash)).toEqual({ x: 0 });
    expect(committer.blobStore.get(modify.payload.afterRef.hash)).toEqual({ x: 1 });
    expect(committer.commitDelete({ chunkId: "1", objectId: "obj-1", data: { id: "obj-1" }, chunks: [] }).type).toBe("delete-object");
    expect(committer.commitChoose({ chunkId: "1", objectId: "obj-2" }).type).toBe("choose-object");
    expect(committer.commitUnchoose({ chunkId: "1", objectId: "obj-3" }).type).toBe("unchoose-object");
  });

  test("日志准入失败时抛出且日志保持不变", () => {
    const { log, committer } = setup();
    expect(() => committer.commitAdd({ objectId: "obj-1", data: {}, layerStackSnapshot: [] })).toThrow(
      "add-object 载荷的 chunkId 必须是非空字符串",
    );
    expect(log.size).toBe(0);
  });
});

describe("版本提交协议", () => {
  test("普通多父写入透传显式上下文且不自动生成 merge-version", () => {
    const { log, committer } = setup();
    const first = committer.commitAdd(addEffect("obj-1"));
    const second = committer.commitAdd(addEffect("obj-2"));
    let observedEffect;
    committer.setVersionContextProvider(({ recordId, source, effect = {} }) => {
      observedEffect = effect;
      return {
        parentIds: effect.parentIds ?? [],
        groupId: effect.groupId === undefined ? "main" : effect.groupId,
        operationSetRoot: null,
        sourceWatermark: { [source]: Number(recordId.split("-").at(-1)) },
      };
    });

    const record = committer.commitAdd({
      ...addEffect("obj-3"),
      parentIds: [second.id, first.id],
      groupId: "feature",
    });

    expect(observedEffect).toMatchObject({
      parentIds: [second.id, first.id],
      groupId: "feature",
    });
    expect(record).toMatchObject({
      type: "add-object",
      parentId: second.id,
      parentIds: [second.id, first.id],
      groupId: "feature",
    });
    expect(types(log)).toEqual(["add-object", "add-object", "add-object"]);
  });

  test("版本上下文提供器返回的规范化父集合与组为最终值", () => {
    const { committer } = setup();
    const first = committer.commitAdd(addEffect("obj-1"));
    const second = committer.commitAdd(addEffect("obj-2"));
    committer.setVersionContextProvider(({ recordId, source, effect = {} }) => ({
      parentIds: [...new Set(effect.parentIds ?? [])].sort(),
      groupId: effect.groupId === undefined ? "main" : effect.groupId,
      operationSetRoot: null,
      sourceWatermark: { [source]: Number(recordId.split("-").at(-1)) },
    }));

    const merge = committer.commitMerge({
      parentIds: [second.id, first.id, second.id],
      groupId: "feature",
    });

    expect(merge.parentIds).toEqual([first.id, second.id]);
    expect(merge.parentId).toBe(first.id);
    expect(merge.groupId).toBe("feature");
  });

  test("commit 拒绝 null 或空 groupId", () => {
    const { log, committer } = setup();
    for (const groupId of [null, ""]) {
      expect(() => committer.commitAdd({ ...addEffect("obj-null"), groupId }))
        .toThrow("groupId 必须是非空字符串");
    }
    expect(log.size).toBe(0);
  });

  test("commitBranchGroup 用待分配记录 id 派生新组并父接目标版本", () => {
    const { committer } = setup();
    const target = committer.commitAdd(addEffect("obj-1"));
    committer.commitAdd(addEffect("obj-2"));

    const branch = committer.commitBranchGroup({
      targetVersionId: target.id,
      originGroupId: "main",
    });

    expect(branch).toMatchObject({
      id: "alice/op-3",
      type: "branch-group",
      groupId: "group:alice/op-3",
      parentId: target.id,
      parentIds: [target.id],
      payload: {
        originGroupId: "main",
        targetVersionId: target.id,
      },
    });
  });

  test("commitMerge 仅在显式调用时创建多父 merge-version", () => {
    const { committer } = setup();
    const first = committer.commitAdd(addEffect("obj-1"));
    const second = committer.commitAdd(addEffect("obj-2"));

    const merge = committer.commitMerge({ parentIds: [second.id, first.id] });

    expect(merge).toMatchObject({
      type: "merge-version",
      parentId: second.id,
      parentIds: [second.id, first.id],
      groupId: "main",
    });
    expect(committer.commitAdd(addEffect("obj-3")).type).toBe("add-object");
  });
});

describe("超分子（三级容器：成员即时物化）", () => {
  test("指定 key 的成员即时物化并携带 supraId", () => {
    const { log, committer } = setup([100, 200]);
    committer.beginSupra("s");
    const modify = committer.commitModify({ ...modifyEffect("obj-1", {}, {}, ["data"]), supraKey: "s" });
    expect(modify).toMatchObject({ id: "alice/op-1", supraId: "alice/supra-1", supraOpId: null, time: 100 });
    committer.commitAdd({ ...addEffect("obj-2"), supraKey: "s" });
    expect(log.getSupraIdMembers("alice/supra-1").map((record) => record.id)).toEqual([
      "alice/op-1",
      "alice/op-2",
    ]);
  });

  test("未指定 key 的提交独立成录，不受开启中的超分子影响", () => {
    const { log, committer } = setup();
    committer.beginSupra("s");
    const independent = committer.commitAdd(addEffect("obj-1"));
    expect(independent.supraId).toBeNull();
    expect(independent.supraOpId).toBeNull();
    committer.commitAdd({ ...addEffect("obj-2"), supraKey: "s" });
    expect(log.getSupraIdMembers("alice/supra-1").map((record) => record.id)).toEqual(["alice/op-2"]);
    committer.endSupra("s");
    expect(log.size).toBe(2);
  });

  test("重复开启、闭合未开启、指定未开启的 key 均抛错", () => {
    const { committer } = setup();
    committer.beginSupra("s");
    expect(() => committer.beginSupra("s")).toThrow("已开启");
    expect(() => committer.endSupra("x")).toThrow("未开启");
    expect(() => committer.abortSupra("x")).toThrow("未开启");
    expect(() => committer.commitAdd({ ...addEffect("obj-1"), supraKey: "x" })).toThrow("未开启");
    expect(committer.hasSupra("s")).toBe(true);
    committer.endSupra("s");
    expect(committer.hasSupra("s")).toBe(false);
  });

  test("abortSupra 销毁句柄并返回 supraId，成员撤销由 BoardApi 编排", () => {
    const { log, committer } = setup();
    committer.beginSupra("s");
    committer.commitAdd({ ...addEffect("o1"), supraKey: "s" });
    expect(committer.abortSupra("s")).toBe("alice/supra-1");
    expect(committer.hasSupra("s")).toBe(false);
    expect(log.getSupraIdMembers("alice/supra-1")).toHaveLength(1);
  });

  test("分子/超分子序号从日志重放扫描续号", () => {
    const { log, committer } = setup();
    committer.beginSupra("s");
    committer.commitAdd({ ...addEffect("o1"), supraKey: "s" });
    const molId = committer.allocateMolId();
    expect(molId).toBe("alice/mol-1");
    committer.commitModify({ ...modifyEffect("o1", { x: 0 }, { x: 1 }, ["position"]), molId, supraKey: "s" });
    committer.endSupra("s");
    const restored = new HitCommitter({ source: "alice", log, now: () => 1000 });
    expect(restored.allocateMolId()).toBe("alice/mol-2");
    restored.beginSupra("s2");
    expect(restored.getSupraId("s2")).toBe("alice/supra-2");
    restored.endSupra("s2");
  });
});

describe("超分子闭合", () => {
  test("endSupra 追加 close-supra，成员与闭合记录可通过索引读取", () => {
    const { log, committer } = setup([100, 200, 300]);
    committer.beginSupra("s");
    committer.commitAdd({ ...addEffect("obj-1"), supraKey: "s" });
    committer.commitAdd({ ...addEffect("obj-2"), supraKey: "s" });
    committer.endSupra("s");

    expect(types(log)).toEqual(["add-object", "add-object", "close-supra"]);
    const close = log.getSupraClose("alice/supra-1");
    expect(close.id).toBe("alice/op-3");
    expect(close.payload.supraId).toBe("alice/supra-1");
    expect(close.supraId).toBeNull();
    expect(log.getSupraIdMembers("alice/supra-1").map((record) => record.id)).toEqual([
      "alice/op-1",
      "alice/op-2",
    ]);
  });

  test("单成员与空超分子不产生 close-supra", () => {
    const { log, committer } = setup();
    committer.beginSupra("s");
    committer.commitAdd({ ...addEffect("obj-1"), supraKey: "s" });
    committer.endSupra("s");
    expect(types(log)).toEqual(["add-object"]);
    committer.beginSupra("empty");
    committer.endSupra("empty");
    expect(log.size).toBe(1);
  });

  test("成员即时物化时间单调：交错会话不回拨", () => {
    const { log, committer } = setup([500, 100]);
    committer.beginSupra("right");
    committer.commitAdd({ ...addEffect("o1"), supraKey: "right" });
    committer.beginSupra("left");
    committer.commitAdd({ ...addEffect("o2"), supraKey: "left" });
    committer.endSupra("right");
    expect(() => committer.endSupra("left")).not.toThrow();
    const times = log.toArray().map((record) => record.time);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  test("撤销与重做永不进入超分子", () => {
    const { log, committer } = setup();
    committer.commitAdd(addEffect("o1"));
    committer.beginSupra("s");
    committer.commitAdd({ ...addEffect("o2"), supraKey: "s" });
    committer.commitUndo({ targetOperationIds: ["alice/op-1"] });
    committer.commitRedo({ targetUndoId: "alice/op-3" });
    expect(types(log)).toEqual(["add-object", "add-object", "undo", "redo"]);
    expect(log.get("alice/op-3").supraId).toBeNull();
    expect(log.get("alice/op-4").supraId).toBeNull();
    committer.endSupra("s");
  });
});

describe("分子成员保持独立记录", () => {
  test("同对象 modify 链各自成录并归属同一 supraId", () => {
    const { log, committer } = setup();
    committer.beginSupra("s");
    committer.commitModify({ ...modifyEffect("o1", { v: 0 }, { v: 1 }, ["data"]), supraKey: "s" });
    committer.commitModify({ ...modifyEffect("o1", { v: 1 }, { v: 2 }, ["position"]), supraKey: "s" });
    committer.commitModify({ ...modifyEffect("o1", { v: 2 }, { v: 3 }, ["data"]), supraKey: "s" });
    committer.endSupra("s");
    expect(types(log)).toEqual(["modify-object", "modify-object", "modify-object", "close-supra"]);
    expect(log.getSupraIdMembers("alice/supra-1")).toHaveLength(3);
  });

  test("choose+unchoose 与 add+delete 均保留全部成员", () => {
    const { log, committer } = setup();
    committer.beginSupra("choice");
    committer.commitChoose({ ...chooseEffect("o1"), supraKey: "choice" });
    committer.commitUnchoose({ ...chooseEffect("o1"), supraKey: "choice" });
    committer.endSupra("choice");
    expect(log.getSupraIdMembers("alice/supra-1").map((record) => record.type)).toEqual([
      "choose-object",
      "unchoose-object",
    ]);
    committer.beginSupra("edit");
    committer.commitAdd({ ...addEffect("o1"), supraKey: "edit" });
    committer.commitDelete({ chunkId: "1", objectId: "o1", data: { id: "o1" }, chunks: [], supraKey: "edit" });
    committer.endSupra("edit");
    expect(log.getSupraIdMembers("alice/supra-2").map((record) => record.type)).toEqual([
      "add-object",
      "delete-object",
    ]);
  });

  test("增量式分子记录携带 molId，多对象成员按 molId 查询", () => {
    const { log, committer } = setup();
    const molId = committer.allocateMolId();
    committer.commitModify({ ...modifyEffect("o1", { x: 0 }, { x: 1 }, ["position"]), molId });
    committer.commitModify({ ...modifyEffect("o2", { x: 0 }, { x: 2 }, ["position"]), molId });
    const members = log.getMoleculeMembers(molId);
    expect(members).toHaveLength(2);
    expect(members.every((record) => record.molId === "alice/mol-1")).toBe(true);
  });
});
