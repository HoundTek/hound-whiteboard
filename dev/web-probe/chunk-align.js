/**
 * @file 浏览器端 tile 与 chunk 对齐探针
 * @description 在真机原生画布上对比当前屏幕取档与固定 chunk 对齐 tile 的块数、内存、平移、小对象提交、长跨块笔迹提交和 chunk 重载成本。
 * @author Zhou Chenyu
 */

import { BoardCore } from "../../src/kernel/board/board-core.js";
import { ViewportCore } from "../../src/renderers/canvas/viewport-core.js";
import { StrokeObject } from "../../src/kernel/objects/stroke/stroke.js";
import { CircleObject } from "../../src/kernel/objects/graph/circle.js";
import { Vector } from "../../src/kernel/utils/math.js";
import { levelForZoom } from "../../src/renderers/canvas/tile-grid.js";
import {
  installRenderHooks,
  measureStats,
  syncRaster,
} from "../probes/scenarios.js";

/**
 * 探针视口尺寸（CSS 像素）
 * @type {{ width: number, height: number }}
 */
export const VIEWPORT = Object.freeze({ width: 900, height: 700 });

/**
 * 区块世界边长
 * @type {number}
 */
const CHUNK_SIZE = 1024;

/**
 * 夹具笔迹数
 * @type {number}
 */
const STROKE_COUNT = 300;

/**
 * 每笔点数
 * @type {number}
 */
const POINTS_PER_STROKE = 30;

/**
 * 测量采样配置
 * @type {{ samples: number, warmup: number }}
 */
const SAMPLES = Object.freeze({ samples: 9, warmup: 2 });

/**
 * 等待一帧
 * @param {number} ms - 毫秒
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 建立单个方案的夹具
 * @param {{ zoom: number, worldTileSize: number | null }} options - 缩放与固定世界 tile 边长
 * @returns {Promise<Object>} 夹具
 */
async function createFixture(options) {
  const { zoom, worldTileSize } = options;
  const devicePixelRatio = window.devicePixelRatio || 1;
  const boardCore = new BoardCore({ width: CHUNK_SIZE, height: CHUNK_SIZE });
  const rendererOptions = {
    tiles: true,
    devicePixelRatio,
  };
  if (worldTileSize !== null) {
    const level = levelForZoom(zoom);
    rendererOptions.tileSize = worldTileSize / 2 ** level;
  }
  const viewport = new ViewportCore({
    boardCore,
    viewportId: `chunk-align-${zoom}-${worldTileSize ?? "current"}`,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    postRenderFrame() {},
    ...rendererOptions,
  });
  viewport.onViewportChange({
    origin: { x: 0, y: 0 },
    zoom,
    viewportSize: VIEWPORT,
    force: true,
  });
  await sleep(30);
  installRenderHooks(viewport, boardCore);

  const scale = 1 / zoom;
  const aom = boardCore.activeObjectManager;
  const strokes = [];
  for (let i = 0; i < STROKE_COUNT; i++) {
    const points = [];
    for (let k = 0; k < POINTS_PER_STROKE; k++) {
      points.push({
        x: (k * 3) * scale,
        y: Math.sin(k) * 18 * scale,
      });
    }
    const stroke = new StrokeObject(
      i + 1,
      new Vector((i % 22) * 40 * scale, Math.floor(i / 22) * 40 * scale),
      { color: "#222", width: 3 * scale },
      { points },
    );
    boardCore.registerObjectInstance(stroke);
    strokes.push(stroke);
  }
  aom.add(strokes);
  await aom.apply(strokes);

  viewport.flushRenderFrame();
  await sleep(80);
  viewport.flushRenderFrame();
  syncRaster(viewport.renderer);

  return { viewport, renderer: viewport.renderer, boardCore, aom, zoom, scale };
}

/**
 * 测量单个方案
 * @param {{ key: string, label: string, worldTileSize: number | null, zoom: number }} scheme - 方案
 * @returns {Promise<{ row: Object, canvas: Object }>} 结果行与输出画布
 */
