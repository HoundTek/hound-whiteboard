// SPDX-License-Identifier: MIT

import { BoardApi } from "../board-api.js";
import { BoardApiEffectsService } from "../board-api-effects.js";
import { BoardCore } from "../../board/board-core.js";
import { createDefaultAomRenderHooks } from "../../board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../board/persistence-adapter.js";
import { INITIAL_VERSION_ID } from "../../hit/operation.js";
import { Vector } from "../../utils/math.js";

function createBoardCore() {
  return new BoardCore({
    width: 800,
    height: 600,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
}

function horizontalPoints() {
  return [
    { x: 0, y: 100 },
    { x: 10, y: 100 },
    { x: 20, y: 100 },
    { x: 30, y: 100 },
    { x: 40, y: 100 },
  ];
}

async function createStaticStroke(api, id, points = horizontalPoints()) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: { points },
  });
  await api.commitObjects([id]);
}

/**
 * 日志记录的类型序列
 * @param {BoardCore} boardCore - 白板核心
 * @returns {string[]} 类型序列
 */
const recordTypes = (boardCore) => boardCore.operationLog.toArray().map((r) => r.type);

describe("活动对象准入", () => {
  test("discard 放弃修改：用选择前快照还原实例，不产生 modify 分子", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    const before = api.queryObject("s1");
    expect(before.position).toEqual({ x: 0, y: 0 });

    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 200, y: 200 } });
    api.discardActiveObjects(["s1"]);

    // 实例已还原到选择前状态，静态图不被修改污染
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    const types = boardCore.operationLog
      .toArray()
      .map((record) => record.type);
    expect(types).not.toContain("modify-object");
    expect(types).toEqual(["add-object", "choose-object", "unchoose-object"]);
  });

  test("静态对象不可更改", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    expect(() => api.modifyObject("s1", { position: { x: 1, y: 1 } })).toThrow(
      "对象 s1 不是活动对象：更改前须先选择（进入动态图）",
    );
    expect(() => api.modifyObjects([{ objectId: "s1", patch: { position: { x: 1, y: 1 } } }])).toThrow(
      "不是活动对象",
    );
    expect(() => api.appendListItem("s1", "points", [{ x: 50, y: 100 }])).toThrow(
      "不是活动对象",
    );
    expect(() => api.replaceListItem("s1", "points", 0, { x: 0, y: 0 })).toThrow(
      "不是活动对象",
    );
    expect(() => api.removeListItem("s1", "points", 0)).toThrow("不是活动对象");
  });

  test("选择后可更改，提交后恢复不可更改", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    expect(() => api.modifyObject("s1", { position: { x: 5, y: 5 } })).not.toThrow();
    await api.commitObjects(["s1"]);
    expect(() => api.modifyObject("s1", { position: { x: 9, y: 9 } })).toThrow(
      "不是活动对象",
    );
  });

  test("不存在的对象报 not found", () => {
    const api = new BoardApi(createBoardCore());
    expect(() => api.modifyObject("nope", { position: { x: 0, y: 0 } })).toThrow(
      "Object nope not found.",
    );
  });
});

describe("活动层提交与 sealed 层", () => {
  test("选中对象期间提交新对象时新对象立即写回静态图且层序摘要一致", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);

    api.createObject("StrokeObject", {
      id: "s3",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: horizontalPoints().map((p) => ({ ...p })) },
    });
    await api.commitObjects(["s3"]);

    const addRecord = boardCore.operationLog.toArray().find(
      (record) => record.type === "add-object" && record.payload?.objectId === "s3",
    );
    expect(addRecord).toBeDefined();
    expect(addRecord.payload.chunks.length).toBeGreaterThan(0);
    expect(boardCore.getChunkById(1).objectManager.staticGraph.hasNode("s3")).toBe(true);
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
    expect(boardCore.activeObjectManager.layerOrder).toHaveLength(2);
    expect(boardCore.activeObjectManager.layerOrder[1]).toMatchObject({
      active: false,
      sealed: true,
    });
  });

  test("撤销 unchoose 恢复选择后继续提交新对象仍立即写回静态图", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await createStaticStroke(
      api,
      "s2",
      horizontalPoints().map((p) => ({ ...p, y: p.y + 100 })),
    );
    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 50, y: 0 } });
    await api.commitObjects(["s1"]);
    api.undo();

    api.createObject("StrokeObject", {
      id: "s3",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: {
        points: horizontalPoints().map((p) => ({ ...p, y: p.y + 200 })),
      },
    });
    await api.commitObjects(["s3"]);

    const addRecord = boardCore.operationLog.toArray().find(
      (record) => record.type === "add-object" && record.payload?.objectId === "s3",
    );
    expect(addRecord.payload.chunks.length).toBeGreaterThan(0);
    expect(boardCore.getChunkById(1).objectManager.staticGraph.hasNode("s3")).toBe(true);
    expect(boardCore.activeObjectManager.layerOrder.at(-1)).toMatchObject({
      active: false,
      sealed: true,
    });
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
  });
});

