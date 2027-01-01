/**
 * @file Core Worker 同步接线测试
 * @description createBoard 携带 syncUrl 时连接中继并与对等端互相同步；中继不可达时降级离线。
 * @module host/tests/core-worker-sync.test
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { CoreWorkerRuntime } from "../core-worker.js";
import { BoardApi } from "../../kernel/api/board-api.js";
import { BoardCore } from "../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../kernel/board/persistence-adapter.js";
import { createRelayServer } from "../sync/relay-server.js";
import { createNetworkCoordinator } from "../sync/network-coordinator.js";
import { createAmendForwarder } from "../sync/amend-forwarder.js";
import { installNoopOffscreenCanvas } from "../../test-support/noop-canvas.js";
import { ViewportRenderer } from "../../renderers/canvas/viewport-renderer.js";
import { ViewportCore } from "../../renderers/canvas/viewport-core.js";

/**
 * 测试用假 Worker 宿主
 * @class
 */
class FakeWorkerHost {
  constructor() {
    this.postedMessages = [];
    this.listeners = new Map();
    this._waiters = new Map();
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type).add(handler);
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  postMessage(message) {
    this.postedMessages.push(message);
    if (message?.type === "rpc-response" && this._waiters.has(message.msgId)) {
      const resolve = this._waiters.get(message.msgId);
      this._waiters.delete(message.msgId);
      resolve(message);
    }
  }

  emit(message) {
    for (const handler of this.listeners.get("message") ?? []) {
      handler({ data: message });
    }
  }
}

/**
 * 发 RPC 并等待响应
 * @param {FakeWorkerHost} host - 假宿主
 * @param {string} method - 方法名
 * @param {Object} params - 参数
 * @returns {Promise<Object>} 响应结果
 */
async function rpc(host, method, params) {
  const msgId = `rpc-${Math.random().toString(36).slice(2)}`;
  const responsePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      host._waiters.delete(msgId);
      reject(new Error(`RPC 超时：${method}`));
    }, 3000);
    host._waiters.set(msgId, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
  host.emit({ type: "rpc", msgId, method, params });
  const response = await responsePromise;
  if (response.error) throw new Error(response.error?.message ?? response.error);
  return response.result;
}

/**
 * 轮询直至条件满足
 * @param {Function} predicate - 判定函数
 * @param {string} label - 条件描述
 * @returns {Promise<void>}
 */
async function until(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error(`until 超时：${label}`);
}

/**
 * 创建对等端（内核 + 协调器直连中继）
 * @param {string} source - 端标识
 * @param {number} port - 中继端口
 * @param {Object} [options={}] - 协调器附加选项
 * @returns {Promise<Object>} 对等端
 */
async function connectPeer(source, port, options = {}) {
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    source,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  const api = new BoardApi(boardCore);
  const coordinator = createNetworkCoordinator({
    boardCore,
    boardApi: api,
    url: `ws://127.0.0.1:${port}`,
    boardId: "test-room",
    ...options,
  });
  await coordinator.connect();
  return { boardCore, api, coordinator };
}

/**
 * 用既有对等端内核重新连接中继
 * @param {{boardCore: BoardCore, api: BoardApi}} peer - 既有对等端
 * @param {number} port - 中继端口
 * @returns {Promise<Object>} 新协调器
 */
async function reconnectPeer(peer, port) {
  const coordinator = createNetworkCoordinator({
    boardCore: peer.boardCore,
    boardApi: peer.api,
    url: `ws://127.0.0.1:${port}`,
    boardId: "test-room",
  });
  await coordinator.connect();
  return coordinator;
}

