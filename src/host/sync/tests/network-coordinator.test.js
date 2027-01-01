/**
 * @file 网络协调器测试
 * @description 真实中继与双端内核下验证操作同步、并发收敛、迟到 INIT、乱序容忍窗、AOM 远程互斥与在途分子对账重放。
 * @module host/sync/tests/network-coordinator.test
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { BoardApi } from "../../../kernel/api/board-api.js";
import { BoardCore } from "../../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../../kernel/board/persistence-adapter.js";
import {
  compareRecords,
  createAddObjectOperation,
  createBranchGroupOperation,
  createRedoOperation,
  createRestoreVersionOperation,
  createUndoOperation,
} from "../../../kernel/hit/operation.js";
import { createRelayServer } from "../relay-server.js";
import { createNetworkCoordinator } from "../network-coordinator.js";
import { createAmendForwarder } from "../amend-forwarder.js";
import { createRemoteRecordIngestor } from "../remote-record-ingestor.js";

/**
 * 创建一个端（独立的 BoardCore 与 BoardApi）
 * @param {string} source - 端标识
 * @returns {{boardCore: BoardCore, api: BoardApi}} 端
 */
function createEnd(source) {
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    source,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

/**
 * 创建并连接一个端
 * @param {string} source - 端标识
 * @param {number} port - 中继端口
 * @param {string} boardId - 板 id
 * @param {Object} [options={}] - 协调器选项覆盖
 * @returns {Promise<Object>} 已连接端
 */
async function connectEnd(source, port, boardId, options = {}) {
  const end = createEnd(source);
  const coordinator = createNetworkCoordinator({
    boardCore: end.boardCore,
    boardApi: end.api,
    url: `ws://127.0.0.1:${port}`,
    boardId,
    ...options,
  });
  await coordinator.connect();
  return { ...end, coordinator };
}

/**
 * 用既有端的内核重连中继（断线重连场景）
 * @param {{ boardCore: BoardCore, api: BoardApi }} end - 既有端
 * @param {number} port - 中继端口
 * @param {string} boardId - 板 id
 * @param {Object} [options] - 协调器选项
 * @returns {Promise<Object>} 协调器句柄
 */
async function reconnectEnd(end, port, boardId, options = {}) {
  const coordinator = createNetworkCoordinator({
    boardCore: end.boardCore,
    boardApi: end.api,
    url: `ws://127.0.0.1:${port}`,
    boardId,
    ...options,
  });
  await coordinator.connect();
  return coordinator;
}

/**
 * 在超时后拒绝的 Promise 竞速
 * @param {Promise<*>} promise - 原 Promise
 * @param {number} timeoutMs - 超时毫秒数
 * @param {string} label - 超时错误中的阶段描述
 * @returns {Promise<*>} 原 Promise 的结果
 */
async function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建事件由测试手动驱动的 WebSocket 实现
 * @returns {Object} 带静态 instances 列表的 WebSocket 类
 */
function createControlledWebSocketClass() {
  return class ControlledWebSocket {
    static instances = [];

    /**
     * @constructor
     * @param {string} url - 连接地址
     */
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.OPEN = 1;
      this.CLOSED = 3;
      this.listeners = new Map();
      this.sent = [];
      this.closed = false;
      ControlledWebSocket.instances.push(this);
    }

    /**
     * 注册事件监听器
     * @param {string} type - 事件类型
     * @param {Function} listener - 监听器
     * @param {{once?: boolean}} [options={}] - 监听选项
     * @returns {void}
     */
    addEventListener(type, listener, options = {}) {
      const list = this.listeners.get(type) ?? [];
      list.push({ listener, once: options?.once === true });
      this.listeners.set(type, list);
    }

    /**
     * 移除事件监听器
     * @param {string} type - 事件类型
     * @param {Function} listener - 监听器
     * @returns {void}
     */
    removeEventListener(type, listener) {
      const list = this.listeners.get(type);
      if (list === undefined) return;
      const next = list.filter((entry) => entry.listener !== listener);
      if (next.length === 0) this.listeners.delete(type);
      else this.listeners.set(type, next);
    }

    /**
     * 记录发送消息
     * @param {string} data - JSON 消息文本
     * @returns {void}
     */
    send(data) {
      this.sent.push(JSON.parse(String(data)));
    }

    /**
     * 关闭套接字并派发 close 事件
     * @returns {void}
     */
    close() {
      if (this.readyState === 3) return;
      this.emitClose();
    }

    /**
     * 派发指定类型事件
     * @param {string} type - 事件类型
     * @param {Object} [event={}] - 事件对象
     * @returns {void}
     */
    dispatch(type, event = {}) {
      const list = [...(this.listeners.get(type) ?? [])];
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.listener);
        entry.listener(event);
      }
    }

    /**
     * 进入 open 状态并派发 open 事件
     * @returns {void}
     */
    open() {
      this.readyState = 1;
      this.dispatch("open", {});
    }

    /**
     * 派发一条服务端消息
     * @param {Object} message - 消息体
     * @returns {void}
     */
    emitMessage(message) {
      this.dispatch("message", { data: JSON.stringify(message) });
    }

    /**
     * 进入 closed 状态并派发 close 事件
     * @returns {void}
     */
    emitClose() {
      this.readyState = 3;
      this.closed = true;
      this.dispatch("close", {});
    }

    /**
     * 派发 error 事件
     * @returns {void}
     */
    emitError() {
      this.dispatch("error", {});
    }
  };
}

/**
 * 包装日志 append 订阅以观察取消订阅调用
 * @param {BoardCore} boardCore - 白板核心
 * @returns {{unsubscribes: Function[], restore: Function}} 观察句柄
 */
function installLogAppendUnsubscribeSpy(boardCore) {
  const log = boardCore.operationLog;
  const hadOwn = Object.prototype.hasOwnProperty.call(log, "onAppend");
  const original = log.onAppend;
  const unsubscribes = [];
  log.onAppend = function (listener) {
    const unsubscribe = original.call(this, listener);
    const wrapped = jest.fn(() => unsubscribe());
    unsubscribes.push(wrapped);
    return wrapped;
  };
  return {
    unsubscribes,
    restore() {
      if (hadOwn) log.onAppend = original;
      else delete log.onAppend;
    },
  };
}

/**
 * 创建并提交一笔静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @param {number} [x=0] - 位置 x
 * @returns {Promise<void>}
 */
async function createStroke(api, id, x = 0) {
  api.createObject("StrokeObject", {
    id,
    position: { x, y: 0 },
    property: { width: 2 },
    data: { points: [{ x, y: 0 }, { x: x + 10, y: 0 }] },
  });
  await api.commitObjects([id]);
}

/**
 * 构造不依赖本地提交器的远端笔画首记录
 * @param {string} source - 来源标识
 * @param {Object} [options={}] - 记录选项
 * @param {number} [options.time=1] - 时间标记
 * @param {?string} [options.operationSetRoot=null] - 声明的操作集根
 * @returns {Promise<Object>} 远端笔画记录
 */
async function createRemoteStrokeRecord(source, { time = 1, operationSetRoot = null } = {}) {
  const fixture = createEnd("fixture");
  const objectId = `${source}/1`;
  await createStroke(fixture.api, objectId);
  const template = fixture.boardCore.operationLog.get("fixture/op-1");
  return {
    ...template,
    id: `${source}/op-1`,
    source,
    time,
    parentId: null,
    parentIds: [],
    operationSetRoot,
    sourceWatermark: Object.fromEntries([[source, 1]]),
    molId: null,
  };
}

/**
 * 轮询直至条件满足
 * @param {Function} predicate - 判定函数
 * @param {string} label - 条件描述
 * @param {number} [timeoutMs=4000] - 超时
 * @returns {Promise<void>}
 * @description
 * 注意：getObjectById 未命中返回 undefined，判定须用 `!= null`（宽松等）而不是 `!== null`，
 * 否则未命中会被误判为存在。
 */
