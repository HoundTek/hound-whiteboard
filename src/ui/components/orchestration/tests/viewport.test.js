/**
 * @jest-environment node
 */

import { jest } from "@jest/globals";

import { DevicesDAG } from "../../../devices-dag/index.js";
import {
  createNoopCanvas,
  createNoopCanvasContext2D,
  createNoopImageBitmap,
} from "../../../../test-support/noop-canvas.js";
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
 * @returns {{ flushNextFrame: () => void, restore: () => void }}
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

  return {
    flushNextFrame() {
      const firstEntry = callbacks.entries().next().value;
      if (!firstEntry) return;
      const [rafId, callback] = firstEntry;
      callbacks.delete(rafId);
      callback(0);
    },
    restore() {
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
    },
  };
}

describe("Viewport (constructor unit)", () => {
  test("位图按设备像素分配时视口几何仍取 CSS 像素", () => {
    const worker = new FakeWorkerEndpoint();
    const canvas = createNoopCanvas();
    const uiCanvas = createNoopCanvas();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi() {
        return null;
      },
    };

    const viewport = new Viewport(
      { rootElement: {}, canvas, uiCanvas, worker },
      board,
      { width: 800, height: 600 },
      "main",
    );

    // 高 DPR：位图是 CSS 尺寸的两倍
    canvas.width = 1600;
    canvas.height = 1200;

    // 几何计算必须留在 CSS 空间，否则区块解析与指针映射会整体错位
    expect({ width: viewport.width, height: viewport.height }).toEqual({
      width: 800,
      height: 600,
    });
    expect({
      width: viewport.getViewportScreenRect().width,
      height: viewport.getViewportScreenRect().height,
    }).toEqual({ width: 800, height: 600 });
    // 位图尺寸单独可读，供像素缓冲相关代码使用
    expect({ w: viewport.deviceWidth, h: viewport.deviceHeight }).toEqual({
      w: 1600,
      h: 1200,
    });

    viewport.destroy();
  });

  test("startWorkerSync 应发送初始 viewport-change 消息", () => {
    const { flushNextFrame, restore } = installMockAnimationFrame();
    const worker = new FakeWorkerEndpoint();
    const canvas = createNoopCanvas();
    const uiCanvas = createNoopCanvas();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi() {
        return null;
      },
    };

    try {
      const viewport = new Viewport(
        {
          rootElement: {},
          canvas,
          uiCanvas,
          worker,
        },
        board,
        { width: 800, height: 600 },
        "main",
      );

      viewport.startWorkerSync();
      flushNextFrame();

      expect(worker.postedMessages[0]).toEqual({
        type: "viewport-change",
        viewportId: "main",
        origin: { x: 0, y: 0 },
        zoom: 1,
        viewportSize: { width: 800, height: 600 },
        // node 环境没有 devicePixelRatio，倍率归一化为 1
        devicePixelRatio: 1,
        force: true,
      });

      viewport.destroy();
    } finally {
      restore();
    }
  });

  test("视口原点吸附到整数设备像素，与渲染侧同一口径", () => {
    const worker = new FakeWorkerEndpoint();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi: () => null,
    };
    const viewport = new Viewport(
      {
        rootElement: {},
        canvas: createNoopCanvas(),
        uiCanvas: createNoopCanvas(),
        worker,
      },
      board,
      { width: 800, height: 600 },
      "main",
    );

    try {
      viewport.setViewportState({ origin: { x: 120.37, y: 80.62 }, zoom: 2 });
      const unit = 2 * viewport.devicePixelRatio;
      // 吸附单位是「缩放 × 设备倍率」，误差不超过半个设备像素
      expect(
        Math.abs(
          viewport.origin.x * unit - Math.round(viewport.origin.x * unit),
        ),
      ).toBeLessThan(1e-9);
      expect(
        Math.abs(
          viewport.origin.y * unit - Math.round(viewport.origin.y * unit),
        ),
      ).toBeLessThan(1e-9);
      expect(Math.abs(viewport.origin.x - 120.37)).toBeLessThanOrEqual(
        0.5 / unit,
      );
    } finally {
      viewport.destroy();
    }
  });

  test("缩放被夹取在 5% 到 3200% 之间", () => {
    const worker = new FakeWorkerEndpoint();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi: () => null,
    };
    const viewport = new Viewport(
      {
        rootElement: {},
        canvas: createNoopCanvas(),
        uiCanvas: createNoopCanvas(),
        worker,
      },
      board,
      { width: 800, height: 600 },
      "main",
    );

    try {
      // 越界缩放会让区块加载窗口按 1/zoom² 膨胀，必须夹住
      viewport.setViewportState({ zoom: 0.001 });
      expect(viewport.zoom).toBeCloseTo(0.05, 12);
      viewport.setViewportState({ zoom: 1000 });
      expect(viewport.zoom).toBeCloseTo(32, 12);

      // 区间内不受影响
      viewport.setViewportState({ zoom: 0.5 });
      expect(viewport.zoom).toBeCloseTo(0.5, 12);
      viewport.setViewportState({ zoom: 3 });
      expect(viewport.zoom).toBeCloseTo(3, 12);
    } finally {
      viewport.destroy();
    }
  });

  test("高 DPR 下位图放大而指针映射与几何保持 CSS 坐标", () => {
    const previousRatio = globalThis.devicePixelRatio;
    globalThis.devicePixelRatio = 2;
    const worker = new FakeWorkerEndpoint();
    const canvas = createNoopCanvas();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi() {
        return null;
      },
    };

    try {
      const viewport = new Viewport(
        {
          rootElement: {},
          canvas,
          uiCanvas: createNoopCanvas(),
          worker,
        },
        board,
        { width: 800, height: 600 },
        "main",
      );

      // 位图按倍率分配，画布 CSS 布局仍由样式控制为 800×600
      expect({ w: canvas.width, h: canvas.height }).toEqual({
        w: 1600,
        h: 1200,
      });
      expect({ w: viewport.width, h: viewport.height }).toEqual({
        w: 800,
        h: 600,
      });

      // 同一 CSS 屏幕点在 DPR=2 下必须落到同一个世界坐标
      viewport.setViewportState({ origin: new Vector(10, 20), zoom: 2 });
      const world = viewport.screenPointToWorld(new Vector(120, 90));
      expect(world.x).toBeCloseTo(10 + 120 / 2, 6);
      expect(world.y).toBeCloseTo(20 + 90 / 2, 6);

      viewport.destroy();
    } finally {
      if (previousRatio === undefined) delete globalThis.devicePixelRatio;
      else globalThis.devicePixelRatio = previousRatio;
    }
  });

  /**
   * 建立带假 Worker 的视口
   * @param {FakeWorkerEndpoint} worker - 假 Worker 端点
   * @returns {Viewport}
   */
  function createWorkerViewport(worker) {
    return new Viewport(
      {
        rootElement: {},
        canvas: createNoopCanvas(),
        uiCanvas: createNoopCanvas(),
        worker,
      },
      {
        width: 800,
        height: 600,
        devicesDAG: new DevicesDAG(),
        getBoardApi() {
          return null;
        },
      },
      { width: 800, height: 600 },
      "main",
    );
  }

  /**
   * 统计已发出的 flush 请求数
   * @param {FakeWorkerEndpoint} worker - 假 Worker 端点
   * @returns {number}
   */
  function countFlushRequests(worker) {
    return worker.postedMessages.filter(
      (message) => message.type === "request-render-flush",
    ).length;
  }

  test("连续空帧后 flush 循环休眠，render-dirty 唤醒", () => {
    const { flushNextFrame, restore } = installMockAnimationFrame();
    const worker = new FakeWorkerEndpoint();

    try {
      const viewport = createWorkerViewport(worker);
      viewport.startWorkerSync();

      // 空板持续无帧产出，循环应在有限次请求后停止自续期
      for (let i = 0; i < 60; i++) flushNextFrame();
      const stoppedCount = countFlushRequests(worker);
      expect(stoppedCount).toBeGreaterThan(0);
      expect(stoppedCount).toBeLessThanOrEqual(31);

      flushNextFrame();
      expect(countFlushRequests(worker)).toBe(stoppedCount);

      // worker 内容变脏（如远端编辑）应唤醒循环
      worker.emit({ type: "render-dirty", viewportId: "main" });
      flushNextFrame();
      expect(countFlushRequests(worker)).toBeGreaterThan(stoppedCount);

      viewport.destroy();
    } finally {
      restore();
    }
  });

  test("持续有帧产出时 flush 循环保持活跃", () => {
    const { flushNextFrame, restore } = installMockAnimationFrame();
    const worker = new FakeWorkerEndpoint();

    try {
      const viewport = createWorkerViewport(worker);
      viewport.startWorkerSync();

      // 每帧都有回传，空闲计数被重置，不会进入休眠
      for (let i = 0; i < 45; i++) {
        worker.emit({
          type: "render-frame",
          viewportId: "main",
          frameId: i + 1,
          liveBitmap: createNoopImageBitmap(),
        });
        flushNextFrame();
      }

      const before = countFlushRequests(worker);
      flushNextFrame();
      expect(countFlushRequests(worker)).toBeGreaterThan(before);

      viewport.destroy();
    } finally {
      restore();
    }
  });

  test("同一帧内多张回传位图只绘制最新一帧，旧位图被关闭", () => {
    const { flushNextFrame, restore } = installMockAnimationFrame();
    const context = {
      ...createNoopCanvasContext2D(),
      clearRect: jest.fn(),
      drawImage: jest.fn(),
    };
    const worker = new FakeWorkerEndpoint();
    const canvas = createNoopCanvas({ context });
    const uiCanvas = createNoopCanvas();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi() {
        return null;
      },
    };

    try {
      const viewport = new Viewport(
        {
          rootElement: {},
          canvas,
          uiCanvas,
          worker,
        },
        board,
        { width: 800, height: 600 },
        "main",
      );
      const bitmaps = [1, 2, 3].map(() =>
        createNoopImageBitmap({ width: 800, height: 600 }),
      );

      for (const [index, liveBitmap] of bitmaps.entries()) {
        worker.emit({
          type: "render-frame",
          viewportId: "main",
          frameId: index + 1,
          liveBitmap,
        });
      }

      // 绘制被合并到 rAF，消息到达时不立即上屏
      expect(context.drawImage).not.toHaveBeenCalled();
      for (let i = 0; i < 4 && context.drawImage.mock.calls.length === 0; i++) {
        flushNextFrame();
      }

      expect(context.drawImage).toHaveBeenCalledTimes(1);
      expect(context.drawImage).toHaveBeenCalledWith(bitmaps[2], 0, 0, 800, 600);
      expect(bitmaps[0].closed).toBe(true);
      expect(bitmaps[1].closed).toBe(true);
      expect(bitmaps[2].closed).toBe(true);

      viewport.destroy();
    } finally {
      restore();
    }
  });

  test("onRenderFrame 应将合成位图绘制到 canvas 并关闭位图", () => {
    const { restore } = installMockAnimationFrame();
    const context = {
      ...createNoopCanvasContext2D(),
      clearRect: jest.fn(),
      drawImage: jest.fn(),
    };
    const worker = new FakeWorkerEndpoint();
    const canvas = createNoopCanvas({ context });
    const uiCanvas = createNoopCanvas();
    const board = {
      width: 800,
      height: 600,
      devicesDAG: new DevicesDAG(),
      getBoardApi() {
        return null;
      },
    };

    try {
      const viewport = new Viewport(
        {
          rootElement: {},
          canvas,
          uiCanvas,
          worker,
        },
        board,
        { width: 800, height: 600 },
        "main",
      );
      const invalidateViewportSpy = jest.spyOn(
        viewport.uiRenderer,
        "invalidateViewport",
      );
      const liveBitmap = createNoopImageBitmap({ width: 800, height: 600 });

      viewport.onRenderFrame({
        viewportId: "main",
        liveBitmap,
        activeStrokePointCounts: { "demo/1": 4 },
      });

      expect(context.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
      // 显式目标尺寸：位图与画布倍率不一致时也不会错位
      expect(context.drawImage).toHaveBeenCalledWith(
        liveBitmap,
        0,
        0,
        800,
        600,
      );
      expect(liveBitmap.closed).toBe(true);
      expect(viewport.renderedFrameCount).toBe(1);
      expect(viewport.getRenderedStrokePointCount("demo/1")).toBe(4);
      expect(viewport.getRenderedStrokePointCount("demo/2")).toBe(0);
      expect(invalidateViewportSpy).toHaveBeenCalledTimes(1);

      viewport.onRenderFrame({
        viewportId: "main",
      });
      expect(viewport.renderedFrameCount).toBe(2);
      expect(viewport.getRenderedStrokePointCount("demo/1")).toBe(0);

      viewport.destroy();
    } finally {
      restore();
    }
  });
});

