/**
 * @file 轻量中心化 Sync Hub 集成测试
 * @description 验证无其他在线端进房拉取、离线编辑重连 push/pull、重启磁盘持久化与消除 N 端重复 respond-init/request-blobs 放大。
 * @module host/sync/tests/sync-hub.test
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { WebSocket } from "ws";

import { BoardCore } from "../../../kernel/board/board-core.js";
import { BoardApi } from "../../../kernel/api/board-api.js";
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
 * @returns {Function} WebSocket 构造器
 */
function createRecordingWebSocket(log) {
  return class RecordingWebSocket extends WebSocket {
    constructor(url) {
      super(url);
      this.addEventListener("message", (event) => {
        try {
          log.push({ dir: "in", message: JSON.parse(String(event.data)) });
        } catch {
          // 忽略非 JSON
        }
      });
    }

    send(data, ...rest) {
      try {
        log.push({ dir: "out", message: JSON.parse(String(data)) });
      } catch {
        // 忽略非 JSON
      }
      return super.send(data, ...rest);
    }
  };
}

/**
 * 创建测试白板端
 * @param {string} source - 来源标识
 * @returns {{boardCore: BoardCore, api: BoardApi}}
 */
function createEnd(source) {
  const boardCore = new BoardCore({
    width: 1024,
    height: 1024,
    source,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

/**
 * 创建并提交静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @param {number} x - 横坐标
 * @returns {Promise<void>}
 */
async function createStroke(api, id, x) {
  api.createObject("StrokeObject", {
    id,
    position: { x, y: 100 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
  });
  await api.commitObjects([id]);
}

describe("轻量中心化 Sync Hub", () => {
  jest.setTimeout(30000);
  let servers = [];
  let coordinators = [];

  afterEach(async () => {
    for (const c of coordinators) {
      await c.close().catch(() => {});
    }
    coordinators = [];
    for (const s of servers) {
      await s.close().catch(() => {});
    }
    servers = [];
  });

  test("离线推送后全员下线，新端独自进房单跳从 Sync Hub 完整拉取", async () => {
    const server = createRelayServer({ port: 0 });
    servers.push(server);
    await server.ready;

    // Peer A 离线作画后独自连接 Sync Hub 推送，随后下线
    const a = createEnd("a");
    await createStroke(a.api, "a/1", 100);
    await a.api.addActiveObjects(["a/1"]);
    a.api.modifyObject("a/1", { position: { x: 240, y: 100 } });
    await a.api.commitObjects(["a/1"]);

    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "solo-pull-board",
    });
    coordinators.push(coordA);
    await coordA.connect();
    await until(
      () =>
        server.hubStats("solo-pull-board").records === a.boardCore.operationLog.size &&
        server.hubStats("solo-pull-board").blobs === 2,
      "Hub 收齐 A 的薄记录与 blob",
    );
    await coordA.close();
    await until(() => server.roomSize("solo-pull-board") === 0, "A 已离开房间");

    // 房间内 0 其他在线端：Peer B 独自进房直接从 Hub 拉取
    const wireB = [];
    const b = createEnd("b");
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "solo-pull-board",
      WebSocketImpl: createRecordingWebSocket(wireB),
    });
    coordinators.push(coordB);
    await coordB.connect();

    await until(
      () => b.boardCore.getObjectById("a/1")?.position.x === 240,
      "B 独自进房从 Hub 拉取完成",
    );

    const initResponses = wireB.filter(
      (e) => e.dir === "in" && e.message.type === "respond-init",
    );
    expect(initResponses).toHaveLength(1);
    expect(initResponses[0].message.source).toBe("__hub__");

    const blobResponses = wireB.filter(
      (e) => e.dir === "in" && e.message.type === "respond-blobs",
    );
    expect(blobResponses).toHaveLength(1);
    expect(blobResponses[0].message.source).toBe("__hub__");

    expect(b.api.queryHistoryHash()).toBe(a.api.queryHistoryHash());
    expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
    expect(b.api.queryLayerHash()).toBe(a.api.queryLayerHash());
  });

  test("dataDir 磁盘持久化：Sync Hub 重启后新端仍可单跳完整同步", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hwb-sync-hub-"));
    try {
      const server1 = createRelayServer({ port: 0, dataDir });
      servers.push(server1);
      await server1.ready;

      const a = createEnd("a");
      await createStroke(a.api, "a/persisted", 333);
      const coordA = createNetworkCoordinator({
        boardCore: a.boardCore,
        boardApi: a.api,
        url: `ws://127.0.0.1:${server1.port}`,
        boardId: "persisted-board",
      });
      coordinators.push(coordA);
      await coordA.connect();
      await until(
        () =>
          server1.hubStats("persisted-board").records === 1 &&
          server1.hubStats("persisted-board").blobs === 1,
        "Hub1 持久化完成",
      );
      await coordA.close();
      await server1.close();

      // 重启新 Hub2 指向同一 dataDir
      const server2 = createRelayServer({ port: 0, dataDir });
      servers.push(server2);
      await server2.ready;

      const b = createEnd("b");
      const coordB = createNetworkCoordinator({
        boardCore: b.boardCore,
        boardApi: b.api,
        url: `ws://127.0.0.1:${server2.port}`,
        boardId: "persisted-board",
      });
      coordinators.push(coordB);
      await coordB.connect();

      await until(
        () => b.boardCore.getObjectById("a/persisted")?.position.x === 333,
        "B 从重启后的 Hub2 拉取成功",
      );
      expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("消除 N 倍放大：3 端在线时新端进房只收 1 份 respond-init 且老端零 request-blobs 广播", async () => {
    const server = createRelayServer({ port: 0 });
    servers.push(server);
    await server.ready;

    const wireA = [];
    const wireB = [];
    const wireC = [];
    const a = createEnd("a");
    const b = createEnd("b");
    const c = createEnd("c");

    const connectWithLog = async (end, wire) => {
      const coord = createNetworkCoordinator({
        boardCore: end.boardCore,
        boardApi: end.api,
        url: `ws://127.0.0.1:${server.port}`,
        boardId: "anti-amp-board",
        WebSocketImpl: createRecordingWebSocket(wire),
      });
      coordinators.push(coord);
      await coord.connect();
      return coord;
    };

    await connectWithLog(a, wireA);
    await connectWithLog(b, wireB);
    await connectWithLog(c, wireC);

    await createStroke(a.api, "a/1", 100);
    await until(
      () =>
        b.boardCore.getObjectById("a/1") != null &&
        c.boardCore.getObjectById("a/1") != null &&
        server.hubStats("anti-amp-board").blobs === 1,
      "三端与 Hub 均收齐 a/1",
    );

    // 清空记录，观测第 4 端 D 进房时的全房间报文
    wireA.length = 0;
    wireB.length = 0;
    wireC.length = 0;
    const wireD = [];
    const d = createEnd("d");
    await connectWithLog(d, wireD);
    await until(() => d.boardCore.getObjectById("a/1") != null, "D 同步完成");
    // 等待短暂窗口确认无多余老端回传
    await new Promise((resolve) => setTimeout(resolve, 60));

    const dInitResponses = wireD.filter(
      (e) => e.dir === "in" && e.message.type === "respond-init",
    );
    expect(dInitResponses).toHaveLength(1);
    expect(dInitResponses[0].message.source).toBe("__hub__");

    // 老端 A/B/C 不再收到冗余的 request-blobs 广播，也不再回发 respond-init
    for (const wire of [wireA, wireB, wireC]) {
      expect(
        wire.filter((e) => e.dir === "in" && e.message.type === "request-blobs"),
      ).toHaveLength(0);
      expect(
        wire.filter((e) => e.dir === "out" && e.message.type === "respond-init"),
      ).toHaveLength(0);
    }
  });

  test("双端错峰离线编辑：各自无重叠上线 push/pull 后最终完全收敛", async () => {
    const server = createRelayServer({ port: 0 });
    servers.push(server);
    await server.ready;

    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/offline", 100);
    await createStroke(b.api, "b/offline", 400);

    // 1. A 独自上线 push 后下线
    const coordA1 = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "async-collab",
    });
    coordinators.push(coordA1);
    await coordA1.connect();
    await until(
      () => server.hubStats("async-collab").records === 1 && server.hubStats("async-collab").blobs === 1,
      "Hub 接收 A 离线提交",
    );
    await coordA1.close();

    // 2. B 独自上线：push B 的离线提交 + pull A 的离线提交，随后下线
    const coordB1 = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "async-collab",
    });
    coordinators.push(coordB1);
    await coordB1.connect();
    await until(
      () =>
        b.boardCore.getObjectById("a/offline") != null &&
        server.hubStats("async-collab").records === 2 &&
        server.hubStats("async-collab").blobs === 2,
      "B 完成双向 push/pull",
    );
    await coordB1.close();

    // 3. A 再次独自上线：pull B 的离线提交
    const coordA2 = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "async-collab",
    });
    coordinators.push(coordA2);
    await coordA2.connect();
    await until(
      () => a.boardCore.getObjectById("b/offline") != null,
      "A 拉取 B 离线提交完成",
    );

    expect(a.api.queryHistoryHash()).toBe(b.api.queryHistoryHash());
    expect(a.api.queryStateHash()).toBe(b.api.queryStateHash());
    expect(a.api.queryLayerHash()).toBe(b.api.queryLayerHash());
  });
});