async function until(predicate, label, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`until 超时：${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

/**
 * 收集端上日志的全部记录 id
 * @param {BoardCore} boardCore - 白板核心
 * @returns {string[]} 记录 id 数组
 */
function logIds(boardCore) {
  return boardCore.operationLog.toJSON().map((record) => record.id);
}

/**
 * 计算历史、对象、trash 与静态图的完整收敛摘要
 * @param {{boardCore: BoardCore, api: BoardApi}} end - 白板端
 * @returns {Object} 可比较的收敛摘要
 */
function convergenceDigest(end) {
  return {
    logIds: logIds(end.boardCore).sort(),
    historyHash: end.api.queryHistoryHash(),
    stateHash: end.api.queryStateHash(),
    derivedStateHash: end.api.queryDerivedStateHash(),
    layerHash: end.api.queryLayerHash(),
    derivedLayerHash: end.api.queryDerivedLayerHash(),
    objects: Object.fromEntries(end.boardCore.getAllObjects()
      .map((object) => [object.id, object.serialize()])
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)),
    trash: [...end.boardCore.trash.keys()].sort(),
  };
}

/**
 * 连接一个裸客户端（绕过协调器，手工收发）
 * @param {number} port - 中继端口
 * @param {string} boardId - 板 id
 * @param {string} source - 来源标识
 * @returns {Promise<Object>} 客户端句柄
 */
async function connectRawClient(port, boardId, source) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  /** @type {Object[]} */
  const messages = [];
  ws.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  ws.send(JSON.stringify({ type: "join", boardId, source }));
  await until(
    () => messages.some((m) => m.type === "joined"),
    "raw joined",
  );
  return {
    messages,
    send: (message) => ws.send(JSON.stringify(message)),
    close: () =>
      new Promise((resolve) => {
        ws.addEventListener("close", resolve, { once: true });
        ws.close();
      }),
  };
}

describe("网络协调器", () => {
  jest.setTimeout(30000);

  /** @type {Object|null} */
  let server = null;
  /** @type {Object[]} */
  let ends = [];

  afterEach(async () => {
    for (const end of ends) {
      const closing = end.coordinator.close();
      closing.catch(() => { });
      await withTimeout(closing, 5000, `${end.source} coordinator.close`);
    }
    ends = [];
    if (server !== null) {
      const closing = server.close();
      closing.catch(() => { });
      await withTimeout(closing, 5000, "relay server.close");
    }
    server = null;
  });

  test("双端基本同步：增、改、撤销跨端收敛", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];
    const repairSpies = [a, b].flatMap((end) => [
      jest.spyOn(end.api, "repairStateFromLog"),
      jest.spyOn(end.api, "repairHistoryFromLog"),
    ]);

    // a 增：b 收敛
    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    // b 改（先选择再修改提交）：a 收敛到同位置
    await b.api.addActiveObjects(["a/1"]);
    b.api.modifyObject("a/1", { position: { x: 50, y: 0 } });
    await b.api.commitObjects(["a/1"]);
    await until(
      () => b.boardCore.getObjectById("a/1")?.position.x === 50,
      "b 本地位置生效",
    );
    await until(
      () => a.boardCore.getObjectById("a/1")?.position.x === 50,
      "a 收到 b 的修改",
    );

    // a 撤销 b 的修改（显式目标；undo() 缺省为各撤各的，只撤本端操作）
    const bModify = a.boardCore.operationLog.toArray().find(
      (record) => record.source === "b" && record.type === "modify-object",
    );
    a.api.undo(bModify.id);
    await until(
      () => a.boardCore.getObjectById("a/1")?.position.x === 0,
      "a 撤销生效",
    );
    await until(
      () => b.boardCore.getObjectById("a/1")?.position.x === 0,
      "b 收敛撤销",
    );

    // 正常收敛不应依赖自愈；自愈被触发说明 digest 在效果放完前就作了比对
    for (const spy of repairSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    await until(
      () => logIds(a.boardCore).length === logIds(b.boardCore).length,
      "两端日志长度一致",
    );
    expect(logIds(a.boardCore).sort()).toEqual(logIds(b.boardCore).sort());
  });

  test("毒记录不阻塞房间：不可反序列化载荷降级跳过，后续同步照常", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    const warnings = [];
    const warnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation((...args) => warnings.push(args));
    try {
      // a 直接向本端日志追加未知对象类型的 add-object 记录（模拟新版本写入的载荷）：
      // 校验只看载荷结构不查对象类型表，记录合法入日志并广播
      const futureData = { type: "FutureObject", id: "a/future-1" };
      const futureRef = a.boardCore.blobStore.put(futureData);
      a.boardCore.operationLog.append(
        createAddObjectOperation({
          id: "a/op-1",
          source: "a",
          time: Date.now(),
          parentId: null,
          chunkId: "1",
          objectId: "a/future-1",
          ref: futureRef,
        }),
      );

      // 毒记录接入 b 的日志（不可回退），但不产生对象、不抛出；降级告警留痕
      await until(() => logIds(b.boardCore).includes("a/op-1"), "b 接入毒记录");
      await until(() => warnings.length > 0, "降级告警留痕");
      expect(b.boardCore.getObjectById("a/future-1") == null).toBe(true);

      // 后续记录照常双向流动（毒记录未堵死房间）
      await createStroke(a.api, "a/2");
      await until(() => b.boardCore.getObjectById("a/2") != null, "b 收到 a/2");
      await createStroke(b.api, "b/1");
      await until(() => a.boardCore.getObjectById("b/1") != null, "a 收到 b/1");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("双协调器共享日志时交替推进同一来源，重复 INIT 后无待接入残留", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const remote = createEnd("x");
    await createStroke(remote.api, "x/1");
    const op1 = remote.boardCore.operationLog.get("x/op-1");
    await createStroke(remote.api, "x/2", 100);
    const op2 = remote.boardCore.operationLog.get("x/op-2");

    const shared = createEnd("shared");
    const first = createNetworkCoordinator({
      boardCore: shared.boardCore,
      boardApi: shared.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "room-1",
    });
    const second = createNetworkCoordinator({
      boardCore: shared.boardCore,
      boardApi: shared.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "room-2",
    });
    await first.connect();
    await second.connect();
    ends.push({ coordinator: first }, { coordinator: second });
    const raw1 = await connectRawClient(server.port, "room-1", "x");
    const raw2 = await connectRawClient(server.port, "room-2", "x");

    const remoteBlobs = Object.fromEntries(remote.boardCore.blobStore.entries());
    raw1.send({ type: "records", records: [op1], blobs: remoteBlobs });
    await until(() => shared.boardCore.operationLog.has("x/op-1"), "通道一接入 op-1");
    raw2.send({ type: "records", records: [op1, op2], blobs: remoteBlobs });
    await until(() => shared.boardCore.operationLog.has("x/op-2"), "通道二接入 op-2");
    raw2.send({ type: "records", records: [op1, op2], blobs: remoteBlobs });

    expect(logIds(shared.boardCore)).toEqual(["x/op-1", "x/op-2"]);
    expect(second.pendingCount).toBe(0);
    expect(shared.boardCore.getObjectById("x/1")).toBeDefined();
    expect(shared.boardCore.getObjectById("x/2")).toBeDefined();
    await raw1.close();
    await raw2.close();
  });

  test("并发创建：两端各自新增后互见对方对象", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    await Promise.all([
      createStroke(a.api, "a/1", 0),
      createStroke(b.api, "b/1", 100),
    ]);

    await until(
      () =>
        a.boardCore.getObjectById("b/1") != null &&
        b.boardCore.getObjectById("a/1") != null,
      "双端互见",
    );
    expect(logIds(a.boardCore).sort()).toEqual(logIds(b.boardCore).sort());
  });

  test("迟到加入经 INIT 全量收敛", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    await createStroke(a.api, "a/1", 0);
    await createStroke(a.api, "a/2", 20);

    const c = await connectEnd("c", server.port, "board-1");
    ends.push(c);
    await until(
      () => c.boardCore.operationLog.size === 2,
      "c 经 INIT 补齐日志",
    );
    expect(c.boardCore.getObjectById("a/1")).toBeDefined();
    expect(c.boardCore.getObjectById("a/2")).toBeDefined();
  });

  test("乱序记录经容忍窗缓冲整理", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", {
      windowMs: 100,
    });
    ends = [a];

    // 第三端离线造两条记录，手工乱序投递
    const x = createEnd("x");
    await createStroke(x.api, "x/1", 0);
    await createStroke(x.api, "x/2", 20);
    const [op1, op2] = x.boardCore.operationLog.toJSON();

    const xBlobs = Object.fromEntries(x.boardCore.blobStore.entries());
    const raw = await connectRawClient(server.port, "board-1", "x");
    raw.send({ type: "records", records: [op2], blobs: xBlobs });
    await until(() => a.coordinator.pendingCount === 1, "op-2 入缓冲");
    expect(a.boardCore.getObjectById("x/2")).toBeUndefined();

    raw.send({ type: "records", records: [op1], blobs: xBlobs });
    await until(
      () =>
        a.boardCore.getObjectById("x/1") != null &&
        a.boardCore.getObjectById("x/2") != null,
      "乱序整理后两条都应用",
    );
    expect(a.coordinator.pendingCount).toBe(0);

    await raw.close();
  });

  test("持续乱序超窗后请求全量", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", {
      windowMs: 50,
      maxWindows: 2,
    });
    ends = [a];

    const x = createEnd("x");
    await createStroke(x.api, "x/1", 0);
    await createStroke(x.api, "x/2", 20);
    const [, op2] = x.boardCore.operationLog.toJSON();

    const raw = await connectRawClient(server.port, "board-1", "x");
    raw.send({ type: "records", records: [op2] });
    // op-1 永远不到：超窗后 a 广播 request-init
    await until(
      () => raw.messages.some((m) => m.type === "request-init"),
      "超窗后请求全量",
      4000,
    );

    await raw.close();
  });

  test("同 source 新会话顶替时清除旧连接遗留活动锁", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];
    await createStroke(a.api, "a/1");
    await until(() => b.boardCore.getObjectById("a/1") != null, "对象同步");
    await a.api.addActiveObjects(["a/1"], { choice: "hold" });
    await until(
      () => b.boardCore.activeObjectManager.isRemoteActive("a/1"),
      "旧连接活动锁",
    );

    const replacement = await connectEnd("a", server.port, "board-1");
    ends.push(replacement);
    await until(
      () => !b.boardCore.activeObjectManager.isRemoteActive("a/1"),
      "新会话不继承旧活动锁",
    );
  });

  test("同一来源经双通道到达时，单通道离开不清除健康通道活动锁", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const shared = createEnd("shared");
    const first = createNetworkCoordinator({
      boardCore: shared.boardCore,
      boardApi: shared.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "room-1",
    });
    const second = createNetworkCoordinator({
      boardCore: shared.boardCore,
      boardApi: shared.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "room-2",
    });
    await first.connect();
    await second.connect();
    ends.push({ coordinator: first }, { coordinator: second });
    const raw1 = await connectRawClient(server.port, "room-1", "x");
    const raw2 = await connectRawClient(server.port, "room-2", "x");
    const event = { kind: "choose", ids: ["x/1"] };
    raw1.send({ type: "aom", event });
    raw2.send({ type: "aom", event });
    await until(
      () => shared.boardCore.activeObjectManager.isRemoteActive("x/1"),
      "双通道活动锁",
    );

    await raw1.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shared.boardCore.activeObjectManager.isRemoteActive("x/1")).toBe(true);
    await first.close();
    expect(shared.boardCore.activeObjectManager.isRemoteActive("x/1")).toBe(true);
    await second.close();
    await until(
      () => !shared.boardCore.activeObjectManager.isRemoteActive("x/1"),
      "主动关闭最后通道才清锁",
    );
    await raw2.close();
  });

  test("AOM 远程活动跨端互斥：远程 choose 锁定、unchoose 解锁", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    await a.api.addActiveObjects(["a/1"]);
    await until(
      () => b.boardCore.activeObjectManager.isRemoteActive("a/1"),
      "b 登记远程活动",
    );

    // b 不可擦除远程活跃对象
    const erased = await b.api.eraseData({
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      radius: 5,
    });
    expect(erased.deleted).toEqual([]);

    await a.api.discardActiveObjects(["a/1"]);
    await until(
      () => !b.boardCore.activeObjectManager.isRemoteActive("a/1"),
      "b 解锁",
    );
  });

  test("命名选择经中继同步：choose 事件携带 choice", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    await a.api.addActiveObjects(["a/1"], { choice: "hold" });
    await until(
      () =>
        b.boardCore.activeObjectManager.remoteChoicesOf("a/1").length > 0,
      "b 登记远程命名选择",
    );
    expect(b.boardCore.activeObjectManager.remoteChoicesOf("a/1")).toEqual([
      { source: "a", name: "hold" },
    ]);

    // a 提交后 b 的命名选择注销
    await a.api.commitObjects(["a/1"]);
    await until(
      () => !b.boardCore.activeObjectManager.isRemoteActive("a/1"),
      "b 注销命名选择",
    );
  });

  test("awareness 消息经中继 volatile 转发，不进日志", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    /** @type {Object[]} */
    const received = [];
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1", {
      onAwareness: (message) => received.push(message),
    });
    ends = [a, b];

    const logSizeBefore = b.boardCore.operationLog.size;
    a.coordinator.sendAwareness({ kind: "cursor", point: { x: 3, y: 4 } });

    await until(() => received.length > 0, "b 收到 awareness");
    expect(received[0]).toEqual({
      source: "a",
      data: { kind: "cursor", point: { x: 3, y: 4 } },
    });
    // volatile：不写日志、不参与收敛
    expect(b.boardCore.operationLog.size).toBe(logSizeBefore);

    // peer-left 也以 awareness 形式通知（光标清场用）
    await a.coordinator.close();
    await until(
      () => received.some((m) => m.data?.kind === "peer-left"),
      "b 收到 peer-left 通知",
    );
  });

  test("手势 amend 流经 volatile 通道跨端到达（mol 预览）", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    /** @type {Object[]} */
    const received = [];
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1", {
      onAwareness: (message) => received.push(message),
    });
    ends = [a, b];

    // a 侧挂 amend 转发器（core-worker/daemon 同款接线）
    const forwarder = createAmendForwarder({
      boardCore: a.boardCore,
      sendAwareness: (data) => a.coordinator.sendAwareness(data),
      intervalMs: 20,
    });

    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    // a 侧手势：beginMol 后连续 amend（原子流不进日志）
    await a.api.addActiveObjects(["a/1"]);
    const logSizeBefore = a.boardCore.operationLog.size;
    const molId = a.api.beginMol(["a/1"]);
    a.api.amendMol(molId, { "a/1": { position: { x: 50, y: 0 } } });
    a.api.amendMol(molId, { "a/1": { position: { x: 80, y: 0 } } });

    await until(
      () => received.some((m) => m.data?.kind === "mol-amend"),
      "b 收到 amend 流",
    );
    const beginMsg = received.find((m) => m.data?.kind === "mol-begin");
    expect(beginMsg.source).toBe("a");
    expect(beginMsg.data).toMatchObject({
      molId,
      source: "a",
      groupId: "main",
      baseParentIds: ["a/op-2"],
    });
    expect(beginMsg.data.entries[0].objectId).toBe("a/1");
    const amendFrames = received
      .filter((m) => m.data?.kind === "mol-amend")
      .flatMap((m) => m.data.mols)
      .filter((frame) => frame.molId === molId);
    // 同步两帧合批为一段：seq 取批内最大，position 后帧盖前帧
    expect(amendFrames).toHaveLength(1);
    expect(amendFrames[0]).toMatchObject({
      source: "a",
      groupId: "main",
      baseParentIds: ["a/op-2"],
      seq: 2,
    });
    expect(amendFrames[0].entries[0].patch.position).toEqual({ x: 80, y: 0 });
    // amend 流不进日志（手势未定稿）
    expect(a.boardCore.operationLog.size).toBe(logSizeBefore);

    // endMol 物化后 b 经日志收敛到最终位置
    a.api.endMol(molId);
    await until(
      () => received.some((m) => m.data?.kind === "mol-end"),
      "b 收到 mol-end",
    );
    await until(
      () => b.boardCore.getObjectById("a/1")?.position.x === 80,
      "b 收敛定稿位置",
    );
    expect(received.find((message) => message.data?.kind === "mol-end")?.data).toMatchObject({
      molId,
      source: "a",
      groupId: "main",
      baseParentIds: ["a/op-2"],
    });

    forwarder.close();
  });

  test("创建中对象的 amend 流跨端到达（创建预览）", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    /** @type {Object[]} */
    const received = [];
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1", {
      onAwareness: (message) => received.push(message),
    });
    ends = [a, b];

    const forwarder = createAmendForwarder({
      boardCore: a.boardCore,
      sendAwareness: (data) => a.coordinator.sendAwareness(data),
      intervalMs: 20,
    });

    // a 侧创建笔画并开创建型分子追点（对象尚未提交，b 端日志无此对象）
    a.api.createObject("StrokeObject", {
      id: "a/9",
      position: { x: 100, y: 100 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    });
    const molId = a.api.beginMol(["a/9"], { create: true });
    a.api.amendMol(molId, {
      "a/9": { data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] } },
    });

    await until(
      () => received.some((m) => m.data?.kind === "mol-amend"),
      "b 收到创建 amend 流",
    );
    const beginMsg = received.find((m) => m.data?.kind === "mol-begin");
    expect(beginMsg.data).toMatchObject({
      source: "a",
      groupId: "main",
      baseParentIds: ["@init"],
    });
    const entry = beginMsg.data.entries.find((e) => e.objectId === "a/9");
    // 创建型分子：before 为 null，create 快照供对端画创建中形态
    expect(entry.before).toBeNull();
    expect(entry.create).toMatchObject({
      type: "StrokeObject",
      position: { x: 100, y: 100 },
    });
    const amendFrame = received
      .filter((m) => m.data?.kind === "mol-amend")
      .flatMap((m) => m.data.mols)
      .find((frame) => frame.molId === molId);
    expect(amendFrame.entries[0].patch.data.points).toHaveLength(2);
    // b 端日志无此对象（创建未提交，预览不进日志）
    expect(
      b.boardCore.operationLog
        .toJSON()
        .filter((r) => r.payload?.objectId === "a/9"),
    ).toHaveLength(0);

    // 中止：暂存对象随分子移除，b 收到 mol-abort
    a.api.abortMol(molId);
    await until(
      () => received.some((m) => m.data?.kind === "mol-abort"),
      "b 收到 mol-abort",
    );
    expect(a.boardCore.getObjectById("a/9")).toBeUndefined();
    expect(received.find((message) => message.data?.kind === "mol-abort")?.data).toMatchObject({
      molId,
      source: "a",
      groupId: "main",
      baseParentIds: ["@init"],
    });

    forwarder.close();
  });

  test("摘要分歧触发全量重建请求", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];

    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.send({
      type: "digest",
      digest: { logSize: 999, head: "watcher/op-999", objects: 0 },
    });
    await until(
      () =>
        raw.messages.some(
          (m) => m.type === "request-init",
        ),
      "摘要落后触发 request-init",
    );

    await raw.close();
  });

  test("同长度日志但 logHash 分歧时先请求日志", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.messages.length = 0;
    raw.send({
      type: "digest",
      digest: { logSize: 0, logHash: "bogus-log-hash", head: null },
    });

    await until(
      () => raw.messages.some((message) => message.type === "request-init"),
      "logHash 分歧触发 request-init",
    );
    await raw.close();
  });

  test("效果层分歧经 digest 校验和发现并自愈", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", {
      digestIntervalMs: 50,
    });
    const b = await connectEnd("b", server.port, "board-1", {
      digestIntervalMs: 50,
    });
    ends = [a, b];

    await createStroke(a.api, "a/1", 5);
    await until(() => b.boardCore.getObjectById("a/1") != null, "b 收到 a/1");
    await until(
      () => a.api.queryStateHash() === b.api.queryStateHash(),
      "两端校验和一致",
    );

    // 注入效果层分歧（绕过记录直接改实例）：日志逐字节一致但效果未放全的形态
    b.boardCore.getObjectById("a/1").position.x = 999;
    b.api.refreshMaterializedProjection({ objectIds: ["a/1"] });
    expect(a.api.queryStateHash()).not.toBe(b.api.queryStateHash());

    // digest 往返后 b 端凭本地应然投影自愈：校验和与对象数据重新一致
    await until(
      () => a.api.queryStateHash() === b.api.queryStateHash(),
      "b 端自愈后校验和重新一致",
    );
    expect(b.boardCore.getObjectById("a/1").position.x).toBe(5);
  });

  test("层位边单独分歧经 layerHash 发现并局部自愈", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", { digestIntervalMs: 50 });
    const b = await connectEnd("b", server.port, "board-1", { digestIntervalMs: 50 });
    ends = [a, b];
    await createStroke(a.api, "a/1");
    await createStroke(a.api, "a/2");
    await until(() => b.boardCore.getObjectById("a/2") != null, "b 收到两个对象");
    const chunkId = [...b.boardCore.chunkLoaded.keys()][0];
    const graph = b.boardCore.getChunkById(chunkId).objectManager.staticGraph;
    await until(() => graph.hasEdge("a/1", "a/2"), "b 层位边收敛");

    graph.deleteEdgeUnsafe("a/1", "a/2");
    graph.addEdgeUnsafe("a/2", "a/1");
    b.api.refreshMaterializedProjection({ chunkIds: [chunkId] });
    expect(a.api.queryLayerHash()).not.toBe(b.api.queryLayerHash());
    expect(a.api.queryStateHash()).toBe(b.api.queryStateHash());

    await until(
      () => a.api.queryLayerHash() === b.api.queryLayerHash(),
      "层序摘要重新一致",
    );
    const repairedGraph = b.boardCore.getChunkById(chunkId).objectManager.staticGraph;
    expect(repairedGraph.hasEdge("a/1", "a/2")).toBe(true);
    expect(repairedGraph.hasEdge("a/2", "a/1")).toBe(false);
  });

  test("历史 DAG 校验和分歧从检查点恢复，不重复请求相同日志", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    const repair = a.api.repairHistoryFromLog;
    let repairCalls = 0;
    a.api.repairHistoryFromLog = () => {
      repairCalls += 1;
      return repair.call(a.api);
    };

    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.messages.length = 0;
    raw.send({
      type: "digest",
      digest: {
        logSize: a.boardCore.operationLog.size,
        historyHash: "bogus-history-hash",
        fullResidency: false,
        objects: 0,
      },
    });
    await until(() => repairCalls === 1, "链校验和分歧触发本地重建");
    expect(raw.messages.some((m) => m.type === "request-init")).toBe(false);
    await raw.close();
  });

  test("digest 携带当前 groupId 与 viewOperationSetRoot", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", { digestIntervalMs: 30 });
    ends = [a];
    await createStroke(a.api, "a/1");
    const viewCursor = a.api.queryHistory().viewCursor;
    const raw = await connectRawClient(server.port, "board-1", "watcher");

    await until(
      () => raw.messages.some((message) => message.type === "digest" && message.source === "a"),
      "watcher 收到本端摘要",
    );
    const digest = raw.messages.find((message) =>
      message.type === "digest" && message.source === "a"
    ).digest;
    expect(digest.groupId).toBe("main");
    expect(digest.viewOperationSetRoot).toBe(viewCursor.operationSetRoot);
    await raw.close();
  });

  test("三端独立组写入后 refollow 当前 Join，仅显式 merge 汇合独立组工作", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    const c = await connectEnd("c", server.port, "board-1");
    ends = [a, b, c];
    await createStroke(a.api, "a/v");
    await until(
      () => b.boardCore.getObjectById("a/v") != null && c.boardCore.getObjectById("a/v") != null,
      "三端共享 main 基线 V",
    );
    const branch = await a.api.branchFromVersion("a/op-1");
    await until(
      () => b.api.queryHistory().groupId === branch.groupId &&
        c.api.queryHistory().groupId === branch.groupId,
      "三端进入同一 branch group",
    );

    const detached = await c.api.createGroup();
    await createStroke(c.api, "c/free");
    const free = c.boardCore.operationLog.get("c/op-2");
    expect(free).toMatchObject({ groupId: detached.groupId, parentIds: [detached.branchId] });
    await b.coordinator.close();
    await Promise.all([
      createStroke(a.api, "a/a2"),
      createStroke(b.api, "b/b2"),
    ]);
    const left = a.boardCore.operationLog.get("a/op-3");
    const right = b.boardCore.operationLog.get("b/op-1");
    expect(left.parentIds).toEqual([branch.branchId]);
    expect(right.parentIds).toEqual([branch.branchId]);
    b.coordinator = await reconnectEnd(b, server.port, "board-1");
    const joinParentIds = [left.id, right.id].sort();
    await until(
      () => a.api.queryHistory().writeParentIds.join("\u0000") === joinParentIds.join("\u0000") &&
        b.api.queryHistory().writeParentIds.join("\u0000") === joinParentIds.join("\u0000") &&
        c.boardCore.operationLog.has(left.id) && c.boardCore.operationLog.has(right.id) &&
        a.boardCore.operationLog.has(free.id),
      "A/B 收敛 Join，Charlie 只接收日志而不切换视图",
    );
    for (const end of [a, b]) {
      expect(end.boardCore.getObjectById("a/a2")).toBeDefined();
      expect(end.boardCore.getObjectById("b/b2")).toBeDefined();
      expect(end.boardCore.getObjectById("c/free")).toBeUndefined();
    }
    expect(c.api.queryHistory()).toMatchObject({
      groupId: detached.groupId,
      writeParentIds: [free.id],
    });
    expect(c.boardCore.getObjectById("a/a2")).toBeUndefined();
    expect(c.boardCore.getObjectById("b/b2")).toBeUndefined();
    expect(c.boardCore.getObjectById("c/free")).toBeDefined();

    const refollowed = await c.api.refollowGroup(branch.groupId);
    expect(refollowed.groupId).toBe(branch.groupId);
    expect(refollowed.viewCursor.parentIds).toEqual(joinParentIds);
    expect(c.boardCore.getObjectById("a/a2")).toBeDefined();
    expect(c.boardCore.getObjectById("b/b2")).toBeDefined();
    expect(c.boardCore.getObjectById("c/free")).toBeUndefined();

    const mergeResult = await c.api.mergeVersions([free.id]);
    const merge = c.boardCore.operationLog.get(mergeResult.mergeId);
    expect(merge).toMatchObject({
      type: "merge-version",
      groupId: branch.groupId,
      parentIds: [...joinParentIds, free.id].sort(),
    });
    expect(c.api.queryHistory()).toMatchObject({
      groupId: branch.groupId,
      writeParentIds: [merge.id],
    });
    await until(
      () => [a, b].every((end) => end.boardCore.operationLog.has(merge.id) &&
        end.api.queryHistory().writeParentIds.length === 1 &&
        end.api.queryHistory().writeParentIds[0] === merge.id &&
        end.boardCore.getObjectById("c/free") != null),
      "A/B 仅在显式 merge 后看到 Charlie 的独立组工作",
    );
    for (const end of [a, b, c]) {
      expect(end.boardCore.getObjectById("a/a2")).toBeDefined();
      expect(end.boardCore.getObjectById("b/b2")).toBeDefined();
      expect(end.boardCore.getObjectById("c/free")).toBeDefined();
      expect(end.boardCore.operationLog.toArray().filter((record) => record.type === "merge-version"))
        .toHaveLength(1);
    }
  });

  test("preview 返回原 Join，branch 内显式 merge 不改 follow 且旧组可精确 refollow", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];
    await createStroke(a.api, "a/v");
    await until(() => b.boardCore.getObjectById("a/v") != null, "B 收到基线 V");
    const feature = await a.api.branchFromVersion("a/op-1");
    await until(() => b.api.queryHistory().groupId === feature.groupId, "B 进入 feature");
    await createStroke(a.api, "a/feature-work");
    await until(() => b.boardCore.getObjectById("a/feature-work") != null, "B 收到 feature 工作");
    const original = a.api.queryHistory();

    await a.api.previewVersion("a/op-1");
    expect(a.api.queryHistory()).toMatchObject({
      groupId: feature.groupId,
      writeParentIds: original.writeParentIds,
      previewing: true,
    });
    expect(a.api.queryHistory().viewCursor.key).toBe("a/op-1");
    expect(a.boardCore.getObjectById("a/feature-work")).toBeDefined();
    await a.api.returnToCurrent();
    expect(a.api.queryHistory()).toMatchObject({
      groupId: feature.groupId,
      writeParentIds: original.writeParentIds,
      previewing: false,
    });
    expect(a.api.queryHistory().viewCursor).toEqual(original.viewCursor);

    await b.api.refollowGroup("main");
    await createStroke(b.api, "b/main-work");
    const mainWork = b.boardCore.operationLog.get("b/op-1");
    await until(() => a.boardCore.operationLog.has(mainWork.id), "A 收到 main 工作日志");
    expect(a.boardCore.getObjectById("b/main-work")).toBeUndefined();
    const mergeResult = await a.api.mergeVersions([mainWork.id]);
    expect(mergeResult).toEqual({
      mergeId: "a/op-4",
      parentIds: [original.writeParentIds[0], mainWork.id].sort(),
      groupId: feature.groupId,
    });
    expect(a.api.queryHistory()).toMatchObject({
      groupId: feature.groupId,
      writeParentIds: [mergeResult.mergeId],
    });
    expect(a.boardCore.getObjectById("b/main-work")).toBeDefined();
    await until(() => b.boardCore.operationLog.has(mergeResult.mergeId), "B 收到显式 merge");
    expect(b.api.queryHistory().groupId).toBe("main");
    await b.api.refollowGroup(feature.groupId);

    const successor = await a.api.branchFromVersion(mergeResult.mergeId);
    await until(() => b.api.queryHistory().groupId === successor.groupId, "B 进入 successor");
    await createStroke(a.api, "a/successor-work");
    await until(() => b.boardCore.getObjectById("a/successor-work") != null, "B 收到 successor 工作");
    const refollowed = await a.api.refollowGroup(feature.groupId);
    expect(refollowed.groupId).toBe(feature.groupId);
    expect(refollowed.viewCursor.parentIds).toEqual([mergeResult.mergeId]);
    expect(a.boardCore.getObjectById("a/feature-work")).toBeDefined();
    expect(a.boardCore.getObjectById("b/main-work")).toBeDefined();
    expect(a.boardCore.getObjectById("a/successor-work")).toBeUndefined();
    expect(b.api.queryHistory().groupId).toBe(successor.groupId);
    expect(b.boardCore.getObjectById("a/successor-work")).toBeDefined();
  });

  test("不同 follow group 的合法视图差异不触发跨组投影或物化修复", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", { digestIntervalMs: 40 });
    const b = await connectEnd("b", server.port, "board-1", { digestIntervalMs: 40 });
    ends = [a, b];
    await createStroke(a.api, "a/base");
    await until(() => b.boardCore.getObjectById("a/base") != null, "共同基线同步");
    const branchA = await a.api.branchFromVersion("a/op-1");
    await until(() => b.boardCore.operationLog.has(branchA.branchId), "A 分支记录同步");
    await b.api.refollowGroup("main");
    const branchB = await b.api.branchFromVersion("a/op-1");
    await until(() => a.boardCore.operationLog.has(branchB.branchId), "B 分支记录同步");
    await a.api.refollowGroup(branchA.groupId);
    await b.api.refollowGroup(branchB.groupId);
    await createStroke(a.api, "a/only", 10);
    await createStroke(b.api, "b/only", 20);
    await until(
      () => a.boardCore.operationLog.size === 5 && b.boardCore.operationLog.size === 5 &&
        a.api.queryLogHash() === b.api.queryLogHash() &&
        a.api.queryHistoryHash() === b.api.queryHistoryHash(),
      "不同组共享同一日志与 DAG",
    );
    expect(a.api.queryHistory().groupId).not.toBe(b.api.queryHistory().groupId);
    expect(a.api.queryLogHash()).toBe(b.api.queryLogHash());
    expect(a.api.queryHistoryHash()).toBe(b.api.queryHistoryHash());
    expect(a.api.queryStateHash()).not.toBe(b.api.queryStateHash());

    const spies = [a, b].flatMap((end) => [
      jest.spyOn(end.api, "repairStateFromLog"),
      jest.spyOn(end.api, "repairHistoryFromLog"),
      jest.spyOn(end.api, "rebuildDerivedProjection"),
    ]);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await new Promise((resolve) => setTimeout(resolve, 180));
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(warn.mock.calls.filter(([message]) =>
        String(message).includes("[sync] 检测到物化分歧") ||
        String(message).includes("[sync] 应然投影")
      )).toEqual([]);
      expect(a.boardCore.getObjectById("b/only")).toBeUndefined();
      expect(b.boardCore.getObjectById("a/only")).toBeUndefined();
    } finally {
      warn.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }

    await b.api.refollowGroup(branchA.groupId);
    await until(
      () => a.api.queryViewDigest().viewOperationSetRoot === b.api.queryViewDigest().viewOperationSetRoot &&
        a.api.queryStateHash() === b.api.queryStateHash() &&
        a.api.queryLayerHash() === b.api.queryLayerHash() &&
        a.api.queryDerivedStateHash() === b.api.queryDerivedStateHash() &&
        a.api.queryDerivedLayerHash() === b.api.queryDerivedLayerHash(),
      "refollow 同组后视图与物化摘要重新一致",
    );
    expect(a.api.queryHistory().groupId).toBe(b.api.queryHistory().groupId);
    expect(a.api.queryLogHash()).toBe(b.api.queryLogHash());
    expect(a.api.queryHistoryHash()).toBe(b.api.queryHistoryHash());
    expect(convergenceDigest(a)).toEqual(convergenceDigest(b));
  });

  test("同组视图根分歧先重算本端 cursor，不把对端 cursor 用于物化修复", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    await createStroke(a.api, "a/1");
    const before = a.api.queryHistory().viewCursor;
    let rebuildCalls = 0;
    const rebuild = a.api.rebuildHistoryCursorFromLog?.bind(a.api);
    a.api.rebuildHistoryCursorFromLog = () => {
      rebuildCalls += 1;
      return rebuild ? rebuild() : a.api.queryHistory().viewCursor;
    };
    const repairState = jest.spyOn(a.api, "repairStateFromLog");
    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.messages.length = 0;
    raw.send({
      type: "digest",
      digest: {
        logSize: a.boardCore.operationLog.size,
        logHash: a.api.queryLogHash(),
        historyHash: a.api.queryHistoryHash(),
        openMols: 0,
        groupId: "main",
        viewOperationSetRoot: "peer-cursor-root",
        derivedStateHash: a.api.queryDerivedStateHash(),
        derivedLayerHash: a.api.queryDerivedLayerHash(),
        stateHash: "peer-state-hash",
        layerHash: a.api.queryLayerHash(),
      },
    });

    await until(
      () => rebuildCalls > 0 || repairState.mock.calls.length > 0,
      "同组根分歧已处理",
    );
    expect(rebuildCalls).toBe(1);
    expect(repairState).not.toHaveBeenCalled();
    expect(a.api.queryHistory().viewCursor).toEqual(before);
    expect(raw.messages.some((message) => message.type === "request-init")).toBe(false);
    repairState.mockRestore();
    await raw.close();
  });

  test("旧根重算为对端根后立即同步派生集合并实际修复漏对象", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    await createStroke(a.api, "a/1", 5);
    const firstVersion = a.api.queryHistory().writeParentIds[0];
    const firstRoot = a.api.queryHistory().viewCursor.operationSetRoot;
    await createStroke(a.api, "a/2", 20);
    const expected = {
      viewOperationSetRoot: a.api.queryHistory().viewCursor.operationSetRoot,
      derivedStateHash: a.api.queryDerivedStateHash(),
      derivedLayerHash: a.api.queryDerivedLayerHash(),
      stateHash: a.api.queryStateHash(),
      layerHash: a.api.queryLayerHash(),
    };

    await a.api.previewVersion(firstVersion);
    a.api.repairStateFromLog();
    await a.api.returnToCurrent();
    expect(a.boardCore.getObjectById("a/2")).toBeUndefined();
    expect(a.api.queryDerivedStateHash()).not.toBe(expected.derivedStateHash);
    const queryViewDigest = a.api.queryViewDigest.bind(a.api);
    let reportStaleRoot = true;
    a.api.queryViewDigest = () => {
      const current = queryViewDigest();
      if (!reportStaleRoot) return current;
      reportStaleRoot = false;
      return { ...current, viewOperationSetRoot: firstRoot };
    };

    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.messages.length = 0;
    raw.send({
      type: "digest",
      digest: {
        logSize: a.boardCore.operationLog.size,
        logHash: a.api.queryLogHash(),
        historyHash: a.api.queryHistoryHash(),
        openMols: 0,
        groupId: "main",
        ...expected,
      },
    });

    await until(() => a.boardCore.getObjectById("a/2") != null, "重算后实际补回漏对象");
    expect(a.api.queryViewDigest().viewOperationSetRoot).toBe(expected.viewOperationSetRoot);
    expect(a.api.queryDerivedStateHash()).toBe(expected.derivedStateHash);
    expect(a.api.queryDerivedLayerHash()).toBe(expected.derivedLayerHash);
    expect(a.api.queryStateHash()).toBe(expected.stateHash);
    expect(a.api.queryLayerHash()).toBe(expected.layerHash);
    await raw.close();
  });

  test("部分驻留端内容摘要不误报、不物化、不请求全量", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1", {
      digestIntervalMs: 50,
    });
    const b = await connectEnd("b", server.port, "board-1", {
      digestIntervalMs: 50,
    });
    ends = [a, b];

    await createStroke(a.api, "a/1", 5);
    await until(() => b.boardCore.getObjectById("a/1") != null, "b 收到 a/1");

    // b 端模拟区块卸载 → 部分驻留：逻辑状态摘要应保持不变（旧行为会每轮误报并全量物化）
    const chunkId = [...b.boardCore.chunkLoaded.keys()][0];
    b.boardCore.chunkLoaded.get(chunkId).fullLoadedCount = 0;
    b.boardCore.getChunkById(chunkId).isLoad = false;
    b.boardCore.unloadChunkObjectEntries(chunkId);
    expect(b.boardCore.isFullResidency()).toBe(false);
    // 物化哈希保留合法未驻留对象的逻辑状态，不因视口驱逐产生分歧
    expect(a.api.queryStateHash()).toBe(b.api.queryStateHash());

    // 多轮 digest 后：不触发修复（对象不回内存），两端日志仍一致（未触发全量重建）
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(b.boardCore.getObjectById("a/1") == null).toBe(true);
    expect(logIds(a.boardCore).sort()).toEqual(logIds(b.boardCore).sort());
  });

  test("断线触发 onDisconnect 且清理订阅，主动 close 不触发", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    let disconnects = 0;
    const a = await connectEnd("a", server.port, "board-1", {
      onDisconnect: () => {
        disconnects += 1;
      },
    });
    ends = [a];

    // 中继整体下线（对端套接字被终止 → 本端收到 close）
    await server.close();
    await until(() => disconnects === 1, "onDisconnect 触发");
    expect(a.coordinator.state).toBe("closed");

    // 断线后本地操作继续入本地日志（不报错、不广播）
    await createStroke(a.api, "a/1");
    expect(a.boardCore.operationLog.size).toBe(1);

    // 主动关闭不再触发 onDisconnect
    const b = createEnd("b");
    const coordinatorB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:1`,
      boardId: "board-1",
      onDisconnect: () => {
        disconnects += 1;
      },
    });
    await coordinatorB.close();
    expect(disconnects).toBe(1);
  });

  test("离线编辑与重连合并：双端离线增删改撤销后收敛", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    // 在线基线：a/1 同步到双端
    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    // 中继下线，双端各自离线编辑
    await server.close();

    await createStroke(a.api, "a/2", 20);
    await a.api.addActiveObjects(["a/1"]);
    a.api.modifyObject("a/1", { position: { x: 50, y: 0 } });
    await a.api.commitObjects(["a/1"]);
    // 离线撤销刚才对 a/1 的修改
    a.api.undo();

    await createStroke(b.api, "b/1", 40);
    await b.api.addActiveObjects(["a/1"]);
    b.api.modifyObject("a/1", { position: { x: 80, y: 0 } });
    await b.api.commitObjects(["a/1"]);

    // 中继恢复，双端重连（新实例）
    server = createRelayServer({ port: 0 });
    await server.ready;
    const port = server.port;
    ends = [
      { ...a, coordinator: await reconnectEnd(a, port, "board-1") },
      { ...b, coordinator: await reconnectEnd(b, port, "board-1") },
    ];

    // 双向增量补发后收敛：日志 id、历史 DAG 与对象状态一致
    const idsOf = (end) =>
      new Set(end.boardCore.operationLog.toJSON().map((r) => r.id));
    await until(
      () => {
        const ai = idsOf(a);
        const bi = idsOf(b);
        if (ai.size !== bi.size) return false;
        for (const id of ai) if (!bi.has(id)) return false;
        return true;
      },
      "双端日志收敛",
    );

    expect(a.api.queryHistoryHash()).toBe(b.api.queryHistoryHash());
    expect(a.boardCore.getObjectById("a/1")?.position.serialize()).toEqual(
      b.boardCore.getObjectById("a/1")?.position.serialize(),
    );
    expect(a.boardCore.getObjectById("a/2")?.position.serialize()).toEqual(
      b.boardCore.getObjectById("a/2")?.position.serialize(),
    );
    expect(a.boardCore.getObjectById("b/1")?.position.serialize()).toEqual(
      b.boardCore.getObjectById("b/1")?.position.serialize(),
    );
  });

  test("同对象竞争与离线历史分支恢复在重连后收敛且记录全保留", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-history");
    const b = await connectEnd("b", server.port, "board-history");
    ends = [a, b];
    await createStroke(a.api, "a/first", 100);
    await until(() => b.boardCore.getObjectById("a/first") != null, "B 收到首版对象");
    await createStroke(b.api, "b/second", 200);
    await until(
      () => JSON.stringify(convergenceDigest(a)) === JSON.stringify(convergenceDigest(b)),
      "竞争修改前双端收敛",
    );

    await Promise.all([
      a.api.addActiveObjects(["a/first"]),
      b.api.addActiveObjects(["a/first"]),
    ]);
    a.api.modifyObject("a/first", { position: { x: 120, y: 0 } });
    b.api.modifyObject("a/first", { position: { x: 220, y: 0 } });
    await Promise.all([
      a.api.commitObjects(["a/first"]),
      b.api.commitObjects(["a/first"]),
    ]);
    await until(
      () => JSON.stringify(convergenceDigest(a)) === JSON.stringify(convergenceDigest(b)),
      "同对象竞争修改按记录全序收敛",
    );
    const winningModify = a.boardCore.operationLog.toArray()
      .filter((record) => record.type === "modify-object" && record.payload.objectId === "a/first")
      .sort(compareRecords)
      .at(-1);
    for (const end of [a, b]) {
      expect(end.boardCore.getObjectById("a/first").position.x)
        .toBe(a.boardCore.blobStore.get(winningModify.payload.afterRef.hash).position.x);
    }

    await Promise.all([a.coordinator.close(), b.coordinator.close()]);
    const firstVersionId = "a/op-1";
    const historyBeforePreview = b.api.queryHistoryHash();
    await a.api.previewVersion(firstVersionId);
    expect(b.api.queryHistoryHash()).toBe(historyBeforePreview);
    expect(() => a.api.createObject("StrokeObject", {
      id: "a/forbidden",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    })).toThrow("预览");
    expect(a.api.queryHistoryHash()).toBe(historyBeforePreview);

    await createStroke(b.api, "b/offline", 300);
    const branchResult = await a.api.branchFromVersion(firstVersionId);
    await createStroke(a.api, "a/branch", 400);
    const branch = a.boardCore.operationLog.toArray().at(-1);
    expect(branch.parentIds).toEqual([branchResult.branchId]);
    expect(a.boardCore.historyGraph.getOperationSet(branch.id).has("b/op-1")).toBe(false);
    const restoreResult = await a.api.restoreVersion(firstVersionId);
    const restore = a.boardCore.operationLog.get(restoreResult.restoreId);
    expect(restore.parentIds).toEqual([branch.id]);
    expect(a.boardCore.getObjectById("a/branch")).toBeUndefined();

    const originalIds = new Set([...logIds(a.boardCore), ...logIds(b.boardCore)]);
    a.coordinator = await reconnectEnd(a, server.port, "board-history");
    b.coordinator = await reconnectEnd(b, server.port, "board-history");
    await until(
      () => JSON.stringify(convergenceDigest(a)) === JSON.stringify(convergenceDigest(b)),
      "离线历史操作重连后完整收敛",
      8000,
    );
    for (const id of originalIds) {
      expect(a.boardCore.operationLog.has(id)).toBe(true);
      expect(b.boardCore.operationLog.has(id)).toBe(true);
    }
    for (const end of [a, b]) {
      // restore 之前的竞争修改、分支与离线新增被新基线遮盖，但操作仍可独立预览
      expect(end.boardCore.getObjectById("b/second")).toBeUndefined();
      expect(end.boardCore.getObjectById("b/offline")).toBeUndefined();
      expect(end.boardCore.getObjectById("a/branch")).toBeUndefined();
      expect(end.boardCore.getObjectById("a/first").position.x).toBe(100);
    }
    const offlineVersionId = b.boardCore.operationLog.toArray()
      .find((record) => record.payload?.objectId === "b/offline").id;
    await a.api.previewVersion(offlineVersionId);
    expect(a.api.queryObject("b/offline")).toBeDefined();
    await a.api.returnToCurrent();
    expect(a.api.queryObject("b/offline")).toBeNull();
  });

  test("重连后 AOM 远程选择经重广播重建", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];

    await createStroke(a.api, "a/1");
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 收到 a/1",
    );

    // b 命名选择 a/1，a 端登记远程持有
    await b.api.addActiveObjects(["a/1"], { choice: "hold" });
    await until(
      () =>
        a.boardCore.activeObjectManager.remoteChoicesOf("a/1").length > 0,
      "a 登记 b 的远程持有",
    );

    // 中继下线：a 端远程持有被断线清理
    await server.close();
    await until(
      () =>
        a.boardCore.activeObjectManager.remoteChoicesOf("a/1").length === 0,
      "a 端远程持有被清理",
    );
    // b 端本地持有不受断线影响（AOM 是本地状态）
    expect(b.api.queryChoices()).toHaveLength(1);

    // 中继恢复重连：b 重广播持有，a 端重建（名字保留）
    server = createRelayServer({ port: 0 });
    await server.ready;
    const port = server.port;
    ends = [
      { ...a, coordinator: await reconnectEnd(a, port, "board-1") },
      { ...b, coordinator: await reconnectEnd(b, port, "board-1") },
    ];
    await until(
      () =>
        a.boardCore.activeObjectManager.remoteChoicesOf("a/1").length > 0,
      "a 端重建远程持有",
    );
    expect(a.boardCore.activeObjectManager.remoteChoicesOf("a/1")).toEqual([
      { source: "b", name: "hold" },
    ]);
  });

  test("增量 INIT：respond-init 仅携带 lastSeen 之后的缺口记录", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];

    await createStroke(a.api, "a/1");
    await createStroke(a.api, "a/2", 20);
    await createStroke(a.api, "a/3", 40);

    // 裸客户端请求增量：lastSeen 覆盖前两条，只应收到第三条
    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.send({
      type: "request-init",
      lastSeen: { a: 2 },
    });
    await until(
      () => raw.messages.some((m) => m.type === "respond-init"),
      "watcher 收到增量响应",
    );
    const respond = raw.messages.find((m) => m.type === "respond-init");
    expect(respond.records.map((r) => r.id)).toEqual(["a/op-3"]);
    await raw.close();
  });

  test("未闭合分子清单对账 + amend 重放重建进行时视图", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];

    // a 在 b 缺席期间开分子并 amend 若干（无 forwarder，无实时广播）
    await createStroke(a.api, "a/1");
    await a.api.addActiveObjects(["a/1"]);
    const molId = a.api.beginMol(["a/1"]);
    a.api.amendMol(molId, { "a/1": { position: { x: 30, y: 0 } } });
    a.api.amendMol(molId, { "a/1": { position: { x: 60, y: 0 } } });

    // b 迟到加入：握手互换清单，a 对账发现 b 无此分子 → 重放 begin + 全部 amend 段
    /** @type {Object[]} */
    const received = [];
    const b = await connectEnd("b", server.port, "board-1", {
      onAwareness: (message) => received.push(message),
    });
    ends.push(b);

    await until(
      () => received.some((m) => m.data?.kind === "mol-amend"),
      "b 收到对账重放的 amend 段",
    );
    const beginMsg = received.find((m) => m.data?.kind === "mol-begin");
    expect(beginMsg.source).toBe("a");
    expect(beginMsg.data).toMatchObject({
      molId,
      source: "a",
      groupId: "main",
      baseParentIds: ["a/op-2"],
    });
    expect(beginMsg.data.entries).toHaveLength(1);
    expect(beginMsg.data.entries[0].objectId).toBe("a/1");
    expect(beginMsg.data.entries[0].before).not.toBeNull();
    const amendFrames = received
      .filter((m) => m.data?.kind === "mol-amend")
      .flatMap((m) => m.data.mols)
      .filter((frame) => frame.molId === molId);
    expect(amendFrames.map((frame) => frame.seq)).toEqual([1, 2]);
    expect(amendFrames.every((frame) =>
      frame.source === "a" &&
      frame.groupId === "main" &&
      frame.baseParentIds.length === 1 &&
      frame.baseParentIds[0] === "a/op-2"
    )).toBe(true);
    expect(amendFrames[1].entries[0].patch.position).toEqual({ x: 60, y: 0 });
  });

  test("追加后监听器抛错仍按日志通知且回调异常不影响接入结果", async () => {
    const receiver = createEnd("receiver");
    const record = await createRemoteStrokeRecord("remote");
    receiver.boardCore.operationLog.onAppend(() => {
      throw new Error("append listener failure");
    });
    const notifications = [];
    const rejections = [];
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onReject: (error) => rejections.push(error),
      onApplied: (records) => {
        notifications.push(records);
        throw new Error("applied callback failure");
      },
    });

    try {
      await expect(ingestor.ingest([record])).resolves.toEqual({
        applied: 1,
        pending: 0,
        rejected: 0,
      });
      expect(receiver.boardCore.operationLog.has(record.id)).toBe(true);
      expect(notifications.map((records) => records.map((item) => item.id))).toEqual([
        [record.id],
      ]);
      expect(ingestor.pendingCount).toBe(0);
      expect(rejections).toEqual([]);

      await ingestor.drain();
      expect(notifications).toHaveLength(1);
      expect(ingestor.pendingCount).toBe(0);
    } finally {
      ingestor.close();
      consoleError.mockRestore();
    }
  });

  test("多父 openMols 与 INIT 重放保留完整真实父集合", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    const other = createEnd("b");
    await createStroke(a.api, "a/base");
    await a.api.addActiveObjects(["a/base"]);
    await other.api.applyRemoteOperations(a.boardCore.operationLog.toJSON());
    await createStroke(a.api, "a/left");
    await createStroke(other.api, "b/right");
    await a.api.applyRemoteOperations(other.boardCore.operationLog.toJSON());
    const baseParentIds = a.api.queryHistory().writeParentIds;
    expect(baseParentIds).toHaveLength(2);
    const molId = a.api.beginMol(["a/base"]);
    a.api.amendMol(molId, { "a/base": { position: { x: 30, y: 0 } } });

    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.send({ type: "request-init", openMols: [] });
    await until(
      () => raw.messages.some((message) => message.data?.kind === "mol-amend") &&
        raw.messages.some((message) => message.type === "respond-init"),
      "多父 begin/amend 与 INIT 响应到达",
    );
    const begin = raw.messages.find((message) => message.data?.kind === "mol-begin");
    expect(begin.data).toMatchObject({ molId, source: "a", groupId: "main", baseParentIds });
    const frames = raw.messages
      .filter((message) => message.data?.kind === "mol-amend")
      .flatMap((message) => message.data.mols)
      .filter((frame) => frame.molId === molId);
    expect(frames).toHaveLength(1);
    expect(frames[0].baseParentIds).toEqual(baseParentIds);
    const respond = raw.messages.find((message) => message.type === "respond-init");
    expect(respond.source).toBe("__hub__");
    expect(respond.records.length).toBeGreaterThanOrEqual(3);
    expect(a.api.queryOpenMols().find((mol) => mol.molId === molId).baseParentIds).toEqual(baseParentIds);
    await raw.close();
  });

  test("真实接收端在 INIT 中上报远端分子 seq 水位", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    ends = [a, b];
    await createStroke(a.api, "a/1");
    await until(() => b.boardCore.getObjectById("a/1") != null, "基线对象同步");
    const forwarder = createAmendForwarder({
      boardCore: a.boardCore,
      sendAwareness: (data) => a.coordinator.sendAwareness(data),
    });
    try {
      await a.api.addActiveObjects(["a/1"]);
      const molId = a.api.beginMol(["a/1"]);
      a.api.amendMol(molId, { "a/1": { position: { x: 20, y: 0 } } });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const watcher = await connectRawClient(server.port, "board-1", "watcher");
      await until(
        () => watcher.messages.some((message) =>
          message.type === "request-init" &&
          message.source === "b" &&
          message.openMols?.some((mol) =>
            mol.molId === molId &&
            mol.source === "a" &&
            mol.groupId === "main" &&
            mol.baseParentIds?.[0] === "a/op-2" &&
            mol.seq === 1
          )
        ),
        "接收端广告带来源、组与父集合的真实远端预览水位",
      );
      await watcher.close();
    } finally {
      forwarder.close();
    }
  });

  test("INIT 按 source 隔离相同 molId 的远端水位", async () => {
    server = createRelayServer({ port: 0, requestInitMinIntervalMs: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    const b = await connectEnd("b", server.port, "board-1");
    const c = await connectEnd("c", server.port, "board-1");
    ends = [a, b, c];
    const molId = "shared/mol";
    for (const [peer, seq] of [[a, 1], [b, 2]]) {
      peer.coordinator.sendAwareness({
        kind: "mol-begin",
        molId,
        groupId: "main",
        baseParentIds: [],
        entries: [],
      });
      peer.coordinator.sendAwareness({
        kind: "mol-amend",
        mols: [{ molId, seq, groupId: "main", baseParentIds: [], entries: [] }],
      });
    }
    const watcher = await connectRawClient(server.port, "board-1", "watcher");
    await until(
      () => watcher.messages.some((message) =>
        message.type === "request-init" &&
        message.source === "c" &&
        message.openMols?.filter((mol) => mol.molId === molId).length === 2
      ),
      "C 广告两个来源各自的水位",
    );
    const request = watcher.messages.find((message) =>
      message.type === "request-init" &&
      message.source === "c" &&
      message.openMols?.filter((mol) => mol.molId === molId).length === 2
    );
    expect(request.openMols).toEqual(expect.arrayContaining([
      expect.objectContaining({ molId, source: "a", seq: 1 }),
      expect.objectContaining({ molId, source: "b", seq: 2 }),
    ]));
    await watcher.close();
  });

  test.each(["toString", "__proto__"])("真实 BoardApi 首次提交保留 %s 自有水位", async (source) => {
    const end = createEnd(source);
    await createStroke(end.api, `${source}/1`);
    const record = end.boardCore.operationLog.get(`${source}/op-1`);

    expect(record.sourceWatermark[source]).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(record.sourceWatermark, source)).toBe(true);
    expect(Object.entries(record.sourceWatermark)).toEqual([[source, 1]]);
  });

  test("多父 merge 保留继承属性同名 source 的实际水位", async () => {
    const left = await createRemoteStrokeRecord("toString", { time: 1 });
    const right = await createRemoteStrokeRecord("__proto__", { time: 2 });
    const merger = createEnd("merger");
    await merger.api.applyRemoteOperations([left, right]);

    const merge = merger.boardCore.hitCommitter.commitMerge({
      parentIds: [left.id, right.id],
    });

    expect(merge.sourceWatermark.toString).toBe(1);
    expect(merge.sourceWatermark.__proto__).toBe(1);
    expect(merge.sourceWatermark.merger).toBe(1);
    expect(Object.keys(merge.sourceWatermark).sort()).toEqual([
      "__proto__",
      "merger",
      "toString",
    ]);
  });

  test("显式 merge 求全部父版本的操作集并集并合并 sourceWatermark", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    const first = a.boardCore.operationLog.get("a/op-1");
    await b.api.applyRemoteOperations([first]);
    await createStroke(b.api, "b/1");
    const second = b.boardCore.operationLog.get("b/op-1");
    await a.api.applyRemoteOperations([second]);
    await a.api.branchFromVersion(first.id);
    await createStroke(a.api, "a/2");

    const merge = a.boardCore.hitCommitter.commitMerge({
      parentIds: [second.id, "a/op-2"],
    });

    expect(merge).toMatchObject({
      id: "a/op-4",
      type: "merge-version",
      groupId: "group:a/op-2",
      parentIds: [second.id, "a/op-2"],
      sourceWatermark: { a: 4, b: 1 },
    });
    expect(merge.operationSetRoot).toBe(
      a.boardCore.historyGraph.getOperationSet(merge.id).rootHash,
    );
    expect(a.boardCore.historyGraph.getOperationSet(merge.id).ids().sort()).toEqual([
      "a/op-1",
      "a/op-2",
      "a/op-4",
      "b/op-1",
    ]);

    const branch = a.boardCore.hitCommitter.commitBranchGroup({
      targetVersionId: first.id,
      originGroupId: "main",
    });
    expect(branch).toMatchObject({
      id: "a/op-5",
      groupId: "group:a/op-5",
      parentIds: [first.id],
    });
    expect(a.boardCore.historyGraph.getOperationSet(branch.id).ids().sort()).toEqual([
      "a/op-1",
      "a/op-5",
    ]);
  });

  test("同批父版本通过预检，错误操作集根使整批不入日志", async () => {
    const remote = createEnd("x");
    await createStroke(remote.api, "x/1");
    const target = remote.boardCore.operationLog.get("x/op-1");
    const branch = remote.boardCore.hitCommitter.commitBranchGroup({
      targetVersionId: target.id,
      originGroupId: "main",
    });
    const receiver = createEnd("receiver");

    await expect(receiver.api.applyRemoteOperations([target, branch])).resolves.toEqual({
      applied: 2,
    });
    expect(receiver.boardCore.historyGraph.getVersion(branch.id).parentIds).toEqual([
      target.id,
    ]);

    const rejectedReceiver = createEnd("rejected");
    const corrupted = { ...branch, operationSetRoot: "bad-root" };
    await expect(
      rejectedReceiver.api.applyRemoteOperations([target, corrupted]),
    ).rejects.toThrow("操作集根不匹配");
    expect(rejectedReceiver.boardCore.operationLog.size).toBe(0);
    expect(
      rejectedReceiver.boardCore.historyGraph.listVersions().map((version) => version.id),
    ).toEqual(["@init"]);
  });

  test("未跟随组的远端 MODIFY 不因目标未物化被隔离，refollow 后收敛", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await b.api.createGroup();

    // A 继续在 main 组作画：B 只收日志不物化
    await createStroke(a.api, "a/new");
    const idsBefore = new Set(b.boardCore.operationLog.toJSON().map((r) => r.id));
    const addRecords = a.boardCore.operationLog.toJSON().filter((r) => !idsBefore.has(r.id));
    const rejections = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: b.boardCore,
      boardApi: b.api,
      onReject: (error, record) => rejections.push({ error, record }),
    });
    try {
      b.boardCore.blobStore.ingestObjectMap(a.boardCore.blobStore.entries());
      await ingestor.ingest(addRecords);
      expect(b.boardCore.getObjectById("a/new")).toBeUndefined();

      // A 选中并移动 a/new：MODIFY 目标在 B 的冻结视图中未物化
      await a.api.addActiveObjects(["a/new"]);
      a.api.modifyObject("a/new", { position: { x: 50, y: 0 } });
      await a.api.commitObjects(["a/new"]);
      const idsAfterAdd = new Set(b.boardCore.operationLog.toJSON().map((r) => r.id));
      const modifyRecords = a.boardCore.operationLog.toJSON().filter((r) => !idsAfterAdd.has(r.id));

      b.boardCore.blobStore.ingestObjectMap(a.boardCore.blobStore.entries());
      await expect(ingestor.ingest(modifyRecords)).resolves.toEqual({
        applied: modifyRecords.length,
        pending: 0,
        rejected: 0,
      });
      expect(rejections).toEqual([]);

      await b.api.refollowGroup("main");
      expect(b.boardCore.getObjectById("a/new").serialize().position).toEqual({
        x: 50,
        y: 0,
      });
      expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
      expect(b.api.queryLayerHash()).toBe(a.api.queryLayerHash());
    } finally {
      ingestor.close();
    }
  });

  test("targetVersionId 因错误根被拒绝后级联拒绝 branch-group", async () => {
    const receiver = createEnd("receiver");
    const target = await createRemoteStrokeRecord("target", {
      time: 1,
      operationSetRoot: "bad-root",
    });
    const branch = createBranchGroupOperation({
      id: "branch/op-1",
      source: "branch",
      time: 2,
      parentIds: [],
      operationSetRoot: null,
      sourceWatermark: { branch: 1 },
      groupId: "group:branch/op-1",
      originGroupId: "main",
      targetVersionId: target.id,
    });
    const rejections = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onReject: (error, record) => rejections.push({ error, record }),
    });

    try {
      await expect(ingestor.ingest([branch])).resolves.toEqual({
        applied: 0,
        pending: 1,
        rejected: 0,
      });
      expect(receiver.boardCore.operationLog.size).toBe(0);

      await expect(ingestor.ingest([target])).resolves.toEqual({
        applied: 0,
        pending: 0,
        rejected: 2,
      });
      expect(ingestor.pendingCount).toBe(0);
      expect(rejections.map(({ record }) => record.id).sort()).toEqual([
        branch.id,
        target.id,
      ]);
      const rejectionById = new Map(
        rejections.map((rejection) => [rejection.record.id, rejection.error]),
      );
      expect(rejectionById.get(target.id).message).toContain("操作集根不匹配");
      expect(rejectionById.get(branch.id).message).toContain(target.id);
      expect(receiver.boardCore.operationLog.has(target.id)).toBe(false);
      expect(receiver.boardCore.operationLog.has(branch.id)).toBe(false);
      expect(receiver.boardCore.operationLog.size).toBe(0);
    } finally {
      ingestor.close();
    }
  });

  test("branch-group 缺 targetVersionId 时缓冲，目标到达后接入且无对象效果", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];
    const targetEnd = createEnd("target");
    await createStroke(targetEnd.api, "target/1");
    const target = targetEnd.boardCore.operationLog.get("target/op-1");
    const branch = createBranchGroupOperation({
      id: "x/op-1",
      source: "x",
      time: target.time + 1,
      parentIds: [target.id],
      operationSetRoot: null,
      sourceWatermark: { x: 1 },
      groupId: "group:x/op-1",
      originGroupId: "main",
      targetVersionId: target.id,
    });
    const raw = await connectRawClient(server.port, "board-1", "x");

    raw.send({ type: "records", records: [branch] });
    await until(
      () => a.coordinator.pendingCount === 1 || a.boardCore.operationLog.has(branch.id),
      "branch 完成依赖预检",
    );
    expect(a.coordinator.pendingCount).toBe(1);
    expect(a.boardCore.operationLog.has(branch.id)).toBe(false);

    const targetBlobs = Object.fromEntries(targetEnd.boardCore.blobStore.entries());
    raw.send({ type: "records", records: [target], blobs: targetBlobs });
    await until(
      () => a.boardCore.operationLog.has(target.id) && a.boardCore.operationLog.has(branch.id),
      "目标到达后接入 branch",
    );
    expect(a.coordinator.pendingCount).toBe(0);
    expect(a.boardCore.getAllObjects().map((object) => object.id)).toEqual(["target/1"]);
    await raw.close();
  });

  test("对账只补对端 seq 之后的 amend 段（已持 begin 不重发）", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = await connectEnd("a", server.port, "board-1");
    ends = [a];

    await createStroke(a.api, "a/1");
    await a.api.addActiveObjects(["a/1"]);
    const molId = a.api.beginMol(["a/1"]);
    a.api.amendMol(molId, { "a/1": { position: { x: 10, y: 0 } } });
    a.api.amendMol(molId, { "a/1": { position: { x: 20, y: 0 } } });
    a.api.amendMol(molId, { "a/1": { position: { x: 30, y: 0 } } });

    // 对端清单声明已持该分子且 seq=1：只应收到 2、3 段，不重发 mol-begin
    const raw = await connectRawClient(server.port, "board-1", "watcher");
    raw.send({
      type: "request-init",
      openMols: [
        {
          molId,
          source: "a",
          groupId: "main",
          baseParentIds: ["a/op-2"],
          create: false,
          seq: 1,
          entries: [{ objectId: "a/1", before: null }],
        },
      ],
    });
    await until(
      () =>
        raw.messages.some(
          (m) => m.type === "awareness" && m.data?.kind === "mol-amend",
        ) && raw.messages.some((message) => message.type === "respond-init"),
      "watcher 收到缺失 amend 段与 INIT 响应",
    );
    const amendMsg = raw.messages.find(
      (m) => m.type === "awareness" && m.data?.kind === "mol-amend",
    );
    const frames = amendMsg.data.mols.filter((frame) => frame.molId === molId);
    expect(frames.map((frame) => frame.seq)).toEqual([2, 3]);
    expect(frames.every((frame) =>
      frame.source === "a" &&
      frame.groupId === "main" &&
      frame.baseParentIds.length === 1 &&
      frame.baseParentIds[0] === "a/op-2"
    )).toBe(true);
    const respond = raw.messages.find((message) => message.type === "respond-init");
    expect(respond.source).toBe("__hub__");
    expect(respond.records.length).toBeGreaterThanOrEqual(2);
    expect(a.api.queryOpenMols()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        molId,
        source: "a",
        groupId: "main",
        baseParentIds: ["a/op-2"],
        seq: 3,
      }),
    ]));
    expect(
      raw.messages.some(
        (m) => m.type === "awareness" && m.data?.kind === "mol-begin",
      ),
    ).toBe(false);

    await raw.close();
  });

  test("被拒绝目标使 UNDO、REDO、RESTORE_VERSION 与 parent 依赖级联隔离", async () => {
    const receiver = createEnd("receiver");
    const target = await createRemoteStrokeRecord("target", {
      time: 1,
      operationSetRoot: "bad-root",
    });
    const undo = createUndoOperation({
      id: "undo/op-1",
      source: "undo",
      time: 2,
      targetOperationIds: [target.id],
    });
    const redo = createRedoOperation({
      id: "redo/op-1",
      source: "redo",
      time: 3,
      targetUndoId: undo.id,
    });
    const restore = createRestoreVersionOperation({
      id: "restore/op-1",
      source: "restore",
      time: 4,
      targetVersionId: target.id,
      snapshot: { objects: [], trash: [], chunkMetadataList: [] },
    });
    const parentedBase = await createRemoteStrokeRecord("parented", { time: 5 });
    const parented = {
      ...parentedBase,
      parentId: target.id,
      parentIds: [target.id],
    };
    const rejections = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onReject: (error, record) => rejections.push({ error, record }),
    });

    try {
      await expect(ingestor.ingest([undo, redo, restore, parented])).resolves.toEqual({
        applied: 0,
        pending: 4,
        rejected: 0,
      });

      await expect(ingestor.ingest([target])).resolves.toEqual({
        applied: 0,
        pending: 0,
        rejected: 5,
      });
      expect(ingestor.pendingCount).toBe(0);
      expect(rejections.map(({ record }) => record.id).sort()).toEqual([
        parented.id,
        redo.id,
        restore.id,
        target.id,
        undo.id,
      ].sort());
      const rejectionById = new Map(
        rejections.map(({ error, record }) => [record.id, error]),
      );
      expect(rejectionById.get(target.id).message).toContain("操作集根不匹配");
      expect(rejectionById.get(undo.id).message).toContain(target.id);
      expect(rejectionById.get(redo.id).message).toContain(undo.id);
      expect(rejectionById.get(restore.id).message).toContain(target.id);
      expect(rejectionById.get(parented.id).message).toContain(target.id);
      expect(receiver.boardCore.operationLog.size).toBe(0);
    } finally {
      ingestor.close();
    }
  });

  test("同源前序记录被隔离后级联隔离无 parentIds 依赖的后续记录", async () => {
    const receiver = createEnd("receiver");
    const addOp = (n, time, operationSetRoot = null) => createAddObjectOperation({
      id: `x/op-${n}`,
      source: "x",
      time,
      parentIds: ["@init"],
      parentId: "@init",
      operationSetRoot,
      sourceWatermark: { x: n },
      chunkId: "1",
      objectId: `x/${n}`,
      data: {
        type: "StrokeObject",
        id: `x/${n}`,
        position: { x: 0, y: 0 },
        transform: { a: 1, b: 0, c: 0, d: 1 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
      },
    });
    const bad = addOp(1, 1, "bad-root");
    const later = addOp(2, 2);
    const later2 = addOp(3, 3);
    const rejections = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onReject: (error, record) => rejections.push({ error, record }),
    });

    try {
      await expect(ingestor.ingest([later, later2])).resolves.toEqual({
        applied: 0,
        pending: 2,
        rejected: 0,
      });

      await expect(ingestor.ingest([bad])).resolves.toEqual({
        applied: 0,
        pending: 0,
        rejected: 3,
      });
      expect(ingestor.pendingCount).toBe(0);
      const rejectionById = new Map(
        rejections.map(({ error, record }) => [record.id, error]),
      );
      expect(rejectionById.get(bad.id).message).toContain("操作集根不匹配");
      expect(rejectionById.get(later.id).message).toContain(bad.id);
      expect(rejectionById.get(later2.id).message).toContain(later.id);
      expect(receiver.boardCore.operationLog.size).toBe(0);
    } finally {
      ingestor.close();
    }
  });

  test("被拒绝目标操作使 targetOperationIds undo 级联隔离", async () => {
    const receiver = createEnd("receiver");
    const badOp = createAddObjectOperation({
      id: "target/op-1",
      source: "target",
      time: 1,
      operationSetRoot: "bad-root",
      chunkId: "1",
      objectId: "target/1",
      data: {
        id: "target/1",
        type: "StrokeObject",
        position: { x: 0, y: 0 },
        transform: { a: 1, b: 0, c: 0, d: 1 },
        property: {},
        data: { points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
      },
    });
    const undo = createUndoOperation({
      id: "undo/op-1",
      source: "undo",
      time: 2,
      targetOperationIds: [badOp.id],
    });
    const rejections = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onReject: (error, record) => rejections.push({ error, record }),
    });

    try {
      await expect(ingestor.ingest([undo])).resolves.toEqual({
        applied: 0,
        pending: 1,
        rejected: 0,
      });

      await expect(ingestor.ingest([badOp])).resolves.toEqual({
        applied: 0,
        pending: 0,
        rejected: 2,
      });
      const rejectionById = new Map(
        rejections.map(({ error, record }) => [record.id, error]),
      );
      expect(rejectionById.get(badOp.id).message).toContain("操作集根不匹配");
      expect(rejectionById.get(undo.id).message).toContain(badOp.id);
      expect(receiver.boardCore.operationLog.size).toBe(0);
    } finally {
      ingestor.close();
    }
  });

  test("close 中止在途 drain：不再应用后续分组也不触发 onApplied", async () => {
    const receiver = createEnd("receiver");
    const x = createEnd("x");
    const y = createEnd("y");
    await createStroke(x.api, "x/1");
    await createStroke(y.api, "y/1");
    const xOp = x.boardCore.operationLog.get("x/op-1");
    const yOp = y.boardCore.operationLog.get("y/op-1");
    let releaseApply = null;
    const applyBlocked = new Promise((resolve) => {
      releaseApply = resolve;
    });
    const applySpy = jest
      .spyOn(receiver.api, "applyRemoteOperations")
      .mockImplementation(async () => {
        await applyBlocked;
        return { applied: 0 };
      });
    const appliedRecords = [];
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
      onApplied: (records) => appliedRecords.push(...records),
    });

    try {
      const ingesting = ingestor.ingest([xOp, yOp]);
      await until(() => applySpy.mock.calls.length === 1, "开始应用首批记录");
      ingestor.close();
      releaseApply();
      await ingesting;

      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(appliedRecords).toEqual([]);
      expect(ingestor.pendingCount).toBe(0);
    } finally {
      ingestor.close();
      applySpy.mockRestore();
    }
  });

  test("空 pending 的本地提交不触发全量日志扫描", async () => {
    const receiver = createEnd("receiver");
    const toJSONSpy = jest.spyOn(receiver.boardCore.operationLog, "toJSON");
    const ingestor = createRemoteRecordIngestor({
      boardCore: receiver.boardCore,
      boardApi: receiver.api,
    });

    try {
      await ingestor.ingest([]);
      expect(toJSONSpy).not.toHaveBeenCalled();
      const baseline = toJSONSpy.mock.calls.length;
      await createStroke(receiver.api, "receiver/1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(toJSONSpy.mock.calls.length).toBe(baseline);
    } finally {
      ingestor.close();
      toJSONSpy.mockRestore();
    }
  });

  test("协调器实例单次使用：断线或 close 后再次 connect 被拒绝", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      WebSocketImpl: wsClass,
    });
    try {
      const connecting = coordinator.connect();
      const socket = wsClass.instances[0];
      socket.open();
      expect(socket.sent).toEqual([
        { type: "join", boardId: "board-1", source: "life" },
      ]);
      socket.emitMessage({ type: "joined", peers: [] });
      await connecting;
      expect(coordinator.state).toBe("joined");

      socket.emitClose();
      expect(coordinator.state).toBe("closed");
      await expect(coordinator.connect()).rejects.toThrow("不可重连");

      await coordinator.close();
      await expect(coordinator.connect()).rejects.toThrow("不可重连");
    } finally {
      await coordinator.close();
    }
  });

  test("connect 超时自动清理订阅并拒绝同实例重连", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const appendSpy = installLogAppendUnsubscribeSpy(end.boardCore);
    const activityCount = end.boardCore.activityEventBus.listeners.get("activity")?.size ?? 0;
    const historyViewCount =
      end.boardCore.activityEventBus.listeners.get("history-view-changed")?.size ?? 0;
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      connectTimeoutMs: 25,
      WebSocketImpl: wsClass,
    });

    try {
      await expect(coordinator.connect()).rejects.toThrow("中继连接超时");
      expect(coordinator.state).toBe("closed");
      expect(coordinator.pendingCount).toBe(0);
      expect(appendSpy.unsubscribes).toHaveLength(2);
      for (const unsubscribe of appendSpy.unsubscribes) {
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      }
      expect(end.boardCore.activityEventBus.listeners.get("activity")?.size ?? 0)
        .toBe(activityCount);
      expect(
        end.boardCore.activityEventBus.listeners.get("history-view-changed")?.size ?? 0,
      ).toBe(historyViewCount);
      const socket = wsClass.instances[0];
      expect(socket.closed).toBe(true);

      socket.emitMessage({ type: "joined", peers: [] });
      expect(coordinator.state).toBe("closed");
      await expect(coordinator.connect()).rejects.toThrow("不可重连");
    } finally {
      appendSpy.restore();
      await coordinator.close();
    }
  });

  test("connect error 与构造失败自动清理并拒绝同实例重连", async () => {
    const errorWsClass = createControlledWebSocketClass();
    const errorEnd = createEnd("life");
    const errorAppend = installLogAppendUnsubscribeSpy(errorEnd.boardCore);
    const errorCoordinator = createNetworkCoordinator({
      boardCore: errorEnd.boardCore,
      boardApi: errorEnd.api,
      url: "ws://fake",
      boardId: "board-1",
      connectTimeoutMs: 5000,
      WebSocketImpl: errorWsClass,
    });
    try {
      const connecting = errorCoordinator.connect();
      errorWsClass.instances[0].emitError();
      await expect(connecting).rejects.toThrow("中继连接失败");
      expect(errorCoordinator.state).toBe("closed");
      expect(errorAppend.unsubscribes).toHaveLength(2);
      for (const unsubscribe of errorAppend.unsubscribes) {
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      }
      expect(errorEnd.boardCore.activityEventBus.listeners.get("activity")).toBeUndefined();
      expect(
        errorEnd.boardCore.activityEventBus.listeners.get("history-view-changed"),
      ).toBeUndefined();
    } finally {
      errorAppend.restore();
      await errorCoordinator.close();
    }

    class ThrowingWebSocket {
      /**
       * @constructor
       */
      constructor() {
        throw new Error("套接字构造失败");
      }
    }
    const throwEnd = createEnd("life");
    const throwAppend = installLogAppendUnsubscribeSpy(throwEnd.boardCore);
    const throwCoordinator = createNetworkCoordinator({
      boardCore: throwEnd.boardCore,
      boardApi: throwEnd.api,
      url: "ws://fake",
      boardId: "board-1",
      WebSocketImpl: ThrowingWebSocket,
    });
    try {
      await expect(throwCoordinator.connect()).rejects.toThrow("套接字构造失败");
      expect(throwCoordinator.state).toBe("closed");
      expect(throwAppend.unsubscribes).toHaveLength(2);
      for (const unsubscribe of throwAppend.unsubscribes) {
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      }
      await expect(throwCoordinator.connect()).rejects.toThrow("不可重连");
    } finally {
      throwAppend.restore();
      await throwCoordinator.close();
    }
  });

  test("连接中 close 立即拒绝 connect Promise 并清理资源", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const appendSpy = installLogAppendUnsubscribeSpy(end.boardCore);
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      connectTimeoutMs: 5000,
      WebSocketImpl: wsClass,
    });

    try {
      const connecting = coordinator.connect();
      const rejection = expect(connecting).rejects.toThrow("协调器已关闭");
      await withTimeout(coordinator.close(), 500, "连接中 close");
      await withTimeout(rejection, 500, "connect 立即拒绝");
      expect(coordinator.state).toBe("closed");
      expect(wsClass.instances[0].closed).toBe(true);
      expect(appendSpy.unsubscribes).toHaveLength(2);
      for (const unsubscribe of appendSpy.unsubscribes) {
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      }
    } finally {
      appendSpy.restore();
      await coordinator.close();
    }
  });

  test("连接中套接字关闭使 connect 立即拒绝并清理", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      connectTimeoutMs: 5000,
      WebSocketImpl: wsClass,
    });

    try {
      const connecting = coordinator.connect();
      wsClass.instances[0].emitClose();
      await expect(connecting).rejects.toThrow("中继连接已关闭");
      expect(coordinator.state).toBe("closed");
      expect(end.boardCore.activityEventBus.listeners.get("activity")).toBeUndefined();
    } finally {
      await coordinator.close();
    }
  });

  test("close 后旧套接字迟到消息被忽略且不复活活动与摘要定时器", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    let awarenessCount = 0;
    const appendSpy = installLogAppendUnsubscribeSpy(end.boardCore);
    const setIntervalSpy = jest.spyOn(globalThis, "setInterval");
    const intervalCallsBefore = setIntervalSpy.mock.calls.length;
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      digestIntervalMs: 10,
      WebSocketImpl: wsClass,
      onAwareness: () => {
        awarenessCount += 1;
      },
    });
    try {
      const connecting = coordinator.connect();
      const socket = wsClass.instances[0];
      socket.open();
      socket.emitMessage({ type: "joined", peers: [] });
      await connecting;
      expect(setIntervalSpy.mock.calls.length - intervalCallsBefore).toBe(1);

      socket.emitMessage({ type: "joined", peers: [] });
      expect(setIntervalSpy.mock.calls.length - intervalCallsBefore).toBe(1);

      await coordinator.close();
      expect(coordinator.state).toBe("closed");
      const sentBefore = socket.sent.length;

      socket.emitMessage({
        type: "joined",
        peers: [{ molId: "m1", source: "remote", groupId: "main", baseParentIds: [] }],
      });
      socket.emitMessage({
        type: "aom",
        source: "remote",
        event: { kind: "choose", ids: ["ghost/1"] },
      });
      socket.emitMessage({
        type: "awareness",
        source: "remote",
        data: { kind: "cursor", point: { x: 1, y: 2 } },
      });
      socket.emitClose();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(coordinator.state).toBe("closed");
      expect(awarenessCount).toBe(0);
      expect(end.api.queryRemoteChoices()).toEqual([]);
      expect(socket.sent.length).toBe(sentBefore);
      expect(appendSpy.unsubscribes.every((unsub) => unsub.mock.calls.length === 1))
        .toBe(true);
    } finally {
      setIntervalSpy.mockRestore();
      appendSpy.restore();
      await coordinator.close();
    }
  });

  test("peer-joined 以 peer-reset awareness 通知宿主清理旧会话状态", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const awarenesses = [];
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      requestInitMinIntervalMs: 0,
      WebSocketImpl: wsClass,
      onAwareness: (message) => awarenesses.push(message),
    });
    try {
      const connecting = coordinator.connect();
      const socket = wsClass.instances[0];
      socket.open();
      socket.emitMessage({ type: "joined", peers: [] });
      await connecting;

      socket.emitMessage({ type: "peer-joined", source: "x" });
      expect(awarenesses).toEqual([
        { source: "x", data: { kind: "peer-reset" } },
      ]);

      socket.emitMessage({ type: "peer-left", source: "x" });
      expect(awarenesses.at(-1)).toEqual({
        source: "x",
        data: { kind: "peer-left" },
      });
    } finally {
      await coordinator.close();
    }
  });

  test("peer-left 与 peer-joined 清除来源的未闭合分子预览状态", async () => {
    const wsClass = createControlledWebSocketClass();
    const end = createEnd("life");
    const coordinator = createNetworkCoordinator({
      boardCore: end.boardCore,
      boardApi: end.api,
      url: "ws://fake",
      boardId: "board-1",
      requestInitMinIntervalMs: 0,
      WebSocketImpl: wsClass,
    });
    try {
      const connecting = coordinator.connect();
      const socket = wsClass.instances[0];
      socket.open();
      socket.emitMessage({ type: "joined", peers: [] });
      await connecting;

      socket.emitMessage({
        type: "awareness",
        source: "x",
        data: {
          kind: "mol-begin",
          molId: "m1",
          source: "x",
          groupId: "main",
          baseParentIds: [],
          entries: [],
        },
      });
      socket.emitMessage({ type: "peer-joined", source: "other" });
      const beforeLeave = [...socket.sent]
        .reverse()
        .find((message) => message.type === "request-init");
      expect(beforeLeave.openMols).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: "x", molId: "m1" }),
        ]),
      );

      socket.emitMessage({ type: "peer-left", source: "x" });
      socket.emitMessage({ type: "peer-joined", source: "other-2" });
      const afterLeave = [...socket.sent]
        .reverse()
        .find((message) => message.type === "request-init");
      expect(
        afterLeave.openMols.some((mol) => mol.source === "x" && mol.molId === "m1"),
      ).toBe(false);

      socket.emitMessage({
        type: "awareness",
        source: "x",
        data: {
          kind: "mol-begin",
          molId: "m2",
          source: "x",
          groupId: "main",
          baseParentIds: [],
          entries: [],
        },
      });
      socket.emitMessage({ type: "peer-joined", source: "x" });
      const afterRejoin = [...socket.sent]
        .reverse()
        .find((message) => message.type === "request-init");
      expect(
        afterRejoin.openMols.some((mol) => mol.source === "x" && mol.molId === "m2"),
      ).toBe(false);
    } finally {
      await coordinator.close();
    }
  });

  test("undo 复活缺失历史快照时立即经日志追加微任务补拉并自愈（不等周期 digest）", async () => {
    server = createRelayServer({ port: 0 });
    await server.ready;
    const a = createEnd("a");
    const b = createEnd("b");
    const coordA = createNetworkCoordinator({
      boardCore: a.boardCore,
      boardApi: a.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-undo-backfill",
      digestIntervalMs: 60000,
    });
    await coordA.connect();
    ends = [{ ...a, coordinator: coordA }];

    // a 创建并删除 a/1（形成仅存在于历史中的快照）
    await createStroke(a.api, "a/1", 10);
    const initialHash = a.boardCore.blobStore.entries()[0][0];
    a.api.deleteObjects(["a/1"]);
    const expectedRecords = a.boardCore.operationLog.size;
    expect(expectedRecords).toBeGreaterThanOrEqual(2);
    await until(
      () => server.hubStats("board-undo-backfill").records >= expectedRecords,
      "Hub 记录创建与删除",
    );

    // b 晚加入：只收到薄日志，终态无活对象，因此本地 BlobStore 不含 initialHash
    const coordB = createNetworkCoordinator({
      boardCore: b.boardCore,
      boardApi: b.api,
      url: `ws://127.0.0.1:${server.port}`,
      boardId: "board-undo-backfill",
      digestIntervalMs: 60000,
    });
    await coordB.connect();
    ends.push({ ...b, coordinator: coordB });
    await until(
      () => b.boardCore.operationLog.size === a.boardCore.operationLog.size,
      "b 同步薄日志",
    );
    expect(b.boardCore.getObjectById("a/1")).toBeUndefined();
    expect(b.boardCore.blobStore.has(initialHash)).toBe(false);

    // a 撤销删除：b 必须立即通过 log.onAppend 触发补拉并复活 a/1，而非等待 60s digest
    a.api.undo();
    await until(
      () => b.boardCore.getObjectById("a/1") != null,
      "b 无需等待周期 digest 即补拉历史快照并复活 a/1",
      3000,
    );
    expect(b.api.queryStateHash()).toBe(b.api.queryDerivedStateHash());
    expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
  });
});