import { createSubDAG } from "../../../devices-dag/index.js";
import { Vector } from "../../../../kernel/utils/math.js";
import { createPrefixNodeHandler } from "../../../devices-dag/prefixes/index.js";
import { createWorkerBoardContext } from "../../../../test-support/worker-mode-fixtures.js";

const REPORT_SIGNAL_TYPE = "debug-report";

function createReportSubDAG() {
  let lastReceivedAt = "/";
  let lastOriginalTo = "/";

  const builder = createSubDAG("/debugger");
  const root = builder
    .node()
    .prefix(
      createPrefixNodeHandler({
        initialState: { entryIndex: -1 },
        handle(signalPacket, prefixContext = {}) {
          const sigs = Array.isArray(signalPacket.signals)
            ? signalPacket.signals
            : [];
          lastReceivedAt = prefixContext.path ?? "/";
          lastOriginalTo = signalPacket.to ?? "/";
          prefixContext.patchState({
            entryIndex: (prefixContext.getState().entryIndex ?? -1) + 1,
          });
          return prefixContext.routeToChild("report", sigs);
        },
      }),
      { prefixKind: "debug" },
    )
    .defaultRoute("report");

  const report = builder.node().handler((signalPacket, context = {}) => ({
    to: "",
    signals: [
      {
        type: REPORT_SIGNAL_TYPE,
        context: {
          index: 0,
          receivedAt: lastReceivedAt,
          originalTo: lastOriginalTo,
          signalCount: Array.isArray(signalPacket.signals)
            ? signalPacket.signals.length
            : 0,
        },
      },
    ],
  }));

  builder.edge("report", root, report);

  return builder.build();
}

