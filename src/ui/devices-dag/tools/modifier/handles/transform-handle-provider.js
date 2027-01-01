/**
 * @file 通用变换控制点提供者
 * @description 基于 OBB 生成 8 个缩放手柄、1 个顶部旋转手柄与 1 个自定义旋转中心手柄。
 * @module ui/devices-dag/tools/modifier/handles/transform-handle-provider
 * @author Zhou Chenyu
 */

import { obbLocalToWorld, quantizeResizeCursor } from "./obb.js";
import { HANDLE_PRIORITIES } from "./control-handle.js";

/**
 * 旋转柄相对 OBB 上边中点外延的屏幕像素距离
 * @type {number}
 */
const ROTATE_HANDLE_OFFSET_PX = 26;

/**
 * 缩放手柄绘制半径（CSS px）
 * @type {number}
 */
const SCALE_HANDLE_RADIUS_PX = 5;

/**
 * 旋转手柄绘制半径（CSS px）
 * @type {number}
 */
const ROTATE_HANDLE_RADIUS_PX = 5.5;

/**
 * 旋转中心准星绘制半径（CSS px）
 * @type {number}
 */
const PIVOT_HANDLE_RADIUS_PX = 6;

/**
 * 通用控制点屏幕命中半径（CSS px）
 * @type {number}
 */
const DEFAULT_HIT_RADIUS_PX = 11;

/**
 * 8 个缩放手柄在 OBB 局部单位矩形中的符号定义
 * @type {ReadonlyArray<{ id: string, sx: number, sy: number }>}
 */
const SCALE_HANDLE_SPECS = Object.freeze([
  { id: "scale-nw", sx: -1, sy: -1 },
  { id: "scale-n", sx: 0, sy: -1 },
  { id: "scale-ne", sx: 1, sy: -1 },
  { id: "scale-e", sx: 1, sy: 0 },
  { id: "scale-se", sx: 1, sy: 1 },
  { id: "scale-s", sx: 0, sy: 1 },
  { id: "scale-sw", sx: -1, sy: 1 },
  { id: "scale-w", sx: -1, sy: 0 },
]);

/**
 * 生成当前 OBB 的通用变换控制点集合
 * @param {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number }, halfW: number, halfH: number, angle: number }} obb - 选区 OBB
 * @param {{ x: number, y: number } | null | undefined} pivotWorld - 当前旋转中心世界坐标（缺省取 OBB 中心）
 * @param {number} [zoom=1] - 当前视口缩放因子
 * @param {{ showPivot?: boolean }} [options={}] - 可选显示开关
 * @returns {import("./control-handle.js").ControlHandle[]} 控制点数组
 */
function buildTransformHandles(obb, pivotWorld, zoom = 1, options = {}) {
  if (!obb) return [];
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const handles = [];

  for (const spec of SCALE_HANDLE_SPECS) {
    handles.push({
      id: spec.id,
      group: "transform",
      role: "scale",
      shape: "square",
      color: "#ffffff",
      strokeColor: "#007aff",
      worldPos: obbLocalToWorld(obb, {
        x: spec.sx * obb.halfW,
        y: spec.sy * obb.halfH,
      }),
      radiusPx: SCALE_HANDLE_RADIUS_PX,
      hitRadiusPx: DEFAULT_HIT_RADIUS_PX,
      cursor: quantizeResizeCursor(spec.id, obb.angle),
      priority: HANDLE_PRIORITIES.SCALE,
      meta: { sx: spec.sx, sy: spec.sy },
    });
  }

  const rotateOffsetWorld = ROTATE_HANDLE_OFFSET_PX / safeZoom;
  handles.push({
    id: "rotate",
    group: "transform",
    role: "rotate",
    shape: "circle",
    color: "#ffffff",
    strokeColor: "#007aff",
    worldPos: obbLocalToWorld(obb, {
      x: 0,
      y: -(obb.halfH + rotateOffsetWorld),
    }),
    radiusPx: ROTATE_HANDLE_RADIUS_PX,
    hitRadiusPx: DEFAULT_HIT_RADIUS_PX,
    cursor: "grab",
    priority: HANDLE_PRIORITIES.ROTATE,
    meta: {
      stemFrom: obbLocalToWorld(obb, { x: 0, y: -obb.halfH }),
    },
  });

  if (options.showPivot !== false) {
    const resolvedPivot =
      pivotWorld && Number.isFinite(pivotWorld.x) && Number.isFinite(pivotWorld.y)
        ? { x: pivotWorld.x, y: pivotWorld.y }
        : { x: obb.center.x, y: obb.center.y };
    handles.push({
      id: "pivot",
      group: "transform",
      role: "pivot",
      shape: "crosshair",
      color: "#f97316",
      strokeColor: "#ffffff",
      worldPos: resolvedPivot,
      radiusPx: PIVOT_HANDLE_RADIUS_PX,
      hitRadiusPx: DEFAULT_HIT_RADIUS_PX,
      cursor: "crosshair",
      priority: HANDLE_PRIORITIES.PIVOT,
    });
  }

  return handles;
}

export {
  ROTATE_HANDLE_OFFSET_PX,
  SCALE_HANDLE_RADIUS_PX,
  ROTATE_HANDLE_RADIUS_PX,
  PIVOT_HANDLE_RADIUS_PX,
  DEFAULT_HIT_RADIUS_PX,
  buildTransformHandles,
};
