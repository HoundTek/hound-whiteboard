/**
 * @file tile 与 chunk 对齐的切分评估探针
 * @description 固定世界边长 tile（chunk 边长 × 2^k）与当前屏幕取档方案在各缩放下的块数、内存、平移与提交成本对比。
 * @author Zhou Chenyu
 */
import { createCanvas } from "@napi-rs/canvas";

globalThis.OffscreenCanvas = class {
  constructor(w, h) {
    const c = createCanvas(w, h);
    c.transferToImageBitmap = () => {
      const s = createCanvas(w, h);
      s.getContext("2d").drawImage(c, 0, 0);
      return s;
    };
    return c;
  }
};
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};

const { BoardCore } = await import("../../src/kernel/board/board-core.js");
const { ViewportCore } = await import("../../src/renderers/canvas/viewport-core.js");
const { StrokeObject } = await import("../../src/kernel/objects/stroke/stroke.js");
const { CircleObject } = await import("../../src/kernel/objects/graph/circle.js");
const { Vector } = await import("../../src/kernel/utils/math.js");
const { levelForZoom } = await import("../../src/renderers/canvas/tile-grid.js");

const W = 900;
const H = 700;
const DPR = 2;
const STROKES = 300;
const CHUNK_SIZE = 1024;

/**
 * 等待区块加载完成
 * @param {Object} viewport - 视口
 * @returns {Promise<void>}
 */