describe("hit commit 边界", () => {
  test("对象创建在 commit 时凝聚为一个增加对象分子", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    const records = boardCore.operationLog.toArray();
    expect(records).toHaveLength(1);
    const [add] = records;
    expect(add.type).toBe("add-object");
    expect(add.payload.objectId).toBe("s1");
    expect(add.payload.chunkId).not.toBe("");
    const addData = boardCore.blobStore.get(add.payload.ref.hash);
    expect(addData.type).toBe("StrokeObject");
    expect(addData.data.points).toHaveLength(5);
    // 提交时刻的层位边随记录落位（新对象入图，无边但有归属区块条目）
    expect(add.payload.chunks).toBeDefined();
    expect(
      add.payload.chunks.some(
        (entry) => entry.chunkId === add.payload.chunkId && entry.below.length === 0 && entry.above.length === 0,
      ),
    ).toBe(true);
    // 生于 AOM 的对象没有配对的选择/取消选择
    expect(recordTypes(boardCore)).toEqual(["add-object"]);
    // 写入 cursor 指向刚提交的版本
    expect(api.queryHistory().writeParentIds).toEqual([add.id]);
  });

  test("选择 → 修改 → 提交物化为选择、修改、取消选择分子与闭合记录", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 50, y: 50 } });
    await api.commitObjects(["s1"]);

    expect(recordTypes(boardCore)).toEqual([
      "add-object",
      "choose-object",
      "modify-object",
      "unchoose-object",
      "close-supra",
    ]);
    const [, , modify] = boardCore.operationLog.toArray();
    expect(boardCore.blobStore.get(modify.payload.beforeRef.hash).position).toEqual({ x: 0, y: 0 });
    expect(boardCore.blobStore.get(modify.payload.afterRef.hash).position).toEqual({ x: 50, y: 50 });
    expect(modify.properties).toContain("position");
    // modify+unchoose 同属内部匿名超分子
    expect(modify.supraId).toMatch(/^core\/supra-\d+$/);
    expect(boardCore.operationLog.getSupraIdMembers(modify.supraId)).toHaveLength(2);
  });

  test("放弃更改只产生选择与取消选择，不产生修改", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    api.discardActiveObjects(["s1"]);

    expect(recordTypes(boardCore)).toEqual(["add-object", "choose-object", "unchoose-object"]);
  });

  test("重复选择不重复记录，前快照保留首次选择时刻", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 10, y: 10 } });
    await api.addActiveObjects(["s1"]);
    await api.commitObjects(["s1"]);

    expect(recordTypes(boardCore)).toEqual([
      "add-object",
      "choose-object",
      "modify-object",
      "unchoose-object",
      "close-supra",
    ]);
    const [, , modify] = boardCore.operationLog.toArray();
    expect(boardCore.blobStore.get(modify.payload.beforeRef.hash).position).toEqual({ x: 0, y: 0 });
  });

  test("选择后未修改直接提交，只产生取消选择", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    await api.commitObjects(["s1"]);

    expect(recordTypes(boardCore)).toEqual(["add-object", "choose-object", "unchoose-object"]);
  });

  test("删除静态对象产生删除对象分子", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    api.deleteObjects(["s1"]);

    expect(recordTypes(boardCore)).toEqual(["add-object", "delete-object"]);
    const [, del] = boardCore.operationLog.toArray();
    expect(del.payload.objectId).toBe("s1");
    expect(del.payload.chunkId).not.toBe("");
  });

  test("重复提交同一对象是幂等空操作", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    const committed = await api.commitObjects(["s1"]);
    expect(committed).toEqual(["s1"]);
    expect(recordTypes(boardCore)).toEqual(["add-object"]);
  });

  test("选择提交后再次重复提交是幂等空操作", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 10, y: 10 } });
    await api.commitObjects(["s1"]);

    const committed = await api.commitObjects(["s1"]);
    expect(committed).toEqual(["s1"]);
    expect(recordTypes(boardCore)).toEqual([
      "add-object",
      "choose-object",
      "modify-object",
      "unchoose-object",
      "close-supra",
    ]);
  });

  test("增量创建分子定稿并提交后物化与应然摘要一致", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    api.createObject("StrokeObject", {
      id: "s1",
      position: { x: 100, y: 100 },
      property: { width: 2 },
      data: { points: [] },
    });
    const molId = api.beginMol(["s1"], { create: true });
    api.amendMol(molId, {
      s1: {
        append: {
          key: "points",
          items: [{ x: 0, y: 0 }, { x: 30, y: 10 }],
        },
      },
    });
    api.endMol(molId);
    await api.commitObjects(["s1"]);

    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
  });

  test("一笔擦短：修改分子携切割前后快照，且携带内部超分子 supraId", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.eraseData({
      points: [new Vector(-5, 100), new Vector(8, 100)],
      radius: 1,
      source: "test",
    });

    const records = boardCore.operationLog.toArray();
    expect(recordTypes(boardCore)).toEqual(["add-object", "modify-object"]);
    const [, modify] = records;
    expect(boardCore.blobStore.get(modify.payload.beforeRef.hash).data.points).toHaveLength(5);
    expect(boardCore.blobStore.get(modify.payload.afterRef.hash).data.points).toHaveLength(4);
    expect(modify.supraOpId).toBeNull();
    expect(modify.supraId).toMatch(/^core\/supra-\d+$/);
  });

  test("一笔擦成两笔：修改与增加分子同属一个超分子", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.eraseData({
      points: [new Vector(15, 100), new Vector(25, 100)],
      radius: 1,
      source: "test",
    });

    const types = recordTypes(boardCore);
    expect(types[0]).toBe("add-object");
    expect(types.slice(1).sort()).toEqual(["add-object", "close-supra", "modify-object"]);
    const records = boardCore.operationLog.toArray();
    const supraIds = new Set(records.slice(1, 3).map((r) => r.supraId));
    expect(supraIds.size).toBe(1);
    // 擦除成员可通过 supraId 整组撤销
    const [supraId] = supraIds;
    expect(boardCore.operationLog.getSupraIdMembers(supraId)).toHaveLength(2);
    expect(boardCore.operationLog.getSupraClose(supraId)).not.toBeNull();
  });

  test("整笔擦没：删除分子记录携带内部超分子 supraId", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.eraseData({
      points: horizontalPoints().map((p) => new Vector(p.x, p.y)),
      radius: 10,
      source: "test",
    });

    const types = recordTypes(boardCore);
    expect(types[0]).toBe("add-object");
    expect(types.slice(1)).toEqual(["delete-object"]);
    const [, del] = boardCore.operationLog.toArray();
    expect(del.supraOpId).toBeNull();
    expect(del.supraId).toMatch(/^core\/supra-\d+$/);
  });

  test("历史版本覆盖全部日志，写入 cursor 指向最新版本", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await createStaticStroke(api, "s2");
    api.deleteObjects(["s1"]);

    const log = boardCore.operationLog;
    const history = api.queryHistory();
    expect(history.nodes.map((node) => node.id)).toEqual(
      [INITIAL_VERSION_ID, ...log.toArray().map((record) => record.id)],
    );
    expect(history.writeParentIds).toEqual([log.toArray().at(-1).id]);
  });
});

