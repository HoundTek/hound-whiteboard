/**
 * @file 统一控制点纯数据描述符与命中测试
 * @description 定义通用变换手柄与对象专属几何手柄共享的优先级常量与屏幕半径命中测试。
 * @module ui/devices-dag/tools/modifier/handles/control-handle
 * @author Zhou Chenyu
 */

/**
 * 控制点命中优先级（数值越大越优先）
 * @type {Readonly<{ GEOMETRY: number, PIVOT: number, ROTATE: number, SCALE: number }>}
 */
const HANDLE_PRIORITIES = Object.freeze({
  GEOMETRY: 400,
  PIVOT: 300,
  ROTATE: 200,
  SCALE: 100,
});

/**
 * 控制点纯数据描述符
 * @typedef {Object} ControlHandle
 * @property {string} id - 唯一标识（如 "scale-nw"、"rotate"、"pivot"、"geom:radius"）
 * @property {"transform" | "geometry"} group - 所属分组
 * @property {"scale" | "rotate" | "pivot" | "geometry"} role - 语义角色
 * @property {"square" | "circle" | "diamond" | "crosshair"} shape - 绘制形状
 * @property {string} color - 主颜色
 * @property {string} [strokeColor] - 描边色
 * @property {{ x: number, y: number }} worldPos - 当前世界坐标
 * @property {number} radiusPx - 屏幕固定绘制半径（CSS px）
 * @property {number} hitRadiusPx - 屏幕命中半径（CSS px）
 * @property {string} cursor - CSS cursor 样式
 * @property {number} priority - 命中优先级
 * @property {Record<string, any>} [meta] - 提供者专属附加元数据
 */

/**
 * 在控制点列表中按屏幕命中半径查找最高优先级手柄
 * @param {ControlHandle[]} handles - 当前活跃控制点列表
 * @param {{ x: number, y: number }} worldPos - 指针世界坐标
 * @param {number} [zoom=1] - 当前视口缩放因子
 * @returns {ControlHandle | null} 命中的控制点；未命中返回 null
 */
function hitTestHandles(handles, worldPos, zoom = 1) {
  if (!Array.isArray(handles) || handles.length === 0 || !worldPos) {
    return null;
  }
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;

  let best = null;
  let bestDist = Infinity;

  for (const handle of handles) {
    if (!handle?.worldPos) continue;
    const hitRadiusWorld = (handle.hitRadiusPx ?? 10) / safeZoom;
    const dist = Math.hypot(
      worldPos.x - handle.worldPos.x,
      worldPos.y - handle.worldPos.y,
    );
    if (dist > hitRadiusWorld) continue;

    if (
      !best ||
      handle.priority > best.priority ||
      (handle.priority === best.priority && dist < bestDist)
    ) {
      best = handle;
      bestDist = dist;
    }
  }

  return best;
}

export { HANDLE_PRIORITIES, hitTestHandles };
