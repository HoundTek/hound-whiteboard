/**
 * @file 视口 Tile 渲染与多层缓存管线
 * @description
 * 管理视口渲染器的多层世界空间 TileStore、脏区标记、局部重绘、增量预建与合成上屏。
 * @module canvas/tile-pipeline
 * @author Zhou Chenyu
 */

import {
  RASTERIZATION_SCREEN_PADDING,
  expandRectForClear,
} from "./renderer.js";
import { BasicObject } from "../../kernel/objects/basic-obj.js";
import { RectangleRange } from "../../kernel/range/rectangle.js";
import { intersectsRanges } from "../../kernel/range/index.js";
import {
  TileStore,
  DEFAULT_TILE_SIZE,
  DEFAULT_TILE_BUDGET_BYTES,
} from "./tile-cache.js";
import {
  tileBoundaryDevice,
  tileContentOrigin,
  tileLocalDevice,
} from "./tile-grid.js";

/**
 * 合并重叠或相接的矩形列表
 * @description
 * 同一 tile 内多个局部脏区若重叠或共用边，逐个 clear + clip 会让后一轮裁剪切过前一次绘制的边缘；
 * 按不动点合并为互不相交的矩形后再绘制，避免产生接缝。
 * @param {RectangleRange[]} rects - 待合并矩形列表
 * @returns {RectangleRange[]} 互不相交的矩形列表
 */
function mergeOverlappingRects(rects) {
  const merged = rects
    .map((rect) => RectangleRange.fromRectLike(rect))
    .filter(Boolean);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i += 1) {
      for (let j = i + 1; j < merged.length; j += 1) {
        const a = merged[i];
        const b = merged[j];
        const touchesOrOverlaps =
          a.left <= b.right &&
          b.left <= a.right &&
          a.top <= b.bottom &&
          b.top <= a.bottom;
        if (!touchesOrOverlaps) continue;
        merged[i] = a.union(b);
        merged.splice(j, 1);
        changed = true;
        break;
      }
      if (changed) break;
    }
  }
  return merged;
}

/**
 * tile 缓存相对视口的世界范围外扩比例（单侧）
 * @type {number}
 */
const TILE_CACHE_MARGIN_RATIO = 0.1;

/**
 * 保留的 tile 层上限
 * @type {number}
 */
const TILE_LAYER_LIMIT = 3;

/**
 * 触发预建更粗 tile 层的缩放比例
 * @type {number}
 */
const PREFETCH_TRIGGER_RATIO = 0.9;

/**
 * 每帧预建的 tile 数上限
 * @type {number}
 */
const PREFETCH_TILES_PER_FRAME = 3;

/**
 * 预建粗层的最低缩放
 * @type {number}
 */
const MIN_PREFETCH_ZOOM = 0.05;

/**
 * 允许用历史层放大/缩小覆盖的最大倍率差
 * @type {number}
 */
const PREFETCH_MAX_SCALE = 1.5;

/**
 * 视口 Tile 渲染与多层缓存管线
 * @class
 * @description 由 ViewportRenderer 持有并委托执行 tile 层的失效、重建、预建与合成。
 * @author Zhou Chenyu
 */
class TilePipeline {
  /**
   * 宿主 ViewportRenderer 适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 世界空间 tile 缓存（当前精确倍率层）
   * @type {TileStore}
   * @private
   */
  #tileStore;

  /**
   * 多层 tile 缓存（key → 层元数据）
   * @type {Map<string, { key: string, store: TileStore, zoom: number, deviceScale: number, lastUsed: number }>}
   * @private
   */
  #tileLayers;

  /**
   * tile 层最近使用序号（单调递增，用于 LRU 淘汰）
   * @type {number}
   * @private
   */
  #tileLayerSeq;

  /**
   * 创建 tile 层的公共选项
   * @type {{ tileSize?: number, worldTileWidth?: number, worldTileHeight?: number, maxBytes: number }}
   * @private
   */
  #tileStoreOptions;

  /**
   * 当前精确 tile 层
   * @type {{ key: string, store: TileStore, zoom: number, deviceScale: number, lastUsed: number } | null}
   * @private
   */
  #currentTileLayer = null;

  /**
   * 累计预建的 tile 数（调试用）
   * @type {number}
   * @private
   */
  #prefetchCount = 0;

  /**
   * 累计 tile 重建数（跨层单调，调试用）
   * @type {number}
   * @private
   */
  #tileRebuildCount = 0;

  /**
   * 是否允许使用 tile 缓存
   * @type {boolean}
   * @private
   */
  #tilesEnabled;

  /**
   * tile 缓存相对视口的外扩比例
   * @type {number}
   * @private
   */
  #tileCacheMargin;

