/**
 * @jest-environment node
 */

import { jest } from "@jest/globals";

import { BoardCore } from "../../../kernel/board/board-core.js";
import { StrokeObject } from "../../../kernel/objects/stroke/stroke.js";
import { CHUNK_LOAD_EVENTS } from "../../../kernel/chunk/chunk-loader.js";
import { ViewportCore } from "../viewport-core.js";
import { RectangleRange } from "../../../kernel/range/index.js";
import { Vector } from "../../../kernel/utils/math.js";
import {
  createNoopCanvasContext2D,
  createNoopImageBitmap,
  installNoopOffscreenCanvas,
} from "../../../test-support/noop-canvas.js";

describe("ViewportCore", () => {
  /**
   * OffscreenCanvas 恢复函数
   * @type {Function | null}
   */
  let restoreOffscreenCanvas = null;

  beforeEach(() => {
    restoreOffscreenCanvas = installNoopOffscreenCanvas();
  });

  /**
   * 本文件创建的视口，用例结束后统一销毁
   * @description
   * 渲染器的调度器用真实定时器排帧；不销毁的话，定时器会在环境拆除后
   * （假 OffscreenCanvas 已恢复）继续刷新缓存，抛出未捕获的 ReferenceError。
   * @type {ViewportCore[]}
   */
  const createdViewports = [];

  afterEach(() => {
    while (createdViewports.length > 0) createdViewports.pop().destroy();
    restoreOffscreenCanvas?.();
    restoreOffscreenCanvas = null;
  });

  /**
   * 创建 ViewportCore 测试上下文
   * @param {{
   *   width?: number,
   *   height?: number,
   *   boardWidth?: number,
   *   boardHeight?: number,
   *   viewportId?: string,
   *   tiles?: boolean,
   * }} [options={}] - 测试选项
   * @returns {{ boardCore: BoardCore, viewportCore: ViewportCore, postedFrames: Array<{ message: Object, transferList: Transferable[] }> }}
   */
  function createViewportCoreContext(options = {}) {
    const postedFrames = [];
    const boardCore = new BoardCore({
      width: options.boardWidth ?? 800,
      height: options.boardHeight ?? 600,
    });
    const viewportCore = new ViewportCore({
      boardCore,
      viewportId: options.viewportId ?? "worker-viewport",
      width: options.width ?? 800,
      height: options.height ?? 600,
      postRenderFrame(message, transferList = []) {
        postedFrames.push({ message, transferList });
      },
      tiles: options.tiles,
    });

    createdViewports.push(viewportCore);
    return { boardCore, viewportCore, postedFrames };
  }

  test("构造后应初始化 chunkLoader 和 renderer", () => {
    const { viewportCore } = createViewportCoreContext();

    expect(viewportCore.chunkLoader).toBeDefined();
    expect(viewportCore.renderer).toBeDefined();
    expect(viewportCore.renderer._scheduler).toBeDefined();
    expect(viewportCore.origin).toEqual(new Vector(0, 0));
    expect(viewportCore.zoom).toBe(1);
    expect(viewportCore.getViewportScreenRect()).toEqual(
      new RectangleRange(0, 0, 800, 600),
    );
  });

  test("可见区块加载完成后应失效并请求新帧", () => {
    const { boardCore, viewportCore } = createViewportCoreContext();
    const invalidateSpy = jest.spyOn(
      viewportCore.renderer,
      "invalidateChunks",
    );
    const markDirtySpy = jest.spyOn(viewportCore, "markFrameDirty");

    const visibleChunk = boardCore.getChunkById(1);
    visibleChunk.isLoad = true;
    visibleChunk.isTempLoad = false;
    boardCore.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
      chunkId: 1,
    });

    expect(invalidateSpy).toHaveBeenCalledWith([visibleChunk]);
    expect(markDirtySpy).toHaveBeenCalled();

    invalidateSpy.mockClear();
    markDirtySpy.mockClear();

    const invisibleChunk = boardCore.getChunkById(1000);
    invisibleChunk.isLoad = true;
    invisibleChunk.isTempLoad = false;
    boardCore.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
      chunkId: 1000,
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(markDirtySpy).not.toHaveBeenCalled();
  });

  test("销毁后不再响应区块加载完成事件", () => {
    const { boardCore, viewportCore } = createViewportCoreContext();
    const invalidateSpy = jest.spyOn(
      viewportCore.renderer,
      "invalidateChunks",
    );

    viewportCore.destroy();
    createdViewports.pop();

    const chunk = boardCore.getChunkById(1);
    chunk.isLoad = true;
    chunk.isTempLoad = false;
    boardCore.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
      chunkId: 1,
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  test("onViewportChange 应触发缓存 / 输出刷新请求", () => {
    const { viewportCore } = createViewportCoreContext();
    const requestStaticSpy = jest.spyOn(
      viewportCore,
      "requestViewportStaticRefresh",
    );
    const requestActiveSpy = jest.spyOn(
      viewportCore,
      "requestViewportActiveRefresh",
    );

    const changed = viewportCore.onViewportChange({
      origin: { x: 120, y: 80 },
      zoom: 2,
    });

    expect(changed).toBe(true);
    expect(requestStaticSpy).toHaveBeenCalledTimes(1);
    expect(requestActiveSpy).toHaveBeenCalledTimes(1);
    expect(viewportCore.origin).toEqual(new Vector(120, 80));
    expect(viewportCore.zoom).toBe(2);
  });

  test("不传 tiles 时渲染器与原点量化取同一个默认值", () => {
    const { viewportCore } = createViewportCoreContext();

    // 渲染器默认启用 tile，量化判定必须一致，否则合成会退化为小数目标坐标
    expect(viewportCore.renderer.getTileDebugInfo().enabled).toBe(true);

    viewportCore.onViewportChange({
      origin: { x: 120.4, y: 80.6 },
      zoom: 1,
    });

    expect(viewportCore.origin).toEqual(new Vector(120, 81));
  });

  test("越界缩放被夹取到可用区间", () => {
    const { viewportCore } = createViewportCoreContext({ tiles: true });

    viewportCore.onViewportChange({ zoom: 0.001 });
    expect(viewportCore.zoom).toBeCloseTo(0.05, 12);

    viewportCore.onViewportChange({ zoom: 1000 });
    expect(viewportCore.zoom).toBeCloseTo(32, 12);
  });

  test("显式刷新与 force 变更都应结束缩放预览", () => {
    const { viewportCore } = createViewportCoreContext({ tiles: true });
    const commitSpy = jest.spyOn(viewportCore.renderer, "commitZoomPreview");

    // force 变更表示输入侧已收尾
    viewportCore.onViewportChange({
      origin: { x: 0, y: 0 },
      zoom: 1.2,
      force: true,
    });
    expect(commitSpy).toHaveBeenCalledTimes(1);

    // 显式 flush 同样表示这一帧必须清晰
    viewportCore.flushViewportRender();
    expect(commitSpy).toHaveBeenCalledTimes(2);
  });

  test("tile 模式下视口原点量化到整数", () => {
    const { viewportCore } = createViewportCoreContext({ tiles: true });

    viewportCore.onViewportChange({
      origin: { x: 120.4, y: 80.6 },
      zoom: 1,
    });

    // 小数目标坐标会被 canvas 实现自行 snap，导致 tile 内容相位偏移
    expect(viewportCore.origin).toEqual(new Vector(120, 81));
  });

  test("tile 模式把视口原点吸附到整数设备像素", () => {
    const { viewportCore } = createViewportCoreContext({ tiles: true });

    // 设备像素 = 世界坐标 × 缩放 × 设备倍率，2 倍缩放下吸附单位是半个世界单位
    viewportCore.onViewportChange({
      origin: { x: 120.4, y: 80.6 },
      zoom: 2,
    });

    const origin = viewportCore.origin;
    expect(origin.x * 2).toBe(Math.round(origin.x * 2));
    expect(origin.y * 2).toBe(Math.round(origin.y * 2));
    expect(Math.abs(origin.x - 120.4)).toBeLessThanOrEqual(0.25);
    expect(Math.abs(origin.y - 80.6)).toBeLessThanOrEqual(0.25);
  });

  test("非 tile 模式保留亚像素视口原点", () => {
    const { viewportCore } = createViewportCoreContext({ tiles: false });

    viewportCore.onViewportChange({
      origin: { x: 120.4, y: 80.6 },
      zoom: 2,
    });

    expect(viewportCore.origin).toEqual(new Vector(120.4, 80.6));
  });

  test("flushRenderFrame 应输出 render-frame 消息并将位图画回源 OffscreenCanvas", () => {
    const { viewportCore, postedFrames } = createViewportCoreContext();
    const liveCanvas = viewportCore.renderer.canvas;
    const liveBitmap = createNoopImageBitmap({ width: 800, height: 600 });
    const liveContext = {
      ...createNoopCanvasContext2D(),
      clearRect: jest.fn(),
      drawImage: jest.fn(),
    };

    liveCanvas.getContext = jest.fn(() => liveContext);
    liveCanvas.transferToImageBitmap = jest.fn(() => liveBitmap);

    viewportCore.requestRenderLayersRefresh();
    const flushed = viewportCore.flushRenderFrame();

    expect(flushed).toBe(true);
    expect(postedFrames).toHaveLength(1);
    expect(postedFrames[0].message).toEqual(
      expect.objectContaining({
        type: "render-frame",
        viewportId: "worker-viewport",
        frameId: 1,
        liveBitmap,
      }),
    );
    expect(postedFrames[0].transferList).toEqual([liveBitmap]);
    expect(liveContext.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
    expect(liveContext.drawImage).toHaveBeenCalledWith(liveBitmap, 0, 0);
  });

  test("零尺寸视口（浏览器布局就绪前）flushRenderFrame 不出帧不抛错", () => {
    const { viewportCore, postedFrames } = createViewportCoreContext({
      width: 0,
      height: 0,
    });
    const liveCanvas = viewportCore.renderer.canvas;
    liveCanvas.transferToImageBitmap = jest.fn(() => {
      throw new Error("0x0 canvas 不应触发 transferToImageBitmap");
    });

    viewportCore.requestRenderLayersRefresh();
    expect(viewportCore.flushRenderFrame()).toBe(false);
    expect(postedFrames).toHaveLength(0);
    expect(liveCanvas.transferToImageBitmap).not.toHaveBeenCalled();
  });

  test("worldToChunk 应按 BoardCore 的区块尺寸解析目标区块", () => {
    const { viewportCore } = createViewportCoreContext();

    expect(viewportCore.worldToChunk(new Vector(400, 300))).toEqual({
      chunkId: 1,
      x: 400,
      y: 300,
    });
    expect(viewportCore.worldToChunk(new Vector(1000, 300))).toEqual({
      chunkId: 2,
      x: 200,
      y: 300,
    });
    expect(viewportCore.worldToChunk(new Vector(-200, 150))).toEqual({
      chunkId: 6,
      x: 600,
      y: 150,
    });
  });

  test("flushRenderFrame 在活动层存在笔画对象时附带 activeStrokePointCounts", () => {
    const { boardCore, viewportCore, postedFrames } = createViewportCoreContext();
    const stroke = new StrokeObject(
      "demo/1",
      new Vector(10, 10),
      { color: "#ff0000", width: 2 },
      { points: [{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 12 }] },
    );
    boardCore.registerObjectInstance(stroke);
    boardCore.activeObjectManager.add(new Set([stroke]));
    viewportCore.markFrameDirty();

    expect(viewportCore.flushRenderFrame()).toBe(true);
    expect(postedFrames[0].message.activeStrokePointCounts).toEqual({
      "demo/1": 3,
    });
  });
});
