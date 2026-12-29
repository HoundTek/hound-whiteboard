/**
 * @file 笔画创建工具
 * @description 提供用于绘制笔画对象的创建器工具实现。
 * @module ui/devices-dag/tools/creator/stroke-creator
 * @author Zhou Chenyu
 */

import { DEFAULT_STROKE_PROPERTY } from "../../../../kernel/objects/stroke/stroke.js";
import { SingleGestureObjectCreatorTool } from "./object-creator.js";
import { Vector } from "../../../../kernel/utils/math.js";
import {
  createPathOverlayEntry,
  createPointOverlayEntry,
} from "../../../components/renderer/ui-overlay-factory.js";

/**
 * 本地提交后墨迹预览交接兜底超时（毫秒）
 * @type {number}
 */
const LOCAL_INK_HANDOFF_TIMEOUT_MS = 1500;

/**
 * 笔画创建工具类
 * @class
 * @extends SingleGestureObjectCreatorTool
 * @description
 * 单手势创建笔画对象：
 * - 手势开始点为笔画起点
 * - 手势结束点为笔画终点
 * - 手势路径为笔画路径
 * - 在 uiCanvas 上即时绘制尚未被 Worker 渲染的笔画尾段，消除起笔与冷启动视觉延迟
 * @author Zhou Chenyu
 */
class StrokeCreatorTool extends SingleGestureObjectCreatorTool {
  /**
   * 当前正在创建笔画对象的本地状态
   * @type {import("../../../../kernel/types/types.js").LightweightObjectEntry & { data: { points: Array<{x:number, y:number}> } } | null}
   */
  _entry;

  /**
   * 笔画对象的属性
   * @type {Record<string, any>}
   */
  property;

  /**
   * 最近一次追加的局部路径点
   * @type {Vector | null}
   */
  _lastLocalPoint;

  /**
   * 已松手待 Worker 正式渲染帧接棒的本地墨迹尾段列表
   * @type {Array<{ objectId: string|number, position: Vector, points: Array<{x:number, y:number}>, property: Record<string, any>, renderedCount: number, readyAtFrame: number | null, timer: ReturnType<typeof setTimeout> | null }>}
   * @private
   */
  _pendingInkPreviews;

  /**
   * @param {{
   *   property?: Partial<typeof DEFAULT_STROKE_PROPERTY>,
   * }} [options={}]
   * @constructor
   */
  constructor(options = {}) {
    super(options);
    this.property = {
      ...DEFAULT_STROKE_PROPERTY,
      ...(options.property ?? {}),
    };
    this._lastLocalPoint = null;
    this._pendingInkPreviews = [];
  }

  getCreatedObjectType() {
    return "StrokeObject";
  }

  create(p, id) {
    this._entry = {
      id,
      type: "StrokeObject",
      position: new Vector(p.x, p.y),
      property: { ...this.property },
      data: { points: [] },
    };
  }

  /**
   * 将世界坐标转换为对象局部坐标
   * @param {Vector} position
   * @returns {Vector}
   */
  toLocalPoint(position) {
    return position.sub(this._entry.position);
  }

  /**
   * 追加一个局部路径点
   * @description
   * 本地 `_entry` 即时更新；内核侧经 `_appendCreatedObjectItems` 统一入口写入
   * （分子在途走 amend 流，molId 确认中按序缓冲，否则 appendListItem 直调）。
   * @param {Vector} point - 待追加的局部路径点
   * @param {Object} interaction - 当前交互上下文
   */
  appendPathPoint(point, interaction) {
    const points = this._entry?.data?.points;
    const currentLastPoint =
      points?.length > 0 ? points[points.length - 1] : undefined;
    if (
      (this._lastLocalPoint && Vector.nearlyEq(this._lastLocalPoint, point)) ||
      (currentLastPoint && Vector.nearlyEq(currentLastPoint, point))
    ) {
      return;
    }

    if (this._entry) {
      this._entry.data.points.push({ x: point.x, y: point.y });
    }

    this._appendCreatedObjectItems(interaction, "points", [
      { x: point.x, y: point.y },
    ]);

    this._lastLocalPoint = new Vector(point.x, point.y);
  }

  beginGesture(interaction) {
    this._lastLocalPoint = null;
    this.appendPathPoint(this.toLocalPoint(interaction.position), interaction);
    this.afterGeometryMutation(interaction);
  }

