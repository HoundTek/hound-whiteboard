/**
 * @file 日志跟随者测试
 * @description 验证日志跟随者按「不可变 blob → 薄日志段 → 区块物化索引与轻量 trash 指针 → 元数据分片」顺序落盘，覆盖失败重试、远程活动写权与跨会话恢复。
 * @module kernel/store/tests/journaler.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { jest } from "@jest/globals";
import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { createDefaultAomRenderHooks } from "../../board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../board/persistence-adapter.js";
import { createAddObjectOperation, createModifyObjectOperation } from "../../hit/operation.js";
import { computeBlobHash } from "../../hit/blob-store.js";
import { createJournaler } from "../journaler.js";
import { createMemorySessionFixture } from "../../board/tests/support/memory-session-fixture.js";

/**
 * 装配内核、会话存储与跟随者
 * @param {Object} [options] - 装配选项
 * @param {() => number} [options.now] - 时间源
 * @returns {Object} 测试上下文
 */
function setup(options = {}) {
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    now: options.now,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  const api = new BoardApi(boardCore);
  const { store } = createMemorySessionFixture();
  return { boardCore, api, store };
}

/**
 * 创建并提交一笔静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createStaticStroke(api, id) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  });
  await api.commitObjects([id]);
}

/**
 * 读出全部日志段中的记录
 * @param {Object} store - 会话存储
 * @returns {Promise<Object[]>} 记录数组
 */
async function readRecords(store) {
  return (await store.readAllRecords()).records;
}

/**
 * 通过会话加载读出当前盘上水合对象清单
 * @param {Object} store - 会话存储
 * @returns {Promise<Object[]>} 对象快照列表
 */
async function readHydratedObjects(store) {
  return (await store.loadAll()).objects;
}

/**
 * 存储失败注入方式
 * @type {Array<{label: string, shouldThrow: boolean}>}
 */
const STORE_FAILURE_MODES = [
  { label: "返回 false", shouldThrow: false },
  { label: "抛错", shouldThrow: true },
];

/**
 * 验证存储失败会拒绝显式 flush，恢复后重试并落盘
 * @param {Object} params - 测试参数
 * @param {BoardCore} params.boardCore - 白板核心
 * @param {Object} params.store - 会话存储
 * @param {string} params.method - 注入失败的存储方法名
 * @param {boolean} params.shouldThrow - 是否抛错而非返回 false
 * @param {Object} [params.attachOptions={}] - 跟随者挂接选项
 * @param {(recovered: boolean) => Promise<void>} params.verifyPersisted - 按恢复前后检查实际盘态
 * @returns {Promise<void>}
 */
async function expectStoreFailureRetry({
  boardCore,
  store,
  method,
  shouldThrow,
  attachOptions = {},
  verifyPersisted,
}) {
  const journaler = createJournaler({ boardCore, store });
  journaler.attach(attachOptions);
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  const original = store[method].bind(store);
  let failNext = true;
  let writeCount = 0;
  store[method] = async (...args) => {
    writeCount++;
    if (failNext) {
      failNext = false;
      if (shouldThrow) throw new Error("注入写失败");
      return false;
    }
    return original(...args);
  };
  try {
    await expect(journaler.flush()).rejects.toThrow();
    await verifyPersisted(false);
    await journaler.flush();
    await verifyPersisted(true);
    expect(writeCount).toBe(2);
  } finally {
    errorSpy.mockRestore();
  }
}

