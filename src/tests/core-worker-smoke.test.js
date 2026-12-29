/**
 * @jest-environment node
 */

import { createCoreWorkerRuntime } from "../host/core-worker.js";
import { installNoopOffscreenCanvas } from "../test-support/noop-canvas.js";

/**
 * 测试用假 Worker 宿主
 * @class
 */
class FakeWorkerHost {
  /**
   * @constructor
   */
  constructor() {
    this.postedMessages = [];
    this.postedTransfers = [];
    this.listeners = new Map();
  }

  /**
   * 已发送消息列表
   * @type {Array<Object>}
   */
  postedMessages;

  /**
   * 事件监听器表
   * @type {Map<string, Set<Function>>}
   */
  listeners;

  /**
   * 已发送消息的 transferList 列表
   * @type {Array<Transferable[]>}
   */
  postedTransfers;

  /**
   * 注册事件监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   * @returns {void}
   */
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type).add(handler);
  }

  /**
   * 取消事件监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   * @returns {void}
   */
  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  /**
   * 发送消息
   * @param {Object} message - 消息体
   * @returns {void}
   */
  postMessage(message, transferList = []) {
    this.postedMessages.push(message);
    this.postedTransfers.push(transferList);
  }

  /**
   * 向 runtime 注入一条消息
   * @param {Object} message - 消息体
   * @returns {void}
   */
  emit(message) {
    for (const handler of this.listeners.get("message") ?? []) {
      handler({ data: message });
    }
  }
}

/**
 * 等待宿主消息输出静默（连续若干 tick 无新消息）
 * @param {FakeWorkerHost} host - 假宿主
 * @param {number} [idleTicks=3] - 静默 tick 数
 * @returns {Promise<void>}
 *
 * @description
 * createBoard 改异步后单微任务等待不足以竞态对齐，以消息静默作为处理完成信号。
 */
async function settle(host, idleTicks = 3) {
  let lastCount = -1;
  let idle = 0;
  while (idle < idleTicks) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (host.postedMessages.length === lastCount) {
      idle++;
    } else {
      lastCount = host.postedMessages.length;
      idle = 0;
    }
  }
}

