/**
 * @file CLI 板面渲染出图
 * @description 离线读取板文件，复用 ViewportRenderer 输出 PNG/JPEG/WebP；Node 侧以 @napi-rs/canvas 提供画布与 OffscreenCanvas 替身。
 * @module cli/render
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";
import { openBoardSession } from "./board-session.js";
import { resolveBoardPath } from "./board-path.js";
import { readEntry } from "./daemon-registry.js";
import { t } from "./i18n.js";
import { notFoundError, usageError } from "./errors.js";
import { ViewportRenderer } from "../renderers/canvas/viewport-renderer.js";
import { ChunkObjectManager } from "../kernel/chunk/chunk-object-manager.js";
import { RectangleRange } from "../kernel/range/index.js";

/** 单边最大输出像素，避免一次性分配过大位图 */
const MAX_RENDER_SIZE = 8192;
/** 默认背景色 */
const DEFAULT_BACKGROUND = "#ffffff";
/** 默认 JPEG/WebP 质量 */
const DEFAULT_QUALITY = 90;
/** 支持的输出格式 */
const RENDER_FORMATS = new Set(["png", "jpeg", "webp"]);

/**
 * 解析世界矩形
 * @param {string} text - "x,y,w,h" 文本
 * @returns {{left: number, top: number, width: number, height: number}} 世界矩形
 */
function parseRect(text) {
  if (typeof text !== "string" || text === "") {
    throw usageError(t("err.renderNeedRect"));
  }
  const [left, top, width, height] = String(text).split(",").map(Number);
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0
  ) {
    throw usageError(t("err.renderInvalidRect", { value: text }));
  }
  return { left, top, width, height };
}

/**
 * 解析缩放
 * @param {*} value - 标志值
 * @returns {number} 缩放因子
 */
function parseZoom(value) {
  if (value === undefined) return 1;
  if (typeof value !== "string" || value === "") {
    throw usageError(t("err.renderInvalidZoom", { value: String(value) }));
  }
  const zoom = Number(value);
  if (!Number.isFinite(zoom) || zoom <= 0) {
    throw usageError(t("err.renderInvalidZoom", { value }));
  }
  return zoom;
}

/**
 * 解析图片质量
 * @param {*} value - 标志值
 * @returns {number} 1–100 的质量
 */
function parseQuality(value) {
  if (value === undefined) return DEFAULT_QUALITY;
  if (typeof value !== "string" || value === "") {
    throw usageError(t("err.renderInvalidQuality", { value: String(value) }));
  }
  const quality = Number(value);
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw usageError(t("err.renderInvalidQuality", { value }));
  }
  return quality;
}

/**
 * 解析输出格式
 * @param {Object} flags - 标志
 * @returns {"png"|"jpeg"|"webp"} 输出格式
 */
function resolveFormat(flags) {
  let format = null;
  if (flags.format !== undefined) {
    if (typeof flags.format !== "string" || flags.format === "") {
      throw usageError(
        t("err.renderInvalidFormat", { value: String(flags.format) }),
      );
    }
    format = flags.format.toLowerCase();
  }
  if (format === null) {
    if (flags.out !== "-") {
      const extension = path.extname(String(flags.out)).toLowerCase();
      if (extension === ".jpg" || extension === ".jpeg") {
        format = "jpeg";
      } else if (extension === ".webp") {
        format = "webp";
      } else {
        format = "png";
      }
    } else {
      format = "png";
    }
  }
  if (format === "jpg") format = "jpeg";
  if (!RENDER_FORMATS.has(format)) {
    throw usageError(t("err.renderInvalidFormat", { value: format }));
  }
  return format;
}

/**
 * 解析背景
 * @param {*} value - 标志值
 * @returns {string} 背景色或 "transparent"
 */
function resolveBackground(value) {
  if (value === undefined) return DEFAULT_BACKGROUND;
  if (typeof value !== "string" || value === "") {
    throw usageError(
      t("err.renderInvalidBackground", { value: String(value) }),
    );
  }
  return value.toLowerCase() === "transparent" ? "transparent" : value;
}

/**
 * 解析输出路径
 * @param {Object} flags - 标志
 * @returns {string} 输出路径或 "-"
 */
function resolveOutput(flags) {
  if (typeof flags.out !== "string" || flags.out === "") {
    throw usageError(t("err.renderNeedOut"));
  }
  if (flags.out === "-" && flags.json === true) {
    throw usageError(t("err.renderStdoutJsonConflict"));
  }
  return flags.out;
}