describe("撤销", () => {
  /** 静态状态图上存在该边。 @param {BoardCore} boardCore - 白板核心。 @param {string} from - 起点。 @param {string} to - 终点。 @returns {boolean} 是否存在。 */
  const hasStaticEdge = (boardCore, from, to) =>
    [...boardCore.chunkLoaded.values()].some(({ chunk }) =>
      chunk?.objectManager?.staticGraph?.hasEdge?.(from, to),
    );

  test("无可撤销时返回 undone false", () => {
    const api = new BoardApi(createBoardCore());
    expect(api.undo()).toEqual({ undone: false, targetNodeId: null, forcedEndMolIds: [] });
  });

  test("撤销增加对象：对象从白板移除且不再参与投影", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    expect(api.undo()).toEqual({ undone: true, targetNodeId: "core/op-1", forcedEndMolIds: [] });
    expect(boardCore.getObjectById("s1")).toBeUndefined();
    expect(api.queryHistory().activeOperationIds).toEqual([]);
    expect(boardCore.operationLog.toArray().at(-1).type).toBe("undo");
  });

  test("undo/redo 后请求静态渲染刷新受影响区块", async () => {
    const requestedChunks = [];
    const aomRenderHooks = createDefaultAomRenderHooks();
    aomRenderHooks.requestStaticRender = (chunks) => requestedChunks.push(...chunks);
    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      aomRenderHooks,
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    requestedChunks.length = 0;
    api.undo();
    expect(requestedChunks.length).toBeGreaterThan(0);

    requestedChunks.length = 0;
    api.redo();
    expect(requestedChunks.length).toBeGreaterThan(0);
  });

  test("拖拽的完整撤销序列：修改与取消选择同属一个超分子节点", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 50, y: 50 } });
    await api.commitObjects(["s1"]);
    const aom = boardCore.activeObjectManager;

    // 链：add、choose、（modify+unchoose）超分子节点
    api.undo();
    expect(aom.isActive("s1")).toBe(true);
    expect(boardCore.getObjectById("s1").position.x).toBe(0);
    api.undo();
    expect(aom.has("s1")).toBe(false);
    api.undo();
    expect(boardCore.getObjectById("s1")).toBeUndefined();
    expect(api.undo().undone).toBe(false);
  });

  test("指定同一会话 key：成员即时物化并组成逻辑撤销单元", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    api.beginSupra("session/1");
    await api.addActiveObjects(["s1"], { supraKey: "session/1" });
    // 成员即时物化：创建与 choose 均已写入日志
    expect(boardCore.operationLog.size).toBe(2);
    api.modifyObject("s1", { position: { x: 50, y: 50 } });
    await api.commitObjects(["s1"], { supraKey: "session/1" });
    // modify 与 unchoose 各自独立成录
    expect(boardCore.operationLog.size).toBe(4);
    api.endSupra("session/1");

    // choose+modify+unchoose 按 supraId 组成一个逻辑撤销单元
    const members = boardCore.operationLog.getSupraIdMembers("core/supra-2");
    expect(members).toHaveLength(3);
    expect(members.map((r) => r.type)).toEqual([
      "choose-object",
      "modify-object",
      "unchoose-object",
    ]);
    expect(members.every((r) => r.supraId === "core/supra-2")).toBe(true);
    api.undo();
    expect(boardCore.getObjectById("s1").position.x).toBe(0);
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("一次撤销回退整次擦除（超分子节点）", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.eraseData({
      points: [
        new Vector(15, 100),
        new Vector(25, 100),
      ],
      radius: 1,
      source: "test",
    });
    expect(boardCore.operationLog.size).toBe(4);
    expect(api.queryHistory().activeOperationIds).toHaveLength(3);
    const splitId = "test/core/1";
    expect(boardCore.getObjectById(splitId)).toBeDefined();

    api.undo();
    expect(boardCore.getObjectById(splitId)).toBeUndefined();
    expect(boardCore.getObjectById("s1").data.points).toHaveLength(5);
    expect(api.queryHistory().activeOperationIds).toEqual(["core/op-1"]);
  });

  test("一次拖拽折叠为一个节点：会话内逐帧修改各自物化，一次撤销回退整次拖拽", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    api.beginSupra("drag/1");
    // 三帧拖拽：每帧 选择 → 修改 → 提交
    for (let i = 1; i <= 3; i++) {
      await api.addActiveObjects(["s1"], { supraKey: "drag/1" });
      api.modifyObject("s1", { position: { x: i * 10, y: 100 } });
      await api.commitObjects(["s1"], { supraKey: "drag/1" });
    }
    api.endSupra("drag/1");

    // 三级容器模型不再简并：三帧各自物化为 choose+modify+unchoose，闭合时整体折叠为一个聚合节点
    expect(recordTypes(boardCore)).toEqual([
      "add-object",
      "choose-object", "modify-object", "unchoose-object",
      "choose-object", "modify-object", "unchoose-object",
      "choose-object", "modify-object", "unchoose-object",
      "close-supra",
    ]);
    expect(boardCore.operationLog.getSupraIdMembers("core/supra-2")).toHaveLength(9);

    // 一次撤销回退整次拖拽
    expect(api.undo().undone).toBe(true);
    expect(boardCore.getObjectById("s1").position.x).toBe(0);
    expect(api.redo().redone).toBe(true);
    expect(boardCore.getObjectById("s1").position.x).toBe(30);
  });

  test("同一次选择的多个对象聚合为一个节点", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await createStaticStroke(api, "s2", [{ x: 300, y: 300 }, { x: 320, y: 300 }]);

    await api.addActiveObjects(["s1", "s2"]);
    expect(boardCore.operationLog.size).toBe(5);
    const chooses = boardCore.operationLog.toArray()
      .filter((record) => record.type === "choose-object");
    expect(chooses.map((record) => record.payload.objectId)).toEqual(["s1", "s2"]);
  });

  test("撤销删除对象：对象与层位边从回收站恢复", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    api.createObject("StrokeObject", {
      id: "s2",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 20, y: 90 }, { x: 20, y: 110 }] },
    });
    await api.commitObjects(["s2"]);
    api.deleteObjects(["s1"]);
    expect(boardCore.trash.has("s1")).toBe(true);

    api.undo();
    expect(boardCore.getObjectById("s1")).toBeDefined();
    expect(boardCore.trash.has("s1")).toBe(false);
    expect(hasStaticEdge(boardCore, "s1", "s2")).toBe(true);
  });

  test("撤销后显式从旧版分支，Undo 与新工作都保留在 DAG", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    api.undo();
    await api.branchFromVersion("core/op-1");
    await createStaticStroke(api, "s2");

    const history = api.queryHistory();
    expect(history.nodes.find((node) => node.id === "core/op-2").parentIds).toEqual(["core/op-1"]);
    expect(history.nodes.find((node) => node.id === "core/op-3").parentIds).toEqual(["core/op-1"]);
    expect(history.nodes.find((node) => node.id === "core/op-4").parentIds).toEqual(["core/op-3"]);
    expect(history.activeOperationIds).toEqual(["core/op-1", "core/op-4"]);
    expect(boardCore.getObjectById("s2")).toBeDefined();
    expect(boardCore.getObjectById("s1")).toBeDefined();
  });
});