async function measureScheme(scheme) {
  const fixture = await createFixture(scheme);
  const { viewport, renderer, boardCore, aom, zoom, scale } = fixture;
  try {
    const info = renderer.getTileDebugInfo();
    const actualWorldTile =
      scheme.worldTileSize ??
      renderer.getTileDebugInfo().tileSize * 2 ** levelForZoom(zoom);

    const loadedChunks = viewport.chunkLoader.getLoadedChunks();
    const targetChunk =
      loadedChunks.find((chunk) => chunk.x === 0 && chunk.y === 0) ??
      loadedChunks[0];
    let chunkRebuildDelta = 0;
    const chunkReload = await measureStats(
      () => {
        const before = renderer.getTileDebugInfo().rebuildCount;
        renderer.invalidateChunks([targetChunk], []);
        viewport.markFrameDirty();
        viewport.flushRenderFrame();
        syncRaster(renderer);
        chunkRebuildDelta =
          renderer.getTileDebugInfo().rebuildCount - before;
      },
      { samples: 5, warmup: 1 },
    );

    let offset = 0;
    const pan = await measureStats(
      () => {
        offset += 7;
        viewport.onViewportChange({
          origin: { x: offset, y: offset },
          zoom,
          viewportSize: VIEWPORT,
        });
        viewport.flushRenderFrame();
        syncRaster(renderer);
      },
      SAMPLES,
    );

    let nextId = STROKE_COUNT + 1;
    const smallCommit = await measureStats(
      async () => {
        const index = nextId - STROKE_COUNT - 1;
        const circle = new CircleObject(
          nextId++,
          new Vector(
            (100 + (index % 10) * 60) * scale,
            (120 + (Math.floor(index / 10) % 4) * 120) * scale,
          ),
          {
            strokeColor: "#c0392b",
            fillColor: "rgba(192,57,43,0.22)",
            strokeWidth: 3 * scale,
          },
        );
        circle.data.radius = 25 * scale;
        circle.calculateRectangle?.();
        boardCore.registerObjectInstance(circle);
        aom.add([circle]);
        await aom.apply([circle]);
        viewport.flushRenderFrame();
        syncRaster(renderer);
      },
      { samples: 8, warmup: 2 },
    );

    const longCommit = await measureStats(
      async () => {
        const index = nextId++;
        const stroke = new StrokeObject(
          index,
          new Vector((120 + (index % 5) * 12) * scale, 120 * scale),
          { color: "#c0392b", width: 3 * scale },
          {
            points: [
              { x: 0, y: 0 },
              { x: 380 * scale, y: 220 * scale },
              { x: 760 * scale, y: 480 * scale },
            ],
          },
        );
        boardCore.registerObjectInstance(stroke);
        aom.add([stroke]);
        await aom.apply([stroke]);
        viewport.flushRenderFrame();
        syncRaster(renderer);
      },
      { samples: 5, warmup: 1 },
    );

    const result = {
      scheme: scheme.label,
      key: scheme.key,
      zoom,
      worldTile: actualWorldTile,
      tiles: info.tileCount,
      bytes: info.bytes,
      pan,
      smallCommit,
      longCommit,
      chunkReload,
      chunkRebuildDelta,
    };
    return { row: result, canvas: renderer.canvas };
  } finally {
    viewport.destroy?.();
  }
}

/**
 * 运行 chunk 对齐探针
 * @param {{ onRow?: (row: Object) => void, zoom?: number, scheme?: string }} [options={}] - 运行选项
 * @description `scheme` 只跑指定方案（current / align512 / align1024），便于在 Safari 用独立页面排除前一个方案的显存干扰。
 * @returns {Promise<{ rows: Array<Object>, canvas: Object, zoom: number }>} 结果
 */
export async function runChunkAlign(options = {}) {
  const zoom = options.zoom ?? 1;
  const allSchemes = [
    { key: "current", label: "当前", worldTileSize: null, zoom },
    { key: "align512", label: "对齐512", worldTileSize: 512, zoom },
    { key: "align1024", label: "对齐1024", worldTileSize: CHUNK_SIZE, zoom },
  ];
  const schemes = options.scheme
    ? allSchemes.filter((item) => item.key === options.scheme)
    : allSchemes;
  if (schemes.length === 0) {
    throw new Error(`未知 scheme: ${options.scheme}`);
  }
  const rows = [];
  let canvas = null;
  for (const scheme of schemes) {
    const { row, canvas: schemeCanvas } = await measureScheme(scheme);
    canvas = schemeCanvas;
    rows.push(row);
    options.onRow?.(row);
    // 方案之间留出释放时间，减少前一个方案的画布占用影响后续读数
    await sleep(150);
  }
  return { rows, canvas, zoom };
}
