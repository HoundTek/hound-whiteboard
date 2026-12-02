/**
 * @file 会话恢复测试
 * @description 验证打开既有板时树、对象、trash、层叠图、id 计数器与时间标记全部恢复，撤销历史穿越重开。
 * @module kernel/store/tests/session-restore.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { jest } from "@jest/globals";
import { createMemoryDriver } from "../../../io/driver/memory.js";
import { bindRoot } from "../../../io/driver/io-driver.js";
import { createPersistenceAdapter } from "../../../io/adapter/persistence.js";
import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { createDefaultAomRenderHooks } from "../../board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../board/persistence-adapter.js";
import { Vector } from "../../utils/math.js";
import { createSessionStore } from "../session-store.js";
import { createJournaler } from "../journaler.js";

/**
 * 创建白板核心（可带会话恢复选项）
 * @param {Object} [options] - BoardCore 选项
 * @returns {BoardCore} 白板核心
 */
function createBoard(options = {}) {
  return new BoardCore({
    width: 800,
    height: 600,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
    ...options,
  });
}

/**
 * 创建并提交一笔横向静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @param {number} y - 笔画高度
 * @returns {Promise<void>}
 */
async function createStaticStroke(api, id, y = 100) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: {
      points: [
        { x: 0, y },
        { x: 10, y },
        { x: 20, y },
        { x: 30, y },
        { x: 40, y },
      ],
    },
  });
  await api.commitObjects([id]);
}

/**
 * 在一块板上制造含全部要素的会话：两笔、一次修改、一次删除、一次擦除分裂
 * @param {Object} store - 会话存储
 * @returns {Promise<{boardCore: BoardCore, api: BoardApi}>} 源端
 */
async function buildSession(store) {
  const boardCore = createBoard({ source: "test" });
  const api = new BoardApi(boardCore);
  const journaler = createJournaler({
    boardCore,
    store,
    collectMeta: () => boardCore.collectSessionMeta(),
  });
  journaler.attach();

  await createStaticStroke(api, "demo/1", 100);
  await createStaticStroke(api, "demo/2", 200);
  await api.addActiveObjects(["demo/1"]);
  api.modifyObject("demo/1", { position: { x: 5, y: 0 } });
  await api.commitObjects(["demo/1"]);
  await api.deleteObjects(["demo/2"]);
  await api.eraseData({
    points: [new Vector(20, 95), new Vector(20, 105)],
    radius: 1,
    source: "test",
  });

  await journaler.flush();
  await journaler.detach();
  return { boardCore, api };
}

/**
 * 从存储打开既有板
 * @param {Object} store - 会话存储
 * @returns {Promise<{boardCore: BoardCore, api: BoardApi, session: Object}>} 重开端
 */
async function openSession(store) {
  const session = await store.loadAll();
  const boardCore = createBoard({
    source: "test",
    hitRecords: session.records,
    lastTime: session.meta?.lastTime ?? 0,
    coreIdCounters: session.meta?.coreIdCounters ?? {},
    objectIdCounters: session.meta?.objectIdCounters ?? {},
  });
  boardCore.restoreSession(session);
  return { boardCore, api: new BoardApi(boardCore), session };
}

/**
 * 装配共享存储
 * @returns {Promise<Object>} 会话存储
 */
async function setup() {
  const driver = createMemoryDriver({ rootId: "mem" });
  const store = createSessionStore(bindRoot(driver, "mem"));
  await store.create();
  return store;
}