/**
 * 解析板目录
 * @param {Object} flags - 标志
 * @returns {Promise<string>} 板目录绝对路径
 */
async function resolveTarget(flags) {
  const hasName = typeof flags.daemon === "string" && flags.daemon !== "";
  const hasPath = typeof flags.path === "string" && flags.path !== "";
  if (hasName && hasPath) {
    throw usageError(t("err.daemonPathConflict"));
  }
  if (!hasName && !hasPath) {
    throw usageError(
      t("err.renderNeedTarget", {
        name: t("ph.name"),
        boardDir: t("ph.boardDir"),
      }),
    );
  }
  if (hasName) {
    const desc = await readEntry(flags.daemon);
    if (desc === null) {
      throw notFoundError(t("err.daemonNotRunning", { name: flags.daemon }));
    }
    return desc.rootPath;
  }
  return resolveBoardPath(flags.path);
}

/**
 * 动态加载 Node canvas 模块
 * @returns {Promise<Object>} @napi-rs/canvas 模块
 */
async function loadCanvasModule() {
  try {
    return await import("@napi-rs/canvas");
  } catch (error) {
    throw new Error(
      t("err.renderDependency", {
        message: error?.message ?? String(error),
      }),
    );
  }
}

/**
 * 临时安装 Node canvas 全局替身
 * @param {Function} createCanvas - @napi-rs/canvas 的 createCanvas
 * @param {Function} Path2D - @napi-rs/canvas 的 Path2D
 * @returns {{restore: Function}} 恢复函数
 */
function installCanvasGlobals(createCanvas, Path2D) {
  const previousOffscreenCanvas = globalThis.OffscreenCanvas;
  const previousPath2D = globalThis.Path2D;

  /**
   * OffscreenCanvas 替身
   * @param {number} width - 宽度
   * @param {number} height - 高度
   * @returns {Object} @napi-rs/canvas 画布
   */
  function NodeOffscreenCanvas(width, height) {
    return createCanvas(width, height);
  }

  globalThis.OffscreenCanvas = NodeOffscreenCanvas;
  globalThis.Path2D = Path2D;

  return {
    restore() {
      if (previousOffscreenCanvas === undefined) {
        delete globalThis.OffscreenCanvas;
      } else {
        globalThis.OffscreenCanvas = previousOffscreenCanvas;
      }
      if (previousPath2D === undefined) {
        delete globalThis.Path2D;
      } else {
        globalThis.Path2D = previousPath2D;
      }
    },
  };
}

/**
 * 构造渲染器所需的视口适配器
 * @param {Object} boardCore - BoardCore
 * @param {Object} geometry - 取景几何
 * @param {{left: number, top: number, width: number, height: number}} geometry.rect - 世界矩形
 * @param {number} geometry.zoom - 缩放
 * @param {number} geometry.width - 输出宽度
 * @param {number} geometry.height - 输出高度
 * @returns {Object} ViewportLike 适配器
 */
function createExportViewport(boardCore, { rect, zoom, width, height }) {
  const origin = { x: rect.left, y: rect.top };
  return {
    board: boardCore,
    origin,
    zoom,
    chunkWidth: boardCore.width,
    chunkHeight: boardCore.height,
    chunkLoader: {
      /**
       * 返回当前已加载区块
       * @returns {Object[]} chunk 实例
       */
      getLoadedChunks() {
        return [...boardCore.chunkLoaded.values()]
          .map((entry) => entry.chunk)
          .filter(Boolean);
      },
    },
    /**
     * 视口屏幕矩形
     * @returns {RectangleRange} 屏幕矩形
     */
    getViewportScreenRect() {
      return new RectangleRange(0, 0, width, height);
    },
    /**
     * 视口世界矩形
     * @returns {RectangleRange} 世界矩形
     */
    getViewportWorldRect() {
      return new RectangleRange(origin.x, origin.y, width / zoom, height / zoom);
    },
    /**
     * 世界矩形转屏幕矩形
     * @param {Object} worldRect - 世界矩形
     * @returns {RectangleRange} 屏幕矩形
     */
    worldRectToScreenRect(worldRect) {
      return new RectangleRange(
        (worldRect.left - origin.x) * zoom,
        (worldRect.top - origin.y) * zoom,
        worldRect.width * zoom,
        worldRect.height * zoom,
      );
    },
    /** 出图不需要帧调度 */
    markFrameDirty() {},
  };
}

/**
 * 填充背景
 * @param {Object} canvas - 输出画布
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @param {string} background - 背景色
 * @returns {void}
 */