describe("Journaler", () => {
  test("本地 commit 先落不可变 blob 再落薄日志段，区块物化索引与元数据同步", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "demo/1");
    await journaler.flush();

    const records = await readRecords(store);
    expect(records).toHaveLength(1);
    expect(records[0].type).toBe("add-object");
    expect(records[0].payload.data).toBeUndefined();
    expect(records[0].payload.ref.hash).toMatch(/^[0-9a-f]{64}$/);

    const blobs = new Map(await store.readAllBlobs());
    expect(blobs.has(records[0].payload.ref.hash)).toBe(true);

    const objects = await readHydratedObjects(store);
    expect(objects).toHaveLength(1);
    expect(objects[0].id).toBe("demo/1");

    const metaBySource = await store.readAllSourceMeta();
    expect(metaBySource.core?.lastTime).toBe(records[0].time);
    const { nextSegmentSeqBySource } = await store.readAllRecords();
    expect(nextSegmentSeqBySource).toEqual({ core: 1 });
  });

  test("modify 后新 blob 落盘，区块 objectHashes 指向新快照", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    api.modifyObject("s1", { position: { x: 42, y: 0 } });
    await api.commitObjects(["s1"]);
    await journaler.flush();

    const objects = await readHydratedObjects(store);
    expect(objects).toHaveLength(1);
    expect(objects[0].position.x).toBe(42);
    // 历史与最新两个快照都保存在不可变 blob 仓中
    expect(await store.readAllBlobs()).toHaveLength(2);
    const types = (await readRecords(store)).map((r) => r.type);
    expect(types).toEqual([
      "add-object",
      "choose-object",
      "modify-object",
      "unchoose-object",
      "close-supra",
    ]);
  });

  test("删除落轻量 trash 指针，撤销删除移除 trash 指针并恢复区块引用", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await api.deleteObjects(["s1"]);
    await journaler.flush();
    expect(await readHydratedObjects(store)).toHaveLength(0);
    const trashEntries = await store.readAllTrash();
    expect(trashEntries.map((e) => e.id)).toEqual(["s1"]);
    expect(trashEntries[0].data).toBeUndefined();
    expect(trashEntries[0].ref.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(trashEntries[0].chunks[0].below).toBeDefined();

    api.undo();
    await journaler.flush();
    expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);
    expect(await store.readAllTrash()).toHaveLength(0);
  });

  test("撤销新增从区块索引移除，不可变 blob 保留供历史重做", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await journaler.flush();
    expect(await readHydratedObjects(store)).toHaveLength(1);

    api.undo();
    await journaler.flush();
    expect(await readHydratedObjects(store)).toHaveLength(0);
    expect(await store.readAllTrash()).toHaveLength(0);
    expect(await store.readAllBlobs()).toHaveLength(1);
  });

  test("远端记录经 applyRemoteOperations 同样落段与 blob", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await journaler.flush();
    const remoteData = {
      id: "remote/1",
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
      transform: { a: 1, b: 0, c: 0, d: 1 },
    };
    const remoteHash = computeBlobHash(remoteData);
    await api.applyRemoteOperations(
      [
        createAddObjectOperation({
          id: "b/op-1",
          source: "b",
          time: Date.now() + 1000,
          parentId: null,
          chunkId: "1",
          objectId: "remote/1",
          data: remoteData,
        }),
      ],
      { blobs: { [remoteHash]: remoteData } },
    );
    await journaler.flush();

    const records = await readRecords(store);
    expect(records.map((r) => r.id)).toEqual(["b/op-1", "core/op-1"]);
    const { nextSegmentSeqBySource } = await store.readAllRecords();
    expect(nextSegmentSeqBySource).toEqual({ b: 1, core: 1 });
    expect((await readHydratedObjects(store)).map((o) => o.id).sort()).toEqual([
      "remote/1",
      "s1",
    ]);
  });

  test("已持久化 blob 与元数据种子：打开既有板后无修改 flush 零写盘", async () => {
    let tick = 1000;
    const { boardCore, api, store } = setup({ now: () => ++tick });
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();
    await createStaticStroke(api, "s1");
    await journaler.detach();

    const session = await store.loadAll();
    const lastTime = Object.values(session.sourceMeta)[0]?.lastTime ?? 0;
    let writeBlobCount = 0;
    let writeMetaCount = 0;
    let writeChunkCount = 0;
    const countingStore = Object.create(store);
    countingStore.writeBlob = async (hash, data) => {
      writeBlobCount++;
      return store.writeBlob(hash, data);
    };
    countingStore.writeSourceMeta = async (source, m) => {
      writeMetaCount++;
      return store.writeSourceMeta(source, m);
    };
    countingStore.writeChunkMetadata = async (chunkId, metadata) => {
      writeChunkCount++;
      return store.writeChunkMetadata(chunkId, metadata);
    };
    const journaler2 = createJournaler({ boardCore, store: countingStore });
    journaler2.attach({
      nextSegmentSeqBySource: session.nextSegmentSeqBySource,
      lastTime,
      knownTrash: session.trash,
      knownSourceMeta: session.sourceMeta,
      knownChunkMetadata: session.chunkMetadataList,
    });
    await journaler2.flush();
    expect(writeBlobCount).toBe(0);
    expect(writeMetaCount).toBe(0);
    expect(writeChunkCount).toBe(0);

    // 真实修改后正常写盘
    await createStaticStroke(api, "s2");
    await journaler2.flush();
    expect(writeBlobCount).toBe(1);
    expect(writeMetaCount).toBe(1);
    expect(writeChunkCount).toBe(1);
  });

  test("懒加载读入的未修改对象在首轮 flush 不重写已有 blob", async () => {
    const { store, adapter } = createMemorySessionFixture();
    await store.create();

    const coreA = new BoardCore({
      width: 800,
      height: 600,
      rootPath: "mem",
      source: "test",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: adapter,
      chunkUnload: true,
    });
    const journalerA = createJournaler({ boardCore: coreA, store });
    journalerA.attach();
    await createStaticStroke(new BoardApi(coreA), "s1");
    await journalerA.detach();

    const lazySession = await store.loadAll({ includeObjects: false });
    const coreB = new BoardCore({
      width: 800,
      height: 600,
      rootPath: "mem",
      source: "test",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: adapter,
      chunkUnload: true,
    });
    coreB.setObjectIndexLoader(() => store.readObjectTypeIndex());
    coreB.restoreSession(lazySession, { chunksTemp: true });

    const writtenHashes = [];
    const countingStore = Object.create(store);
    countingStore.writeBlob = async (hash, data) => {
      writtenHashes.push(hash);
      return store.writeBlob(hash, data);
    };
    const journalerB = createJournaler({
      boardCore: coreB,
      store: countingStore,
    });
    journalerB.attach({
      nextSegmentSeqBySource: lazySession.nextSegmentSeqBySource,
      lastTime: lazySession.meta?.lastTime ?? 0,
      knownTrash: lazySession.trash,
      knownSourceMeta: lazySession.sourceMeta ?? null,
      knownChunkMetadata: lazySession.chunkMetadataList,
    });

    const chunkId = [...coreB.getObjectCoverChunks("s1")][0];
    await coreB.loadChunkObjectEntries(chunkId);
    expect(coreB.getObjectById("s1")).toBeDefined();
    const s1Hash = coreB.getObjectBlobHash("s1");

    await new BoardApi(coreB).addObject("StrokeObject", {
      position: { x: 200, y: 200 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    await journalerB.flush();

    expect(writtenHashes).not.toContain(s1Hash);
    expect(writtenHashes.length).toBeGreaterThan(0);
  });

  test("trash 种子：重开后撤销删除，trash 指针随对象复活移除", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();
    await createStaticStroke(api, "s1");
    await api.deleteObjects(["s1"]);
    await journaler.detach();

    const session2 = await store.loadAll();
    const boardCore2 = new BoardCore({
      width: 800,
      height: 600,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
      hitRecords: session2.records,
    });
    boardCore2.restoreSession(session2);
    const api2 = new BoardApi(boardCore2);
    const journaler2 = createJournaler({ boardCore: boardCore2, store });
    journaler2.attach({
      nextSegmentSeqBySource: session2.nextSegmentSeqBySource,
      lastTime: 0,
      knownTrash: session2.trash,
      knownChunkMetadata: session2.chunkMetadataList,
    });

    const result = api2.undo();
    expect(result.undone).toBe(true);
    expect(boardCore2.getAllObjects().map((o) => o.id)).toEqual(["s1"]);
    await journaler2.flush();

    expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);
    expect(await store.readAllTrash()).toEqual([]);
  });

  test("超分子成员即时物化逐条入段，闭合追加 close-supra 记录", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    api.beginSupra("s");
    api.createObject("StrokeObject", {
      id: "s1",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    });
    await api.commitObjects(["s1"], { supraKey: "s" });
    api.createObject("StrokeObject", {
      id: "s2",
      position: { x: 5, y: 5 },
      property: { width: 2 },
      data: { points: [{ x: 1, y: 1 }] },
    });
    await api.commitObjects(["s2"], { supraKey: "s" });
    api.endSupra("s");
    await journaler.flush();

    const records = await readRecords(store);
    expect(records).toHaveLength(3);
    expect(records[0].supraId).toMatch(/^core\/supra-\d+$/);
    expect(records[1].supraId).toBe(records[0].supraId);
    expect(records[2].type).toBe("close-supra");
    expect(records[2].payload.supraId).toBe(records[0].supraId);
    expect((await readHydratedObjects(store)).map((o) => o.id).sort()).toEqual([
      "s1",
      "s2",
    ]);
  });

  test("双写端顺序落各自源流，重开后树完整且各撤各的", async () => {
    const { store } = createMemorySessionFixture();
    await store.create();

    const coreA = new BoardCore({
      width: 800,
      height: 600,
      source: "a",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const apiA = new BoardApi(coreA);
    const journalerA = createJournaler({ boardCore: coreA, store });
    journalerA.attach();
    await createStaticStroke(apiA, "a/1");
    await journalerA.detach();

    const sessionB = await store.loadAll();
    const coreB = new BoardCore({
      width: 800,
      height: 600,
      source: "b",
      hitRecords: sessionB.records,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    coreB.restoreSession(sessionB);
    const apiB = new BoardApi(coreB);
    const journalerB = createJournaler({ boardCore: coreB, store });
    journalerB.attach({
      nextSegmentSeqBySource: sessionB.nextSegmentSeqBySource,
      knownTrash: sessionB.trash,
      knownChunkMetadata: sessionB.chunkMetadataList,
    });
    await createStaticStroke(apiB, "b/1");
    await journalerB.detach();

    const after = await store.readAllRecords();
    expect(after.nextSegmentSeqBySource).toEqual({ a: 1, b: 1 });
    expect(after.records.map((r) => r.id)).toEqual(["a/op-1", "b/op-1"]);

    const sessionC = await store.loadAll();
    const coreC = new BoardCore({
      width: 800,
      height: 600,
      source: "b",
      hitRecords: sessionC.records,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    coreC.restoreSession(sessionC);
    const apiC = new BoardApi(coreC);
    expect(coreC.getAllObjects().map((o) => o.id).sort()).toEqual([
      "a/1",
      "b/1",
    ]);
    expect(apiC.undo().undone).toBe(true);
    expect(coreC.getAllObjects().map((o) => o.id)).toEqual(["a/1"]);
  });

  test("persistStream 过滤：只允许本端 source 的流落盘", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({
      boardCore,
      store,
      persistStream: (s) => s === "core",
    });
    journaler.attach();

    await createStaticStroke(api, "s1");
    const remoteData = {
      id: "remote/1",
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
      transform: { a: 1, b: 0, c: 0, d: 1 },
    };
    await api.applyRemoteOperations(
      [
        createAddObjectOperation({
          id: "b/op-1",
          source: "b",
          time: Date.now() + 1000,
          parentId: null,
          chunkId: "1",
          objectId: "remote/1",
          data: remoteData,
        }),
      ],
      { blobs: { [computeBlobHash(remoteData)]: remoteData } },
    );
    await journaler.flush();

    const { records, nextSegmentSeqBySource } = await store.readAllRecords();
    expect(records.map((r) => r.id)).toEqual(["core/op-1"]);
    expect(nextSegmentSeqBySource).toEqual({ core: 1 });
  });

  test("远程活动对象不更新本端物化哈希，解除后恢复调和", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await journaler.flush();
    expect((await readHydratedObjects(store))[0].position).toEqual({ x: 0, y: 0 });

    const beforeData = boardCore.getObjectById("s1").serialize();
    const afterData = { ...beforeData, position: { x: 99, y: 0 } };
    boardCore.activeObjectManager.applyRemoteChoose(["s1"], "b");
    await api.applyRemoteOperations(
      [
        createModifyObjectOperation({
          id: "b/op-1",
          source: "b",
          time: Date.now() + 1000,
          parentId: null,
          chunkId: "1",
          objectId: "s1",
          before: beforeData,
          after: afterData,
        }),
      ],
      {
        blobs: {
          [computeBlobHash(beforeData)]: beforeData,
          [computeBlobHash(afterData)]: afterData,
        },
      },
    );
    await journaler.flush();
    // 远程活动解除后，下一次 flush 保证最新内容可完整水合
    boardCore.activeObjectManager.revokeRemoteActive("s1");
    await journaler.flush();
    expect((await readHydratedObjects(store))[0].position).toEqual({ x: 99, y: 0 });
  });

  test("已驱逐但仍在静态图中的对象在区块索引与 blob 仓中均保留", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();
    await createStaticStroke(api, "s1");
    await journaler.flush();
    expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);

    const chunkId = [...boardCore.chunkLoaded.keys()][0];
    boardCore.chunkLoaded.get(chunkId).fullLoadedCount = 0;
    boardCore.unloadChunkObjectEntries(chunkId);
    expect(boardCore.getObjectById("s1")).toBeUndefined();
    expect(boardCore.isObjectEvicted("s1")).toBe(true);
    await journaler.flush();
    expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);
  });

  test("writeMeta:false 时 flush 不重写 board.json 与元数据分片", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const before = await store.readMeta();
    const journaler = createJournaler({ boardCore, store, writeMeta: false });
    journaler.attach();

    await createStaticStroke(api, "s1");
    await journaler.flush();

    expect(await store.readMeta()).toEqual(before);
    expect(await store.readAllSourceMeta()).toEqual({});
    expect((await store.readAllRecords()).records).toHaveLength(1);
    expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);
  });

  test("flush 写本端与代写来源的 meta 分片（含各自计数切片）", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({
      boardCore,
      store,
      collectMeta: () => boardCore.collectSessionMeta(),
    });
    journaler.attach();

    await createStaticStroke(api, "s1");
    const remoteData = {
      id: "b/1",
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
      transform: { a: 1, b: 0, c: 0, d: 1 },
    };
    await api.applyRemoteOperations(
      [
        createAddObjectOperation({
          id: "b/op-1",
          source: "b",
          time: Date.now() + 1000,
          parentId: null,
          chunkId: "1",
          objectId: "b/1",
          data: remoteData,
        }),
      ],
      { blobs: { [computeBlobHash(remoteData)]: remoteData } },
    );
    await journaler.flush();

    const sourceMeta = await store.readAllSourceMeta();
    expect(Object.keys(sourceMeta).sort()).toEqual(["b", "core"]);
    expect(sourceMeta.core.lastTime).toBeGreaterThan(0);
    expect(sourceMeta.b.objectIdCounters).toEqual({ b: 1 });
    const session = await store.loadAll();
    expect(session.meta.objectIdCounters).toEqual({ b: 1 });
  });

  test.each(STORE_FAILURE_MODES)(
    "writeBlob $label：flush 拒绝且暂缓日志段，恢复后 blob 与日志段一并落盘",
    async ({ shouldThrow }) => {
      const { boardCore, api, store } = setup();
      await store.create();
      const journaler = createJournaler({ boardCore, store });
      journaler.attach();
      const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const original = store.writeBlob.bind(store);
      let failCount = 2;
      store.writeBlob = async (...args) => {
        if (failCount > 0) {
          failCount -= 1;
          if (shouldThrow) throw new Error("注入写失败");
          return false;
        }
        return original(...args);
      };
      try {
        await createStaticStroke(api, "s1");
        await expect(journaler.flush()).rejects.toThrow();
        // 写 blob 失败时不得写入悬空日志段
        expect(await store.readAllBlobs()).toHaveLength(0);
        expect(await readRecords(store)).toHaveLength(0);

        await journaler.flush();
        expect(await store.readAllBlobs()).toHaveLength(1);
        expect((await readRecords(store)).map((r) => r.id)).toEqual(["core/op-1"]);
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  test.each(STORE_FAILURE_MODES)(
    "writeTrashEntry $label：flush 拒绝，恢复后 trash 指针实际落盘",
    async ({ shouldThrow }) => {
      const { boardCore, api, store } = setup();
      await store.create();
      await createStaticStroke(api, "s1");
      await api.deleteObjects(["s1"]);

      await expectStoreFailureRetry({
        boardCore,
        store,
        method: "writeTrashEntry",
        shouldThrow,
        verifyPersisted: async (recovered) => {
          expect((await store.readAllTrash()).map((e) => e.id)).toEqual(
            recovered ? ["s1"] : [],
          );
        },
      });
    },
  );

  test.each(STORE_FAILURE_MODES)(
    "removeTrashObject $label：flush 拒绝，恢复后移除 trash 旧指针",
    async ({ shouldThrow }) => {
      const { boardCore, api, store } = setup();
      await store.create();
      await createStaticStroke(api, "s1");
      await api.deleteObjects(["s1"]);
      const entry = boardCore.trash.get("s1");
      const knownTrash = {
        id: "s1",
        ref: entry.ref,
        chunks: entry.chunks.map((chunk) => ({
          chunkId: chunk.chunkId,
          below: [...chunk.below],
          above: [...chunk.above],
        })),
      };
      await store.writeTrashEntry(knownTrash);
      api.undo();

      await expectStoreFailureRetry({
        boardCore,
        store,
        method: "removeTrashObject",
        shouldThrow,
        attachOptions: { knownTrash: [knownTrash] },
        verifyPersisted: async (recovered) => {
          expect((await readHydratedObjects(store)).map((o) => o.id)).toEqual(["s1"]);
          expect(await store.readAllTrash()).toEqual(
            recovered ? [] : [expect.objectContaining({ id: "s1" })],
          );
        },
      });
    },
  );

  test.each(STORE_FAILURE_MODES)(
    "writeChunkMetadata $label：flush 拒绝，恢复后区块元数据实际落盘",
    async ({ shouldThrow }) => {
      const { boardCore, api, store } = setup();
      await store.create();
      await createStaticStroke(api, "s1");

      await expectStoreFailureRetry({
        boardCore,
        store,
        method: "writeChunkMetadata",
        shouldThrow,
        verifyPersisted: async (recovered) => {
          expect(await store.readAllChunkMetadata()).toHaveLength(recovered ? 1 : 0);
        },
      });
    },
  );

  test.each(STORE_FAILURE_MODES)(
    "writeSourceMeta $label：flush 拒绝，恢复后元数据分片实际落盘",
    async ({ shouldThrow }) => {
      const { boardCore, store } = setup();
      await store.create();

      await expectStoreFailureRetry({
        boardCore,
        store,
        method: "writeSourceMeta",
        shouldThrow,
        verifyPersisted: async (recovered) => {
          expect(Object.keys(await store.readAllSourceMeta())).toEqual(
            recovered ? ["core"] : [],
          );
        },
      });
    },
  );

  test("写段失败：记录保留队首重试，恢复后无序号空洞，flush 链不毒化", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const originalAppend = store.appendSegment.bind(store);
    let failNext = true;
    store.appendSegment = async (source, seq, records) => {
      if (failNext) return false;
      return originalAppend(source, seq, records);
    };
    try {
      await createStaticStroke(api, "demo/1");
      await expect(journaler.flush()).rejects.toThrow("写段失败");
      expect(errorSpy).toHaveBeenCalled();
      expect(await readRecords(store)).toHaveLength(0);

      failNext = false;
      await createStaticStroke(api, "demo/2");
      await journaler.flush();
      const records = await readRecords(store);
      expect(records.map((r) => r.id)).toEqual(["core/op-1", "core/op-2"]);
      expect((await readHydratedObjects(store)).map((o) => o.id).sort()).toEqual([
        "demo/1",
        "demo/2",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("写段抛错：同款保留重试，失败与恢复各告警一次", async () => {
    const { boardCore, api, store } = setup();
    await store.create();
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    const messages = [];
    const errorSpy = jest
      .spyOn(console, "error")
      .mockImplementation((...args) => messages.push(args.join(" ")));
    const originalAppend = store.appendSegment.bind(store);
    let failCount = 3;
    store.appendSegment = async (source, seq, records) => {
      if (failCount > 0) {
        failCount -= 1;
        throw new Error("disk full");
      }
      return originalAppend(source, seq, records);
    };
    try {
      await createStaticStroke(api, "demo/1");
      await expect(journaler.flush()).rejects.toThrow("disk full");
      await expect(journaler.flush()).rejects.toThrow("disk full");
      expect(messages.filter((m) => m.includes("写段失败"))).toHaveLength(1);

      await journaler.flush();
      expect((await readRecords(store)).map((r) => r.id)).toEqual(["core/op-1"]);
      expect(messages.some((m) => m.includes("落盘恢复"))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