describe("重做", () => {
  test("创建撤销后重做：对象与数据恢复", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    api.undo();
    expect(boardCore.getObjectById("s1")).toBeUndefined();

    expect(api.redo().redone).toBe(true);
    expect(boardCore.getObjectById("s1")?.data.points).toHaveLength(5);
  });

  test("撤销后的新操作使重做无效", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    api.undo();
    await createStaticStroke(api, "s2", [{ x: 300, y: 300 }, { x: 320, y: 300 }]);

    expect(api.redo().redone).toBe(false);
    expect(boardCore.getObjectById("s1")).toBeUndefined();
    expect(boardCore.getObjectById("s2")).toBeDefined();
  });

  test("擦除撤销后重做：整组效果重新应用", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    await api.eraseData({
      points: [
        new Vector(15, 100),
        new Vector(25, 100),
      ],
      radius: 1,
      source: "test",
    });
    const splitId = "test/core/1";
    api.undo();
    expect(boardCore.getObjectById(splitId)).toBeUndefined();

    expect(api.redo().redone).toBe(true);
    expect(boardCore.getObjectById(splitId)).toBeDefined();
    expect(boardCore.getObjectById("s1").data.points).toEqual([
      { x: 0, y: 100 },
      { x: 10, y: 100 },
      { x: 13, y: 100 },
    ]);
    expect(boardCore.getObjectById(splitId).data.points).toEqual([
      { x: 27, y: 100 },
      { x: 30, y: 100 },
      { x: 40, y: 100 },
    ]);
  });

  test("无可重做时返回 redone false", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");
    expect(api.redo()).toEqual({ redone: false, targetNodeId: null });
  });
});