function fillBackground(canvas, width, height, background) {
  if (background === "transparent") return;
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

/**
 * 编码画布
 * @param {Object} canvas - 输出画布
 * @param {"png"|"jpeg"|"webp"} format - 格式
 * @param {number} quality - 质量（1–100）
 * @returns {Buffer} 图片数据
 */
function encodeCanvas(canvas, format, quality) {
  if (format === "png") {
    return canvas.toBuffer("image/png");
  }
  const mime = format === "jpeg" ? "image/jpeg" : "image/webp";
  return canvas.toBuffer(mime, quality / 100);
}

/**
 * 渲染板面为图片缓冲区
 * @param {string} rootPath - 板目录
 * @param {Object} options - 渲染选项
 * @param {{left: number, top: number, width: number, height: number}} options.rect - 世界矩形
 * @param {number} options.zoom - 缩放
 * @param {number} options.width - 输出宽度
 * @param {number} options.height - 输出高度
 * @param {string} options.background - 背景色或 transparent
 * @param {"png"|"jpeg"|"webp"} options.format - 格式
 * @param {number} options.quality - 质量
 * @returns {Promise<{buffer: Buffer, width: number, height: number}>} 图片数据
 */
async function renderBoardToBuffer(rootPath, options) {
  const session = await openBoardSession(rootPath, {
    create: false,
    source: "cli",
    writeMeta: false,
  });
  let release = null;
  try {
    const boardCore = session.boardCore;
    const worldRect = new RectangleRange(
      options.rect.left,
      options.rect.top,
      options.rect.width,
      options.rect.height,
    );
    const coveredChunks = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      worldRect,
      boardCore.width,
      boardCore.height,
    );
    release = await boardCore.ensureChunksResident(
      [...coveredChunks],
      "cli-render",
    );

    const canvasModule = await loadCanvasModule();
    const globals = installCanvasGlobals(
      canvasModule.createCanvas,
      canvasModule.Path2D,
    );
    try {
      const canvas = canvasModule.createCanvas(options.width, options.height);
      const viewport = createExportViewport(boardCore, {
        ...options,
        rect: worldRect,
      });
      const renderer = new ViewportRenderer(
        viewport,
        boardCore.activeObjectManager,
        {
          canvas,
          tiles: false,
          devicePixelRatio: 1,
        },
      );
      renderer.flush();
      fillBackground(canvas, options.width, options.height, options.background);
      return {
        buffer: encodeCanvas(canvas, options.format, options.quality),
        width: options.width,
        height: options.height,
      };
    } finally {
      globals.restore();
    }
  } finally {
    release?.();
    await session.close();
  }
}

/**
 * render 命令：离线渲染板面图片
 * @param {Object} flags - 标志（path、daemon、rect、zoom、out、background、format、quality、json）
 * @returns {Promise<void>}
 *
 * @description
 * 输出尺寸由 `--rect` 与 `--zoom` 共同决定：ceil(width*zoom) × ceil(height*zoom)。
 * 只渲染已提交静态图；不读取 AOM 当前选中或未提交状态。
 */
async function cmdRender(flags) {
  const out = resolveOutput(flags);
  const rect = parseRect(flags.rect);
  const zoom = parseZoom(flags.zoom);
  const format = resolveFormat(flags);
  const quality = parseQuality(flags.quality);
  const background = resolveBackground(flags.background);
  if (format === "jpeg" && background === "transparent") {
    throw usageError(t("err.renderTransparentJpeg"));
  }
  const width = Math.ceil(rect.width * zoom);
  const height = Math.ceil(rect.height * zoom);
  if (width > MAX_RENDER_SIZE || height > MAX_RENDER_SIZE) {
    throw usageError(
      t("err.renderSizeTooLarge", {
        width,
        height,
        max: MAX_RENDER_SIZE,
      }),
    );
  }
  const rootPath = await resolveTarget(flags);
  const result = await renderBoardToBuffer(rootPath, {
    rect,
    zoom,
    width,
    height,
    background,
    format,
    quality,
  });

  if (out === "-") {
    process.stdout.write(result.buffer);
    return;
  }
  const resolvedOut = path.resolve(out);
  await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
  await fs.writeFile(resolvedOut, result.buffer);
  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          out,
          format,
          width,
          height,
          worldRect: rect,
          zoom,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    t("out.rendered", {
      file: out,
      width,
      height,
      format,
    }),
  );
}

export { cmdRender, renderBoardToBuffer };