  /**
   * @param {Object} host - ViewportRenderer 宿主适配器
   * @param {Object} [options={}] - tile 配置选项
   */
  constructor(host, options = {}) {
    this.#host = host;
    this.#tileCacheMargin =
      Number.isFinite(options.tileCacheMargin) && options.tileCacheMargin >= 0
        ? options.tileCacheMargin
        : TILE_CACHE_MARGIN_RATIO;
    this.#tileLayers = new Map();
    this.#tileLayerSeq = 0;
    const chunkWidth = host.viewport?.chunkWidth;
    const chunkHeight = host.viewport?.chunkHeight;
    this.#tileStoreOptions =
      options.tileSize === undefined &&
      Number.isFinite(chunkWidth) &&
      chunkWidth > 0 &&
      Number.isFinite(chunkHeight) &&
      chunkHeight > 0
        ? {
            chunkWidth,
            chunkHeight,
            maxBytes: options.tileBudgetBytes ?? DEFAULT_TILE_BUDGET_BYTES,
          }
        : {
            tileSize: options.tileSize ?? DEFAULT_TILE_SIZE,
            maxBytes: options.tileBudgetBytes ?? DEFAULT_TILE_BUDGET_BYTES,
          };
    this.#tileStore = new TileStore({
      ...this.#tileStoreOptions,
      deviceScale: host.deviceScale,
    });
    const initKey = this.#tileLayerKey(1, host.deviceScale);
    this.#tileLayers.set(initKey, {
      key: initKey,
      store: this.#tileStore,
      zoom: 1,
      deviceScale: host.deviceScale,
      lastUsed: ++this.#tileLayerSeq,
    });
    this.#currentTileLayer = this.#tileLayers.get(initKey);
    this.#tilesEnabled = options.tiles !== false;
  }

  /**
   * 刷新指定 tile 层的最近使用时间戳（供缩放预览复用层时调用）
   * @param {{ lastUsed: number }} layer - tile 层
   * @returns {void}
   */
  touchLayer(layer) {
    if (layer) {
      layer.lastUsed = ++this.#tileLayerSeq;
    }
  }

  /**
   * 当前是否使用世界空间 tile 缓存
   * @description
   * 视口能提供世界矩形时启用。tile 的格子间距随缩放取档，像素内容始终按当前缩放光栅化，
   * 因此任何缩放档位都能用；视口接口不完整时退回经典路径。
   * @returns {boolean}
   * @private
   */
  isEnabled() {
    return (
      this.#tilesEnabled &&
      typeof this.#host.viewport?.getViewportWorldRect === "function"
    );
  }

  /**
   * 按内容变化标记 tile 失效
   * @description
   * 只标记对象当前世界范围与旧世界范围覆盖的 tile。这依赖一条不变式：
   * 对象的着墨范围必须落在 `getRange()` 加 `getRenderPadding()` 之内，
   * 由 `draw-bounds` 测试守住（连接样式与端点样式因此限定在能保证该不变式的取值）。
   * 旧范围一侧同样要标脏，否则对象被拾取或移走后原位置会残留像素；
   * 残留像素叠加 AOM 当帧的绘制时，半透明填充会表现为整片变暗。
   * @param {Iterable<BasicObject>} [objects=[]] - 待失效对象
   * @param {Map<string, RectangleRange>} [previousWorldRects] - 旧世界范围快照
   * @private
   */
  invalidateForCachedObjects(objects, previousWorldRects) {
    for (const objectInstance of objects ?? []) {
      const objectWorldPadding =
        this.#host.getObjectWorldRenderPadding(objectInstance);
      const currentRect = this.#host.getObjectWorldRect(objectInstance);
      if (currentRect) {
        this.markContentDirty(
          currentRect.inflate(objectWorldPadding),
          RASTERIZATION_SCREEN_PADDING,
        );
      }
      const previousRect = previousWorldRects?.get?.(objectInstance.id);
      if (previousRect) {
        this.markContentDirty(
          previousRect.inflate(objectWorldPadding),
          RASTERIZATION_SCREEN_PADDING,
        );
      }
      const recordedPreviousRect = this.#host.lastRenderedStaticWorldRects.get(
        objectInstance.id,
      );
      if (recordedPreviousRect) {
        this.markContentDirty(
          recordedPreviousRect,
          RASTERIZATION_SCREEN_PADDING,
        );
      }
    }
  }

  /**
   * 按区块集合差集标记 tile 失效
   * @description
   * 只处理新加载与已卸载的区块。平移会让同一批区块的屏幕矩形全部变化，
   * 但其世界内容并未改变，若按屏幕脏区标记会导致平移时全部 tile 重建。
   * @param {Iterable<*>} chunks - 当前区块集合
   * @param {Iterable<*>} previousChunks - 变更前区块集合
   * @param {Object} [options={}] - 失效选项
   * @private
   */
  invalidateForChunks(chunks, previousChunks, options = {}) {
    const current = [...(chunks ?? [])].filter(
      (chunk) => chunk?.id !== undefined,
    );
    const previous = [...(previousChunks ?? [])].filter(
      (chunk) => chunk?.id !== undefined,
    );
    if (current.length === 0 && previous.length === 0) return;

    const currentIds = new Set(current.map((chunk) => chunk.id));
    const previousIds = new Set(previous.map((chunk) => chunk.id));
    if (
      current.length === previous.length &&
      current.every((chunk) => previousIds.has(chunk.id))
    ) {
      return;
    }

    for (const chunk of current) {
      if (previousIds.has(chunk.id)) continue;
      const worldRect = this.#host.getChunkWorldRect(chunk);
      if (worldRect) this.markContentDirty(worldRect);
    }
    for (const chunk of previous) {
      if (currentIds.has(chunk.id)) continue;
      const worldRect = this.#host.getChunkWorldRect(chunk);
      if (worldRect) this.markContentDirty(worldRect);
    }
  }

  /**
   * 计算 tile 层键
   * @param {number} zoom - 光栅缩放倍率
   * @param {number} deviceScale - 设备像素倍率
   * @returns {string} 层键
   * @private
   */
  #tileLayerKey(zoom, deviceScale) {
    return `${zoom.toFixed(6)}:${deviceScale.toFixed(4)}`;
  }

  /**
   * 获取或创建 tile 层
   * @param {number} zoom - 光栅缩放倍率
   * @param {number} deviceScale - 设备像素倍率
   * @returns {Object} tile 层
   * @private
   */
  #getOrCreateTileLayer(zoom, deviceScale) {
    const normalizedZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const normalizedScale =
      Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
    const key = this.#tileLayerKey(normalizedZoom, normalizedScale);
    const existing = this.#tileLayers.get(key);
    if (existing) {
      existing.lastUsed = ++this.#tileLayerSeq;
      return existing;
    }

    const store = new TileStore({
      ...this.#tileStoreOptions,
      deviceScale: normalizedScale,
    });
    store.setRasterScale(normalizedZoom, normalizedScale);
    const layer = {
      key,
      store,
      zoom: normalizedZoom,
      deviceScale: normalizedScale,
      lastUsed: ++this.#tileLayerSeq,
    };
    this.#tileLayers.set(key, layer);
    this.#enforceTileLayerBudget(key);
    return layer;
  }

  /**
   * 按总量预算逐出历史 tile 层
   * @description 当前层优先保留；历史层按最近使用顺序整层丢弃，当前层再按字节预算逐块收敛。
   * @param {string} currentKey - 当前层键
   * @private
   */
  #enforceTileLayerBudget(currentKey) {
    const budget = this.#tileStoreOptions.maxBytes;
    const layers = [...this.#tileLayers.values()].sort(
      (left, right) => left.lastUsed - right.lastUsed,
    );
    let totalBytes = layers.reduce(
      (sum, layer) => sum + layer.store.usedBytes,
      0,
    );

    for (const layer of layers) {
      if (
        totalBytes <= budget &&
        this.#tileLayers.size <= TILE_LAYER_LIMIT
      ) {
        break;
      }
      if (layer.key === currentKey) continue;
      if (layer === this.#currentTileLayer) continue;
      if (this.#host.zoomPreview?.layer === layer) continue;
      totalBytes -= layer.store.usedBytes;
      layer.store.clear();
      this.#tileLayers.delete(layer.key);
    }

    const current = this.#tileLayers.get(currentKey);
    if (current) {
      current.store.maxBytes = budget;
      current.store.evictToBudget();
    }
  }

  /**
   * 标记 tile 内容失效
   * @description
   * 内容变化对所有历史层同样成立，逐层标记避免预览复用过期像素；
   * 屏幕空间抗锯齿留白按各层自身 zoom 换算，避免高倍率下的留白在历史粗层上不足。
   * @param {RectangleRange | Object} worldRect - 变化的世界矩形（已含对象自身世界留白）
   * @param {number} [screenPadding=0] - 需要按各层 zoom 换算的屏幕留白（CSS 像素）
   * @returns {void}
   * @private
   */
  markContentDirty(worldRect, screenPadding = 0) {
    const normalized = RectangleRange.fromRectLike(worldRect);
    if (!normalized) return;

    for (const layer of this.#tileLayers.values()) {
      const layerZoom =
        Number.isFinite(layer.zoom) && layer.zoom > 0 ? layer.zoom : 1;
      const extraWorldPadding =
        screenPadding > 0 ? screenPadding / layerZoom : 0;
      const layerRect =
        extraWorldPadding > 0
          ? normalized.inflate(extraWorldPadding)
          : normalized;
      layer.store.markDirtyWorldRect(layerRect);
    }
  }

  /**
   * 判断 tile 层是否覆盖指定世界矩形
   * @param {Object} layer - tile 层
   * @param {RectangleRange} worldRect - 目标世界矩形
   * @returns {boolean} 是否完整覆盖
   * @private
   */
  layerCoversWorldRect(layer, worldRect) {
    if (!layer || !worldRect) return false;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const tile of layer.store.getTiles()) {
      left = Math.min(left, tile.worldRect.left);
      top = Math.min(top, tile.worldRect.top);
      right = Math.max(right, tile.worldRect.left + tile.worldRect.width);
      bottom = Math.max(bottom, tile.worldRect.top + tile.worldRect.height);
    }
    if (!Number.isFinite(left)) return false;
    return (
      left <= worldRect.left &&
      top <= worldRect.top &&
      right >= worldRect.left + worldRect.width &&
      bottom >= worldRect.top + worldRect.height
    );
  }

  /**
   * 确保覆盖视口的 tile 已建好且内容最新
   * @description
   * 只重新光栅化脏 tile，返回覆盖缓存范围的 tile 列表。
   * 没有脏 tile 时跳过对象收集与层叠排序，平移帧因此只剩合成成本。
   * 重建范围限制在视口世界矩形内：缓存外扩区里的 tile 不会被绘制
   * （合成按脏区裁剪，脏区必在视口内），留到平移揭示时再建。
   * @returns {Array<import("./tile-cache.js").TileEntry>}
   * @private
   */
  ensureCleanTiles() {
    const worldRect = this.#host.viewport?.getViewportWorldRect?.();
    if (!worldRect) return [];

    const zoom = this.#host.viewport?.zoom ?? 1;
    const deviceScale = this.#host.deviceScale ?? 1;
    const layer = this.#getOrCreateTileLayer(zoom, deviceScale);
    this.#tileStore = layer.store;
    this.#currentTileLayer = layer;
    layer.store.setRasterScale(zoom, deviceScale);

    const cacheWorldRect = this.#expandWorldRect(
      worldRect,
      this.#tileCacheMargin,
    );
    const tiles = this.#tileStore.ensure(cacheWorldRect);
    const dirtyTiles = tiles.filter(
      (tile) =>
        this.#tileStore.isDirty(tile) &&
        intersectsRanges(tile.worldRect, worldRect),
    );

    if (dirtyTiles.length > 0) {
      const items = this.#collectTileDrawableItems(zoom);
      for (const tile of dirtyTiles) {
        this.#renderTile(tile, items);
      }
    }

    this.#tileStore.evictToBudget();
    this.#enforceTileLayerBudget(layer.key);
    return tiles;
  }

  /**
   * 收集指定缩放层的 tile 绘制条目
   * @param {number} zoom - 该层的光栅缩放倍率
   * @returns {Array<{object: BasicObject, paddedWorldRect?: RectangleRange}>} 绘制条目
   * @private
   */
  #collectTileDrawableItems(zoom) {
    // padding 与对象自身相关而与 tile 无关，先算一次，避免 tile 数 × 对象数的重复解析
    const effectiveZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const drawables = this.#host.collectCacheDrawables();
    const activeStaticIds = new Set();
    const items = drawables.map((objectInstance) => {
      activeStaticIds.add(objectInstance.id);
      const rawWorldRect = this.#host.getObjectWorldRectWithPreview(objectInstance);
      if (!rawWorldRect) {
        return { object: objectInstance, paddedWorldRect: undefined };
      }
      const objectWorldPadding =
        this.#host.getObjectWorldRenderPadding(objectInstance);
      this.#host.lastRenderedStaticWorldRects.set(
        objectInstance.id,
        rawWorldRect.inflate(objectWorldPadding),
      );
      const padding =
        this.#host.getObjectScreenPadding(objectInstance, effectiveZoom) /
        effectiveZoom;
      return {
        object: objectInstance,
        paddedWorldRect: rawWorldRect.inflate(padding),
      };
    });
    for (const trackedId of this.#host.lastRenderedStaticWorldRects.keys()) {
      if (!activeStaticIds.has(trackedId)) {
        this.#host.lastRenderedStaticWorldRects.delete(trackedId);
      }
    }
    return items;
  }

  /**
   * 在指定历史层上补齐覆盖世界矩形的 dirty tile
   * @description 预览缩小方向可能需要旧层缓存边距内的 tile；
   * 按旧层倍率光栅化少量缺口，避免整片按新倍率重建。
   * @param {Object} layer - tile 层
   * @param {RectangleRange} worldRect - 需要覆盖的世界矩形
   * @returns {void}
   * @private
   */
  ensureLayerTilesForWorldRect(layer, worldRect) {
    if (!layer || !worldRect) return;
    const tiles = layer.store.ensure(worldRect);
    const dirtyTiles = tiles.filter((tile) => layer.store.isDirty(tile));
    if (dirtyTiles.length === 0) return;

    const items = this.#collectTileDrawableItems(layer.zoom);
    for (const tile of dirtyTiles) {
      this.#renderTile(
        tile,
        items,
        layer.zoom,
        layer.deviceScale,
        layer.store,
      );
    }
    layer.store.evictToBudget();
  }

  /**
   * 选择覆盖当前视口的最佳 tile 层
   * @description 取覆盖当前视口、同设备倍率的高倍率层（缩放后更清晰）；
   * 选中后由调用方补齐当前视口内的 dirty tile，避免半成品层直接上屏。
   * @param {number} zoom - 当前缩放倍率
   * @param {number} deviceScale - 设备像素倍率
   * @param {RectangleRange} worldRect - 当前视口世界矩形
   * @returns {Object|null} 可用层
   * @private
   */
  findCoveringLayer(zoom, deviceScale, worldRect) {
    if (!worldRect) return null;
    const layers = [...this.#tileLayers.values()].filter(
      (layer) =>
        layer.deviceScale === deviceScale && layer.store.size > 0,
    );
    const covering = layers
      .filter(
        (layer) =>
          this.layerCoversWorldRect(layer, worldRect) &&
          Math.max(layer.zoom / zoom, zoom / layer.zoom) <=
            PREFETCH_MAX_SCALE,
      )
      .sort((left, right) => right.zoom - left.zoom);
    if (covering.length > 0) return covering[0];

    // 没有现成覆盖层时，选倍率最接近的层，补齐当前视口
    const fallback = layers
      .map((layer) => ({
        layer,
        ratio: Math.max(layer.zoom / zoom, zoom / layer.zoom),
      }))
      .filter((entry) => entry.ratio <= PREFETCH_MAX_SCALE)
      .sort((left, right) => left.ratio - right.ratio)[0];
    return fallback?.layer ?? null;
  }

  /**
   * 增量预建 tile 层
   * @param {Object} layer - 目标层
   * @param {RectangleRange} worldRect - 需要覆盖的世界矩形
   * @param {number} maxTiles - 本次最多光栅化的 tile 数
   * @returns {number} 本次实际光栅化的 tile 数
   * @private
   */
  #buildLayerTilesIncremental(layer, worldRect, maxTiles) {
    if (!layer || !worldRect || maxTiles <= 0) return 0;
    const tiles = layer.store.ensure(worldRect);
    const dirtyTiles = tiles.filter((tile) => layer.store.isDirty(tile));
    if (dirtyTiles.length === 0) return 0;

    const batch = dirtyTiles.slice(0, maxTiles);
    const items = this.#collectTileDrawableItems(layer.zoom);
    for (const tile of batch) {
      this.#renderTile(
        tile,
        items,
        layer.zoom,
        layer.deviceScale,
        layer.store,
      );
    }
    this.#prefetchCount += batch.length;
    layer.store.evictToBudget();
    return batch.length;
  }

  /**
   * 按阈值预建更粗的 tile 层
   * @description 当前缩放接近活动层缓存覆盖极限时，逐帧补下一粗层，供继续缩小直接命中。
   * @returns {void}
   * @private
   */
  prefetchCoarserLayer() {
    if (!this.isEnabled()) return;
    const zoom = this.#host.viewport?.zoom ?? 1;
    const deviceScale = this.#host.deviceScale ?? 1;
    const activeLayer = this.#host.zoomPreview?.layer ?? this.#currentTileLayer;
    if (!activeLayer || !Number.isFinite(activeLayer.zoom)) return;
    const worldRect = this.#host.viewport?.getViewportWorldRect?.();
    if (!worldRect) return;
    const prefetchRect = this.#expandWorldRect(worldRect, 0.15);

    if (zoom > activeLayer.zoom * PREFETCH_TRIGGER_RATIO) return;

    const targetZoom = activeLayer.zoom / 2;
    if (targetZoom < MIN_PREFETCH_ZOOM) return;

    const targetLayer = this.#getOrCreateTileLayer(targetZoom, deviceScale);
    this.#buildLayerTilesIncremental(
      targetLayer,
      prefetchRect,
      PREFETCH_TILES_PER_FRAME,
    );
    this.#enforceTileLayerBudget(targetLayer.key);
  }

  /**
   * 按单侧比例外扩世界矩形
   * @param {RectangleRange} worldRect - 原世界矩形
   * @param {number} ratio - 单侧外扩比例
   * @returns {RectangleRange}
   * @private
   */
  #expandWorldRect(worldRect, ratio) {
    const marginX = worldRect.width * ratio;
    const marginY = worldRect.height * ratio;
    return new RectangleRange(
      worldRect.left - marginX,
      worldRect.top - marginY,
      worldRect.width + marginX * 2,
      worldRect.height + marginY * 2,
    );
  }

  /**
   * 重新光栅化单块 tile
   * @description
   * tile 上下文以 tile 世界原点为视口原点，对象按全局层叠顺序绘制并裁剪到 tile 内。
   * 整块脏时清空整块重画；局部脏区来自完整落在本块内的变化矩形，逐个裁剪重绘该区域；
   * 与变化矩形相交的其他对象也按局部裁剪重画，但 clip 区域始终覆盖完整变化范围。
   * 每个 tile 都重画所有与之相交的对象，跨 tile 对象的过绘是保持层叠正确的代价。
   * @param {import("./tile-cache.js").TileEntry} tile - 目标 tile
   * @param {Array<{object: BasicObject, paddedWorldRect?: RectangleRange}>} items - 按层叠顺序排列的静态对象，已含外扩范围
   * @param {number} [zoom=this.#host.viewport?.zoom ?? 1] - 光栅缩放倍率
   * @param {number} [deviceScale=this.#host.deviceScale ?? 1] - 设备像素倍率
   * @param {import("./tile-cache.js").TileStore} [store=this.#tileStore] - 该 tile 所属的层
   * @returns {RectangleRange[]} 本次重建覆盖的 tile 内矩形
   * @private
   */
  #renderTile(
    tile,
    items,
    zoom = this.#host.viewport?.zoom ?? 1,
    deviceScale = this.#host.deviceScale ?? 1,
    store = this.#tileStore,
  ) {
    const ctx = tile.canvas?.getContext?.("2d") ?? null;
    if (!ctx) {
      store.markRebuilt(tile);
      this.#tileRebuildCount += 1;
      return [];
    }

    const cssWidth = tile.deviceRect.width / deviceScale;
    const cssHeight = tile.deviceRect.height / deviceScale;
    const fullRect = new RectangleRange(0, 0, cssWidth, cssHeight);

    // 内容原点只由块边界决定，与视口原点无关，因此平移不需要重新光栅化
    const viewportContext = this.#host.createViewportContext(ctx, {
      zoom,
      origin: {
        x: tileContentOrigin(tile.boundaryLeft, zoom, deviceScale),
        y: tileContentOrigin(tile.boundaryTop, zoom, deviceScale),
      },
    });

    const entries = [];
    for (const item of items) {
      const objectInstance = item.object;
      const worldRect = item.paddedWorldRect;
      if (!worldRect) {
        entries.push({ objectId: objectInstance.id, object: objectInstance });
        continue;
      }
      if (!intersectsRanges(worldRect, tile.worldRect)) continue;

      const left =
        tileLocalDevice(worldRect.left, tile.boundaryLeft, zoom, deviceScale) /
        deviceScale;
      const top =
        tileLocalDevice(worldRect.top, tile.boundaryTop, zoom, deviceScale) /
        deviceScale;
      entries.push({
        objectId: objectInstance.id,
        object: objectInstance,
        screenRect: new RectangleRange(
          left,
          top,
          (worldRect.width * zoom * deviceScale) / deviceScale,
          (worldRect.height * zoom * deviceScale) / deviceScale,
        ),
      });
    }

    if (tile.dirty) {
      this.#host.clearRegion(ctx, fullRect, deviceScale);
      this.#host.renderRegion(ctx, viewportContext, entries, fullRect, deviceScale);
      store.markRebuilt(tile);
      this.#tileRebuildCount += 1;
      return [fullRect];
    }

    // 局部脏区先对齐到设备像素边界并合并重叠/相接区域，再逐个清画，
    // 避免相邻或重叠的局部脏区互相在边缘二次裁剪留下接缝；
    // 跨 tile 的变化已在标记阶段退化为整块脏，不会在这里被边界裁剪。
    const snappedLocalRects = [];
    for (const worldRect of tile.dirtyRects) {
      const localRect = this.#worldRectToTileRect(
        worldRect,
        tile,
        zoom,
        deviceScale,
      );
      if (!localRect) continue;
      const snapped = expandRectForClear(localRect, deviceScale);
      if (snapped) snappedLocalRects.push(snapped);
    }
    const mergedLocalRects = mergeOverlappingRects(snappedLocalRects);
    const rebuiltRects = [];
    for (const localRect of mergedLocalRects) {
      this.#host.clearRegion(ctx, localRect, deviceScale);
      this.#host.renderRegion(ctx, viewportContext, entries, localRect, deviceScale);
      rebuiltRects.push(localRect);
    }
    store.markRebuilt(tile);
    this.#tileRebuildCount += 1;
    return rebuiltRects;
  }

  /**
   * 把世界矩形换算成 tile 内的像素矩形并裁剪到 tile 边界
   * @param {RectangleRange} worldRect - 世界矩形
   * @param {import("./tile-cache.js").TileEntry} tile - 目标 tile
   * @param {number} zoom - 光栅缩放倍率
   * @param {number} deviceScale - 设备像素倍率
   * @returns {RectangleRange | undefined} tile 内矩形，完全在外时返回 undefined
   * @private
   */
  #worldRectToTileRect(worldRect, tile, zoom, deviceScale) {
    const cssWidth = tile.deviceRect.width / deviceScale;
    const cssHeight = tile.deviceRect.height / deviceScale;
    const left = Math.max(
      0,
      tileLocalDevice(worldRect.left, tile.boundaryLeft, zoom, deviceScale) /
        deviceScale,
    );
    const top = Math.max(
      0,
      tileLocalDevice(worldRect.top, tile.boundaryTop, zoom, deviceScale) /
        deviceScale,
    );
    const right = Math.min(
      cssWidth,
      tileLocalDevice(worldRect.right, tile.boundaryLeft, zoom, deviceScale) /
        deviceScale,
    );
    const bottom = Math.min(
      cssHeight,
      tileLocalDevice(worldRect.bottom, tile.boundaryTop, zoom, deviceScale) /
        deviceScale,
    );
    if (right <= left || bottom <= top) return undefined;
    return new RectangleRange(left, top, right - left, bottom - top);
  }

  /**
   * 把 tile 直接合成到目标上下文
   * @description
   * 不再经过静态缓存画布，平移省一次全屏拷贝、提交省一次增量拷贝。
   * 给定脏区时逐区裁剪，只画与该脏区相交的 tile；否则画出视口内全部 tile。
   * 传入 `layer` 时可合成非当前缩放层：按世界矩形缩放到当前视口，供换档预览复用。
   * @param {CanvasRenderingContext2D} ctx - 目标上下文
   * @param {RectangleRange[]} [dirtyRects=[]] - 屏幕脏区
   * @param {Object|null} [layer=null] - 要合成的 tile 层；缺省为当前精确层
   * @returns {boolean} 是否完成合成，false 表示视口信息不足需回退缓存拷贝
   * @private
   */
  drawTiles(ctx, dirtyRects = [], layer = null) {
    const viewportWorldRect = this.#host.viewport?.getViewportWorldRect?.();
    if (!viewportWorldRect) return false;

    const zoom = this.#host.viewport?.zoom ?? 1;
    const deviceScale = this.#host.deviceScale ?? 1;
    const targetLayer =
      layer ?? this.#getOrCreateTileLayer(zoom, deviceScale);
    const tiles = layer ? targetLayer.store.getTiles() : this.ensureCleanTiles();
    const origin = this.#host.viewport?.origin ?? { x: 0, y: 0 };
    // 原点已吸附到整数设备像素，因此贴图位置全是整数，搬运不需要重采样
    const originDeviceX = origin.x * zoom * deviceScale;
    const originDeviceY = origin.y * zoom * deviceScale;
    const viewportRect = this.#host.getViewportRect();

    const toDeviceClip = (rect) => ({
      left: rect.left * deviceScale,
      top: rect.top * deviceScale,
      right: (rect.left + rect.width) * deviceScale,
      bottom: (rect.top + rect.height) * deviceScale,
    });
    const clipRects =
      dirtyRects.length > 0
        ? dirtyRects.map(toDeviceClip)
        : viewportRect
          ? [toDeviceClip(viewportRect)]
          : [null];

    const scaled =
      targetLayer.zoom !== zoom ||
      targetLayer.deviceScale !== deviceScale;
    if (scaled) {
      // 历史层按世界矩形缩放：目标位置与尺寸由当前视口换算，块边界取整避免接缝
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const hasClip = clipRects.some((clipRect) => clipRect !== null);
      if (hasClip) {
        ctx.beginPath();
        for (const clipRect of clipRects) {
          if (!clipRect) continue;
          ctx.rect(
            clipRect.left,
            clipRect.top,
            clipRect.right - clipRect.left,
            clipRect.bottom - clipRect.top,
          );
        }
        ctx.clip();
      }
      ctx.imageSmoothingEnabled = true;
      for (const tile of tiles) {
        if (!intersectsRanges(tile.worldRect, viewportWorldRect)) continue;
        const destLeft = Math.round(
          (tile.worldRect.left - origin.x) * zoom * deviceScale,
        );
        const destTop = Math.round(
          (tile.worldRect.top - origin.y) * zoom * deviceScale,
        );
        const destRight = Math.round(
          (tile.worldRect.left + tile.worldRect.width - origin.x) *
            zoom *
            deviceScale,
        );
        const destBottom = Math.round(
          (tile.worldRect.top + tile.worldRect.height - origin.y) *
            zoom *
            deviceScale,
        );
        const destWidth = destRight - destLeft;
        const destHeight = destBottom - destTop;
        if (destWidth <= 0 || destHeight <= 0) continue;
        targetLayer.store.touch(tile);
        ctx.drawImage(
          tile.canvas,
          0,
          0,
          tile.canvas.width,
          tile.canvas.height,
          destLeft,
          destTop,
          destWidth,
          destHeight,
        );
      }
      ctx.restore();
      return true;
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const clipRect of clipRects) {
      for (const tile of tiles) {
        const destLeft = tile.boundaryLeft - originDeviceX;
        const destTop = tile.boundaryTop - originDeviceY;
        const tileWidth = tile.deviceRect.width;
        const tileHeight = tile.deviceRect.height;
        if (
          clipRect &&
          (destLeft >= clipRect.right ||
            destTop >= clipRect.bottom ||
            destLeft + tileWidth <= clipRect.left ||
            destTop + tileHeight <= clipRect.top)
        ) {
          continue;
        }

        targetLayer.store.touch(tile);
        // 只搬限定区内那一块：以整图配小裁剪区会把像素搬运量放大数十倍
        const sourceLeft = clipRect
          ? Math.max(0, Math.round(clipRect.left) - destLeft)
          : 0;
        const sourceTop = clipRect
          ? Math.max(0, Math.round(clipRect.top) - destTop)
          : 0;
        const sourceRight = clipRect
          ? Math.min(tileWidth, Math.round(clipRect.right) - destLeft)
          : tileWidth;
        const sourceBottom = clipRect
          ? Math.min(tileHeight, Math.round(clipRect.bottom) - destTop)
          : tileHeight;
        const sourceWidth = sourceRight - sourceLeft;
        const sourceHeight = sourceBottom - sourceTop;
        if (sourceWidth <= 0 || sourceHeight <= 0) continue;

        ctx.drawImage(
          tile.canvas,
          sourceLeft,
          sourceTop,
          sourceWidth,
          sourceHeight,
          destLeft + sourceLeft,
          destTop + sourceTop,
          sourceWidth,
          sourceHeight,
        );
      }
    }
    ctx.restore();
    return true;
  }

  /**
   * 单块 tile 的位图宽度（设备像素）
   * @returns {number} 位图宽度
   */
  getTileBitmapSize() {
    return this.#tileStore.bitmapSize;
  }

  /**
   * 读取 tile 缓存调试信息
   * @returns {{ enabled: boolean, tileSize: number, tileWidth: number, tileHeight: number, tileScreenWidth: number, tileScreenHeight: number, bitmapWidth: number, bitmapHeight: number, tileCount: number, dirtyCount: number, rebuildCount: number, bytes: number, level: number, levelY: number, zoom: number, layers: number, layerZooms: number[], layerStates: Array<{zoom: number, tiles: number, dirty: number}>, prefetchCount: number }}
   */
  getTileDebugInfo() {
    let tileCount = 0;
    let dirtyCount = 0;
    let bytes = 0;
    for (const layer of this.#tileLayers.values()) {
      tileCount += layer.store.size;
      dirtyCount += layer.store.countDirty();
      bytes += layer.store.usedBytes;
    }
    return {
      enabled: this.isEnabled(),
      tileSize: this.#tileStore.tileSize,
      tileWidth: this.#tileStore.tileWidth,
      tileHeight: this.#tileStore.tileHeight,
      tileScreenWidth: this.#tileStore.tileWidth * this.#tileStore.zoom,
      tileScreenHeight: this.#tileStore.tileHeight * this.#tileStore.zoom,
      bitmapWidth: this.#tileStore.bitmapWidth,
      bitmapHeight: this.#tileStore.bitmapHeight,
      tileCount,
      dirtyCount,
      rebuildCount: this.#tileRebuildCount,
      bytes,
      level: this.#tileStore.level,
      levelY: this.#tileStore.levelY,
      zoom: this.#tileStore.zoom,
      layers: this.#tileLayers.size,
      layerZooms: [...this.#tileLayers.values()]
        .map((layer) => layer.zoom)
        .sort((left, right) => left - right),
      layerStates: [...this.#tileLayers.values()]
        .sort((left, right) => left.zoom - right.zoom)
        .map((layer) => ({
          zoom: layer.zoom,
          tiles: layer.store.size,
          dirty: layer.store.countDirty(),
        })),
      prefetchCount: this.#prefetchCount,
    };
  }

}

export { TilePipeline };
