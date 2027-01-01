/**
 * @file 对象专属几何控制点提供者注册表
 * @description
 * 管理按对象类型注册的专属几何手柄提供者，并与通用变换手柄错位共存；
 * 首期内置 CircleObject（45° 半径点）与 EllipseObject（内缩 X/Y 双轴点）。
 * @module ui/devices-dag/tools/modifier/handles/geometry-handle-registry
 * @author Zhou Chenyu
 */

import {
  MATH_EPSILON,
  applyMatrix2x2,
  invertMatrix2x2,
  normalizeMatrix,
} from "./obb.js";
import { HANDLE_PRIORITIES } from "./control-handle.js";

/**
 * 专属几何控制点最小正半径（世界单位）
 * @type {number}
 */
const MIN_GEOMETRY_RADIUS = 1;

/**
 * 专属几何控制点绘制半径（CSS px）
 * @type {number}
 */
const GEOMETRY_HANDLE_RADIUS_PX = 5;

/**
 * 专属几何控制点命中半径（CSS px）
 * @type {number}
 */
const GEOMETRY_HIT_RADIUS_PX = 11;

/**
 * 椭圆轴点内缩屏幕像素距离（避免与 scale-e / scale-s 冲突）
 * @type {number}
 */
const ELLIPSE_HANDLE_INSET_PX = 20;

/**
 * 注册表：objectType → GeometryHandleProvider
 * @type {Map<string, Object>}
 */
const providerRegistry = new Map();

/**
 * 注册对象专属几何控制点提供者
 * @param {string} objectType - 对象类型名（如 "CircleObject"）
 * @param {{ getHandles: Function, computePatch: Function }} provider - 提供者实现
 * @returns {void}
 */
function registerGeometryHandleProvider(objectType, provider) {
  if (typeof objectType !== "string" || objectType.length === 0) {
    throw new TypeError("registerGeometryHandleProvider requires a non-empty objectType.");
  }
  if (
    !provider ||
    typeof provider.getHandles !== "function" ||
    typeof provider.computePatch !== "function"
  ) {
    throw new TypeError(
      "GeometryHandleProvider must implement getHandles and computePatch.",
    );
  }
  providerRegistry.set(objectType, provider);
}

/**
 * 获取对象专属几何控制点提供者
 * @param {string} objectType - 对象类型名
 * @returns {{ getHandles: Function, computePatch: Function } | null} 提供者
 */
function getGeometryHandleProvider(objectType) {
  return providerRegistry.get(objectType) ?? null;
}

/**
 * 读取圆对象半径标量
 * @param {Object} entry - 对象条目或位姿快照
 * @returns {number} 半径
 */
function readCircleRadius(entry) {
  if (Number.isFinite(entry?.geometryMetrics?.radius)) {
    return Math.max(0, entry.geometryMetrics.radius);
  }
  if (Number.isFinite(entry?.data?.radius)) {
    return Math.max(0, entry.data.radius);
  }
  if (Number.isFinite(entry?.localBounds?.width)) {
    return Math.max(0, entry.localBounds.width / 2);
  }
  return 0;
}

/**
 * 读取椭圆对象双轴半径标量
 * @param {Object} entry - 对象条目或位姿快照
 * @returns {{ radiusX: number, radiusY: number }} 双轴半径
 */
function readEllipseRadii(entry) {
  const rx = Number.isFinite(entry?.geometryMetrics?.radiusX)
    ? entry.geometryMetrics.radiusX
    : Number.isFinite(entry?.data?.radiusX)
      ? entry.data.radiusX
      : Number.isFinite(entry?.localBounds?.width)
        ? entry.localBounds.width / 2
        : 0;
  const ry = Number.isFinite(entry?.geometryMetrics?.radiusY)
    ? entry.geometryMetrics.radiusY
    : Number.isFinite(entry?.data?.radiusY)
      ? entry.data.radiusY
      : Number.isFinite(entry?.localBounds?.height)
        ? entry.localBounds.height / 2
        : 0;
  return {
    radiusX: Math.max(0, rx),
    radiusY: Math.max(0, ry),
  };
}

/**
 * 计算椭圆轴点沿半轴内缩后的局部半径坐标，确保与外包盒边缩放点错位
 * @param {number} radius - 局部半轴长度
 * @param {number} axisScale - 该轴对应的 transform 缩放模长
 * @param {number} zoom - 当前缩放比例
 * @returns {number} 内缩后的局部位置坐标
 */
function resolveEllipseInsetPos(radius, axisScale, zoom) {
  if (!(radius > 0)) return 0;
  const safeScale = Math.max(axisScale * zoom, 1e-3);
  const insetLocal = Math.min(radius * 0.45, ELLIPSE_HANDLE_INSET_PX / safeScale);
  return Math.max(0, radius - insetLocal);
}