describe("core-worker", () => {
  /**
   * OffscreenCanvas 恢复函数
   * @type {Function | null}
   */
  let restoreOffscreenCanvas = null;

  beforeEach(() => {
    restoreOffscreenCanvas = installNoopOffscreenCanvas();
  });

  afterEach(() => {
    restoreOffscreenCanvas?.();
    restoreOffscreenCanvas = null;
  });

  test("runtime.start 应发送 ready 消息", () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host);

    runtime.start();

    expect(host.postedMessages[0]).toEqual({ type: "ready" });
    runtime.stop();
  });

  test("应能通过 rpc 创建 BoardCore 并创建对象", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 10, height: 10 },
    });
    await settle(host);

    expect(host.postedMessages).toContainEqual({
      type: "rpc-response",
      msgId: "create-board",
      result: expect.objectContaining({ ok: true }),
    });

    host.emit({
      type: "rpc",
      msgId: "create-object",
      method: "createObject",
      params: {
        type: "CircleObject",
        props: {
          id: 8,
          position: { x: 2, y: 3 },
          data: { radius: 0 },
        },
      },
    });
    await settle(host);

    expect(host.postedMessages).toContainEqual({
      type: "rpc-response",
      msgId: "create-object",
      result: 8,
    });

    host.emit({
      type: "rpc",
      msgId: "query-objects",
      method: "queryObjects",
      params: { ids: [8] },
    });
    await settle(host);

    expect(host.postedMessages).toContainEqual(
      expect.objectContaining({
        type: "rpc-response",
        msgId: "query-objects",
        result: [
          expect.objectContaining({
            id: 8,
            type: "CircleObject",
            isActive: true,
            position: { x: 2, y: 3 },
          }),
        ],
      }),
    );

    runtime.stop();
  });

  test("应能创建 ViewportCore 并通过 render flush 输出 render-frame", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 800, height: 600 },
    });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "create-viewport",
      method: "createViewport",
      params: {
        options: {
          viewportId: "main",
          width: 400,
          height: 300,
        },
      },
    });
    await settle(host);

    expect(host.postedMessages).toContainEqual({
      type: "rpc-response",
      msgId: "create-viewport",
      result: undefined,
    });

    host.emit({
      type: "viewport-change",
      viewportId: "main",
      origin: { x: 10, y: 20 },
      zoom: 1.5,
      viewportSize: { width: 400, height: 300 },
    });
    host.emit({
      type: "request-render-flush",
      viewportId: "main",
    });
    await settle(host);

    const renderFrameIndex = host.postedMessages.findIndex(
      (message) => message?.type === "render-frame",
    );

    expect(renderFrameIndex).toBeGreaterThanOrEqual(0);
    expect(host.postedMessages[renderFrameIndex]).toEqual(
      expect.objectContaining({
        type: "render-frame",
        viewportId: "main",
        frameId: 1,
        liveBitmap: expect.any(Object),
      }),
    );
    expect(host.postedTransfers[renderFrameIndex]).toHaveLength(1);

    runtime.stop();
  });

  test("force viewport-change 在视口参数未变化时仍应触发新帧", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 800, height: 600 },
    });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "create-viewport",
      method: "createViewport",
      params: {
        options: {
          viewportId: "main",
          width: 400,
          height: 300,
        },
      },
    });
    await settle(host);

    host.emit({
      type: "viewport-change",
      viewportId: "main",
      origin: { x: 10, y: 20 },
      zoom: 1.5,
      viewportSize: { width: 400, height: 300 },
    });
    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    host.emit({
      type: "viewport-change",
      viewportId: "main",
      origin: { x: 10, y: 20 },
      zoom: 1.5,
      force: true,
    });
    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    const renderFrames = host.postedMessages.filter(
      (message) => message?.type === "render-frame",
    );

    expect(renderFrames).toHaveLength(2);
    expect(renderFrames[1]).toEqual(
      expect.objectContaining({
        type: "render-frame",
        viewportId: "main",
        frameId: 2,
      }),
    );

    runtime.stop();
  });

  test("modifyObject / appendListItem / replaceListItem RPC 应触发 live 渲染失效", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 800, height: 600 },
    });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "create-viewport",
      method: "createViewport",
      params: {
        options: { viewportId: "main", width: 400, height: 300 },
      },
    });
    await settle(host);

    // 创建对象并产生初始帧
    host.emit({
      type: "rpc",
      msgId: "create-object",
      method: "createObject",
      params: {
        type: "CircleObject",
        props: { id: 100, position: { x: 10, y: 20 }, data: { radius: 5 } },
      },
    });
    await settle(host);

    host.emit({
      type: "viewport-change",
      viewportId: "main",
      origin: { x: 0, y: 0 },
      zoom: 1,
      viewportSize: { width: 400, height: 300 },
      force: true,
    });
    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    expect(
      host.postedMessages.filter((m) => m?.type === "render-frame"),
    ).toHaveLength(1);

    // modifyObject 应让下一帧变为 dirty
    host.emit({
      type: "rpc",
      msgId: "modify-obj",
      method: "modifyObject",
      params: {
        objectId: 100,
        patch: { position: { x: 30, y: 40 } },
      },
    });
    await settle(host);

    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    const renderFrames = host.postedMessages.filter(
      (m) => m?.type === "render-frame",
    );
    expect(renderFrames).toHaveLength(2);
    expect(renderFrames[1]).toEqual(
      expect.objectContaining({ type: "render-frame", frameId: 2 }),
    );

    // appendListItem 也应触发新帧
    host.emit({
      type: "rpc",
      msgId: "append-pt",
      method: "appendListItem",
      params: { objectId: 100, key: "points", items: [{ x: 1, y: 2 }] },
    });
    await settle(host);

    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    expect(
      host.postedMessages.filter((m) => m?.type === "render-frame"),
    ).toHaveLength(3);

    // replaceListItem 也应触发新帧
    host.emit({
      type: "rpc",
      msgId: "replace-pt",
      method: "replaceListItem",
      params: { objectId: 100, key: "points", index: 0, item: { x: 5, y: 6 } },
    });
    await settle(host);

    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    expect(
      host.postedMessages.filter((m) => m?.type === "render-frame"),
    ).toHaveLength(4);

    runtime.stop();
  });

  test("同一显示周期内高频修改只回传最新一帧", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 800, height: 600 },
    });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "create-viewport",
      method: "createViewport",
      params: {
        options: { viewportId: "main", width: 400, height: 300 },
      },
    });
    await settle(host);

    host.emit({
      type: "viewport-change",
      viewportId: "main",
      origin: { x: 0, y: 0 },
      zoom: 1,
      viewportSize: { width: 400, height: 300 },
      force: true,
    });
    host.emit({ type: "request-render-flush", viewportId: "main" });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "create-object",
      method: "createObject",
      params: {
        type: "CircleObject",
        props: { id: 100, position: { x: 10, y: 20 }, data: { radius: 5 } },
      },
    });
    await settle(host);

    const framesBefore = host.postedMessages.filter(
      (m) => m?.type === "render-frame",
    ).length;

    // 背靠背两次修改：同一显示周期内只应产出一帧（最新状态）
    for (const [index, x] of [20, 40].entries()) {
      host.emit({
        type: "rpc",
        msgId: `modify-${index}`,
        method: "modifyObject",
        params: {
          objectId: 100,
          patch: { position: { x, y: 20 } },
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 40));

    const framesAfter = host.postedMessages.filter(
      (m) => m?.type === "render-frame",
    ).length;
    expect(framesAfter - framesBefore).toBe(1);

    runtime.stop();
  });

  test("hitTest 应在未加载区块上 FullLoad 并找到已提交对象", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    // 创建 board（无 rootPath，走内存模式，区块均未加载）
    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 100, height: 100 },
    });
    await settle(host);

    // createObject → commitObjects
    host.emit({
      type: "rpc",
      msgId: "create-obj",
      method: "createObject",
      params: {
        type: "CircleObject",
        props: {
          id: 50,
          position: { x: 10, y: 10 },
          data: { radius: 5 },
        },
      },
    });
    await settle(host);

    host.emit({
      type: "rpc",
      msgId: "commit-obj",
      method: "commitObjects",
      params: { objectIds: [50] },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // hitTest — 区块从未加载，hitTest 应内部 FullLoad 后找到对象
    host.emit({
      type: "rpc",
      msgId: "hit-test",
      method: "hitTest",
      params: {
        range: { left: 0, top: 0, width: 100, height: 100 },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const hitResponse = host.postedMessages.find(
      (m) => m?.msgId === "hit-test",
    );
    expect(hitResponse).toBeDefined();
    expect(hitResponse.error).toBeUndefined();
    expect(hitResponse.result).toEqual([50]);

    runtime.stop();
  });

  test("hitTest 在未加载区块上应能找到 AOM 活动对象", async () => {
    const host = new FakeWorkerHost();
    const runtime = createCoreWorkerRuntime(host).start();

    host.emit({
      type: "rpc",
      msgId: "create-board",
      method: "createBoard",
      params: { width: 100, height: 100 },
    });
    await settle(host);

    // 仅 createObject（未 commit），对象在 AOM 中
    host.emit({
      type: "rpc",
      msgId: "create-obj",
      method: "createObject",
      params: {
        type: "CircleObject",
        props: {
          id: 60,
          position: { x: 30, y: 30 },
          data: { radius: 10 },
        },
      },
    });
    await settle(host);

    // hitTest — AOM 对象在 objectLoaded 中，应被找到
    host.emit({
      type: "rpc",
      msgId: "hit-test",
      method: "hitTest",
      params: {
        range: { left: 20, top: 20, width: 50, height: 50 },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const response = host.postedMessages.find((m) => m?.msgId === "hit-test");
    expect(response).toBeDefined();
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual([60]);

    runtime.stop();
  });
});
