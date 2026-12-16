/**
 * @file 世界空间 tile 缓存
 * @description 以固定世界尺寸切分位图缓存，平移只重新合成而不重新光栅化。
 * @module canvas/tile-cache
 * @author Zhou Chenyu
 */

import { intersectsRanges, RectangleRange } from "../../kernel/range/index.js";
import {
  levelForChunk,
  levelForZoom,
  tileDeviceRect,
  tileRangeForWorldRectBySize,
  tileWorldRectBySize,
  tileWorldSize,
} from "./tile-grid.js";

/**
 * 单块 tile 允许的局部脏区数量上限
 * @description 超过后把已有脏区合并成一个包围矩形继续局部重绘，避免逐个裁剪重绘反复遍历，
 * 也避免大 tile 因多个邻接对象失效退化成整块重画。
 */
const MAX_TILE_DIRTY_RECTS = 8;

/**
 * 默认 tile 屏幕基准边长（CSS 像素）
 * @description
 * 对齐 chunk 网格时作为目标屏幕边长：tile 世界边长取 chunk 边长 × 2^k，
 * 使 tile 屏幕边长落在 `[基准, 2 × 基准)`。显式传入 `tileSize` 时则作为固定方格基准。
 * @type {number}
 */
const DEFAULT_TILE_SIZE = 256;

/**
 * 默认 tile 缓存字节预算
 * @description 超预算按最近最少使用逐出。多层缓存的总额度由调用方统一控制。
 * @type {number}
 */
const DEFAULT_TILE_BUDGET_BYTES = 64 * 1024 * 1024;

/**
 * 单块 tile 记录
 * @typedef {Object} TileEntry
 * @property {string} key - tile 键
 * @property {number} tx - 横向 tile 序号
 * @property {number} ty - 纵向 tile 序号
 * @property {number} worldX - 世界左边界
 * @property {number} worldY - 世界上边界
 * @property {RectangleRange} worldRect - 世界范围
 * @property {OffscreenCanvas | HTMLCanvasElement} canvas - 位图画布
 * @property {boolean} dirty - 是否需要整块重新光栅化
 * @property {RectangleRange[]} dirtyRects - 需要局部重绘的世界矩形
 */

/**
 * 世界空间 tile 存储
 * @description
 * 只负责 tile 的键值、覆盖范围、失效标记与逐出，不做任何绘制。
 * tile 按世界坐标对齐，与视口位置无关，因此平移不会改变 tile 内容，
 * 只有内容变化（对象提交、擦除、区块装卸载）才需要标记失效。
 * 新建 tile 一律为脏，由调用方决定何时重建。
 *
 * @class
 */
class TileStore {
  /**
   * tile 基准边长配置（显式 `tileSize` 为固定方格基准，对齐模式下为目标屏幕边长）
   * @type {number}
   */
  tileSize;

  /**
   * chunk 世界宽度；仅对齐 chunk 网格时非零
   * @type {number}
   */
  chunkWidth = 0;

  /**
   * chunk 世界高度；仅对齐 chunk 网格时非零
   * @type {number}
   */
  chunkHeight = 0;

  /**
   * 当前层级下单块 tile 的世界宽度
   * @type {number}
   */
  tileWidth = 0;

  /**
   * 当前层级下单块 tile 的世界高度
   * @type {number}
   */
  tileHeight = 0;

  /**
   * 当前横向层级，决定列间距
   * @type {number}
   */
  levelX = 0;

  /**
   * 当前纵向层级，决定行间距
   * @type {number}
   */
  levelY = 0;

  /**
   * 是否按 chunk 网格派生 tile 尺寸
   * @type {boolean}
   * @private
   */
  #chunkAligned;

  /**
   * tile 画布工厂
   * @type {(width: number, height: number) => OffscreenCanvas | HTMLCanvasElement}
   * @private
   */
  #createCanvas;

  /**
   * 已分配字节数
   * @type {number}
   * @private
   */
  #usedBytes = 0;

  /**
   * tile 位图像素相对世界单位的倍率
   * @description
   * 高分屏下 tile 必须按设备像素分配位图，否则合成到高位图输出时会被放大，
   * 描边发虚。tile 世界边长按当前层级换算，位图尺寸 = 世界边长 × zoom × deviceScale。
   * @type {number}
   */
  deviceScale;

  /**
   * tile 缓存字节预算
   * @description 实际占用超过预算时按最近最少使用逐出 tile。
   * @type {number}
   */
  maxBytes;