async function waitLoaded(viewport) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const chunks = viewport.chunkLoader.getLoadedChunks();
    if (chunks.length > 0 && chunks.every((chunk) => chunk.isLoad)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * 建立场景并测量
 * @param {{ zoom: number, worldTileSize: number | null }} options - 缩放与固定世界 tile 边长（null 表示当前屏幕取档）
 * @returns {Promise<Object>} 测量结果
 */
async function measure(options) {
  const { zoom, worldTileSize } = options;
  const boardCore = new BoardCore({ width: CHUNK_SIZE, height: CHUNK_SIZE });
  const rendererOptions = { tiles: true };
  if (worldTileSize !== null) {
    const level = levelForZoom(zoom);
    rendererOptions.tileSize = worldTileSize / 2 ** level;
  }
  const viewport = new ViewportCore({
    boardCore,
    viewportId: `align-${zoom}-${worldTileSize}`,
    width: W,
    height: H,
    postRenderFrame() {},
    devicePixelRatio: DPR,
    ...rendererOptions,
  });
  viewport.onViewportChange({
    origin: { x: 0, y: 0 },
    zoom,
    viewportSize: { width: W, height: H },
    force: true,
  });
  await waitLoaded(viewport);

  const renderer = viewport.renderer;
  const aom = boardCore.activeObjectManager;
  aom.renderHooks = {
    requestActiveRender(objects = []) {
      renderer.invalidateActiveObjects(objects);
      viewport.markFrameDirty();
    },
    requestStaticRender(chunks = []) {
      renderer.invalidateChunks(chunks);
      viewport.markFrameDirty();
    },
    requestStaticRenderForObjects(objects = [], chunks = [], previous) {
      renderer.invalidateCachedObjects(objects, { previousWorldRects: previous });
      viewport.markFrameDirty();
    },
    requestViewportRender() {
      viewport.markFrameDirty();
    },
  };

  for (let i = 0; i < STROKES; i++) {
    const points = [];
    for (let k = 0; k < 30; k++) points.push({ x: k * 3, y: Math.sin(k) * 18 });
    const stroke = new StrokeObject(
      i + 1,
      new Vector((i % 22) * 40, Math.floor(i / 22) * 40),
      { color: "#222", width: 3 },
      { points },
    );
    boardCore.registerObjectInstance(stroke);
    aom.add([stroke]);
    await aom.apply([stroke]);
  }
  viewport.flushRenderFrame();
  const info = renderer.getTileDebugInfo();

  const panStart = performance.now();
  viewport.onViewportChange({
    origin: { x: viewport.origin.x + 20, y: viewport.origin.y },
    zoom,
    viewportSize: { width: W, height: H },
  });
  viewport.flushRenderFrame();
  const panMs = performance.now() - panStart;

  const smallTimes = [];
  for (let i = 0; i < 10; i++) {
    const circle = new CircleObject(
      100000 + i,
      new Vector(100 + (i % 10) * 60, 120 + Math.floor(i / 10) * 120),
      { strokeColor: "#c0392b", fillColor: "rgba(192,57,43,0.22)", width: 3 },
    );
    circle.data.radius = 25;
    circle.calculateRectangle?.();
    boardCore.registerObjectInstance(circle);
    aom.add([circle]);
    const start = performance.now();
    await aom.apply([circle]);
    viewport.flushRenderFrame();
    smallTimes.push(performance.now() - start);
  }
  smallTimes.sort((a, b) => a - b);

  const longTimes = [];
  for (let i = 0; i < 6; i++) {
    const stroke = new StrokeObject(
      200000 + i,
      new Vector(120 + i * 10, 120),
      { color: "#c0392b", width: 3 },
      {
        points: [
          { x: 0, y: 0 },
          { x: 380, y: 220 },
          { x: 760, y: 480 },
        ],
      },
    );
    boardCore.registerObjectInstance(stroke);
    aom.add([stroke]);
    const start = performance.now();
    await aom.apply([stroke]);
    viewport.flushRenderFrame();
    longTimes.push(performance.now() - start);
  }
  longTimes.sort((a, b) => a - b);

  const loadedChunks = viewport.chunkLoader.getLoadedChunks();
  const targetChunk =
    loadedChunks.find((chunk) => chunk.x === 0 && chunk.y === 0) ??
    loadedChunks[0];
  const chunkTimes = [];
  let chunkRebuildDelta = 0;
  for (let i = 0; i < 6; i++) {
    const beforeRebuild = renderer.getTileDebugInfo().rebuildCount;
    const start = performance.now();
    renderer.invalidateChunks([targetChunk], []);
    viewport.markFrameDirty();
    viewport.flushRenderFrame();
    chunkTimes.push(performance.now() - start);
    chunkRebuildDelta = renderer.getTileDebugInfo().rebuildCount - beforeRebuild;
  }
  chunkTimes.sort((a, b) => a - b);

  const actualWorldTile =
    worldTileSize ?? renderer.getTileDebugInfo().tileSize * 2 ** levelForZoom(zoom);
  const tilesPerChunk = (CHUNK_SIZE / actualWorldTile) ** 2;
  const result = {
    zoom,
    scheme: worldTileSize === null ? "当前" : `对齐${worldTileSize}`,
    worldTile: actualWorldTile,
    tiles: info.tileCount,
    bytesMB: info.bytes / 1024 / 1024,
    panMs,
    smallCommitP50: smallTimes[Math.floor(smallTimes.length / 2)],
    longCommitP50: longTimes[Math.floor(longTimes.length / 2)],
    chunkReloadP50: chunkTimes[Math.floor(chunkTimes.length / 2)],
    chunkRebuildDelta,
    tilesPerChunk,
  };
  viewport.destroy?.();
  return result;
}

console.log(
  `视口 ${W}x${H} DPR=${DPR}，${STROKES} 笔，chunk=${CHUNK_SIZE}；提交为新增对象 p50，chunk 重载为强制重建该区块覆盖的 tile`,
);
console.log(
  "缩放 | 方案 | tile世界边长 | 块数 | 内存 | 平移 | 小对象提交 | 长跨块提交 | chunk重载 | 重载块数",
);
for (const zoom of [1, 0.5, 0.25, 0.1]) {
  const schemes = [null, 512, CHUNK_SIZE];
  for (const worldTileSize of schemes) {
    const result = await measure({ zoom, worldTileSize });
    console.log(
      `${String(result.zoom).padStart(4)} | ${result.scheme.padEnd(6)} | ${String(result.worldTile.toFixed(0)).padStart(12)} | ${String(result.tiles).padStart(4)} | ${result.bytesMB.toFixed(1).padStart(6)}MB | ${result.panMs.toFixed(2).padStart(5)}ms | ${result.smallCommitP50.toFixed(2).padStart(6)}ms | ${result.longCommitP50.toFixed(2).padStart(6)}ms | ${result.chunkReloadP50.toFixed(2).padStart(6)}ms | ${String(result.chunkRebuildDelta).padStart(8)}`,
    );
  }
}
process.exit(0);
