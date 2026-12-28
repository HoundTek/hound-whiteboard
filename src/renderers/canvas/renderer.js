/**
 * @file 渲染器基类
 * @description 提供视口变换、脏区裁剪与渲染调度的通用抽象。
 * @module canvas/renderer
 * @author Zhou Chenyu
 */

import { BasicObject } from "../../kernel/objects/basic-obj.js";
import { intersectsRanges, RectangleRange } from "../../kernel/range/index.js";
import { PathRange } from "../../kernel/range/path.js";
import { createRectangleDirtyRectMerger } from "./render-scheduler.js";
import { CanvasHost } from "./canvas-lifecycle.js";
import { drawObject } from "./object-draw-strategies.js";

/**
 * 抗锯齿留白（屏幕像素）
 * @description
 * 光栅化会让着墨比几何边界多出约 1 像素，且边缘的覆盖率会在最后一像素内渐变。
 * 留白取 2 是为了让脏区完整覆盖这圈渐变色带：只留 1 像素时，边缘对比度最高的
 * 那几个像素会被裁剪掉，与不做裁剪的全量重建产生可见差异。
 */
const RASTERIZATION_SCREEN_PADDING = 2;

/**
 * 视口上下文元信息键（仅供渲染器内部读取原始画布与视口变换，用于离屏遮罩合成）
 * @type {symbol}
 */
const VIEWPORT_CONTEXT_META = Symbol("viewportContextMeta");

/**
 * 按设备倍率与标识色缓存的 45° `///` 深浅斜条纹遮罩图样画布
 * @type {Map<string, OffscreenCanvas>}
 */
const DIAGONAL_HATCH_MASK_TILES = new Map();

/**
 * 生成或复用 45° `///` 一深一浅斜条纹遮罩图样
 * @description
 * - 未传 `color` 时生成纯黑 alpha 遮罩（配合 `destination-in` 保留对象原色并调制为深浅条纹）；
 * - 传入用户标识色 `color` 时生成该标识色的一深一浅 45° `///` 条纹图样（配合 `source-in` 按对象轮廓着色）。
 * @param {number} [deviceScale=1] - 设备像素倍率
 * @param {?string} [color=null] - 可选用户标识色
 * @returns {OffscreenCanvas}
 */