  /**
   * 当前位图对应的缩放倍率
   * @description 像素内容是缩放的连续函数，倍率一变整片 tile 都不能再用。
   * @type {number}
   */
  zoom = 1;

  /**
   * 当前横向层级，兼容旧调用方；与 `levelX` 相同
   * @description 矩形 tile 的纵向层级见 `levelY`。
   * @type {number}
   */
  level = 0;

  /**
   * 已分配的 tile
   * @type {Map<string, TileEntry>}
   * @private
   */
  #tiles = new Map();

  /**
   * 累计重建次数
   * @description 由外部在重建后调用 markRebuilt 累加，用于验证平移是否零重绘。
   * @type {number}
   */
  rebuildCount = 0;

  /**
   * @param {{ tileSize?: number, chunkWidth?: number, chunkHeight?: number, deviceScale?: number, createCanvas?: (width: number, height: number) => OffscreenCanvas | HTMLCanvasElement }} [options={}] - 配置项
   * @description
   * 显式传入 `tileSize` 时沿用固定方格网格（按屏幕基准取档）；
   * 省略 `tileSize` 并提供正数 `chunkWidth` / `chunkHeight` 时，tile 世界边长由
   * chunk 边长 × 2^k 派生，屏幕边长落在 `[tileSize, 2 × tileSize)`（默认 256）。
   */
  constructor(options = {}) {
    const chunkWidth =
      Number.isFinite(options.chunkWidth) && options.chunkWidth > 0
        ? options.chunkWidth
        : 0;
    const chunkHeight =
      Number.isFinite(options.chunkHeight) && options.chunkHeight > 0
        ? options.chunkHeight
        : 0;
    this.#chunkAligned =
      options.tileSize === undefined && chunkWidth > 0 && chunkHeight > 0;
    this.chunkWidth = this.#chunkAligned ? chunkWidth : 0;
    this.chunkHeight = this.#chunkAligned ? chunkHeight : 0;
    this.tileSize = options.tileSize ?? DEFAULT_TILE_SIZE;
    const scale = options.deviceScale;
    this.deviceScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    this.#createCanvas =
      options.createCanvas ??
      ((width, height) => new OffscreenCanvas(width, height));
    this.maxBytes = options.maxBytes ?? DEFAULT_TILE_BUDGET_BYTES;
    this.#applyTileGeometry(this.zoom);
  }

  /**
   * 当前已分配的字节数
   * @description 按位图边长与每像素 4 字节计，是缓存内存的真实占用。
   * @type {number}
   */
  get usedBytes() {
    return this.#usedBytes;
  }

  /**
   * 单块 tile 的标称位图宽度（设备像素）
   * @description 实际位图按每块取整后的屏幕矩形分配，与标称值最多相差 1 像素。
   * @type {number}
   */
  get bitmapSize() {
    return this.bitmapWidth;
  }

  /**
   * 单块 tile 的标称位图宽度（设备像素）
   * @type {number}
   */
  get bitmapWidth() {
    return Math.max(1, Math.round(this.screenWidthDevice));
  }

  /**
   * 单块 tile 的标称位图高度（设备像素）
   * @type {number}
   */
  get bitmapHeight() {
    return Math.max(1, Math.round(this.screenHeightDevice));
  }

  /**
   * 已分配的 tile 数量
   * @type {number}
   */
  get size() {
    return this.#tiles.size;
  }

