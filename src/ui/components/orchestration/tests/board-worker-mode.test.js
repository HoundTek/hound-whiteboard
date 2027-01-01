/**
 * @jest-environment node
 */

import { jest } from "@jest/globals";

import { createNoopCanvas } from "../../../../test-support/noop-canvas.js";
import { Board } from "../board.js";
import { Viewport } from "../viewport.js";

/**
 * 测试用假 Worker 端点
 * @class
 */
class FakeWorkerEndpoint {
  /**
   * @constructor
   */
  constructor() {
    this.postedMessages = [];
    this.listeners = new Map();
  }

  /**
   * 已发送消息列表
   * @type {Array<Object>}
   */
  postedMessages;

  /**
   * 监听器表
   * @type {Map<string, Set<Function>>}
   */
  listeners;

  /**
   * 注册消息监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   */
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type).add(handler);
  }

  /**
   * 注销消息监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   */
  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  /**
   * 发送消息
   * @param {Object} message - 消息体
   */
  postMessage(message) {
    this.postedMessages.push(message);

    if (
      message?.type === "rpc" &&
      message?.method === "createBoard" &&
      !this.silenceCreateBoard
    ) {
      this.emit({
        type: "rpc-response",
        msgId: message.msgId,
        result: this.createBoardResult ?? { ok: true },
      });
    }

    if (message?.type === "rpc" && message?.method === "getObjectIdCounters") {
      this.emit({
        type: "rpc-response",
        msgId: message.msgId,
        result: this.objectIdCounters ?? {},
      });
    }

    if (message?.type === "rpc" && message?.method === "reportObjectIdCounter") {
      this.emit({
        type: "rpc-response",
        msgId: message.msgId,
        result: this.reportAccepted !== false,
      });
    }
  }

  /**
   * 注入一条来自 Worker 的消息
   * @param {Object} message - 消息体
   */
  emit(message) {
    for (const handler of this.listeners.get("message") ?? []) {
      handler({ data: message });
    }
  }
}

/**
 * 安装测试用 requestAnimationFrame mock
 * @returns {Function} 恢复函数
 */
function installMockAnimationFrame() {
  const previousRequestAnimationFrame = globalThis.requestAnimationFrame;
  const previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
  const callbacks = new Map();
  let nextId = 1;

  globalThis.requestAnimationFrame = (callback) => {
    const rafId = nextId;
    nextId += 1;
    callbacks.set(rafId, callback);
    return rafId;
  };
  globalThis.cancelAnimationFrame = (rafId) => {
    callbacks.delete(rafId);
  };

  return () => {
    if (previousRequestAnimationFrame === undefined) {
      delete globalThis.requestAnimationFrame;
    } else {
      globalThis.requestAnimationFrame = previousRequestAnimationFrame;
    }

    if (previousCancelAnimationFrame === undefined) {
      delete globalThis.cancelAnimationFrame;
    } else {
      globalThis.cancelAnimationFrame = previousCancelAnimationFrame;
    }
  };
}

/**
 * 安装测试用 document mock
 * @returns {Function} 恢复函数
 */