describe("Viewport (integration)", () => {
  test("mountSubDAG 应自动补上 viewportId 后挂载设备", async () => {
    const { viewport, cleanup } = await createWorkerBoardContext({
      boardWidth: 800,
      boardHeight: 600,
      viewportId: "alpha",
      viewportWidth: 800,
      viewportHeight: 600,
    });

    try {
      const reportSubDAG = createReportSubDAG();

      const mountedNodes = viewport.inputScope.mountDevice("", reportSubDAG);
      const packets = viewport.devicesDAG.dispatch({
        to: "/alpha/debugger",
        signals: [{ type: "position", context: { value: { x: 1, y: 2 } } }],
      });

      expect(mountedNodes.map((node) => node.path)).toEqual([
        "/alpha/debugger",
        "/alpha/debugger/report",
      ]);
      expect(packets.packets).toEqual([
        {
          to: "",
          signals: [
            {
              type: REPORT_SIGNAL_TYPE,
              context: {
                index: 0,
                receivedAt: "/alpha/debugger",
                originalTo: "/alpha/debugger",
                signalCount: 1,
              },
            },
          ],
        },
      ]);
    } finally {
      cleanup();
    }
  });

  test("mountSubDAG 应规整不带前导斜杠的相对路径", async () => {
    const { viewport, cleanup } = await createWorkerBoardContext({
      boardWidth: 800,
      boardHeight: 600,
      viewportId: "beta",
      viewportWidth: 800,
      viewportHeight: 600,
    });

    try {
      const reportSubDAG = createReportSubDAG();
      const mountedNodes = viewport.inputScope.mountDevice(
        "debugger",
        reportSubDAG,
      );

      expect(mountedNodes.map((node) => node.path)).toEqual([
        "/beta/debugger",
        "/beta/debugger/report",
      ]);
    } finally {
      cleanup();
    }
  });

  test("screenToChunk 应按二维区块坐标映射命中对应区块", async () => {
    const { viewport, cleanup } = await createWorkerBoardContext({
      boardWidth: 800,
      boardHeight: 600,
      viewportId: "gamma",
      viewportWidth: 800,
      viewportHeight: 600,
    });

    try {
      expect(viewport.screenToWorld(new Vector(400, 300))).toEqual(
        new Vector(400, 300),
      );

      expect(viewport.worldToChunk(new Vector(400, 300))).toEqual({
        chunkId: 1,
        x: 400,
        y: 300,
      });

      expect(viewport.screenToChunk(new Vector(400, 300))).toEqual({
        chunkId: 1,
        x: 400,
        y: 300,
      });

      expect(viewport.screenToChunk(new Vector(1000, 300))).toEqual({
        chunkId: 2,
        x: 200,
        y: 300,
      });

      expect(viewport.screenToChunk(new Vector(1200, 750))).toEqual({
        chunkId: 3,
        x: 400,
        y: 150,
      });

      expect(viewport.screenToChunk(new Vector(-200, 150))).toEqual({
        chunkId: 6,
        x: 600,
        y: 150,
      });

      viewport.zoom = 2;
      viewport.origin = new Vector(100, 50);

      expect(viewport.screenToChunk(new Vector(400, 250))).toEqual({
        chunkId: 1,
        x: 300,
        y: 175,
      });
    } finally {
      cleanup();
    }
  });

  test("构造后应初始化 uiRenderer 与 canvas 引用", async () => {
    const { viewport, cleanup } = await createWorkerBoardContext({
      boardWidth: 800,
      boardHeight: 600,
      viewportId: "delta",
      viewportWidth: 800,
      viewportHeight: 600,
    });

    try {
      expect(viewport.uiRenderer).toBeDefined();
      expect(viewport.uiRenderer._scheduler).toBeDefined();
      expect(viewport.canvas).toBeTruthy();
    } finally {
      cleanup();
    }
  });
});