function getDiagonalHatchMaskTile(deviceScale = 1, color = null) {
  const scale = Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
  const size = Math.max(8, Math.round(8 * scale));
  const tint = typeof color === "string" && color.length > 0 ? color : null;
  const cacheKey = `${size}:${tint ?? ""}`;
  const cached = DIAGONAL_HATCH_MASK_TILES.get(cacheKey);
  if (cached) return cached;

  const tile = new OffscreenCanvas(size, size);
  const ctx = tile.getContext("2d");
  if (ctx) {
    const baseColor = tint ?? "#000000";
    // 浅条纹底（alpha = 0.28）
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = baseColor;
    ctx.fillRect(0, 0, size, size);

    // 45° `///` 深条纹（source-over 叠 0.80 得 0.28 + 0.80×0.72 ≈ 0.856）
    ctx.globalAlpha = 0.8;
    ctx.strokeStyle = baseColor;
    ctx.lineWidth = size * 0.35;
    ctx.lineCap = "square";
    ctx.beginPath();
    ctx.moveTo(-size * 0.5, size * 0.5);
    ctx.lineTo(size * 0.5, -size * 0.5);
    ctx.moveTo(0, size);
    ctx.lineTo(size, 0);
    ctx.moveTo(size * 0.5, size * 1.5);
    ctx.lineTo(size * 1.5, size * 0.5);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  DIAGONAL_HATCH_MASK_TILES.set(cacheKey, tile);
  return tile;
}

/**
 * 将 CSS 矩形扩边并换算为整数设备像素矩形
 * @description
 * 直接在设备像素空间取整，避免经由 CSS 坐标除以再乘以非整数 DPR 时引入浮点误差。
 * @param {RectangleRange | Object} rect - 原始 CSS 矩形
 * @param {number} [deviceScale=1] - 设备像素倍率
 * @returns {{ left: number, top: number, width: number, height: number } | undefined}
 */
function expandRectToDevicePixels(rect, deviceScale = 1) {
  const normalizedRect = RectangleRange.fromRectLike(rect);
  if (!normalizedRect) return undefined;

  const scale =
    Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
  const left = Math.floor(normalizedRect.left * scale);
  const top = Math.floor(normalizedRect.top * scale);
  const right = Math.ceil(normalizedRect.right * scale);
  const bottom = Math.ceil(normalizedRect.bottom * scale);

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * 用于 clearRect 时对脏区做设备像素级整数扩边，避免子像素残留与非整数 DPR 裁剪缝
 * @param {RectangleRange | Object} rect - 原始脏区
 * @param {number} [deviceScale=1] - 设备像素倍率
 * @returns {RectangleRange | undefined}
 */
function expandRectForClear(rect, deviceScale = 1) {
  const deviceRect = expandRectToDevicePixels(rect, deviceScale);
  if (!deviceRect) return undefined;

  const scale =
    Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
  return new RectangleRange(
    deviceRect.left / scale,
    deviceRect.top / scale,
    deviceRect.width / scale,
    deviceRect.height / scale,
  );
}

/**
 * 规整脏区数组用于屏幕清理：扩边 + 过滤无效项
 * @param {any[]} [dirtyRects = []]
 * @param {number} [deviceScale=1] - 设备像素倍率
 * @returns {RectangleRange[]}
 */
function normalizeDirtyRectsForScreenUpdate(dirtyRects = [], deviceScale = 1) {
  return dirtyRects
    .map((dirtyRect) => expandRectForClear(dirtyRect, deviceScale))
    .filter(Boolean);
}

/**
 * 在 CSS 像素空间下重置上下文变换
 * @description
 * 绘制坐标一律以 CSS 像素表达，位图则按设备倍率放大。
 * 直接写 `setTransform(1,0,0,1,0,0)` 会把坐标当成设备像素，
 * DPR>1 时只能覆盖左上角一小块，因此必须统一乘上设备倍率。
 * @param {CanvasRenderingContext2D} ctx - 目标上下文
 * @param {number} [scale=1] - 设备像素倍率
 * @returns {void}
 */
function applyCssTransform(ctx, scale = 1) {
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
  ctx.setTransform(factor, 0, 0, factor, 0, 0);
}

/**
 * 判断矩形是否为退化矩形
 * @description 渲染包围盒未被计算时是零矩形；此时必须回退到主判定范围，
 * 否则对象会被当作零面积而漏绘、漏失效。
 * @param {RectangleRange} rect - 待测矩形
 * @returns {boolean} 是否为退化矩形
 */
function isDegenerateRect(rect) {
  return !(rect.width > 0) && !(rect.height > 0);
}

/**
 * 渲染器基类
 * @description 封装视口坐标变换、脏区清理、裁剪渲染与渲染调度的通用逻辑。
 * 子类需实现 clear 抽象方法并可按需重写 _getThresholds 钩子。
 * @class
 * @author Zhou Chenyu
 */
class Renderer extends CanvasHost {
  /**
   * 远程手势预览坐标覆盖表（对象 id → 预览位置）
   * @description 只影响渲染视图，不改对象数据；渲染时临时覆盖 position 后还原。
   * @type {Map<string, { x: number, y: number }>}
   * @private
   */
  #previewPositions = new Map();

  /**
   * @param {import("../../kernel/types/types.js").ViewportLike} viewport - 目标视口
   * @param {{ canvas?: HTMLCanvasElement | null }} [options = {}] - 初始化选项
   */
  constructor(viewport, options = {}) {
    super(viewport, options);
  }

  /**
   * 设置对象的预览坐标（远程手势中间帧；渲染时覆盖 position）
   * @param {string} objectId - 对象 id
   * @param {{ x: number, y: number }} position - 预览位置
   * @returns {void}
   *
   * @description 位置变化时交给子类失效旧/新预览区域；重复位置不重复失效。
   */
  setPreviewPosition(objectId, position) {
    if (typeof position?.x !== "number" || typeof position?.y !== "number") {
      return;
    }
    const previous = this.#previewPositions.get(objectId);
    if (previous?.x === position.x && previous?.y === position.y) return;
    const next = { x: position.x, y: position.y };
    this.#previewPositions.set(objectId, next);
    this._onPreviewPositionsChanged([{ objectId, previous, next }]);
  }

  /**
   * 清除对象的预览坐标（手势终点或记录归位后）
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  clearPreviewPosition(objectId) {
    const previous = this.#previewPositions.get(objectId);
    if (previous === undefined) return;
    this.#previewPositions.delete(objectId);
    this._onPreviewPositionsChanged([
      { objectId, previous, next: undefined },
    ]);
  }

  /**
   * 清空全部预览坐标（断线时对端手势状态不可信）
   * @returns {void}
   */
  clearAllPreviewPositions() {
    if (this.#previewPositions.size === 0) return;
    const changes = [...this.#previewPositions].map(([objectId, previous]) => ({
      objectId,
      previous,
      next: undefined,
    }));
    this.#previewPositions.clear();
    this._onPreviewPositionsChanged(changes);
  }

  /**
   * 预览坐标变更钩子
   * @param {{ objectId: string, previous?: { x: number, y: number }, next?: { x: number, y: number } }[]} changes - 变更列表
   * @returns {void}
   * @protected
   *
   * @description
   * 基类不维护缓存，收到变更后无需处理；子类据此失效旧预览位置与新预览位置。
   */
  _onPreviewPositionsChanged(changes) {}

  /**
   * 按指定位置计算对象的世界矩形，不修改对象数据
   * @param {BasicObject} objectInstance - 对象实例
   * @param {{ x: number, y: number } | undefined} position - 渲染位置；缺省按数据位置
   * @returns {RectangleRange | undefined} 世界矩形
   * @protected
   */
  getObjectWorldRectAtPosition(objectInstance, position) {
    const worldRect = this.getObjectWorldRect(objectInstance);
    if (!worldRect || !position) return worldRect;
    const offsetX = position.x - (objectInstance?.position?.x ?? 0);
    const offsetY = position.y - (objectInstance?.position?.y ?? 0);
    return new RectangleRange(
      worldRect.left + offsetX,
      worldRect.top + offsetY,
      worldRect.width,
      worldRect.height,
    );
  }

  /**
   * 取对象当前预览位置对应的世界矩形
   * @param {BasicObject} objectInstance - 对象实例
   * @returns {RectangleRange | undefined} 世界矩形
   */
  getObjectWorldRectWithPreview(objectInstance) {
    return this.getObjectWorldRectAtPosition(
      objectInstance,
      this._getPreviewPosition(objectInstance.id),
    );
  }

  /**
   * 取对象当前预览位置对应的屏幕矩形
   * @param {BasicObject} objectInstance - 对象实例
   * @returns {RectangleRange | undefined} 屏幕矩形
   */
  getObjectScreenRectWithPreview(objectInstance) {
    const worldRect = this.getObjectWorldRectWithPreview(objectInstance);
    if (!worldRect) return undefined;
    const screenRect = this.viewport?.worldRectToScreenRect?.(worldRect);
    if (!screenRect) return undefined;
    return screenRect.inflate(this.getObjectScreenPadding(objectInstance));
  }

  /**
   * 取对象的预览坐标（渲染覆盖用）
   * @param {string} objectId - 对象 id
   * @returns {{ x: number, y: number } | undefined} 预览位置
   * @protected
   */
  _getPreviewPosition(objectId) {
    return this.#previewPositions.get(objectId);
  }

  /**
   * 创建脏区合并器
   * @returns {(dirtyRects: any[]) => any[]}
   * @protected
   */
  _createDirtyRectMerger() {
    return createRectangleDirtyRectMerger({
      getThresholds: () => this._getThresholds(),
      getViewportRect: () => this._getViewportRect(),
    });
  }

  /**
   * 获取当前脏区合并阈值
   * @returns {Record<string, number | undefined>}
   * @protected
   */
  _getThresholds() {
    return {};
  }

  /**
   * 获取视口矩形
   * @returns {RectangleRange | undefined}
   * @protected
   */
  _getViewportRect() {
    return this.viewport?.getViewportScreenRect?.();
  }

  /**
   * 全量清空画布
   * @protected
   */
  clear() {
    throw new Error("Not implemented: clear");
  }

  /**
   * 获取对象的世界矩形范围
   * @description
   * 优先取渲染包围盒：它已在几何变更时算好，取用是 O(1)。
   * 若改回走 `getRange()`，笔画会因此逐点复制整条路径，
   * 而本方法在每次重建中对每个对象都要调一次。
   * 旧对象或外部传入的测试替身可能没有 `getRenderBounds()`，此时回退到主判定范围。
   * @param {BasicObject} objectInstance - 对象实例
   * @returns {RectangleRange | undefined}
   */
  getObjectWorldRect(objectInstance) {
    try {
      const renderBounds = objectInstance?.getRenderBounds?.();
      if (renderBounds && !isDegenerateRect(renderBounds)) {
        return RectangleRange.fromRectLike(
          renderBounds.withPosition(objectInstance.position),
        );
      }

      const worldRange = objectInstance
        ?.getRange?.()
        ?.withPosition?.(objectInstance.position);
      if (!worldRange) return undefined;
      return RectangleRange.from(worldRange);
    } catch {
      // 渲染期对象可能处于 teardown 中间态（range/position 暂缺），按无范围处理
      return undefined;
    }
  }

  /**
   * 获取对象的世界空间渲染留白
   * @param {BasicObject} objectInstance - 对象实例
   * @returns {number} 世界空间留白
   */
  getObjectWorldRenderPadding(objectInstance) {
    const objectPadding = objectInstance?.getRenderPadding?.();
    return Number.isFinite(objectPadding) && objectPadding > 0
      ? objectPadding
      : 0;
  }

  /**
   * 获取对象的屏幕留白
   * @param {BasicObject} objectInstance - 对象实例
   * @param {number} [zoom] - 可选缩放倍率，缺省使用当前视口缩放
   * @returns {number} 屏幕空间留白
   */
  getObjectScreenPadding(objectInstance, zoom = this.viewport?.zoom ?? 1) {
    const effectiveZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const basePadding =
      this.getObjectWorldRenderPadding(objectInstance) * effectiveZoom;
    // 抗锯齿会让着墨越过几何边界约 1 像素，所有对象类型都要留出这段余量，
    // 否则按包围盒失效时会留下一条细边
    return basePadding + RASTERIZATION_SCREEN_PADDING;
  }

  /**
   * 获取对象的屏幕矩形范围
   * @param {BasicObject} objectInstance - 对象实例
   * @returns {RectangleRange | undefined}
   */
  getObjectScreenRect(objectInstance) {
    const worldRect = this.getObjectWorldRect(objectInstance);
    if (!worldRect) return undefined;

    const screenRect = this.viewport?.worldRectToScreenRect?.(worldRect);
    if (!screenRect) return undefined;

    return screenRect.inflate(this.getObjectScreenPadding(objectInstance));
  }

  /**
   * 规范化屏幕矩形
   * @param {RectangleRange | { left: number, top: number, width?: number, height?: number, right?: number, bottom?: number }} rect - 原始矩形
   * @returns {RectangleRange | undefined}
   */
  normalizeScreenRect(rect) {
    return RectangleRange.fromRectLike(rect);
  }

  /**
   * 创建 drawable 条目
   * @param {BasicObject[]} drawables - 对象实例集合
   * @returns {Array<{ objectId: string, object: BasicObject, screenRect?: RectangleRange }>}
   */
  createDrawableEntries(drawables) {
    return drawables.map((objectInstance) => ({
      objectId: objectInstance.id,
      object: objectInstance,
      screenRect: this.getObjectScreenRectWithPreview(objectInstance),
    }));
  }

  /**
   * 收集待处理脏区
   * @param {Array<RectangleRange | { left: number, top: number, width?: number, height?: number, right?: number, bottom?: number }>} [dirtyRects = []] - 外部传入脏区
   * @returns {RectangleRange[]}
   */
  collectDirtyRects(dirtyRects = []) {
    return dirtyRects
      .map((rect) => this.normalizeScreenRect(rect))
      .filter(Boolean);
  }

  /**
   * 判断对象条目是否与任一脏区相交
   * @param {{ screenRect?: RectangleRange }} entry - drawable 条目
   * @param {RectangleRange[]} dirtyRects - 脏区集合
   * @returns {boolean}
   */
  intersectsDirtyRects(entry, dirtyRects) {
    const rect = entry?.screenRect;
    // 范围暂时解析不出的条目（如 teardown 中间态）不能剔除：
    // 它上一帧的绘制区域已被纳入脏区并清除，剔除就会白帧一帧再恢复
    if (!rect) return true;

    return dirtyRects.some((dirtyRect) => intersectsRanges(rect, dirtyRect));
  }

  /**
   * 收集与条目相交的脏区
   * @param {{ screenRect?: RectangleRange }} entry - drawable 条目
   * @param {RectangleRange[]} dirtyRects - 脏区集合
   * @returns {RectangleRange[]} 相交脏区
   */
  getEntryDirtyRects(entry, dirtyRects) {
    const rect = entry?.screenRect;
    if (!rect) return dirtyRects;

    return dirtyRects.filter((dirtyRect) => intersectsRanges(rect, dirtyRect));
  }

  /**
   * 清理矩形区域
   * @description 单位变换下清理，按设备像素整数扩边避免子像素残留；无效区域跳过。
   * @param {CanvasRenderingContext2D} ctx - 目标上下文
   * @param {RectangleRange | Object} rect - 屏幕矩形
   * @param {number} [deviceScale=this._deviceScale] - 设备像素倍率
   * @returns {boolean} 是否实际执行了清理
   */
  clearRegion(ctx, rect, deviceScale = this._deviceScale) {
    const deviceRect = expandRectToDevicePixels(rect, deviceScale);
    if (!deviceRect) return false;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(
      deviceRect.left,
      deviceRect.top,
      deviceRect.width,
      deviceRect.height,
    );
    ctx.restore();
    return true;
  }

  /**
   * 取得对象绘制时应使用的预览坐标
   * @description 基类不使用预览坐标；子类可重写以支持远程手势等渲染期位置覆盖。
   * @param {string} objectId - 对象 id
   * @returns {{ x: number, y: number } | undefined} 预览坐标
   */
  getPreviewRenderPosition(objectId) {
    return undefined;
  }

  /**
   * 取得对象绘制时应使用的橡皮预览态
   * @description
   * 基类不使用橡皮预览；子类可重写：
   * - `{ surviving: BasicObject[], color?: string }`：本机区段级预览（原对象画 `///` 斜条纹，剩余草稿覆画其上）
   * - `{ surviving: null, color?: string }`：远端对象级预览（整对象画用户标识色 `///` 斜条纹）
   * @param {string} objectId - 对象 id
   * @returns {{ surviving: BasicObject[] | null, color?: ?string } | undefined}
   */
  getErasePreviewEntry(objectId) {
    return undefined;
  }

  /**
   * 离屏 `///` 斜条纹遮罩合成临时画布（按需复用，避免每帧重复分配）
   * @type {OffscreenCanvas | null}
   * @private
   */
  #hatchScratchCanvas = null;

  /**
   * 以一深一浅 45° `///` 斜条纹遮罩绘制对象（用于橡皮待擦预览）
   * @description
   * 在离屏临时画布上完整绘制对象后，用 45° `///` 深浅交替条纹图样做遮罩合成：
   * - 指定用户标识色 `color` 时用 `source-in` 以标识色深浅斜条纹填充对象轮廓；
   * - 未指定 `color` 时用 `destination-in` 保留对象原色并调制为深浅斜条纹；
   * 无真实画布上下文（如纯录制替身）时回退为半透明绘制。
   * @param {CanvasRenderingContext2D} ctx - 绘制上下文
   * @param {BasicObject} objectInstance - 待绘制对象
   * @param {?string} [color=null] - 可选用户标识色
   * @returns {void}
   */
  drawObjectHatched(ctx, objectInstance, color = null) {
    if (!ctx) return;
    const meta = ctx[VIEWPORT_CONTEXT_META];
    const rawCtx = meta?.rawCtx;
    const targetCanvas = rawCtx?.canvas;

    if (
      rawCtx &&
      targetCanvas &&
      targetCanvas.width > 0 &&
      targetCanvas.height > 0 &&
      typeof OffscreenCanvas === "function" &&
      typeof rawCtx.drawImage === "function"
    ) {
      const width = targetCanvas.width;
      const height = targetCanvas.height;
      if (
        !this.#hatchScratchCanvas ||
        this.#hatchScratchCanvas.width !== width ||
        this.#hatchScratchCanvas.height !== height
      ) {
        this.#hatchScratchCanvas = new OffscreenCanvas(width, height);
      }
      const scratchCtx = this.#hatchScratchCanvas.getContext?.("2d");
      if (scratchCtx && typeof scratchCtx.createPattern === "function") {
        const tint = typeof color === "string" && color.length > 0 ? color : null;
        scratchCtx.save();
        scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
        scratchCtx.globalCompositeOperation = "source-over";
        scratchCtx.clearRect(0, 0, width, height);

        const scratchViewportCtx = this.createViewportContext(scratchCtx, {
          zoom: meta.zoom,
          origin: { x: meta.originX, y: meta.originY },
        });
        drawObject(scratchViewportCtx, objectInstance);

        const maskTile = getDiagonalHatchMaskTile(meta.deviceScale, tint);
        const pattern = scratchCtx.createPattern(maskTile, "repeat");
        if (pattern) {
          scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
          scratchCtx.globalCompositeOperation = tint
            ? "source-in"
            : "destination-in";
          scratchCtx.fillStyle = pattern;
          scratchCtx.fillRect(0, 0, width, height);
        }
        scratchCtx.restore();

        rawCtx.save();
        rawCtx.setTransform(1, 0, 0, 1, 0, 0);
        rawCtx.drawImage(this.#hatchScratchCanvas, 0, 0);
        rawCtx.restore();
        return;
      }
    }

    // 录制替身或无 OffscreenCanvas 环境下的降级路径
    const prevAlpha = ctx.globalAlpha;
    ctx.save?.();
    ctx.globalAlpha = (Number.isFinite(prevAlpha) ? prevAlpha : 1) * 0.35;
    drawObject(ctx, objectInstance);
    ctx.globalAlpha = prevAlpha;
    ctx.restore?.();
  }

  /**
   * 绘制对象，应用预览坐标与橡皮条纹预览
   * @description
   * 预览坐标只在绘制瞬间覆盖 position，画完还原，只影响渲染视图不改数据；
   * 命中本机橡皮草稿时先以 `///` 条纹绘制原对象，再把未擦除的剩余草稿覆画其上实现区段级预览；
   * 命中远端橡皮预览时整对象以对应用户标识色的 `///` 条纹绘制。
   * @param {CanvasRenderingContext2D} ctx - 绘制上下文
   * @param {BasicObject} objectInstance - 待绘制对象
   */
  drawObjectWithPreview(ctx, objectInstance) {
    const erasePreview = this.getErasePreviewEntry(objectInstance.id);
    if (erasePreview) {
      this.drawObjectHatched(ctx, objectInstance, erasePreview.color ?? null);
      if (Array.isArray(erasePreview.surviving)) {
        for (const survivingObj of erasePreview.surviving) {
          drawObject(ctx, survivingObj);
        }
      }
      return;
    }

    const preview = this.getPreviewRenderPosition(objectInstance.id);
    if (!preview) {
      drawObject(ctx, objectInstance);
      return;
    }

    const originalX = objectInstance.position.x;
    const originalY = objectInstance.position.y;
    objectInstance.position.x = preview.x;
    objectInstance.position.y = preview.y;
    drawObject(ctx, objectInstance);
    objectInstance.position.x = originalX;
    objectInstance.position.y = originalY;
  }

  /**
   * 在矩形区域内重绘静态内容
   * @description
   * 对整个区域只设一次裁剪，再按条目给定的顺序重绘所有与区域相交的对象。
   * 条目顺序即层叠顺序，调用方负责按全局 z 序传入，本方法不做排序。
   * 无屏幕矩形的条目视为与任意区域相交，不做剔除。
   * 不裁剪的话，跨区域对象的越界部分会盖掉层叠更高但不与区域相交的内容。
   * @param {CanvasRenderingContext2D} ctx - 目标上下文
   * @param {CanvasRenderingContext2D} viewportContext - 视口上下文
   * @param {Array<{screenRect?: RectangleRange, object: BasicObject}>} entries - 按层叠顺序排列的绘制条目
   * @param {RectangleRange | Object} regionRect - 屏幕矩形
   * @param {number} [deviceScale=this._deviceScale] - 设备像素倍率
   * @returns {number} 实际重绘的对象数量
   */
  renderRegion(
    ctx,
    viewportContext,
    entries,
    regionRect,
    deviceScale = this._deviceScale,
  ) {
    // 裁剪与 clearRegion 使用同一份设备像素级整数扩边矩形：
    // 清除按扩边后的范围执行而裁剪不扩的话，边界会被清掉却画不回来，形成一圈白边
    const clipRect = expandRectForClear(regionRect, deviceScale);
    const deviceClipRect = expandRectToDevicePixels(regionRect, deviceScale);
    if (!clipRect || !deviceClipRect) return 0;

    const drawn = [];
    for (const entry of entries) {
      if (!entry?.object) continue;
      const rect = entry.screenRect;
      if (rect && !intersectsRanges(rect, clipRect)) continue;
      drawn.push(entry.object);
    }
    if (drawn.length === 0) return 0;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(
      deviceClipRect.left,
      deviceClipRect.top,
      deviceClipRect.width,
      deviceClipRect.height,
    );
    ctx.clip();

    for (const objectInstance of drawn) {
      this.drawObjectWithPreview(viewportContext, objectInstance);
    }

    ctx.restore();
    return drawn.length;
  }

  /**
   * 清理脏区
   * @param {RectangleRange[]} dirtyRects - 脏区集合
   */
  clearDirtyRects(dirtyRects) {
    const ctx = this._getContext();
    if (!ctx) return;

    for (const dirtyRect of dirtyRects) {
      this.clearRegion(ctx, dirtyRect);
    }
  }

  /**
   * 在指定脏区裁剪下渲染对象
   * @param {CanvasRenderingContext2D} ctx - 原始 2D 上下文
   * @param {CanvasRenderingContext2D} viewportContext - 视口上下文
   * @param {BasicObject} objectInstance - 待绘制对象
   * @param {RectangleRange[]} dirtyRects - 裁剪脏区
   */
  renderObjectWithinDirtyRects(
    ctx,
    viewportContext,
    objectInstance,
    dirtyRects,
  ) {
    if (!Array.isArray(dirtyRects) || dirtyRects.length === 0) {
      this.drawObjectWithPreview(viewportContext, objectInstance);
      return;
    }

    const clipRects = dirtyRects
      .map((dirtyRect) => RectangleRange.fromRectLike(dirtyRect))
      .filter(Boolean);

    if (clipRects.length === 0) {
      this.drawObjectWithPreview(viewportContext, objectInstance);
      return;
    }

    ctx.save();
    applyCssTransform(ctx, this._deviceScale);
    ctx.beginPath();
    for (const clipRect of clipRects) {
      ctx.rect(clipRect.left, clipRect.top, clipRect.width, clipRect.height);
    }

    ctx.clip();
    this.drawObjectWithPreview(viewportContext, objectInstance);
    ctx.restore();
  }

  /**
   * 将世界坐标变换折算到屏幕坐标
   * @description
   * 返回一个把 `setTransform` 折叠进视口缩放与平移的上下文替身。
   * 方法表在构建时从原上下文上一次性绑定，之后每次调用都是直接函数调用；
   * 不使用 `Proxy`，因为 Proxy 的每次属性读取都要重新 `bind` 一个新函数,
   * 而属性读取发生在绘制策略的点循环内，点越多代价越高。
   * 属性写入与读取经访问器转发到原上下文，避免样式设置滞留在替身上。
   * @param {CanvasRenderingContext2D} ctx - 原始 2D 上下文
   * @param {{ zoom?: number, origin?: { x: number, y: number } }} [viewportOverride] - 视口覆盖，tile 渲染时传入 tile 自身原点
   * @returns {CanvasRenderingContext2D} 视口上下文
   */
  createViewportContext(ctx, viewportOverride) {
    const viewport = viewportOverride ?? this.viewport;
    const zoom = viewport?.zoom ?? 1;
    const originX = viewport?.origin?.x ?? 0;
    const originY = viewport?.origin?.y ?? 0;

    const viewportContext = {};
    const visitedNames = new Set();

    for (
      let source = ctx;
      source && source !== Object.prototype;
      source = Object.getPrototypeOf(source)
    ) {
      for (const name of Object.getOwnPropertyNames(source)) {
        if (name === "constructor" || visitedNames.has(name)) continue;
        visitedNames.add(name);

        const descriptor = Object.getOwnPropertyDescriptor(source, name);
        if (!descriptor) continue;

        if (typeof descriptor.value === "function") {
          viewportContext[name] = descriptor.value.bind(ctx);
          continue;
        }

        Object.defineProperty(viewportContext, name, {
          enumerable: true,
          configurable: true,
          get: () => ctx[name],
          set: (value) => {
            ctx[name] = value;
          },
        });
      }
    }

    // 覆盖绑定后的 setTransform，叠上视口缩放、平移与设备像素倍率
    const deviceScale = this._deviceScale ?? 1;
    viewportContext.setTransform = (a, b, c, d, e, f) =>
      ctx.setTransform(
        a * zoom * deviceScale,
        b * zoom * deviceScale,
        c * zoom * deviceScale,
        d * zoom * deviceScale,
        (e - originX) * zoom * deviceScale,
        (f - originY) * zoom * deviceScale,
      );

    Object.defineProperty(viewportContext, VIEWPORT_CONTEXT_META, {
      enumerable: false,
      configurable: false,
      value: { rawCtx: ctx, zoom, originX, originY, deviceScale },
    });

    return viewportContext;
  }
}

export {
  Renderer,
  RASTERIZATION_SCREEN_PADDING,
  expandRectForClear,
  normalizeDirtyRectsForScreenUpdate,
  applyCssTransform,
};