  /**
   * 读取当前层全部 tile
   * @description 多层预览需要遍历非当前层的已缓存 tile；返回快照数组，避免调用方边遍历边逐出。
   * @returns {TileEntry[]} tile 列表
   */
  getTiles() {
    return [...this.#tiles.values()];
  }

  /**
   * 计算 tile 键
   * @param {number} tx - 横向 tile 序号
   * @param {number} ty - 纵向 tile 序号
   * @returns {string}
   */
  key(tx, ty) {
    return this.levelX === this.levelY
      ? `${this.levelX}:${tx},${ty}`
      : `${this.levelX},${this.levelY}:${tx},${ty}`;
  }

  /**
   * 计算覆盖世界矩形所需的 tile 序号范围
   * @param {RectangleRange | Object} rect - 世界矩形
   * @returns {{ minTx: number, minTy: number, maxTx: number, maxTy: number } | undefined}
   */
  rangeForWorldRect(rect) {
    const normalized = RectangleRange.fromRectLike(rect);
    if (!normalized) return undefined;
    const range = tileRangeForWorldRectBySize(
      {
        left: normalized.left,
        top: normalized.top,
        right: normalized.left + normalized.width,
        bottom: normalized.top + normalized.height,
      },
      this.tileWidth,
      this.tileHeight,
    );
    return {
      minTx: range.minIx,
      minTy: range.minIy,
      maxTx: range.maxIx,
      maxTy: range.maxIy,
    };
  }

  /**
   * 单块屏幕宽度（设备像素）
   * @type {number}
   */
  get screenWidthDevice() {
    return this.tileWidth * this.zoom * this.deviceScale;
  }

  /**
   * 单块屏幕高度（设备像素）
   * @type {number}
   */
  get screenHeightDevice() {
    return this.tileHeight * this.zoom * this.deviceScale;
  }

  /**
   * 单块屏幕宽度（设备像素），兼容旧调用方；高度见 `screenHeightDevice`
   * @type {number}
   */
  get screenSizeDevice() {
    return this.screenWidthDevice;
  }

  /**
   * 同步栅格化参数，参数变化时丢弃全部 tile
   * @description 像素内容取决于缩放与设备倍率，两者任一变化都必须重新光栅化。
   * @param {number} zoom - 缩放倍率
   * @param {number} deviceScale - 设备像素倍率
   * @returns {boolean} 是否发生了失效
   */
  setRasterScale(zoom, deviceScale) {
    const nextZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const nextScale =
      Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
    if (nextZoom === this.zoom && nextScale === this.deviceScale) return false;
    this.zoom = nextZoom;
    this.deviceScale = nextScale;
    this.#applyTileGeometry(nextZoom);
    this.clear();
    return true;
  }

  /**
   * 计算单块 tile 的屏幕矩形（设备像素）
   * @param {number} tx - 横向块序号
   * @param {number} ty - 纵向块序号
   * @returns {{ left: number, top: number, width: number, height: number }} 屏幕矩形
   */
  deviceRect(tx, ty) {
    return tileDeviceRect(
      tx,
      ty,
      this.screenWidthDevice,
      { x: 0, y: 0 },
      this.screenHeightDevice,
    );
  }

  /**
   * 确保世界矩形被 tile 覆盖，返回这些 tile
   * @description 缺失的 tile 会被创建并标记为脏，已存在的 tile 保持原失效状态。
   * @param {RectangleRange | Object} worldRect - 需要覆盖的世界矩形
   * @returns {TileEntry[]}
   */
  ensure(worldRect) {
    const range = this.rangeForWorldRect(worldRect);
    if (!range) return [];

    const result = [];
    for (let ty = range.minTy; ty <= range.maxTy; ty++) {
      for (let tx = range.minTx; tx <= range.maxTx; tx++) {
        const key = this.key(tx, ty);
        let tile = this.#tiles.get(key);
        if (!tile) {
          tile = this.#createTile(tx, ty);
          this.#tiles.set(key, tile);
          this.#usedBytes += tile.bytes;
        } else {
          this.touch(tile);
        }
        result.push(tile);
      }
    }
    return result;
  }

  /**
   * 按世界矩形标记相关 tile 为脏
   * @description
   * 变化矩形完整落在一个 tile 内时记录局部脏区，只重绘块内针对该区域裁剪的一小块；
   * 跨 tile 的矩形直接标整块重建，避免把穿过脏区边界的对象按裁剪后的形状重画。
   * 尚未创建的 tile 无需标记，创建时即为整块脏。
   * @param {RectangleRange | Object} worldRect - 内容发生变化的世界矩形
   * @returns {number} 被标记的 tile 数量
   */
  markDirtyWorldRect(worldRect) {
    const rect = RectangleRange.fromRectLike(worldRect);
    if (!rect) return 0;

    const range = this.rangeForWorldRect(rect);
    if (!range) return 0;
    const singleTile =
      range.minTx === range.maxTx && range.minTy === range.maxTy;
    let marked = 0;
    for (let ty = range.minTy; ty <= range.maxTy; ty++) {
      for (let tx = range.minTx; tx <= range.maxTx; tx++) {
        const tile = this.#tiles.get(this.key(tx, ty));
        if (!tile || tile.dirty) continue;
        if (singleTile) {
          tile.dirtyRects.push(rect);
          if (tile.dirtyRects.length > MAX_TILE_DIRTY_RECTS) {
            const merged = tile.dirtyRects.reduce((acc, dirtyRect) =>
              acc ? acc.union(dirtyRect) : RectangleRange.from(dirtyRect),
            null);
            tile.dirtyRects.length = 0;
            if (merged) tile.dirtyRects.push(merged);
          }
        } else {
          tile.dirty = true;
          tile.dirtyRects.length = 0;
        }
        marked++;
      }
    }
    return marked;
  }

  /**
   * 标记所有 tile 为脏
   * @returns {number} 被标记的 tile 数量
   */
  markAllDirty() {
    let marked = 0;
    for (const tile of this.#tiles.values()) {
      if (tile.dirty) continue;
      tile.dirty = true;
      tile.dirtyRects.length = 0;
      marked++;
    }
    return marked;
  }

  /**
   * 判断 tile 是否需要重绘
   * @param {TileEntry} tile - 目标 tile
   * @returns {boolean} 整块脏或存在局部脏区
   */
  isDirty(tile) {
    return tile.dirty || tile.dirtyRects.length > 0;
  }

  /**
   * 标记 tile 为最近使用
   * @description Map 按插入顺序迭代，删后重插即可把它移到队尾。
   * @param {TileEntry} tile - 被访问的 tile
   */
  touch(tile) {
    if (!tile) return;
    this.#tiles.delete(tile.key);
    this.#tiles.set(tile.key, tile);
  }

  /**
   * 按字节预算逐出最近最少使用的 tile
   * @description
   * 只按最近使用时间逐出，不按屏幕位置：多档缩放共用一个预算时，
   * 空间规则会把刚离开但马上要回来的档位扔掉。
   * @returns {number} 被逐出的 tile 数量
   */
  evictToBudget() {
    let evicted = 0;
    for (const [key, tile] of this.#tiles) {
      if (this.#usedBytes <= this.maxBytes) break;
      this.#tiles.delete(key);
      this.#usedBytes -= tile.bytes;
      evicted++;
    }
    return evicted;
  }

  /**
   * 记录一次 tile 重建并清除脏标记
   * @param {TileEntry} tile - 已重建的 tile
   */
  markRebuilt(tile) {
    tile.dirty = false;
    tile.dirtyRects.length = 0;
    this.rebuildCount++;
  }

  /**
   * 统计当前脏 tile 数量
   * @returns {number}
   */
  countDirty() {
    let count = 0;
    for (const tile of this.#tiles.values()) {
      if (this.isDirty(tile)) count++;
    }
    return count;
  }

  /**
   * 清空全部 tile
   */
  clear() {
    this.#tiles.clear();
    this.#usedBytes = 0;
  }

  /**
   * 按当前缩放与层级更新 tile 世界边长
   * @param {number} zoom - 缩放倍率
   * @returns {void}
   * @private
   */
  #applyTileGeometry(zoom) {
    if (this.#chunkAligned) {
      this.levelX = levelForChunk(zoom, this.chunkWidth, this.tileSize);
      this.levelY = levelForChunk(zoom, this.chunkHeight, this.tileSize);
      this.tileWidth = tileWorldSize(this.levelX, this.chunkWidth);
      this.tileHeight = tileWorldSize(this.levelY, this.chunkHeight);
    } else {
      const level = levelForZoom(zoom);
      this.levelX = level;
      this.levelY = level;
      this.tileWidth = tileWorldSize(level, this.tileSize);
      this.tileHeight = this.tileWidth;
    }
    this.level = this.levelX;
  }

  /**
   * 创建单块 tile
   * @param {number} tx - 横向 tile 序号
   * @param {number} ty - 纵向 tile 序号
   * @returns {TileEntry}
   * @private
   */
  #createTile(tx, ty) {
    const world = tileWorldRectBySize(
      tx,
      ty,
      this.tileWidth,
      this.tileHeight,
    );
    const rect = this.deviceRect(tx, ty);
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return {
      key: this.key(tx, ty),
      tx,
      ty,
      level: this.level,
      levelX: this.levelX,
      levelY: this.levelY,
      worldX: world.left,
      worldY: world.top,
      worldRect: new RectangleRange(
        world.left,
        world.top,
        world.width,
        world.height,
      ),
      boundaryLeft: rect.left,
      boundaryTop: rect.top,
      deviceRect: { width, height },
      canvas: this.#createCanvas(width, height),
      bytes: width * height * 4,
      dirty: true,
      dirtyRects: [],
    };
  }
}

export { TileStore, DEFAULT_TILE_SIZE, DEFAULT_TILE_BUDGET_BYTES };