  updateGesture(interaction) {
    this.appendPathPoint(this.toLocalPoint(interaction.position), interaction);
    this.afterGeometryMutation(interaction);
  }

  completeGesture(interaction) {
    if (interaction.position) {
      this.appendPathPoint(
        this.toLocalPoint(interaction.position),
        interaction,
      );
    }
  }

  /**
   * 构建一段笔画尾部的本地墨迹 overlay 条目
   * @param {Vector | { x: number, y: number }} position - 笔画世界原点
   * @param {Array<{ x: number, y: number }>} points - 局部点列
   * @param {Record<string, any>} property - 笔画样式属性
   * @param {number} startIndex - 起始切片索引
   * @param {import("../../../components/orchestration/viewport.js").Viewport} [viewport] - 视口
   * @returns {import("../../../components/renderer/ui-overlay-factory.js").UiOverlayEntry | undefined}
   * @private
   */
  _buildLocalInkEntry(position, points, property, startIndex, viewport) {
    if (!position || !Array.isArray(points) || points.length === 0) {
      return undefined;
    }
    const strokeWidth = property?.width ?? DEFAULT_STROKE_PROPERTY.width;
    if (!(Number.isFinite(strokeWidth) && strokeWidth > 0)) {
      return undefined;
    }
    const color = property?.color ?? DEFAULT_STROKE_PROPERTY.color;
    const zoom =
      Number.isFinite(viewport?.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
    const screenWidth = strokeWidth * zoom;
    const clampedStart = Math.max(0, Math.min(startIndex, points.length - 1));
    const worldPoints = [];
    for (let i = clampedStart; i < points.length; i += 1) {
      const pt = points[i];
      worldPoints.push({ x: position.x + pt.x, y: position.y + pt.y });
    }
    if (worldPoints.length === 1) {
      return createPointOverlayEntry(worldPoints[0], {
        radius: screenWidth / 2,
        fillStyle: color,
        source: "stroke-creator:local-ink",
      });
    }
    return createPathOverlayEntry(worldPoints, {
      strokeStyle: color,
      lineWidth: screenWidth,
      lineCap: property?.lineCap ?? DEFAULT_STROKE_PROPERTY.lineCap,
      lineJoin: property?.lineJoin ?? DEFAULT_STROKE_PROPERTY.lineJoin,
      source: "stroke-creator:local-ink",
    });
  }

  /**
   * 清理全部待交接的本地墨迹预览及兜底定时器
   * @returns {void}
   * @private
   */
  _clearPendingInkPreviews() {
    for (const item of this._pendingInkPreviews) {
      if (item.timer !== null) {
        clearTimeout(item.timer);
        item.timer = null;
      }
    }
    this._pendingInkPreviews.length = 0;
  }

  /**
   * 收集当前笔画的本地零延迟墨迹预绘条目
   * @description
   * 仅绘制尚未被 Worker 最新渲染帧覆盖的笔画尾段（与已渲染末点重叠 1 点以消除接缝），
   * 既保证 0ms 跟手与冷启动无空白，又避免在 Retina 正式帧上重复叠画。
   * @param {{ viewport?: import("../../../components/orchestration/viewport.js").Viewport }} [overlayContext={}] - overlay 上下文
   * @returns {import("../../../components/renderer/ui-overlay-factory.js").UiOverlayEntry[]}
   */
  collectUiOverlayEntries(overlayContext = {}) {
    const viewport = overlayContext?.viewport;
    const renderedFrameCount = viewport?.renderedFrameCount;
    const entries = [];

    // 1. 清理已由提交后渲染帧接棒的待交接条目，并绘制仍未接棒的尾段
    for (let i = this._pendingInkPreviews.length - 1; i >= 0; i -= 1) {
      const pending = this._pendingInkPreviews[i];
      if (
        pending.readyAtFrame !== null &&
        typeof renderedFrameCount === "number" &&
        renderedFrameCount > pending.readyAtFrame
      ) {
        if (pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        this._pendingInkPreviews.splice(i, 1);
      }
    }

    for (const pending of this._pendingInkPreviews) {
      const liveRendered =
        viewport?.getRenderedStrokePointCount?.(pending.objectId) ?? 0;
      if (liveRendered > pending.renderedCount) {
        pending.renderedCount = liveRendered;
      }
      if (pending.renderedCount >= pending.points.length) continue;
      const startIndex =
        pending.renderedCount > 0 ? Math.max(0, pending.renderedCount - 1) : 0;
      const overlayEntry = this._buildLocalInkEntry(
        pending.position,
        pending.points,
        pending.property,
        startIndex,
        viewport,
      );
      if (overlayEntry) entries.push(overlayEntry);
    }

    // 2. 当前活跃笔画：仅绘制 Worker 尚未渲染到的尾部点列
    const activePoints = this._entry?.data?.points;
    if (
      this.isActionActive &&
      this._entry &&
      Array.isArray(activePoints) &&
      activePoints.length > 0
    ) {
      const renderedCount =
        viewport?.getRenderedStrokePointCount?.(this._entry.id) ?? 0;
      if (renderedCount < activePoints.length) {
        const startIndex =
          renderedCount > 0 ? Math.max(0, renderedCount - 1) : 0;
        const overlayEntry = this._buildLocalInkEntry(
          this._entry.position,
          activePoints,
          this._entry.property,
          startIndex,
          viewport,
        );
        if (overlayEntry) entries.push(overlayEntry);
      }
    }

    return entries;
  }

  /**
   * 笔画提交后暂留未渲染尾段，待提交后渲染帧落地时原子消隐
   * @param {Object} interaction - 当前交互上下文
   * @param {Object} completedObject - 已完成的本地草稿条目
   * @returns {void}
   * @protected
   */
  afterCompleteCreatedObject(interaction, completedObject) {
    const viewport = interaction?.context?.services?.viewport;
    const points = completedObject?.data?.points;
    if (
      !viewport ||
      typeof viewport.renderedFrameCount !== "number" ||
      !Array.isArray(points) ||
      points.length === 0 ||
      this._lastFinalizePromise === null
    ) {
      return;
    }

    const renderedCount =
      viewport.getRenderedStrokePointCount?.(completedObject.id) ?? 0;
    if (renderedCount >= points.length) {
      return;
    }

    const handoff = {
      objectId: completedObject.id,
      position: new Vector(completedObject.position.x, completedObject.position.y),
      points: points.map((p) => ({ x: p.x, y: p.y })),
      property: { ...completedObject.property },
      renderedCount,
      readyAtFrame: null,
      timer: null,
    };

    handoff.timer = setTimeout(() => {
      handoff.timer = null;
      const idx = this._pendingInkPreviews.indexOf(handoff);
      if (idx !== -1) {
        this._pendingInkPreviews.splice(idx, 1);
        viewport.requestViewportUiRender?.();
      }
    }, LOCAL_INK_HANDOFF_TIMEOUT_MS);
    handoff.timer?.unref?.();

    this._pendingInkPreviews.push(handoff);
    viewport.requestViewportUiRender?.();

    Promise.resolve(this._lastFinalizePromise).finally(() => {
      if (!this._pendingInkPreviews.includes(handoff)) return;
      handoff.readyAtFrame = viewport.renderedFrameCount;
      viewport.requestViewportUiRender?.();
    });
  }

  /**
   * 丢弃当前笔画时一并清理待交接本地墨迹预览
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} context - 设备图处理器上下文
   * @returns {void}
   * @protected
   */
  discardAction(context) {
    this._clearPendingInkPreviews();
    super.discardAction(context);
    context?.services?.viewport?.requestViewportUiRender?.();
  }

  /**
   * 工具卸载时清理待交接本地墨迹预览及定时器
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  umount(context = {}) {
    this._clearPendingInkPreviews();
    super.umount(context);
  }

  /**
   * 根据累积的路径点计算局部外接矩形
   * @param {Object} interaction - 当前交互上下文
   * @returns {{ left: number, top: number, width: number, height: number }|undefined}
   * @protected
   */
  resolveCreatedObjectBoundingBox(interaction) {
    const points = this._entry?.data?.points;
    if (!points || points.length === 0) return undefined;
    let minX = Infinity,
      minY = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity;
    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { left: minX, top: minY, width: maxX - minX, height: maxY - minY };
  }

  reset() {
    this._entry = null;
    this.objectId = null;
    this._lastLocalPoint = null;
  }
}

export { StrokeCreatorTool };
