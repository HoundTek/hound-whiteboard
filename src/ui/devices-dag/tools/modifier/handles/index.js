/**
 * @file 控制点子模块统一入口
 * @description 聚合导出 OBB 数学、控制点命中、通用变换手柄与对象专属几何手柄注册表。
 * @module ui/devices-dag/tools/modifier/handles/index
 * @author Zhou Chenyu
 */

export {
  MATH_EPSILON,
  normalizeMatrix,
  invertMatrix2x2,
  mulMatrix2x2,
  applyMatrix2x2,
  polarDecompose2x2,
  resolveEntryLocalBounds,
  computeObjectObb,
  computeGroupObb,
  getObbCorners,
  worldToObbLocal,
  obbLocalToWorld,
  containsPointInObb,
  quantizeResizeCursor,
} from "./obb.js";

export { HANDLE_PRIORITIES, hitTestHandles } from "./control-handle.js";

export {
  ROTATE_HANDLE_OFFSET_PX,
  SCALE_HANDLE_RADIUS_PX,
  ROTATE_HANDLE_RADIUS_PX,
  PIVOT_HANDLE_RADIUS_PX,
  DEFAULT_HIT_RADIUS_PX,
  buildTransformHandles,
} from "./transform-handle-provider.js";

export {
  MIN_GEOMETRY_RADIUS,
  GEOMETRY_HANDLE_RADIUS_PX,
  GEOMETRY_HIT_RADIUS_PX,
  registerGeometryHandleProvider,
  getGeometryHandleProvider,
} from "./geometry-handle-registry.js";