/**
 * 经 RPC 在 worker 内创建并提交一笔笔画
 * @param {FakeWorkerHost} host - 假宿主
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createStrokeViaRpc(host, id) {
  await rpc(host, "createObject", {
    type: "StrokeObject",
    props: {
      id,
      position: { x: 10, y: 10 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    },
  });
  await rpc(host, "commitObjects", { objectIds: [id] });
}

/**
 * 在对等端直接创建并提交一笔笔画
 * @param {{api: BoardApi}} peer - 对等端
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createPeerStroke(peer, id) {
  peer.api.createObject("StrokeObject", {
    id,
    position: { x: 10, y: 10 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  });
  await peer.api.commitObjects([id]);
}

describe("CoreWorker 同步接线", () => {
  jest.setTimeout(30000);

  /** @type {Object|null} */
  let server = null;
  /** @type {Object[]} */
  let peers = [];

  afterEach(async () => {
    for (const peer of peers) {
      await peer.coordinator.close();
    }
    peers = [];
    await server?.close();
    server = null;
  });

  test("createBoard 携带 syncUrl 时连接中继并与对等端互相同步", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();

    await rpc(host, "createBoard", {
      width: 800,
      height: 600,
      source: "worker",
      syncUrl: `ws://127.0.0.1:${server.port}`,
      boardId: "test-room",
    });
    expect(server.roomSize("test-room")).toBe(1);

    const peer = await connectPeer("peer", server.port);
    peers = [peer];

    // worker → 对等端
    await createStrokeViaRpc(host, "worker/1");
    await until(
      () => peer.boardCore.getObjectById("worker/1") != null,
      "对等端看到 worker/1",
    );
    // 记录来源为 createBoard 传入的 source
    const records = peer.boardCore.operationLog.toJSON();
    expect(records.some((r) => r.source === "worker")).toBe(true);

    // 对等端 → worker（经 RPC 查询验证对象到达）
    peer.api.createObject("StrokeObject", {
      id: "peer/1",
      position: { x: 100, y: 100 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    await peer.api.commitObjects(["peer/1"]);
    await until(async () => {
      const result = await rpc(host, "queryObjects", { ids: ["peer/1"] });
      return result?.some?.((item) => item?.id === "peer/1") === true;
    }, "worker 看到 peer/1");

    await rpc(host, "destroyBoard");
    await until(
      () => server.roomSize("test-room") === 1,
      "destroyBoard 后 worker 退出房间（仅剩对等端）",
    );
  });

  test("中继断线后自动重连并补齐离线期间的操作", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();

    await rpc(host, "createBoard", {
      width: 800,
      height: 600,
      source: "worker",
      syncUrl: `ws://127.0.0.1:${server.port}`,
      boardId: "test-room",
    });
    const peer = await connectPeer("peer", server.port);
    peers = [peer];

    // 中继下线：worker 离线编辑（不入对端）
    const port = server.port;
    await server.close();
    server = null;
    await createStrokeViaRpc(host, "worker/offline-1");
    expect(peer.boardCore.getObjectById("worker/offline-1")).toBeUndefined();

    // 中继在原地址恢复：worker 每 3s 自动重连，增量补发离线记录
    server = createRelayServer({ port });
    await server.ready;
    const peer2 = await connectPeer("peer", port);
    peers.push(peer2);
    // 重连后 peer 端重新加入同一房间并请求增量（worker 响应后补齐）；
    // 重连定时器 3s，并行负载下放宽等待窗口
    const start = Date.now();
    for (;;) {
      if (peer2.boardCore.getObjectById("worker/offline-1") != null) break;
      if (Date.now() - start > 10000) {
        throw new Error("until 超时：对等端补齐 worker 离线记录");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    await rpc(host, "destroyBoard");
  });

  test("中继不可达时降级离线运行", async () => {
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();

    // 未监听的端口：连接失败不应阻塞 createBoard
    await rpc(host, "createBoard", {
      width: 800,
      height: 600,
      source: "worker",
      syncUrl: "ws://127.0.0.1:1",
      boardId: "test-room",
    });
    await createStrokeViaRpc(host, "worker/1");
    await rpc(host, "destroyBoard");
  });

  test("中继地址无响应（挂起无事件）时按连接超时降级", async () => {
    // 模拟向死地址发 SYN 的挂死套接字：永不触发任何事件
    class HangingWebSocket {
      constructor() {
        this.readyState = 0;
      }
      addEventListener() {}
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      source: "hang-test",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const coordinator = createNetworkCoordinator({
      boardCore,
      boardApi: new BoardApi(boardCore),
      url: "ws://192.0.2.1:8377", // TEST-NET-1 保留地址，不可达
      boardId: "test-room",
      connectTimeoutMs: 100,
      WebSocketImpl: HangingWebSocket,
    });

    await expect(coordinator.connect()).rejects.toThrow("中继连接超时");
  });

  test("远程分子消息驱动渲染器预览坐标，mol-end 后清除", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();

      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });

      const peer = await connectPeer("peer", server.port);
      peers = [peer];

      // 基线对象同步到双端
      peer.api.createObject("StrokeObject", {
        id: "peer/1",
        position: { x: 10, y: 10 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
      });
      await peer.api.commitObjects(["peer/1"]);
      await until(
        () =>
          rpc(host, "queryObjects", { ids: ["peer/1"] }).then(
            (r) => r?.some?.((item) => item?.id === "peer/1") === true,
          ),
        "worker 看到 peer/1",
      );

      // peer 发出 mol-begin（修改型：before 快照含 position）
      // （渲染侧预览应用由 renderer 单测覆盖；此处验证集成链路收到并转发）
      peer.coordinator.sendAwareness({
        kind: "mol-begin",
        molId: "peer/mol-2",
        groupId: "main",
        baseParentIds: ["peer/op-1"],
        entries: [
          { objectId: "peer/1", before: { position: { x: 10, y: 10 } } },
        ],
      });
      await until(
        () =>
          host.postedMessages.some(
            (m) =>
              m.type === "awareness" &&
              m.awarenessType === "mol-begin" &&
              m.data?.molId === "peer/mol-2" &&
              m.data?.entries?.some((e) => e.objectId === "peer/1"),
          ),
        "worker 收到并转发 mol-begin",
      );

      // 中间帧经 volatile 通道到达 worker（patch.position 为绝对坐标）
      peer.coordinator.sendAwareness({
        kind: "mol-amend",
        mols: [
          {
            molId: "peer/mol-2",
            seq: 1,
            groupId: "main",
            baseParentIds: ["peer/op-1"],
            entries: [
              { objectId: "peer/1", patch: { position: { x: 60, y: 0 } } },
            ],
          },
        ],
      });
      await until(
        () =>
          host.postedMessages.some(
            (m) =>
              m.type === "awareness" &&
              m.awarenessType === "mol-amend" &&
              m.data?.mols?.some(
                (mol) =>
                  mol.molId === "peer/mol-2" &&
                  mol.entries?.some(
                    (e) =>
                      e.objectId === "peer/1" && e.patch?.position?.x === 60,
                  ),
              ),
          ),
        "worker 收到并转发 mol-amend 中间帧",
      );
      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "peer/1" && position.x === 60),
        "根版本兼容的预览坐标应用到渲染器",
      );

      // 分子物化完成：mol-end 到达 worker（预览清理的触发信号）
      peer.coordinator.sendAwareness({
        kind: "mol-end",
        molId: "peer/mol-2",
        groupId: "main",
        baseParentIds: ["peer/op-1"],
      });
      await until(
        () =>
          host.postedMessages.some(
            (m) =>
              m.type === "awareness" &&
              m.awarenessType === "mol-end" &&
              m.data?.molId === "peer/mol-2",
          ),
        "worker 收到 mol-end",
      );
      await until(
        () => clearPreviewSpy.mock.calls.some(([id]) => id === "peer/1"),
        "mol-end 清除渲染预览",
      );
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("peer-left 立即清除 Worker 分子预览并释放同 key 状态", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();

      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });

      const peer = await connectPeer("peer", server.port);
      peers = [peer];
      await createPeerStroke(peer, "peer/1");
      await until(
        () =>
          rpc(host, "queryObjects", { ids: ["peer/1"] }).then(
            (r) => r?.some?.((item) => item?.id === "peer/1") === true,
          ),
        "worker 看到 peer/1",
      );

      const molBegin = {
        kind: "mol-begin",
        molId: "peer/mol-2",
        groupId: "main",
        baseParentIds: ["peer/op-1"],
        entries: [
          { objectId: "peer/1", before: { position: { x: 10, y: 10 } } },
        ],
      };
      peer.coordinator.sendAwareness(molBegin);
      await until(
        () =>
          previewSpy.mock.calls.some(
            ([id, position]) => id === "peer/1" && position.x === 10,
          ),
        "预览坐标应用到渲染器",
      );

      await peer.coordinator.close();
      peers = [];
      await until(
        () => clearPreviewSpy.mock.calls.some(([id]) => id === "peer/1"),
        "peer-left 立即清除渲染预览",
      );

      const peer2 = await connectPeer("peer", server.port);
      peers = [peer2];
      peer2.coordinator.sendAwareness({
        ...molBegin,
        entries: [
          { objectId: "peer/1", before: { position: { x: 80, y: 0 } } },
        ],
      });
      await until(
        () =>
          previewSpy.mock.calls.some(
            ([id, position]) => id === "peer/1" && position.x === 80,
          ),
        "peer-left 后同 key mol-begin 重新生效",
      );
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("同 source 新会话接管清除旧预览并允许同 key mol-begin 重新生效", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();

      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });

      const peer = await connectPeer("peer", server.port);
      peers = [peer];
      await createPeerStroke(peer, "peer/1");
      await until(
        () =>
          rpc(host, "queryObjects", { ids: ["peer/1"] }).then(
            (r) => r?.some?.((item) => item?.id === "peer/1") === true,
          ),
        "worker 看到 peer/1",
      );

      const molBegin = {
        kind: "mol-begin",
        molId: "peer/mol-2",
        groupId: "main",
        baseParentIds: ["peer/op-1"],
        entries: [
          { objectId: "peer/1", before: { position: { x: 10, y: 10 } } },
        ],
      };
      peer.coordinator.sendAwareness(molBegin);
      await until(
        () =>
          previewSpy.mock.calls.some(
            ([id, position]) => id === "peer/1" && position.x === 10,
          ),
        "旧会话预览坐标应用到渲染器",
      );

      // 同 source 新连接接管：relay 不发 peer-left，只广播 peer-joined
      const peer2 = await connectPeer("peer", server.port);
      peers = [peer, peer2];
      await until(
        () => clearPreviewSpy.mock.calls.some(([id]) => id === "peer/1"),
        "peer-reset 清除旧渲染预览",
      );

      peer2.coordinator.sendAwareness({
        ...molBegin,
        entries: [
          { objectId: "peer/1", before: { position: { x: 80, y: 0 } } },
        ],
      });
      await until(
        () =>
          previewSpy.mock.calls.some(
            ([id, position]) => id === "peer/1" && position.x === 80,
          ),
        "同 source 新会话同 key mol-begin 重新生效",
      );
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("相同 molId 的不同来源预览独立保存并分别归位", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });
      const a = await connectPeer("a", server.port);
      const b = await connectPeer("b", server.port);
      peers = [a, b];
      const molId = "shared/mol";
      for (const [peer, objectId, x] of [[a, "a/live", 10], [b, "b/live", 20]]) {
        peer.coordinator.sendAwareness({
          kind: "mol-begin",
          molId,
          groupId: "main",
          baseParentIds: [],
          entries: [{ objectId, create: { position: { x, y: 0 } } }],
        });
      }
      await until(
        () => host.postedMessages.filter((message) =>
          message.type === "awareness" && message.awarenessType === "mol-begin"
        ).length === 2,
        "两个来源的 begin 均已送达",
      );
      expect(previewSpy.mock.calls).toEqual(expect.arrayContaining([
        ["a/live", { x: 10, y: 0 }],
        ["b/live", { x: 20, y: 0 }],
      ]));

      a.coordinator.sendAwareness({
        kind: "mol-abort",
        molId,
        groupId: "main",
        baseParentIds: [],
      });
      b.coordinator.sendAwareness({
        kind: "mol-amend",
        mols: [{
          molId,
          seq: 1,
          groupId: "main",
          baseParentIds: [],
          entries: [{ objectId: "b/live", patch: { position: { x: 30, y: 0 } } }],
        }],
      });
      await until(
        () => host.postedMessages.some((message) =>
          message.type === "awareness" && message.awarenessType === "mol-amend"
        ),
        "A 中止后 B 的 amend 已送达",
      );
      expect(clearPreviewSpy.mock.calls).toContainEqual(["a/live"]);
      expect(clearPreviewSpy.mock.calls).not.toContainEqual(["b/live"]);
      expect(previewSpy.mock.calls).toContainEqual(["b/live", { x: 30, y: 0 }]);
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("异组视图拒绝其他组及远端 null 组预览", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });
      const peer = await connectPeer("peer", server.port);
      peers = [peer];
      await createStrokeViaRpc(host, "worker/base");
      const detached = await rpc(host, "createGroup", {});
      expect((await rpc(host, "queryHistory", {})).groupId).toBe(detached.groupId);
      await until(
        () => host.postedMessages.some(
          (message) => message.awarenessType === "history-view-changed",
        ),
        "视图切换已通知 UI 清理预览",
      );

      const blockedBegins = [
        {
          kind: "mol-begin",
          molId: "peer/main-mol",
          groupId: "main",
          baseParentIds: [],
          entries: [{ objectId: "peer/main", create: { position: { x: 10, y: 0 } } }],
        },
        {
          kind: "mol-begin",
          molId: "peer/free-mol",
          groupId: null,
          baseParentIds: [],
          entries: [{ objectId: "peer/free", create: { position: { x: 20, y: 0 } } }],
        },
      ];
      for (const begin of blockedBegins) {
        peer.coordinator.sendAwareness(begin);
        peer.coordinator.sendAwareness({
          kind: "mol-end",
          molId: begin.molId,
          groupId: begin.groupId,
          baseParentIds: begin.baseParentIds,
        });
      }
      await until(
        () => blockedBegins.every((begin) => host.postedMessages.some(
          (message) =>
            message.awarenessType === "mol-end" &&
            message.data?.molId === begin.molId
        )),
        "非法 null 组 begin 已处理，结束消息仅用于到达屏障",
      );

      await rpc(host, "refollowGroup", { groupId: "main" });
      peer.coordinator.sendAwareness({
        kind: "mol-begin",
        molId: "peer/current-mol",
        groupId: "main",
        baseParentIds: [],
        entries: [{ objectId: "peer/current", create: { position: { x: 30, y: 0 } } }],
      });
      await until(
        () => previewSpy.mock.calls.some(([id, position]) =>
          id === "peer/current" && position.x === 30
        ),
        "重新加入 main 后兼容预览正常显示",
      );

      for (const objectId of ["peer/main", "peer/free"]) {
        expect(previewSpy.mock.calls.some(([id]) => id === objectId)).toBe(false);
      }
      const forwardedIds = host.postedMessages
        .filter((message) => message.awarenessType === "mol-begin")
        .map((message) => message.data?.molId);
      expect(forwardedIds).toEqual(["peer/current-mol"]);
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("屏蔽 mol-end 时正式记录仍只归位对应来源的预览", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const host = new FakeWorkerHost();
    const forwarders = [];
    try {
      server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });
      const a = await connectPeer("a", server.port);
      const b = await connectPeer("b", server.port);
      peers = [a, b];
      const mols = new Map();
      for (const [peer, objectId, x] of [[a, "a/live", 10], [b, "b/live", 20]]) {
        forwarders.push(createAmendForwarder({
          boardCore: peer.boardCore,
          sendAwareness: (data) => peer.coordinator.sendAwareness(data),
          intervalMs: 10,
        }));
        peer.api.createObject("StrokeObject", {
          id: objectId,
          position: { x, y: 0 },
          property: { width: 2 },
          data: { points: [{ x: 0, y: 0 }] },
        });
        const molId = peer.api.beginMol([objectId], { create: true });
        mols.set(peer, molId);
        peer.api.amendMol(molId, {
          [objectId]: { position: { x: x + 5, y: 0 } },
        });
      }
      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "a/live" && position.x === 15) &&
          previewSpy.mock.calls.some(([id, position]) => id === "b/live" && position.x === 25),
        "A/B 在途预览均已显示",
      );

      const sendAwareness = a.coordinator.sendAwareness;
      a.coordinator.sendAwareness = (data) => {
        if (data?.kind !== "mol-end") sendAwareness(data);
      };
      a.api.endMol(mols.get(a));
      await until(
        () => rpc(host, "queryObjects", { ids: ["a/live"] }).then((items) => items.length === 1),
        "A 正式记录已接入 Worker",
      );
      expect(clearPreviewSpy.mock.calls).toContainEqual(["a/live"]);
      expect(host.postedMessages.some((message) =>
        message.awarenessType === "mol-end" && message.source === "a"
      )).toBe(false);
      expect(clearPreviewSpy.mock.calls).not.toContainEqual(["b/live"]);

      b.api.amendMol(mols.get(b), {
        "b/live": { position: { x: 35, y: 0 } },
      });
      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "b/live" && position.x === 35),
        "A 归位后 B 的 amend 继续显示",
      );
      expect(clearPreviewSpy.mock.calls).not.toContainEqual(["b/live"]);
    } finally {
      for (const forwarder of forwarders) forwarder.close();
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("不同组的光标不显示，旧消息缺省按 main 兼容", async () => {
    const host = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      const peer = await connectPeer("peer", server.port);
      peers = [peer];

      peer.coordinator.sendAwareness({
        kind: "cursor", groupId: "group:other", point: { x: 1, y: 0 },
      });
      peer.coordinator.sendAwareness({ kind: "cursor", point: { x: 2, y: 0 } });
      await until(
        () => host.postedMessages.some(
          (message) => message.awarenessType === "cursor" && message.data?.point?.x === 2,
        ),
        "同组旧格式光标正常转发",
      );

      await createStrokeViaRpc(host, "worker/base");
      await rpc(host, "createGroup", {});
      peer.coordinator.sendAwareness({
        kind: "cursor", groupId: "main", point: { x: 3, y: 0 },
      });
      peer.coordinator.sendAwareness({
        kind: "cursor", groupId: null, point: { x: 4, y: 0 },
      });
      peer.coordinator.sendAwareness({
        kind: "mol-end",
        molId: "peer/cursor-barrier",
        groupId: null,
        baseParentIds: [],
      });
      await until(
        () => host.postedMessages.some(
          (message) =>
            message.awarenessType === "mol-end" &&
            message.data?.molId === "peer/cursor-barrier"
        ),
        "非法 null 组光标已处理",
      );
      await rpc(host, "refollowGroup", { groupId: "main" });
      peer.coordinator.sendAwareness({
        kind: "cursor", groupId: "main", point: { x: 6, y: 0 },
      });
      await until(
        () => host.postedMessages.some(
          (message) => message.awarenessType === "cursor" && message.data?.point?.x === 6,
        ),
        "回到 main 后同组光标恢复显示",
      );

      const points = host.postedMessages
        .filter((message) => message.awarenessType === "cursor")
        .map((message) => message.data?.point?.x);
      expect(points).toEqual([2, 6]);
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
    }
  });

  test("本端光标始终携带当前组标记", async () => {
    const host = new FakeWorkerHost();
    const onAwareness = jest.fn();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      const peer = await connectPeer("peer", server.port, { onAwareness });
      peers = [peer];
      await createStrokeViaRpc(host, "worker/base");
      const detached = await rpc(host, "createGroup", {});

      host.emit({
        type: "awareness-send",
        data: { kind: "cursor", point: { x: 1, y: 0 } },
      });
      await rpc(host, "refollowGroup", { groupId: "main" });
      host.emit({
        type: "awareness-send",
        data: { kind: "cursor", point: { x: 2, y: 0 } },
      });

      await until(
        () => onAwareness.mock.calls.some(([{ data }]) =>
          data.kind === "cursor" && data.point?.x === 2
        ),
        "回组后的光标已广播",
      );
      const cursors = onAwareness.mock.calls
        .map(([message]) => message.data)
        .filter((data) => data.kind === "cursor");
      expect(cursors).toHaveLength(2);
      expect(cursors[0]).toMatchObject({ groupId: detached.groupId, point: { x: 1, y: 0 } });
      expect(cursors[1]).toMatchObject({ groupId: "main", point: { x: 2, y: 0 } });
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
    }
  });

  test("默认 INIT 限流下不兼容 begin 在远端 branch 后恢复渲染", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const host = new FakeWorkerHost();
    let forwarder = null;
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "worker",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      await rpc(host, "createViewport", {
        options: { viewportId: "v1", width: 800, height: 600 },
      });
      const peer = await connectPeer("peer", server.port);
      peers = [peer];
      forwarder = createAmendForwarder({
        boardCore: peer.boardCore,
        sendAwareness: (data) => peer.coordinator.sendAwareness(data),
        intervalMs: 10,
      });
      peer.api.createObject("StrokeObject", {
        id: "peer/base",
        position: { x: 0, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }] },
      });
      await peer.api.commitObjects(["peer/base"]);
      await until(
        () => rpc(host, "queryObjects", { ids: ["peer/base"] }).then((items) => items.length === 1),
        "Worker 与 peer 共享基线",
      );
      const targetVersionId = peer.api.queryHistory().writeParentIds[0];

      const branch = peer.boardCore.hitCommitter.commitBranchGroup({
        targetVersionId,
        originGroupId: "main",
      });
      peer.api.createObject("StrokeObject", {
        id: "peer/live",
        position: { x: 100, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }] },
      });
      const molId = peer.api.beginMol(["peer/live"], { create: true });
      peer.api.amendMol(molId, {
        "peer/live": { position: { x: 120, y: 0 } },
      });

      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "peer/live" && position.x === 120),
        "远端 branch 触发切换后经 INIT 恢复 begin/amend",
      );
      expect(host.postedMessages.filter((message) =>
        message.awarenessType === "mol-begin" && message.data?.molId === molId
      ).length).toBe(1);

      const beginCount = host.postedMessages.filter((message) =>
        message.awarenessType === "mol-begin" && message.data?.molId === molId
      ).length;
      peer.api.createObject("StrokeObject", {
        id: "peer/ordinary",
        position: { x: 200, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }] },
      });
      await peer.api.commitObjects(["peer/ordinary"]);
      await until(
        () => rpc(host, "queryObjects", { ids: ["peer/ordinary"] }).then((items) => items.length === 1),
        "普通同组记录到达",
      );
      expect(host.postedMessages.filter((message) =>
        message.awarenessType === "mol-begin" && message.data?.molId === molId
      ).length).toBe(beginCount);
    } finally {
      forwarder?.close();
      await rpc(host, "destroyBoard").catch(() => {});
      previewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("双 Worker 同时创建时预览互不中断，提交后正式记录收敛", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const previewSpy = jest.spyOn(ViewportRenderer.prototype, "setPreviewPosition");
    const clearPreviewSpy = jest.spyOn(ViewportRenderer.prototype, "clearPreviewPosition");
    const hostA = new FakeWorkerHost();
    const hostB = new FakeWorkerHost();
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      for (const [host, source] of [[hostA, "a"], [hostB, "b"]]) {
        const runtime = new CoreWorkerRuntime(host);
        runtime.start();
        await rpc(host, "createBoard", {
          width: 800,
          height: 600,
          source,
          syncUrl: `ws://127.0.0.1:${server.port}`,
          boardId: "test-room",
        });
        await rpc(host, "createViewport", {
          options: { viewportId: "v1", width: 800, height: 600 },
        });
      }

      await createStrokeViaRpc(hostA, "a/base");
      await until(
        () => rpc(hostB, "queryObjects", { ids: ["a/base"] }).then((items) => items.length === 1),
        "双 Worker 共享创建基线",
      );
      for (const [host, id, x] of [[hostA, "a/live", 100], [hostB, "b/live", 300]]) {
        await rpc(host, "createObject", {
          type: "StrokeObject",
          props: {
            id,
            position: { x, y: 100 },
            property: { width: 2 },
            data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
          },
        });
      }
      const [molA, molB] = await Promise.all([
        rpc(hostA, "beginMol", { objectIds: ["a/live"], options: { create: true } }),
        rpc(hostB, "beginMol", { objectIds: ["b/live"], options: { create: true } }),
      ]);
      await Promise.all([
        rpc(hostA, "amendMol", {
          molId: molA,
          patchesByObject: { "a/live": { position: { x: 110, y: 100 } } },
        }),
        rpc(hostB, "amendMol", {
          molId: molB,
          patchesByObject: { "b/live": { position: { x: 300, y: 100 } } },
        }),
      ]);
      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "a/live" && position.x === 110) &&
          previewSpy.mock.calls.some(([id, position]) => id === "b/live" && position.x === 300),
        "双方同时看到对方创建预览",
      );

      expect(await rpc(hostA, "endMol", { molId: molA })).toBe(true);
      await until(
        () => rpc(hostB, "queryObjects", { ids: ["a/live"] }).then((items) => items.length === 1),
        "B 收到 A 的正式创建",
      );
      await until(
        () => clearPreviewSpy.mock.calls.some(([id]) => id === "a/live"),
        "A 的正式记录只归位 A 的预览",
      );
      expect(clearPreviewSpy.mock.calls.some(([id]) => id === "b/live")).toBe(false);
      await rpc(hostB, "amendMol", {
        molId: molB,
        patchesByObject: { "b/live": { position: { x: 310, y: 100 } } },
      });
      await until(
        () => previewSpy.mock.calls.some(([id, position]) => id === "b/live" && position.x === 310),
        "A 提交后仍接受 B 的共同祖先预览",
      );
      await rpc(hostB, "endMol", { molId: molB });
      await until(async () => {
        const [historyA, historyB, stateA, stateB] = await Promise.all([
          rpc(hostA, "queryHistoryHash", {}),
          rpc(hostB, "queryHistoryHash", {}),
          rpc(hostA, "queryStateHash", {}),
          rpc(hostB, "queryStateHash", {}),
        ]);
        return historyA === historyB && stateA === stateB;
      }, "双 Worker 正式历史与对象收敛");
      for (const host of [hostA, hostB]) {
        const objects = await rpc(host, "queryObjects", { ids: ["a/live", "b/live"] });
        expect(objects.map((item) => item.id).sort()).toEqual(["a/live", "b/live"]);
      }
    } finally {
      await Promise.all([
        rpc(hostA, "destroyBoard").catch(() => {}),
        rpc(hostB, "destroyBoard").catch(() => {}),
      ]);
      previewSpy.mockRestore();
      clearPreviewSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("Worker 与对等端在 branch 中形成 Join，下一笔使用真实双父而不自动 merge", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    try {
      await rpc(host, "createBoard", {
        width: 800,
        height: 600,
        source: "a",
        syncUrl: `ws://127.0.0.1:${server.port}`,
        boardId: "test-room",
      });
      const b = await connectPeer("b", server.port);
      peers = [b];
      await createStrokeViaRpc(host, "a/v");
      await until(() => b.boardCore.getObjectById("a/v") != null, "B 收到 main 基线 V");

      const branch = await rpc(host, "branchFromVersion", { versionId: "a/op-1" });
      await until(() => {
        const history = b.api.queryHistory();
        return history.groupId === branch.groupId &&
          history.viewCursor.key === branch.branchId &&
          b.boardCore.getObjectById("a/v") != null;
      }, "B 跟随 branch 且只看到 V");
      expect(await rpc(host, "queryHistory", {})).toMatchObject({
        groupId: branch.groupId,
        writeParentIds: [branch.branchId],
      });

      await b.coordinator.close();
      await Promise.all([
        createStrokeViaRpc(host, "a/a2"),
        createPeerStroke(b, "b/b2"),
      ]);
      expect(b.boardCore.operationLog.get("b/op-1").parentIds).toEqual([branch.branchId]);
      expect((await rpc(host, "queryOperations", {})).find((record) => record.id === "a/op-3").parentIds)
        .toEqual([branch.branchId]);
      b.coordinator = await reconnectPeer(b, server.port);
      await until(async () => {
        const historyA = await rpc(host, "queryHistory", {});
        const historyB = b.api.queryHistory();
        return historyA.writeParentIds.join("\u0000") === ["a/op-3", "b/op-1"].sort().join("\u0000") &&
          historyB.writeParentIds.join("\u0000") === historyA.writeParentIds.join("\u0000") &&
          b.boardCore.getObjectById("a/a2") != null;
      }, "A/B 的 Join Cursor 收敛到 A2/B2");
      expect(b.boardCore.getObjectById("b/b2")).toBeDefined();
      expect((await rpc(host, "queryObject", { objectId: "b/b2" })).id).toBe("b/b2");

      await createStrokeViaRpc(host, "a/joined");
      await until(() => b.boardCore.operationLog.has("a/op-4"), "B 收到 Join 后的下一笔");
      const joined = b.boardCore.operationLog.get("a/op-4");
      expect(joined).toMatchObject({
        type: "add-object",
        groupId: branch.groupId,
        parentIds: ["a/op-3", "b/op-1"].sort(),
      });
      const workerRecords = await rpc(host, "queryOperations", {});
      for (const records of [workerRecords, b.boardCore.operationLog.toJSON()]) {
        expect(records.some((record) => record.type === "merge-version")).toBe(false);
      }
      expect(b.api.queryHistory().writeParentIds).toEqual([joined.id]);
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
    }
  });

  test("历史与组命令重建视口并保留视口状态", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const viewportStates = [];
    const onViewportChange = ViewportCore.prototype.onViewportChange;
    const viewportSpy = jest.spyOn(ViewportCore.prototype, "onViewportChange").mockImplementation(
      function (state) {
        const result = onViewportChange.call(this, state);
        viewportStates.push({
          viewportId: this.viewportId,
          width: this.width,
          height: this.height,
          origin: { x: this.origin.x, y: this.origin.y },
          zoom: this.zoom,
          devicePixelRatio: this.devicePixelRatio,
        });
        return result;
      },
    );
    const host = new FakeWorkerHost();
    try {
      const runtime = new CoreWorkerRuntime(host);
      runtime.start();
      await rpc(host, "createBoard", { width: 800, height: 600, source: "worker" });
      await rpc(host, "createViewport", {
        options: { viewportId: "history", width: 800, height: 600, devicePixelRatio: 2 },
      });
      host.emit({
        type: "viewport-change",
        viewportId: "history",
        width: 640,
        height: 480,
        viewportSize: { width: 640, height: 480 },
        origin: { x: 40, y: 60 },
        zoom: 1.5,
        devicePixelRatio: 1.25,
      });
      const expectedViewportState = viewportStates.at(-1);
      expect(expectedViewportState).toMatchObject({
        viewportId: "history",
        width: 640,
        height: 480,
        zoom: 1.5,
        devicePixelRatio: 1.25,
      });
      viewportStates.length = 0;
      await createStrokeViaRpc(host, "worker/1");
      await createStrokeViaRpc(host, "worker/2");

      await rpc(host, "previewVersion", { versionId: "worker/op-1" });
      expect(await rpc(host, "queryObject", { objectId: "worker/2" })).toBeNull();
      expect(await rpc(host, "queryObject", { objectId: "worker/1" })).not.toBeNull();
      await expect(createStrokeViaRpc(host, "worker/blocked")).rejects.toThrow("只读");

      await rpc(host, "returnToCurrent", {});
      expect(await rpc(host, "queryObject", { objectId: "worker/2" })).not.toBeNull();
      const branch = await rpc(host, "branchFromVersion", { versionId: "worker/op-1" });
      expect(await rpc(host, "queryObject", { objectId: "worker/2" })).toBeNull();
      await createStrokeViaRpc(host, "worker/3");
      expect(await rpc(host, "queryObject", { objectId: "worker/3" })).not.toBeNull();

      await rpc(host, "mergeVersions", { versionIds: ["worker/op-2"] });
      expect(await rpc(host, "queryObject", { objectId: "worker/2" })).not.toBeNull();
      const detached = await rpc(host, "createGroup", {});
      await createStrokeViaRpc(host, "worker/free");
      expect((await rpc(host, "queryBoardInfo", {})).groupId).toBe(detached.groupId);
      await rpc(host, "previewVersion", { versionId: "worker/op-1" });
      await rpc(host, "returnToCurrent", {});
      expect((await rpc(host, "queryBoardInfo", {})).groupId).toBe(detached.groupId);
      expect(await rpc(host, "queryObject", { objectId: "worker/free" })).not.toBeNull();

      await rpc(host, "refollowGroup", { groupId: branch.groupId });
      expect(await rpc(host, "queryObject", { objectId: "worker/free" })).toBeNull();
      await rpc(host, "followGroup", { groupId: "main" });
      expect((await rpc(host, "queryBoardInfo", {})).groupId).toBe(branch.groupId);

      expect(viewportStates).toHaveLength(9);
      for (const state of viewportStates) {
        expect(state).toEqual(expectedViewportState);
      }
    } finally {
      await rpc(host, "destroyBoard").catch(() => {});
      viewportSpy.mockRestore();
      restoreCanvas();
    }
  });

  test("远端橡皮 commit 定格预览直至正式记录到达，cancel 立即清除且 mol-amend 主动出帧", async () => {
    const restoreCanvas = installNoopOffscreenCanvas();
    const eraseCalls = [];
    const setEraseSpy = jest
      .spyOn(ViewportRenderer.prototype, "setRemoteErasePreviewIds")
      .mockImplementation(function (source, ids) {
        eraseCalls.push({ source, ids: [...(ids ?? [])] });
      });
    const hostA = new FakeWorkerHost();
    const hostB = new FakeWorkerHost();
    const countBFrames = () =>
      hostB.postedMessages.filter((m) => m.type === "render-frame").length;
    try {
      server = createRelayServer({ port: 0 });
      await server.ready;
      for (const [host, source] of [[hostA, "a"], [hostB, "b"]]) {
        const runtime = new CoreWorkerRuntime(host);
        runtime.start();
        await rpc(host, "createBoard", {
          width: 800,
          height: 600,
          source,
          syncUrl: `ws://127.0.0.1:${server.port}`,
          boardId: "erase-freeze-room",
        });
        await rpc(host, "createViewport", {
          options: { viewportId: "v1", width: 800, height: 600 },
        });
      }

      await createStrokeViaRpc(hostA, "a/s1");
      await until(
        () => rpc(hostB, "queryObjects", { ids: ["a/s1"] }).then((items) => items.length === 1),
        "b 收到初始笔画",
      );

      // 模拟远端 erase-preview update → commit（定格，不立刻清空）
      hostA.emit({
        type: "awareness-send",
        data: { kind: "erase-preview", phase: "update", groupId: "main", affectedIds: ["a/s1"] },
      });
      await until(
        () => eraseCalls.some((c) => c.source === "a" && c.ids.join(",") === "a/s1"),
        "b 显示远端橡皮预览",
      );
      eraseCalls.length = 0;
      const framesBeforeCommit = countBFrames();
      hostA.emit({
        type: "awareness-send",
        data: { kind: "erase-preview", phase: "commit", groupId: "main", affectedIds: ["a/s1"] },
      });
      await until(
        () => eraseCalls.some((c) => c.source === "a" && c.ids.join(",") === "a/s1"),
        "b 收到 commit 定格并保持预览",
      );
      expect(eraseCalls.some((c) => c.source === "a" && c.ids.length === 0)).toBe(false);
      await until(() => countBFrames() > framesBeforeCommit, "b 主动回传渲染帧");

      // 正式记录到达后才清除定格预览
      await rpc(hostA, "deleteObjects", { objectIds: ["a/s1"] });
      await until(
        () => eraseCalls.some((c) => c.source === "a" && c.ids.length === 0),
        "正式记录落地后原子清除远端橡皮预览",
      );

      // cancel 立即清除预览
      eraseCalls.length = 0;
      hostA.emit({
        type: "awareness-send",
        data: { kind: "erase-preview", phase: "update", groupId: "main", affectedIds: ["a/s2"] },
      });
      await until(
        () => eraseCalls.some((c) => c.source === "a" && c.ids.join(",") === "a/s2"),
        "b 显示第二轮远端橡皮预览",
      );
      hostA.emit({
        type: "awareness-send",
        data: { kind: "erase-preview", phase: "cancel", groupId: "main", affectedIds: [] },
      });
      await until(
        () => eraseCalls.some((c) => c.source === "a" && c.ids.length === 0),
        "cancel 立即清除预览",
      );

      // mol-amend 主动触发 render-frame 回传
      const framesBeforeMol = countBFrames();
      hostA.emit({
        type: "awareness-send",
        data: {
          kind: "mol-begin",
          molId: "a/mol-rt",
          source: "a",
          groupId: "main",
          baseParentIds: [],
          entries: [{ objectId: "a/s2", before: { position: { x: 0, y: 0 } } }],
        },
      });
      hostA.emit({
        type: "awareness-send",
        data: {
          kind: "mol-amend",
          mols: [
            {
              molId: "a/mol-rt",
              source: "a",
              groupId: "main",
              baseParentIds: [],
              seq: 1,
              entries: [{ objectId: "a/s2", patch: { position: { x: 50, y: 50 } } }],
            },
          ],
        },
      });
      await until(
        () => countBFrames() > framesBeforeMol,
        "mol-amend 后 Worker 主动调度渲染帧回传",
      );
    } finally {
      await Promise.all([
        rpc(hostA, "destroyBoard").catch(() => {}),
        rpc(hostB, "destroyBoard").catch(() => {}),
      ]);
      setEraseSpy.mockRestore();
      restoreCanvas();
    }
  });
});
