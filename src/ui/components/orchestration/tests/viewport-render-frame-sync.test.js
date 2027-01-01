/**
 * @file render-frame 位姿同帧锁步与零果冻同步测试
 * @description 验证 ViewportCore 附带 activeObjectPoses、Viewport.onRenderFrame 同帧同步 flushNow 与过期帧安全。
 * @module ui/components/orchestration/tests/viewport-render-frame-sync
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { Viewport } from "../viewport.js";
import { ViewportCore } from "../../../../renderers/canvas/viewport-core.js";
import { BoardCore } from "../../../../kernel/board/board-core.js";
import { CircleObject } from "../../../../kernel/objects/graph/circle.js";
import { StrokeObject } from "../../../../kernel/objects/stroke/stroke.js";
import { Matrix, Vector } from "../../../../kernel/utils/math.js";
import { createNoopCanvasContext2D } from "../../../../test-support/noop-canvas.js";
import { worldToScreenPoint } from "../../renderer/ui-overlay-factory.js";

function createFakeCanvas(width = 800, height = 600) {
  const ctx = createNoopCanvasContext2D();
  ctx.clearRect = jest.fn();
  ctx.drawImage = jest.fn();
  return {
    width,
    height,
    style: {},
    clientWidth: width,
    clientHeight: height,
    getContext: () => ctx,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
  };
}

function createFakeWorker() {
  const listeners = new Set();
  return {
    postMessage: jest.fn(),
    addEventListener: (type, fn) => {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === "message") listeners.delete(fn);
    },
    emitMessage(data) {
      for (const fn of listeners) fn({ data });
    },
  };
}

describe("render-frame activeObjectPoses lockstep", () => {
  test("ViewportCore.flushRenderFrame 应为活动层对象附带轻量位姿表 activeObjectPoses", () => {
    const boardCore = new BoardCore({ chunkSize: 1024 });
    const circle = new CircleObject(
      "c/1",
      new Vector(100, 120),
      { pivot: { x: 5, y: -3 } },
      { radius: 20 },
    );
    circle.setTransform(Matrix.identity().rotate(Math.PI / 4));
    const stroke = new StrokeObject(
      "s/1",
      new Vector(10, 20),
      { width: 6 },
      { points: [{ x: 0, y: 0 }, { x: 30, y: 0 }] },
    );
    boardCore.activeObjectManager.add([circle, stroke]);

    const posted = [];
    const origOffscreen = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
      constructor(width, height) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return createNoopCanvasContext2D();
      }
      transferToImageBitmap() {
        return { width: this.width, height: this.height, close: jest.fn() };
      }
    };

    try {
      const core = new ViewportCore({
        boardCore,
        viewportId: "vp-1",
        width: 400,
        height: 300,
        tiles: false,
        postRenderFrame: (msg) => posted.push(msg),
      });
      core.markFrameDirty();
      const flushed = core.flushRenderFrame();
      expect(flushed).toBe(true);
      expect(posted).toHaveLength(1);
      const poses = posted[0].activeObjectPoses;
      expect(poses).toBeDefined();
      expect(poses["c/1"]).toMatchObject({
        id: "c/1",
        type: "CircleObject",
        position: { x: 100, y: 120 },
        localBounds: { left: -20, top: -20, width: 40, height: 40 },
        pivot: { x: 5, y: -3 },
        geometryMetrics: { radius: 20 },
      });
      expect(poses["s/1"]).toMatchObject({
        id: "s/1",
        type: "StrokeObject",
        position: { x: 10, y: 20 },
        localBounds: { left: 0, top: 0, width: 30, height: 0 },
        pivot: null,
        geometryMetrics: null,
        renderPadding: 3,
      });
      core.destroy();
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
    }
  });

  test("Viewport.onRenderFrame 先更新位姿表再同步调用 uiRenderer.flushNow，且新帧移除旧 id", () => {
    const worker = createFakeWorker();
    const canvas = createFakeCanvas(400, 300);
    const uiCanvas = createFakeCanvas(400, 300);
    const viewport = new Viewport(
      { rootElement: null, canvas, uiCanvas, worker },
      { devicesDAG: null },
      { width: 400, height: 300 },
      "vp-sync",
    );

    let poseDuringFlush = null;
    viewport.uiRenderer.flushNow = jest.fn(() => {
      poseDuringFlush = viewport.getRenderedObjectPose("c/1");
      return [];
    });

    const bitmap1 = { width: 400, height: 300, close: jest.fn() };
    viewport.onRenderFrame({
      viewportId: "vp-sync",
      liveBitmap: bitmap1,
      activeObjectPoses: {
        "c/1": {
          id: "c/1",
          type: "CircleObject",
          position: { x: 50, y: 60 },
          transform: { a: 1, b: 0, c: 0, d: 1 },
          localBounds: { left: -10, top: -10, width: 20, height: 20 },
          boundingBox: { left: -10, top: -10, width: 20, height: 20 },
          renderPadding: 1.5,
          pivot: null,
          geometryMetrics: { radius: 10 },
        },
      },
    });

    expect(viewport.uiRenderer.flushNow).toHaveBeenCalledTimes(1);
    expect(poseDuringFlush).toMatchObject({ position: { x: 50, y: 60 } });
    expect(viewport.hasRenderedObjectPoses()).toBe(true);

    // 下一帧不再包含 c/1（已取消选择）
    viewport.onRenderFrame({ viewportId: "vp-sync" });
    expect(viewport.getRenderedObjectPose("c/1")).toBeNull();
    expect(viewport.hasRenderedObjectPoses()).toBe(false);

    viewport.destroy();
  });

  test("过期 render-frame 携带已取消选择对象的位姿时不会重画 overlay（Review Focus #5）", () => {
    const worker = createFakeWorker();
    const canvas = createFakeCanvas(400, 300);
    const uiCanvas = createFakeCanvas(400, 300);
    const viewport = new Viewport(
      { rootElement: null, canvas, uiCanvas, worker },
      { devicesDAG: null },
      { width: 400, height: 300 },
      "vp-stale",
    );

    let activeModifiedObjects = [];
    const drawCalls = [];
    viewport.uiRenderer.registerOverlayProvider(() =>
      activeModifiedObjects.map((entry) => ({
        source: "test-modifier",
        type: "point",
        geometry: { worldPoint: entry.position, radius: 4 },
        draw: () => drawCalls.push(entry.id),
      })),
    );

    // 模拟 commitObjects / discardActiveObjects 后清空 modifier 持有集，随后到达过期 render-frame
    activeModifiedObjects = [];
    viewport.onRenderFrame({
      viewportId: "vp-stale",
      activeObjectPoses: {
        "a/1": {
          id: "a/1",
          type: "CircleObject",
          position: { x: 80, y: 90 },
          transform: { a: 1, b: 0, c: 0, d: 1 },
          localBounds: { left: -10, top: -10, width: 20, height: 20 },
          boundingBox: { left: -10, top: -10, width: 20, height: 20 },
          renderPadding: 1.5,
          pivot: null,
          geometryMetrics: { radius: 10 },
        },
      },
    });

    expect(drawCalls).toEqual([]);
    viewport.destroy();
  });

  test("ViewportCore 与 Viewport 锁步 viewportState：平移时 uiCanvas 与 liveBitmap 同帧投影", () => {
    const boardCore = new BoardCore({ chunkSize: 1024 });
    const posted = [];
    const origOffscreen = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
      constructor(width, height) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return createNoopCanvasContext2D();
      }
      transferToImageBitmap() {
        return { width: this.width, height: this.height, close: jest.fn() };
      }
    };

    try {
      const core = new ViewportCore({
        boardCore,
        viewportId: "vp-pan",
        width: 400,
        height: 300,
        tiles: false,
        postRenderFrame: (msg) => posted.push(msg),
      });
      core.onViewportChange({ origin: { x: 10, y: 20 }, zoom: 2 });
      core.markFrameDirty();
      core.flushRenderFrame();
      expect(posted).toHaveLength(1);
      expect(posted[0].viewportState).toEqual({
        origin: { x: 10, y: 20 },
        zoom: 2,
      });
      core.destroy();
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
    }

    const worker = createFakeWorker();
    const canvas = createFakeCanvas(400, 300);
    const uiCanvas = createFakeCanvas(400, 300);
    const viewport = new Viewport(
      { rootElement: null, canvas, uiCanvas, worker },
      { devicesDAG: null },
      { width: 400, height: 300 },
      "vp-pan",
    );
    const invalidateSpy = jest.spyOn(viewport.uiRenderer, "invalidateViewport");
    const flushSpy = jest.spyOn(viewport.uiRenderer, "flushNow");

    viewport.onRenderFrame({
      viewportId: "vp-pan",
      viewportState: { origin: { x: 10, y: 20 }, zoom: 1 },
    });
    expect(viewport.renderedOrigin).toMatchObject({ x: 10, y: 20 });
    expect(viewport.renderedZoom).toBe(1);
    invalidateSpy.mockClear();
    flushSpy.mockClear();

    // 主线程平移到 (60, 20)，但 Worker 新帧尚未到达
    viewport.setViewportState({ origin: { x: 60, y: 20 } });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(viewport.origin).toMatchObject({ x: 60, y: 20 });
    expect(viewport.renderedOrigin).toMatchObject({ x: 10, y: 20 });
    expect(worldToScreenPoint({ x: 110, y: 120 }, viewport)).toEqual({
      x: 100,
      y: 100,
    });

    // Worker 返回匹配的新帧后，renderedOrigin 同步更新并立刻 flushNow
    viewport.onRenderFrame({
      viewportId: "vp-pan",
      viewportState: { origin: { x: 60, y: 20 }, zoom: 1 },
    });
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(viewport.renderedOrigin).toMatchObject({ x: 60, y: 20 });
    expect(worldToScreenPoint({ x: 110, y: 120 }, viewport)).toEqual({
      x: 50,
      y: 100,
    });

    viewport.destroy();
  });
});