describe("discard 快照完整性与批量删除调和", () => {
  test("discardActiveObjects 写入的 restoreRef 快照保留完整 id 与 type", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "s1");

    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 120, y: 80 } });
    api.discardActiveObjects(["s1"]);

    const unchoose = boardCore.operationLog.toArray().find((r) => r.type === "unchoose-object");
    expect(unchoose).toBeDefined();
    expect(unchoose.discard).toBe(true);
    expect(unchoose.payload.restoreRef?.type).toBe("StrokeObject");
    const stored = boardCore.blobStore.get(unchoose.payload.restoreRef.hash);
    expect(stored.id).toBe("s1");
    expect(stored.type).toBe("StrokeObject");
    expect(stored.position).toEqual({ x: 0, y: 0 });
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());

    // 删除后撤销应无告警且完整恢复
    api.deleteObjects(["s1"]);
    expect(boardCore.trash.has("s1")).toBe(true);
    api.undo();
    expect(boardCore.getObjectById("s1")).toBeDefined();
    expect(boardCore.getObjectById("s1").position).toEqual({ x: 0, y: 0 });
  });

  test("addObjectEffect 遇缺少 type 的损坏载荷返回 false", () => {
    const boardCore = createBoardCore();
    const affectedChunks = new Set();
    const corrupt = { position: { x: 0, y: 0 }, data: { points: [] } };
    const ref = boardCore.blobStore.put(corrupt);
    const service = new BoardApiEffectsService({
      boardCore,
      chooseSnapshots: new Map(),
      pendingObjectCreations: new Set(),
      resolveBlob: (r) => (r?.hash ? boardCore.blobStore.get(r.hash) : undefined),
      currentHistoryOperationSet: () => null,
      markRemoteChoicesDirty: () => {},
    });
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    let ok;
    try {
      ok = service.addObjectEffect({ objectId: "bad-1", ref }, affectedChunks);
    } finally {
      console.warn = origWarn;
    }
    expect(ok).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bad-1");
    expect(boardCore.getObjectById("bad-1")).toBeUndefined();
  });

  test("批量删除多个对象（含经历过 discard 的对象）不会中途复活对象或产生告警", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    const ids = ["s1", "s2", "s3", "s4", "s5"];
    for (let i = 0; i < ids.length; i += 1) {
      await createStaticStroke(
        api,
        ids[i],
        horizontalPoints().map((p) => ({ x: p.x, y: p.y + i * 30 })),
      );
    }
    // 模拟 s1 与 s3 经历选择 -> 修改 -> 放弃修改
    await api.addActiveObjects(["s1", "s3"]);
    api.modifyObject("s1", { position: { x: 50, y: 50 } });
    api.modifyObject("s3", { position: { x: 80, y: 20 } });
    api.discardActiveObjects(["s1", "s3"]);

    const warnSpy = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnSpy.push(args.join(" "));
    try {
      api.deleteObjects(ids);
    } finally {
      console.warn = origWarn;
    }

    expect(warnSpy).toEqual([]);
    for (const id of ids) {
      expect(boardCore.getObjectById(id)).toBeUndefined();
      expect(boardCore.trash.has(id)).toBe(true);
    }
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());

    api.undo();
    for (const id of ids) {
      expect(boardCore.getObjectById(id)).toBeDefined();
      expect(boardCore.trash.has(id)).toBe(false);
    }
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
  });
});