function installMockDocument() {
  const previousDocument = globalThis.document;

  /**
   * 创建简化 DOM 元素
   * @param {string} tagName - 标签名
   * @returns {Object}
   */
  function createMockElement(tagName) {
    if (tagName === "canvas") {
      const canvas = createNoopCanvas();
      canvas.className = "";
      canvas.style = {};
      canvas.appendChild = () => { };
      return canvas;
    }

    return {
      tagName,
      id: "",
      className: "",
      style: {},
      children: [],
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
  }

  globalThis.document = {
    createElement(tagName) {
      return createMockElement(tagName);
    },
  };

  return () => {
    if (previousDocument === undefined) {
      delete globalThis.document;
      return;
    }
    globalThis.document = previousDocument;
  };
}

describe("Board worker mode", () => {
  test("enableWorkerMode 按会话元数据续种对象 id 池", async () => {
    const board = new Board({ width: 800, height: 600, idSource: "demo" });
    const worker = new FakeWorkerEndpoint();
    // 板元数据里 demo 来源已分配到 9
    worker.objectIdCounters = { demo: 9 };

    const enablePromise = board.enableWorkerMode(worker);
    worker.emit({ type: "ready" });
    await enablePromise;

    expect(board.allocateObjectId()).toBe("demo/10");
    expect(board.allocateObjectId()).toBe("demo/11");

    // 分配即上报内核（随板元数据持久化）
    const reports = worker.postedMessages.filter(
      (m) => m.type === "rpc" && m.method === "reportObjectIdCounter",
    );
    expect(reports.map((m) => m.params.counter)).toEqual([10, 11]);
  });

  test("上报被拒时按内核计数续种，避免同 source 继续撞号", async () => {
    const board = new Board({ width: 800, height: 600, idSource: "demo" });
    const worker = new FakeWorkerEndpoint();
    worker.objectIdCounters = { demo: 2 };

    const enablePromise = board.enableWorkerMode(worker);
    worker.emit({ type: "ready" });
    await enablePromise;

    expect(board.allocateObjectId()).toBe("demo/3");

    // 同 source 的 daemon/CLI 已把内核计数推进到 9：本端上报被拒
    worker.objectIdCounters = { demo: 9 };
    worker.reportAccepted = false;
    expect(board.allocateObjectId()).toBe("demo/4");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 续种后不再从本地旧计数继续分配
    expect(board.allocateObjectId()).toBe("demo/10");
  });

  test("空板时 id 池从 1 开始", async () => {
    const board = new Board({ width: 800, height: 600, idSource: "demo" });
    const worker = new FakeWorkerEndpoint();

    const enablePromise = board.enableWorkerMode(worker);
    worker.emit({ type: "ready" });
    await enablePromise;

    expect(board.allocateObjectId()).toBe("demo/1");
  });

  test("enableWorkerMode 按 createBoard 返回的 source 与 molSeq 续种分子 id 预分配器", async () => {
    const board = new Board({ width: 800, height: 600 });
    const worker = new FakeWorkerEndpoint();
    worker.createBoardResult = { ok: true, source: "frank", molSeq: 7 };

    // 未配置 idSource 且未启 Worker 时不预分配
    expect(board.allocateMolId()).toBeNull();

    const enablePromise = board.enableWorkerMode(worker);
    worker.emit({ type: "ready" });
    await enablePromise;

    expect(board.allocateMolId()).toBe("frank/mol-8");
    expect(board.allocateMolId()).toBe("frank/mol-9");
  });

  test("rpc-response 携带更高 molSeq 时推进前端预分配器避免碰撞", async () => {
    const board = new Board({ width: 800, height: 600 });
    const worker = new FakeWorkerEndpoint();
    worker.createBoardResult = { ok: true, source: "frank", molSeq: 3 };

    const enablePromise = board.enableWorkerMode(worker);
    worker.emit({ type: "ready" });
    await enablePromise;

    // 模拟内核侧 RPC（如 discardActiveObjects）把 molSeq 推进到 7
    worker.emit({ type: "rpc-response", msgId: "untracked", result: null, molSeq: 7 });
    expect(board.allocateMolId()).toBe("frank/mol-8");

    // 较低的过期 molSeq 不得回退前端计数
    worker.emit({ type: "rpc-response", msgId: "old", result: null, molSeq: 2 });
    expect(board.allocateMolId()).toBe("frank/mol-9");
  });

  test("createBoard 超时时间可用 createBoardTimeoutMs 覆盖", async () => {
    const board = new Board({ width: 800, height: 600 });
    const worker = new FakeWorkerEndpoint();
    worker.silenceCreateBoard = true;

    const enablePromise = board.enableWorkerMode(worker, {
      createBoardTimeoutMs: 30,
    });
    worker.emit({ type: "ready" });

    await expect(enablePromise).rejects.toThrow("RPC timeout: createBoard");
  });

  test("createBoard 默认超时放宽到 20s（覆盖 daemon 拉起轮询）", async () => {
    jest.useFakeTimers();
    try {
      const board = new Board({ width: 800, height: 600 });
      const worker = new FakeWorkerEndpoint();
      worker.silenceCreateBoard = true;

      const enablePromise = board.enableWorkerMode(worker);
      worker.emit({ type: "ready" });
      const assertion = expect(enablePromise).rejects.toThrow(
        "RPC timeout: createBoard",
      );

      // 19.9s 时仍未超时（默认 5s 的话早就失败了）
      await jest.advanceTimersByTimeAsync(19900);
      let settled = false;
      void enablePromise.catch(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(200);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
  test("enableWorkerMode 后 createViewport 应返回 Viewport 并发送 createViewport RPC", async () => {
    const restoreAnimationFrame = installMockAnimationFrame();
    const restoreDocument = installMockDocument();
    const board = new Board({ width: 800, height: 600 });
    const worker = new FakeWorkerEndpoint();
    let viewport = null;

    try {
      const enablePromise = board.enableWorkerMode(worker);
      worker.emit({ type: "ready" });
      await enablePromise;

      const rootElement = document.createElement("div");
      viewport = board.createViewport(
        rootElement,
        { width: 400, height: 300 },
        "main",
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(viewport).toBeInstanceOf(Viewport);
      expect(worker.postedMessages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "rpc",
            method: "createBoard",
            params: {
              width: 800,
              height: 600,
              rootPath: undefined,
              source: undefined,
              syncUrl: undefined,
              boardId: undefined,
            },
          }),
          expect.objectContaining({
            type: "rpc",
            method: "createViewport",
            params: {
              options: {
                viewportId: "main",
                width: 400,
                height: 300,
              },
            },
          }),
        ]),
      );

      const createViewportRequest = worker.postedMessages.find(
        (message) =>
          message?.type === "rpc" && message?.method === "createViewport",
      );
      worker.emit({
        type: "rpc-response",
        msgId: createViewportRequest?.msgId,
        result: undefined,
      });
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      viewport?.destroy?.();
      board.getBoardApi()?.destroy?.();
      restoreDocument();
      restoreAnimationFrame();
    }
  });
});
