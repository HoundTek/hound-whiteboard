/**
 * @file 按需网络 blob 拉取与视口级懒同步集成测试
 * @description 验证纯薄同步协议：respond-init 零内联快照、历史覆盖快照不传输、视口外区块不拉取并在 TEMP → FULL 时按需补拉、并发请求去重与关闭排空。
 * @module host/sync/tests/lazy-blob-sync.test
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { WebSocket } from "ws";

import { BoardCore } from "../../../kernel/board/board-core.js";
import { BoardApi } from "../../../kernel/api/board-api.js";
import { Chunk } from "../../../kernel/chunk/chunk.js";
import { createDefaultAomRenderHooks } from "../../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../../kernel/board/persistence-adapter.js";
import { createRelayServer } from "../relay-server.js";
import { createNetworkCoordinator } from "../network-coordinator.js";

/**
 * 等待条件成立
 * @param {() => boolean|Promise<boolean>} predicate - 判定函数
 * @param {string} label - 失败标签
 * @param {number} [timeoutMs=5000] - 超时毫秒数
 * @returns {Promise<void>}
 */
async function until(predicate, label, timeoutMs = 5000) {
  const start = Date.now();
  while (true) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`until 超时：${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/**
 * 创建带 WebSocket 报文观测的客户端构造器
 * @param {Array<{dir: "in"|"out", message: Object}>} log - 报文采集数组
 * @returns {Function} 可注入 NetworkCoordinator 的 WebSocketImpl
 */
function createRecordingWebSocket(log) {
  return class RecordingWebSocket extends WebSocket {
    constructor(url) {
      super(url);
      this.addEventListener("message", (event) => {
        try {
          log.push({ dir: "in", message: JSON.parse(String(event.data)) });
        } catch {
          // 非 JSON 忽略
        }
      });
    }

    send(data, ...rest) {
      try {
        log.push({ dir: "out", message: JSON.parse(String(data)) });
      } catch {
        // 非 JSON 忽略
      }
      return super.send(data, ...rest);
    }
  };
}

/**
 * 创建白板端
 * @param {string} source - 来源标识
 * @param {Object} [options={}] - BoardCore 附加选项
 * @returns {{boardCore: BoardCore, api: BoardApi}}
 */
function createEnd(source, options = {}) {
  const boardCore = new BoardCore({
    width: 1024,
    height: 1024,
    source,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
    ...options,
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

/**
 * 创建并提交静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @param {number} x - 横坐标
 * @param {number} [y=100] - 纵坐标
 * @returns {Promise<void>}
 */
async function createStroke(api, id, x, y = 100) {
  api.createObject("StrokeObject", {
    id,
    position: { x, y },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
  });
  await api.commitObjects([id]);
}

describe("按需网络 blob 拉取与视口级懒同步", () => {
  jest.setTimeout(30000);
  let server = null;
  let coordinators = [];

  afterEach(async () => {
    for (const c of coordinators) {
      await c.close().catch(() => {});
    }
    coordinators = [];
    if (server) {
      await server.close();
      server = null;
    }
  });

  test("respond-init 零内联快照，且被覆盖的历史快照与已删 trash 快照永不跨网传输", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/1", 100, 100);
    // 连续修改 4 次，产生 5 个不同版本的历史快照
    for (const x of [120, 140, 160, 200]) {
      await a.api.addActiveObjects(["a/1"]);
      a.api.modifyObject("a/1", { position: { x, y: 100 } });
      await a.api.commitObjects(["a/1"]);
    }
    // 另建一笔并删除进 trash
    await createStroke(a.api, "a/deleted", 300, 100);
    a.api.deleteObjects(["a/deleted"]);

    const finalAliveHash = a.boardCore.getObjectBlobHash("a/1");
    const deletedHash = a.boardCore.trash.get("a/deleted").ref.hash;
    const allHistoricalHashes = new Set(a.boardCore.blobStore.entries().map(([h]) => h));
    expect(allHistoricalHashes.size).toBe(6);

    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-history-trim",
    });
    coordinators.push(coordA);
    await coordA.connect();

    const wireB = [];
    const b = createEnd("b");
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-history-trim",
      WebSocketImpl: createRecordingWebSocket(wireB),
    });
    coordinators.push(coordB);
    await coordB.connect();

    await until(
      () => b.boardCore.getObjectById("a/1")?.position.x === 200 && b.boardCore.trash.has("a/deleted"),
      "B 同步完成",
    );

    // 1. respond-init 不内联 blobs
    const initResp = wireB.find(
      (entry) => entry.dir === "in" && entry.message.type === "respond-init",
    );
    expect(initResp).toBeDefined();
    expect(initResp.message.blobs).toBeUndefined();

    // 2. B 仅请求最终生效的那 1 个活对象哈希，4 个被覆盖历史快照与 1 个 trash 快照零传输
    const requestedHashes = wireB
      .filter((entry) => entry.dir === "out" && entry.message.type === "request-blobs")
      .flatMap((entry) => entry.message.hashes);
    expect(requestedHashes).toEqual([finalAliveHash]);
    expect(requestedHashes).not.toContain(deletedHash);

    // 3. 状态、层序与历史摘要全量收敛
    expect(b.api.queryHistoryHash()).toBe(a.api.queryHistoryHash());
    expect(b.api.queryDerivedStateHash()).toBe(a.api.queryDerivedStateHash());
    expect(b.api.queryDerivedLayerHash()).toBe(a.api.queryDerivedLayerHash());
    expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
    expect(b.api.queryLayerHash()).toBe(a.api.queryLayerHash());
  });

  test("lazyRemoteBlobs 进房只拉视口内区块快照，视口外对象在平移升为 FULL 后按需补拉", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/near", 100, 100);
    await createStroke(a.api, "a/far", 5000, 5000);
    const nearHash = a.boardCore.getObjectBlobHash("a/near");
    const farHash = a.boardCore.getObjectBlobHash("a/far");
    const nearChunkId = Chunk.worldToChunkId({ x: 100, y: 100 }, 1024, 1024);
    const farChunkId = Chunk.worldToChunkId({ x: 5000, y: 5000 }, 1024, 1024);
    expect(nearChunkId).not.toBe(farChunkId);

    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-viewport-lazy",
    });
    coordinators.push(coordA);
    await coordA.connect();

    const wireB = [];
    const b = createEnd("b", { lazyRemoteBlobs: true });
    // 模拟 B 当前视口只覆盖 nearChunkId（FULL 驻留），farChunkId 在视口外
    const nearLoader = await b.boardCore.loadChunksAndWaitComplete(
      [b.boardCore.getChunkById(nearChunkId)],
      "viewport-near",
    );
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-viewport-lazy",
      WebSocketImpl: createRecordingWebSocket(wireB),
    });
    coordinators.push(coordB);
    await coordB.connect();

    try {
      await until(
        () => b.boardCore.operationLog.size === 2 && b.boardCore.getObjectById("a/near") != null,
        "B 收到薄日志并物化视口内对象",
      );

      // 进房仅请求了视口内对象 a/near 的哈希，视口外 a/far 零请求、零实例化
      const requestedOnJoin = wireB
        .filter((entry) => entry.dir === "out" && entry.message.type === "request-blobs")
        .flatMap((entry) => entry.message.hashes);
      expect(requestedOnJoin).toEqual([nearHash]);
      expect(b.boardCore.getObjectById("a/far")).toBeUndefined();
      expect(b.boardCore.blobStore.has(farHash)).toBe(false);

      // 零载荷索引与投影摘要已与 A 完全一致
      expect(b.api.queryObjectList().objects.map((o) => o.id).sort()).toEqual([
        "a/far",
        "a/near",
      ]);
      expect(b.api.queryDerivedStateHash()).toBe(a.api.queryDerivedStateHash());
      expect(b.api.queryDerivedLayerHash()).toBe(a.api.queryDerivedLayerHash());

      // 模拟视口平移到 farChunkId：TEMP → FULL 经统一 BlobResolver 按需补拉 a/far
      const farLoader = await b.boardCore.loadChunksAndWaitComplete(
        [b.boardCore.getChunkById(farChunkId)],
        "viewport-far",
      );
      try {
        expect(b.boardCore.getObjectById("a/far")).toBeDefined();
        expect(b.boardCore.getObjectById("a/far").position).toEqual({ x: 5000, y: 5000 });
        expect(b.boardCore.getChunkById(farChunkId).objectManager.staticGraph.hasNode("a/far")).toBe(true);
        b.boardCore.assertResidencyInvariant();

        const allRequested = wireB
          .filter((entry) => entry.dir === "out" && entry.message.type === "request-blobs")
          .flatMap((entry) => entry.message.hashes);
        expect(allRequested).toEqual([nearHash, farHash]);
      } finally {
        farLoader.destroy(0);
      }
    } finally {
      nearLoader.destroy(0);
    }
  });

  test("lazyRemoteBlobs 视口外对象被远端拖入当前视口时自动拉取新快照并物化", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/far", 5000, 5000);
    const oldFarHash = a.boardCore.getObjectBlobHash("a/far");
    const nearChunkId = Chunk.worldToChunkId({ x: 100, y: 100 }, 1024, 1024);

    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-move-into-view",
    });
    coordinators.push(coordA);
    await coordA.connect();

    const wireB = [];
    const b = createEnd("b", { lazyRemoteBlobs: true });
    const nearLoader = await b.boardCore.loadChunksAndWaitComplete(
      [b.boardCore.getChunkById(nearChunkId)],
      "viewport-near",
    );
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-move-into-view",
      WebSocketImpl: createRecordingWebSocket(wireB),
    });
    coordinators.push(coordB);
    await coordB.connect();

    try {
      await until(() => b.boardCore.operationLog.size === 1, "B 收到视口外对象薄记录");
      expect(b.boardCore.getObjectById("a/far")).toBeUndefined();
      expect(b.boardCore.blobStore.has(oldFarHash)).toBe(false);

      // A 将 a/far 拖入 B 当前可见区块 nearChunkId
      await a.api.addActiveObjects(["a/far"]);
      a.api.modifyObject("a/far", { position: { x: 150, y: 150 } });
      await a.api.commitObjects(["a/far"]);
      const newNearHash = a.boardCore.getObjectBlobHash("a/far");

      await until(
        () => b.boardCore.getObjectById("a/far")?.position.x === 150,
        "对象移入视口后 B 自动拉取新快照并物化",
      );

      const requestedHashes = wireB
        .filter((entry) => entry.dir === "out" && entry.message.type === "request-blobs")
        .flatMap((entry) => entry.message.hashes);
      expect(requestedHashes).toEqual([newNearHash]);
      expect(requestedHashes).not.toContain(oldFarHash);
    } finally {
      nearLoader.destroy(0);
    }
  });

  test("并发请求同一哈希去重为单次 request-blobs，关闭协调器时在途请求安全排空", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/1", 100, 100);
    const h1 = a.boardCore.getObjectBlobHash("a/1");

    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-dedupe",
    });
    coordinators.push(coordA);
    await coordA.connect();

    const wireB = [];
    const b = createEnd("b", { lazyRemoteBlobs: true });
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-dedupe",
      blobRequestTimeoutMs: 5000,
      WebSocketImpl: createRecordingWebSocket(wireB),
    });
    coordinators.push(coordB);
    await coordB.connect();

    await until(() => b.boardCore.operationLog.size === 1, "B 收到薄记录");

    // 并发触发两次同一哈希拉取：只发出一次 request-blobs
    await Promise.all([
      b.boardCore.ensureBlobsLoaded([h1]),
      b.boardCore.ensureBlobsLoaded([h1]),
    ]);
    const h1Requests = wireB.filter(
      (entry) =>
        entry.dir === "out" &&
        entry.message.type === "request-blobs" &&
        entry.message.hashes.includes(h1),
    );
    expect(h1Requests).toHaveLength(1);
    expect(b.boardCore.blobStore.has(h1)).toBe(true);

    // CONC-1：在途未命中请求在 close() 时立即结算不挂起，且清除 blobResolver
    const missingHash = "f".repeat(64);
    const pendingPromise = b.boardCore.ensureBlobsLoaded([missingHash]);
    await coordB.close();
    await pendingPromise;
    expect(b.boardCore.getBlobResolver()).toBeNull();
  });

  test("request-blobs 超时后迟到的 respond-blobs 仍写入 BlobStore 并自动补齐物化状态", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/1", 10, 20);
    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-late-blob",
    });
    coordinators.push(coordA);
    await coordA.connect();

    // 包装 B 的 WebSocket，把 respond-blobs 人为延迟 120ms（超过 B 的 40ms blobRequestTimeoutMs）
    class DelayedBlobResponseWebSocket extends WebSocket {
      addEventListener(type, listener, opts) {
        if (type !== "message") {
          super.addEventListener(type, listener, opts);
          return;
        }
        super.addEventListener(
          "message",
          (event) => {
            try {
              const msg = JSON.parse(String(event.data));
              if (msg?.type === "respond-blobs") {
                setTimeout(() => listener(event), 120);
                return;
              }
            } catch {
              // 非 JSON 原样透传
            }
            listener(event);
          },
          opts,
        );
      }
    }

    const b = createEnd("b");
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-late-blob",
      blobRequestTimeoutMs: 40,
      WebSocketImpl: DelayedBlobResponseWebSocket,
    });
    coordinators.push(coordB);
    await coordB.connect();

    await until(() => b.boardCore.operationLog.size === 1, "B 收到薄记录");
    // 迟到的 respond-blobs 到达后，即使原请求已超时，仍应写入 BlobStore 并自愈物化对象
    await until(
      () =>
        b.boardCore.getObjectById("a/1") != null &&
        b.api.queryStateHash() === b.api.queryDerivedStateHash(),
      "迟到 respond-blobs 写入 BlobStore 并完成物化自愈",
    );
    expect(b.boardCore.getObjectById("a/1").position).toEqual({ x: 10, y: 20 });
    expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
  });

  test("digest 检测到 stateMismatch 且本地缺失 blob 时自动补拉并完成物化自愈", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;

    const a = createEnd("a");
    await createStroke(a.api, "a/1", 10, 20);
    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-digest-backfill",
      digestIntervalMs: 80,
    });
    coordinators.push(coordA);
    await coordA.connect();

    // 丢弃首次 respond-blobs，模拟某对象缺 blob 导致物化分歧；后续 digest 触发二次补拉放行
    let droppedOnce = false;
    class DropFirstBlobResponseWebSocket extends WebSocket {
      addEventListener(type, listener, opts) {
        if (type !== "message") {
          super.addEventListener(type, listener, opts);
          return;
        }
        super.addEventListener(
          "message",
          (event) => {
            try {
              const msg = JSON.parse(String(event.data));
              if (msg?.type === "respond-blobs" && !droppedOnce) {
                droppedOnce = true;
                return;
              }
            } catch {
              // 非 JSON 原样透传
            }
            listener(event);
          },
          opts,
        );
      }
    }

    const b = createEnd("b");
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-digest-backfill",
      blobRequestTimeoutMs: 40,
      digestIntervalMs: 80,
      WebSocketImpl: DropFirstBlobResponseWebSocket,
    });
    coordinators.push(coordB);
    await coordB.connect();

    await until(
      () =>
        b.boardCore.getObjectById("a/1") != null &&
        b.api.queryStateHash() === a.api.queryStateHash(),
      "digest 检测到缺失 blob 分歧后自动补拉并自愈",
    );
    expect(b.api.queryStateHash()).toBe(b.api.queryDerivedStateHash());
    expect(b.boardCore.getObjectById("a/1").position).toEqual({ x: 10, y: 20 });
  });
});