// 内置 CircleObject 专属半径控制点（位于局部 45° 圆周上，避开 scale-se 外包盒角点）
registerGeometryHandleProvider("CircleObject", {
  getHandles(entry, zoom = 1) {
    const radius = readCircleRadius(entry);
    const pos = entry?.position ?? { x: 0, y: 0 };
    const transform = normalizeMatrix(entry?.transform);
    const dirLocal = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
    const offset = applyMatrix2x2(transform, {
      x: dirLocal.x * radius,
      y: dirLocal.y * radius,
    });
    return [
      {
        id: "geom:radius",
        group: "geometry",
        role: "geometry",
        shape: "circle",
        color: "#10b981",
        strokeColor: "#ffffff",
        worldPos: { x: pos.x + offset.x, y: pos.y + offset.y },
        radiusPx: GEOMETRY_HANDLE_RADIUS_PX,
        hitRadiusPx: GEOMETRY_HIT_RADIUS_PX,
        cursor: "nwse-resize",
        priority: HANDLE_PRIORITIES.GEOMETRY,
        meta: {
          initialRadius: radius,
          dirLocal,
          guideFrom: { x: pos.x, y: pos.y },
        },
      },
    ];
  },

  computePatch(handle, worldPos, ctx) {
    const entry = ctx?.entry;
    if (!entry || !worldPos) return null;
    const inv = invertMatrix2x2(entry.transform);
    if (!inv) return null;
    const pos = entry.position ?? { x: 0, y: 0 };
    const startWorld = ctx.startWorldPos ?? handle.worldPos ?? pos;
    const dirLocal = handle.meta?.dirLocal ?? { x: Math.SQRT1_2, y: Math.SQRT1_2 };
    const deltaLocal = applyMatrix2x2(inv, {
      x: worldPos.x - startWorld.x,
      y: worldPos.y - startWorld.y,
    });
    const radialDelta = deltaLocal.x * dirLocal.x + deltaLocal.y * dirLocal.y;
    const baseRadius = Number.isFinite(handle.meta?.initialRadius)
      ? handle.meta.initialRadius
      : readCircleRadius(entry);
    const nextRadius = Math.max(MIN_GEOMETRY_RADIUS, baseRadius + radialDelta);
    return {
      data: { radius: nextRadius },
    };
  },
});

// 内置 EllipseObject 专属双轴控制点（内缩于局部 X / Y 半轴上，避开 scale-e / scale-s）
registerGeometryHandleProvider("EllipseObject", {
  getHandles(entry, zoom = 1) {
    const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const { radiusX, radiusY } = readEllipseRadii(entry);
    const pos = entry?.position ?? { x: 0, y: 0 };
    const transform = normalizeMatrix(entry?.transform);
    const scaleX = Math.max(Math.hypot(transform.a, transform.b), MATH_EPSILON);
    const scaleY = Math.max(Math.hypot(transform.c, transform.d), MATH_EPSILON);

    const xInsetLocal = resolveEllipseInsetPos(radiusX, scaleX, safeZoom);
    const yInsetLocal = resolveEllipseInsetPos(radiusY, scaleY, safeZoom);
    const xHandleOffset = applyMatrix2x2(transform, { x: xInsetLocal, y: 0 });
    const yHandleOffset = applyMatrix2x2(transform, { x: 0, y: yInsetLocal });
    const xEdgeOffset = applyMatrix2x2(transform, { x: radiusX, y: 0 });
    const yEdgeOffset = applyMatrix2x2(transform, { x: 0, y: radiusY });

    return [
      {
        id: "geom:radiusX",
        group: "geometry",
        role: "geometry",
        shape: "circle",
        color: "#10b981",
        strokeColor: "#ffffff",
        worldPos: { x: pos.x + xHandleOffset.x, y: pos.y + xHandleOffset.y },
        radiusPx: GEOMETRY_HANDLE_RADIUS_PX,
        hitRadiusPx: GEOMETRY_HIT_RADIUS_PX,
        cursor: "ew-resize",
        priority: HANDLE_PRIORITIES.GEOMETRY,
        meta: {
          axis: "x",
          initialRadius: radiusX,
          guideFrom: { x: pos.x, y: pos.y },
          guideTo: { x: pos.x + xEdgeOffset.x, y: pos.y + xEdgeOffset.y },
        },
      },
      {
        id: "geom:radiusY",
        group: "geometry",
        role: "geometry",
        shape: "circle",
        color: "#10b981",
        strokeColor: "#ffffff",
        worldPos: { x: pos.x + yHandleOffset.x, y: pos.y + yHandleOffset.y },
        radiusPx: GEOMETRY_HANDLE_RADIUS_PX,
        hitRadiusPx: GEOMETRY_HIT_RADIUS_PX,
        cursor: "ns-resize",
        priority: HANDLE_PRIORITIES.GEOMETRY,
        meta: {
          axis: "y",
          initialRadius: radiusY,
          guideFrom: { x: pos.x, y: pos.y },
          guideTo: { x: pos.x + yEdgeOffset.x, y: pos.y + yEdgeOffset.y },
        },
      },
    ];
  },

  computePatch(handle, worldPos, ctx) {
    const entry = ctx?.entry;
    if (!entry || !worldPos) return null;
    const inv = invertMatrix2x2(entry.transform);
    if (!inv) return null;
    const pos = entry.position ?? { x: 0, y: 0 };
    const startWorld = ctx.startWorldPos ?? handle.worldPos ?? pos;
    const deltaLocal = applyMatrix2x2(inv, {
      x: worldPos.x - startWorld.x,
      y: worldPos.y - startWorld.y,
    });
    const axis = handle.meta?.axis === "y" ? "y" : "x";
    const { radiusX, radiusY } = readEllipseRadii(entry);
    const baseRadius = Number.isFinite(handle.meta?.initialRadius)
      ? handle.meta.initialRadius
      : axis === "y"
        ? radiusY
        : radiusX;
    const delta = axis === "y" ? deltaLocal.y : deltaLocal.x;
    const nextRadius = Math.max(MIN_GEOMETRY_RADIUS, baseRadius + delta);
    return {
      data: axis === "y" ? { radiusY: nextRadius } : { radiusX: nextRadius },
    };
  },
});

export {
  MIN_GEOMETRY_RADIUS,
  GEOMETRY_HANDLE_RADIUS_PX,
  GEOMETRY_HIT_RADIUS_PX,
  registerGeometryHandleProvider,
  getGeometryHandleProvider,
};