describe("会话恢复", () => {
  test("会话往返：树、对象、trash、层叠图全部恢复", async () => {
    const store = await setup();
    const { boardCore: a } = await buildSession(store);
    const { boardCore: b } = await openSession(store);

    // 历史 DAG 摘要一致
    expect(b.historyGraph.historyHash).toBe(a.historyGraph.historyHash);
    // 对象一致
    const dump = (core) =>
      Object.fromEntries(core.getAllObjects().map((o) => [o.id, o.serialize()]));
    expect(dump(b)).toEqual(dump(a));
    // trash 一致
    expect([...b.trash.keys()].sort()).toEqual([...a.trash.keys()].sort());
    // 层叠图一致
    const graphs = (core) =>
      [...core.chunkLoaded.values()]
        .filter(({ chunk }) => chunk?.objectManager)
        .map(({ chunk }) => chunk.objectManager.staticGraph.toArray());
    expect(graphs(b)).toEqual(graphs(a));
  });

  test("跨会话撤销：重开后撤销删除，对象与层位恢复", async () => {
    const store = await setup();
    await buildSession(store);
    const { boardCore: b, api: apiB } = await openSession(store);

    expect(b.getObjectById("demo/2")).toBeUndefined();
    // 按操作全序先撤销擦除，再撤销删除
    apiB.undo();
    apiB.undo();
    const restored = b.getObjectById("demo/2");
    expect(restored).toBeDefined();
    expect(restored.data.points).toHaveLength(5);
    // 层位恢复：对象回到区块静态图
    const inGraph = [...b.chunkLoaded.values()].some(
      ({ chunk }) => chunk?.objectManager?.staticGraph?.hasNode("demo/2"),
    );
    expect(inGraph).toBe(true);
  });

  test("重开后分裂 id 续号不碰撞，新 commit 时间不回拨", async () => {
    const store = await setup();
    const { boardCore: a } = await buildSession(store);
    const { boardCore: b, api: apiB, session } = await openSession(store);

    // 源端分裂已占用 test/core/1
    const aIds = a.getAllObjects().map((o) => o.id);
    expect(aIds).toContain("test/core/1");
    expect(session.meta.coreIdCounters.test).toBe(1);

    // 重开端画一笔再擦：分裂续号为 test/core/2
    await createStaticStroke(apiB, "demo/3", 300);
    await apiB.eraseData({
      points: [new Vector(20, 295), new Vector(20, 305)],
      radius: 1,
      source: "test",
    });
    const bIds = b.getAllObjects().map((o) => o.id);
    expect(bIds).toContain("test/core/2");
    expect(b.collectSessionMeta().coreIdCounters.test).toBe(2);

    // 新 commit 时间不回拨
    const tail = b.operationLog.toArray().at(-1);
    expect(tail.time).toBeGreaterThanOrEqual(session.meta.lastTime);
  });

  test("UI 侧对象 id 计数器随元数据持久化与恢复", async () => {
    const store = await setup();
    // 计数来源 = 板身份（生产语义：GUI 的对象 id 池与记录同 source）
    const boardCore = createBoard({ source: "demo" });
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();

    // UI 侧上报：demo 来源已分配到 7
    expect(boardCore.reportObjectIdCounter("demo", 7)).toBe(true);
    // 回拨拒绝
    expect(boardCore.reportObjectIdCounter("demo", 5)).toBe(false);
    await journaler.flush();
    await journaler.detach();

    const session = await store.loadAll();
    expect(session.meta.objectIdCounters).toEqual({ demo: 7 });

    const b = createBoard({
      hitRecords: session.records,
      lastTime: session.meta?.lastTime ?? 0,
      coreIdCounters: session.meta?.coreIdCounters ?? {},
      objectIdCounters: session.meta?.objectIdCounters ?? {},
    });
    expect(b.getObjectIdCounters()).toEqual({ demo: 7 });
  });

  test("重开后撤销擦除：分裂段消失，原笔恢复", async () => {
    const store = await setup();
    await buildSession(store);
    const { boardCore: b, api: apiB } = await openSession(store);

    expect(b.getObjectById("test/core/1")).toBeDefined();
    apiB.undo();
    expect(b.getObjectById("test/core/1")).toBeUndefined();
    expect(b.getObjectById("demo/1").data.points).toHaveLength(5);
  });

  test("unfollow 不随板持久化，重开默认跟随 main 且不带回未分组快照", async () => {
    const store = await setup();
    const boardCore = createBoard({ source: "test" });
    const api = new BoardApi(boardCore);
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();
    await createStaticStroke(api, "demo/main", 100);
    await api.unfollowGroup();
    await createStaticStroke(api, "demo/free", 200);
    expect(api.queryHistory()).toMatchObject({
      following: false,
      groupId: null,
      writeParentIds: ["test/op-2"],
    });
    expect(boardCore.operationLog.get("test/op-2").groupId).toBeNull();
    await journaler.flush();
    await journaler.detach();

    const { boardCore: reopenedCore, api: reopenedApi } = await openSession(store);

    expect(reopenedCore.operationLog.get("test/op-2")).toMatchObject({
      groupId: null,
      parentIds: ["test/op-1"],
    });
    expect(reopenedApi.queryHistory()).toMatchObject({
      following: true,
      groupId: "main",
      writeParentIds: ["test/op-1"],
      previewing: false,
    });
    expect(reopenedApi.queryObject("demo/main").id).toBe("demo/main");
    expect(reopenedApi.queryObject("demo/free")).toBeNull();
    expect(reopenedApi.queryStateHash()).toBe(reopenedApi.queryDerivedStateHash());
  });

  test("启动调和保留未提交创建修改删除并清理可证明的 unfollow 快照", async () => {
    const store = await setup();
    const boardCore = createBoard({ source: "test" });
    const api = new BoardApi(boardCore);
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();
    await createStaticStroke(api, "demo/modify", 100);
    await createStaticStroke(api, "demo/delete", 200);
    await api.unfollowGroup();
    await createStaticStroke(api, "demo/committed-free", 300);
    api.createObject("StrokeObject", {
      id: "demo/draft",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 400 }, { x: 10, y: 400 }] },
    });
    await api.addActiveObjects(["demo/modify"]);
    api.modifyObject("demo/modify", { position: { x: 99, y: 0 } });
    const append = jest.spyOn(boardCore.operationLog, "append")
      .mockReturnValueOnce(["注入提交失败"]);
    expect(() => api.deleteObjects(["demo/delete"])).toThrow("注入提交失败");
    append.mockRestore();
    await journaler.flush();
    await journaler.detach();

    const session = await store.loadAll();
    expect(session.records).toHaveLength(4);
    expect(session.records.filter((record) =>
      record.type === "modify-object" || record.type === "delete-object"
    )).toHaveLength(0);
    expect(session.objects.find((data) => data.id === "demo/modify").position.x).toBe(99);
    expect(session.objects.map((data) => data.id)).toContain("demo/draft");
    expect(session.trash.map((entry) => entry.data.id)).toEqual(["demo/delete"]);

    const { boardCore: reopenedCore, api: reopenedApi } = await openSession(store);

    expect(reopenedApi.queryObject("demo/draft").id).toBe("demo/draft");
    expect(reopenedApi.queryObject("demo/modify").position.x).toBe(99);
    expect(reopenedApi.queryObject("demo/delete")).toBeNull();
    expect(reopenedCore.trash.get("demo/delete").data.id).toBe("demo/delete");
    expect(reopenedApi.queryObject("demo/committed-free")).toBeNull();
    expect(reopenedCore.trash.has("demo/committed-free")).toBe(false);
    const graph = [...reopenedCore.chunkLoaded.values()][0].chunk.objectManager.staticGraph;
    const restoredNodeIds = session.chunkMetadataList[0].tierGraph.map(([id]) => id);
    expect(graph.hasNode("demo/modify")).toBe(restoredNodeIds.includes("demo/modify"));
    expect(graph.hasNode("demo/delete")).toBe(restoredNodeIds.includes("demo/delete"));
    expect(graph.hasNode("demo/committed-free")).toBe(false);
  });

  test("TEMP trash 在 FULL 前保持未实例化，FULL 后恢复活体并移除 trash", async () => {
    const driver = createMemoryDriver({ rootId: "mem" });
    const store = createSessionStore(bindRoot(driver, "mem"));
    await store.create();
    const boardCore = createBoard({ source: "test" });
    const api = new BoardApi(boardCore);
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();
    await createStaticStroke(api, "demo/deleted", 100);
    await api.unfollowGroup();
    await api.deleteObjects(["demo/deleted"]);
    await journaler.flush();
    await journaler.detach();
    const session = await store.loadAll({ includeObjects: false });
    expect(session.objects).toHaveLength(0);
    expect(session.trash.map((entry) => entry.data.id)).toEqual(["demo/deleted"]);

    const reopenedCore = createBoard({
      source: "test",
      rootPath: "mem",
      persistenceAdapter: createPersistenceAdapter({ driver, rootId: "mem" }),
      hitRecords: session.records,
      lastTime: session.meta?.lastTime ?? 0,
    });
    const reopenedApi = new BoardApi(reopenedCore);
    reopenedCore.restoreSession(session, { chunksTemp: true });
    reopenedApi.refreshMaterializedProjection();
    reopenedApi.repairStateFromLog({ startup: true });
    const chunkId = [...reopenedCore.chunkLoaded.keys()][0];
    const chunk = reopenedCore.getChunkById(chunkId);
    expect(reopenedCore.getAllObjects()).toHaveLength(0);
    expect(reopenedCore.trash.has("demo/deleted")).toBe(true);
    expect(chunk.isTempLoad).toBe(true);

    const release = await reopenedCore.ensureChunksResident([chunkId], "test-full");
    try {
      expect(chunk.isTempLoad).toBe(false);
      expect(reopenedCore.getAllObjects().map((object) => object.id)).toEqual(["demo/deleted"]);
      expect(reopenedCore.trash.has("demo/deleted")).toBe(false);
      expect(reopenedApi.queryObject("demo/deleted").id).toBe("demo/deleted");
      expect(reopenedApi.queryStateHash()).toBe(reopenedApi.queryDerivedStateHash());
    } finally {
      release?.();
    }
  });

  test("空核心只有日志时启动调和不提前物化", async () => {
    const store = await setup();
    const boardCore = createBoard({ source: "test" });
    const api = new BoardApi(boardCore);
    await createStaticStroke(api, "demo/main", 100);
    const records = boardCore.operationLog.toJSON();

    const emptyCore = createBoard({ source: "test", hitRecords: records });
    const emptyApi = new BoardApi(emptyCore);

    expect(emptyCore.getAllObjects()).toHaveLength(0);
    expect(emptyCore.chunkLoaded.size).toBe(0);
    expect(emptyCore.trash.size).toBe(0);
    expect(emptyApi.queryHistory().writeParentIds).toEqual(["test/op-1"]);
  });

  test("历史预览、分支与恢复经 SessionStore 重开后保留完整记录", async () => {
    const store = await setup();
    const boardCore = createBoard({ source: "test" });
    const api = new BoardApi(boardCore);
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();
    await createStaticStroke(api, "demo/1", 100);
    await createStaticStroke(api, "demo/2", 200);
    await journaler.flush();
    await journaler.detach();

    const { boardCore: reopened, api: reopenedApi } = await openSession(store);
    const historyHash = reopened.historyGraph.historyHash;
    await reopenedApi.previewVersion("test/op-1");
    expect(reopenedApi.queryHistory().previewing).toBe(true);
    expect(reopenedApi.queryObject("demo/2")).toBeNull();
    expect(reopened.historyGraph.historyHash).toBe(historyHash);
    await reopenedApi.returnToCurrent();
    expect(reopenedApi.queryObject("demo/2").id).toBe("demo/2");

    const reopenJournaler = createJournaler({
      boardCore: reopened,
      store,
      collectMeta: () => reopened.collectSessionMeta(),
    });
    reopenJournaler.attach();
    await reopenedApi.branchFromVersion("test/op-1");
    await createStaticStroke(reopenedApi, "demo/3", 300);
    const branch = reopened.operationLog.toArray().at(-1);
    expect(branch.parentIds).toEqual(["test/op-3"]);
    expect(reopened.operationLog.get("test/op-3").type).toBe("branch-group");
    expect(reopened.historyGraph.getOperationSet(branch.id).has("test/op-2")).toBe(false);
    const { restoreId } = await reopenedApi.restoreVersion("test/op-1");
    expect(reopened.operationLog.get(restoreId).parentIds).toEqual([branch.id]);
    await reopenJournaler.flush();
    await reopenJournaler.detach();

    const { boardCore: finalCore, api: finalApi } = await openSession(store);
    expect(finalCore.historyGraph.historyHash).toBe(reopened.historyGraph.historyHash);
    for (const id of ["test/op-1", "test/op-2", branch.id, restoreId]) {
      expect(finalCore.operationLog.has(id)).toBe(true);
    }
    await finalApi.previewVersion("test/op-2");
    expect(finalApi.queryObject("demo/2").id).toBe("demo/2");
    await finalApi.returnToCurrent();
    expect(finalApi.queryObject("demo/2")).toBeNull();
  });
});
