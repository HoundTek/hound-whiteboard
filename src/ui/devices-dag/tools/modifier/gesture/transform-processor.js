/**
 * @file 统一控制点变换手势处理器
 * @description
 * 承担平移、8 缩放（无拖拽镜像翻转 / Shift 锁比例 / Alt 对称缩放）、旋转（Shift 15° 吸附）、
 * 自定义旋转中心拖动与双击归中、多选自由非等比组缩放、对象专属几何手柄编辑与世界轴镜像翻转。
 * @module ui/devices-dag/tools/modifier/gesture/transform-processor
 * @author Zhou Chenyu
 */

import {
  MATH_EPSILON,
  applyMatrix2x2,
  computeGroupObb,
  computeObjectObb,
  containsPointInObb,
  getObbCorners,
  invertMatrix2x2,
  mulMatrix2x2,
  normalizeMatrix,
  obbLocalToWorld,
  worldToObbLocal,
} from "../handles/obb.js";
import { hitTestHandles } from "../handles/control-handle.js";
import { buildTransformHandles } from "../handles/transform-handle-provider.js";
import { getGeometryHandleProvider } from "../handles/geometry-handle-registry.js";
import {
  createHandleOverlayEntry,
  createObbFrameOverlayEntry,
  createPathOverlayEntry,
} from "../../../../components/renderer/ui-overlay-factory.js";
import { DragGestureProcessor } from "./drag-processor.js";

/**
 * 缩放最小正尺寸（CSS px，按 zoom 折算到世界坐标）
 * @type {number}
 */
const MIN_SCALE_SIZE_PX = 4;

/**
 * 旋转 Shift 吸附步长（15° 弧度）
 * @type {number}
 */
const ROTATE_SNAP_STEP_RAD = Math.PI / 12;

/**
 * 触发“小对象内部优先拖拽而非缩放”的最小 OBB 屏幕边长（CSS px）
 * @type {number}
 */
const SMALL_OBB_MOVE_PRIORITY_PX = 28;

/**
 * 默认中心旋转柄显示的最小 OBB 屏幕边长（CSS px）
 * @description 过小对象隐藏默认中心旋转柄，避免吞掉拖拽主体区域；已自定义偏移的 pivot 始终显示。
 * @type {number}
 */
const PIVOT_MIN_OBB_SIZE_PX = 48;

/**
 * 旋转中心双击归中最大时间间隔（ms）
 * @type {number}
 */
const PIVOT_DOUBLE_CLICK_MS = 350;

/**
 * 旋转中心双击归中最大移动距离（CSS px）
 * @type {number}
 */
const PIVOT_DOUBLE_CLICK_DIST_PX = 6;

/**
 * 多选组位姿历史快照表最大容量（Worker 渲染帧匹配用）
 * @type {number}
 */
const MAX_GROUP_POSE_HISTORY = 64;

/**
 * 计算多选对象集合的轻量位姿指纹（用于匹配 Worker 已上屏帧对应的组角度与 pivot）
 * @param {Array<Object>} objects - 对象数组
 * @returns {string} 位姿指纹
 */
function computeGroupPoseFingerprint(objects) {
  const norm = (value, fallback) => {
    const n = Number.isFinite(value) ? value : fallback;
    return Math.abs(n) < 1e-9 ? 0 : n;
  };
  return objects
    .map((obj) => {
      const px = norm(obj?.position?.x, 0).toFixed(4);
      const py = norm(obj?.position?.y, 0).toFixed(4);
      const m = normalizeMatrix(obj?.transform);
      return `${px},${py},${norm(m.a, 1).toFixed(5)},${norm(m.b, 0).toFixed(5)},${norm(m.c, 0).toFixed(5)},${norm(m.d, 1).toFixed(5)}`;
    })
    .join(";");
}

/**
 * 构造绕给定角度的二维旋转矩阵
 * @param {number} angle - 旋转角（弧度）
 * @returns {{ a: number, b: number, c: number, d: number }} 旋转矩阵
 */
function rotationMatrix2x2(angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { a: cos, b: sin, c: -sin, d: cos };
}

/**
 * 构造沿给定 OBB 基底角缩放 (scaleX, scaleY) 的仿射矩阵 R * diag(sx, sy) * R^T
 * @param {number} angle - OBB 旋转角（弧度）
 * @param {number} scaleX - 沿轴 X 缩放因子
 * @param {number} scaleY - 沿轴 Y 缩放因子
 * @returns {{ a: number, b: number, c: number, d: number }} 缩放矩阵
 */
function scaleAlongAngleMatrix(angle, scaleX, scaleY) {
  const r = rotationMatrix2x2(angle);
  const rt = { a: r.a, b: -r.b, c: -r.c, d: r.d };
  const s = { a: scaleX, b: 0, c: 0, d: scaleY };
  return mulMatrix2x2(mulMatrix2x2(r, s), rt);
}

/**
 * 从交互上下文解析视口缩放比例
 * @param {Object} interaction - 当前交互上下文
 * @returns {number} 缩放比例
 */
function resolveZoom(interaction) {
  const z = interaction?.context?.services?.viewport?.zoom;
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/**
 * 从交互上下文解析修饰键状态
 * @param {Object} interaction - 当前交互上下文
 * @returns {{ shiftKey: boolean, altKey: boolean }} 修饰键
 */
function resolveModifiers(interaction) {
  const signals = interaction?.signals ?? [];
  let shiftKey = false;
  let altKey = false;
  for (const s of signals) {
    if (s?.context?.shiftKey) shiftKey = true;
    if (s?.context?.altKey) altKey = true;
  }
  return { shiftKey, altKey };
}

/**
 * 生成当前选中对象集的稳定身份键（检测选集变化以重置会话级组 OBB）
 * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主修改工具
 * @param {Array<Object>} objects - 选中对象
 * @returns {string} 选集键
 */
function computeSelectionKey(modifier, objects) {
  return objects
    .map((obj) => String(modifier.resolveObjectId(obj) ?? ""))
    .sort()
    .join("|");
}

/**
 * 统一控制点变换手势处理器
 * @class
 * @description
 * 管理通用变换控制点（平移、8 缩放、旋转、自定义旋转中心）与对象专属几何控制点，
 * 单选旋转/缩放后保持 OBB 朝向，多选在当次会话内保持组 OBB 朝向。
 * @author Zhou Chenyu
 */
class TransformGestureProcessor {
  /**
   * 内部平移处理器（复用既有锚点拖拽与 displacement 语义）
   * @type {DragGestureProcessor}
   * @private
   */
  _dragProcessor;

  /**
   * 多选会话级组 OBB 旋转角（弧度）
   * @type {number}
   * @private
   */
  _sessionGroupAngle;

  /**
   * 多选会话级自定义旋转中心（世界坐标）
   * @type {{ x: number, y: number } | null}
   * @private
   */
  _sessionPivotWorld;

  /**
   * 上一次记录的选中集合键
   * @type {string}
   * @private
   */
  _selectionKey;

  /**
   * 当前活动手势会话状态
   * @type {Object | null}
   * @private
   */
  _activeGesture;

  /**
   * 最近一次点击旋转中心的时间与坐标（用于双击归中）
   * @type {{ time: number, worldPos: { x: number, y: number } } | null}
   * @private
   */
  _lastPivotClick;

  /**
   * 多选成员位姿指纹到 (groupAngle, pivotWorld) 的有界快照表
   * @type {Map<string, { groupAngle: number, pivotWorld: { x: number, y: number } | null }>}
   * @private
   */
  _groupPoseHistory;

  /**
   * 构造统一控制点变换手势处理器
   * @constructor
   */
  constructor() {
    this._dragProcessor = new DragGestureProcessor();
    this._sessionGroupAngle = 0;
    this._sessionPivotWorld = null;
    this._selectionKey = "";
    this._activeGesture = null;
    this._lastPivotClick = null;
    this._groupPoseHistory = new Map();
  }

  /**
   * 确保会话状态与当前选集匹配
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Array<Object>} objects - 当前对象集
   * @returns {void}
   * @private
   */
  _syncSelectionSession(modifier, objects) {
    const key = computeSelectionKey(modifier, objects);
    if (key !== this._selectionKey) {
      this._selectionKey = key;
      this._sessionGroupAngle = 0;
      this._sessionPivotWorld = null;
      this._lastPivotClick = null;
      this._groupPoseHistory.clear();
      if (objects.length > 1) {
        this._recordGroupPoseSnapshot(objects);
      }
    }
  }

  /**
   * 记录多选对象当前位姿对应的组角度与旋转中心快照
   * @param {Array<Object>} objects - 多选对象集
   * @returns {void}
   * @private
   */
  _recordGroupPoseSnapshot(objects) {
    if (!Array.isArray(objects) || objects.length <= 1) return;
    const fp = computeGroupPoseFingerprint(objects);
    if (this._groupPoseHistory.has(fp)) {
      this._groupPoseHistory.delete(fp);
    }
    this._groupPoseHistory.set(fp, {
      groupAngle: this._sessionGroupAngle,
      pivotWorld: this._sessionPivotWorld ? { ...this._sessionPivotWorld } : null,
    });
    if (this._groupPoseHistory.size > MAX_GROUP_POSE_HISTORY) {
      const oldestKey = this._groupPoseHistory.keys().next().value;
      if (oldestKey !== undefined) {
        this._groupPoseHistory.delete(oldestKey);
      }
    }
  }

  /**
   * 计算当前选中对象的活跃 OBB
   * @param {Array<Object>} objects - 对象集
   * @param {number} [groupAngleOverride] - 可选的组旋转角覆盖值（帧匹配用）
   * @returns {Object | null} OBB
   */
  getActiveObb(objects, groupAngleOverride) {
    if (!Array.isArray(objects) || objects.length === 0) {
      return null;
    }
    if (objects.length === 1) {
      return computeObjectObb(objects[0]);
    }
    const groupAngle =
      groupAngleOverride !== undefined ? groupAngleOverride : this._sessionGroupAngle;
    return computeGroupObb(objects, groupAngle);
  }

  /**
   * 解析当前选区的世界坐标旋转中心
   * @param {Array<Object>} objects - 对象集
   * @param {Object} obb - 当前 OBB
   * @param {{ x: number, y: number } | null} [pivotWorldOverride] - 可选的旋转中心覆盖值（帧匹配用）
   * @returns {{ x: number, y: number }} 旋转中心世界坐标
   */
  resolvePivotWorld(objects, obb, pivotWorldOverride) {
    if (objects.length === 1) {
      const entry = objects[0];
      const localPivot = entry?.pivot ?? entry?.property?.pivot;
      if (
        localPivot &&
        Number.isFinite(localPivot.x) &&
        Number.isFinite(localPivot.y)
      ) {
        const pos = entry.position ?? { x: 0, y: 0 };
        const offset = applyMatrix2x2(entry.transform, localPivot);
        return { x: pos.x + offset.x, y: pos.y + offset.y };
      }
    } else if (pivotWorldOverride !== undefined) {
      if (pivotWorldOverride) return { ...pivotWorldOverride };
    } else if (this._sessionPivotWorld) {
      return { ...this._sessionPivotWorld };
    }
    return { x: obb.center.x, y: obb.center.y };
  }

  /**
   * 构建当前选区的全部控制点（通用 10 点 + 单选专属几何点）
   * @param {Array<Object>} objects - 对象集
   * @param {number} [zoom=1] - 当前缩放因子
   * @param {{ groupAngle?: number, pivotWorld?: { x: number, y: number } | null }} [sessionOverride] - 帧匹配快照覆盖
   * @returns {{ obb: Object | null, pivotWorld: { x: number, y: number } | null, handles: Array<Object> }} 控制点包
   * @private
   */
  _buildHandlesForObjects(objects, zoom = 1, sessionOverride) {
    const obb = this.getActiveObb(objects, sessionOverride?.groupAngle);
    if (!obb) {
      return { obb: null, pivotWorld: null, handles: [] };
    }
    const pivotWorld = this.resolvePivotWorld(
      objects,
      obb,
      sessionOverride?.pivotWorld,
    );
    const hasCustomPivot =
      objects.length === 1
        ? Boolean(objects[0]?.pivot ?? objects[0]?.property?.pivot)
        : Boolean(
            sessionOverride && "pivotWorld" in sessionOverride
              ? sessionOverride.pivotWorld
              : this._sessionPivotWorld,
          );
    const minScreenSide = Math.min(obb.halfW * 2, obb.halfH * 2) * zoom;
    const showPivot = hasCustomPivot || minScreenSide >= PIVOT_MIN_OBB_SIZE_PX;
    const handles = buildTransformHandles(obb, pivotWorld, zoom, { showPivot });

    if (objects.length === 1) {
      const entry = objects[0];
      const provider = getGeometryHandleProvider(entry?.type);
      if (provider) {
        const geomHandles = provider.getHandles(entry, zoom, obb) ?? [];
        handles.push(...geomHandles);
      }
    }

    return { obb, pivotWorld, handles };
  }

  /**
   * 解析当前指针命中的有效控制点（小对象内部点击优先让位给拖拽平移）
   * @param {Object | null} obb - 当前选区 OBB
   * @param {Array<Object>} handles - 全部控制点
   * @param {{ x: number, y: number }} worldPos - 指针世界坐标
   * @param {number} zoom - 缩放比例
   * @returns {Object | null} 有效命中控制点
   * @private
   */
  _resolveEffectiveHandleHit(obb, handles, worldPos, zoom) {
    const hit = hitTestHandles(handles, worldPos, zoom);
    if (!hit || !obb) return hit;
    if (hit.role === "scale" || hit.role === "geometry") {
      const minScreenSide = Math.min(obb.halfW * 2, obb.halfH * 2) * zoom;
      if (minScreenSide < SMALL_OBB_MOVE_PRIORITY_PX && containsPointInObb(obb, worldPos)) {
        return null;
      }
    }
    return hit;
  }

  /**
   * 命中测试当前选区的全部控制点
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Array<Object>} objects - 对象集
   * @param {{ x: number, y: number }} worldPos - 世界坐标点
   * @param {number} [zoom=1] - 当前视口缩放因子
   * @returns {Object | null} 命中的控制点；未命中返回 null
   */
  hitTestHandle(modifier, objects, worldPos, zoom = 1) {
    if (!Array.isArray(objects) || objects.length === 0 || !worldPos) {
      return null;
    }
    this._syncSelectionSession(modifier, objects);
    const { obb, handles } = this._buildHandlesForObjects(objects, zoom);
    return this._resolveEffectiveHandleHit(obb, handles, worldPos, zoom);
  }

  /**
   * 判断世界坐标点是否落在当前选区 OBB 内部
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Array<Object>} objects - 对象集
   * @param {{ x: number, y: number }} worldPos - 世界坐标点
   * @returns {boolean} 是否命中
   */
  containsPoint(modifier, objects, worldPos) {
    if (!Array.isArray(objects) || objects.length === 0 || !worldPos) {
      return false;
    }
    this._syncSelectionSession(modifier, objects);
    const obb = this.getActiveObb(objects);
    return obb ? containsPointInObb(obb, worldPos) : false;
  }

  /**
   * 开始一次控制点或平移手势
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @returns {void}
   */
  begin(modifier, interaction) {
    const { objects, position } = interaction;
    if (!Array.isArray(objects) || objects.length === 0 || !position) return;

    this._syncSelectionSession(modifier, objects);
    const zoom = resolveZoom(interaction);
    const { obb, pivotWorld, handles } = this._buildHandlesForObjects(objects, zoom);
    const hit = this._resolveEffectiveHandleHit(obb, handles, position, zoom);

    const baseMembers = objects.map((obj) => {
      const pos = modifier.resolveModifiedObjectPosition(obj) ?? { x: 0, y: 0 };
      return {
        obj,
        position: { x: pos.x, y: pos.y },
        transform: normalizeMatrix(obj?.transform),
        pivot: obj?.pivot ? { ...obj.pivot } : obj?.property?.pivot ? { ...obj.property.pivot } : null,
        data: obj?.data ? { ...obj.data } : null,
      };
    });
    this._recordGroupPoseSnapshot(objects);

    if (!hit) {
      this._activeGesture = { kind: "move", basePivotWorld: pivotWorld ? { ...pivotWorld } : null };
      this._dragProcessor.begin(modifier, interaction);
      return;
    }

    if (hit.role === "pivot") {
      const now = Date.now();
      const prev = this._lastPivotClick;
      const isDoubleClick =
        prev &&
        now - prev.time <= PIVOT_DOUBLE_CLICK_MS &&
        Math.hypot(position.x - prev.worldPos.x, position.y - prev.worldPos.y) <=
          PIVOT_DOUBLE_CLICK_DIST_PX / zoom;
      if (isDoubleClick) {
        this._lastPivotClick = null;
        if (objects.length === 1) {
          modifier.applyGesturePatch(objects[0], { property: { pivot: null } }, interaction);
        } else {
          this._sessionPivotWorld = null;
        }
        this._activeGesture = null;
        return;
      }
      this._lastPivotClick = { time: now, worldPos: { x: position.x, y: position.y } };
      this._activeGesture = {
        kind: "pivot",
        obb,
        basePivotWorld: { ...pivotWorld },
        baseMembers,
      };
      return;
    }

    if (hit.role === "geometry") {
      const entry = objects[0];
      const provider = getGeometryHandleProvider(entry?.type);
      this._activeGesture = {
        kind: "geometry",
        handle: hit,
        provider,
        startWorldPos: { x: position.x, y: position.y },
        baseEntry: {
          ...entry,
          position: { ...baseMembers[0].position },
          transform: { ...baseMembers[0].transform },
          data: baseMembers[0].data ? { ...baseMembers[0].data } : {},
        },
        baseMembers,
        hadInitialData: entry?.data !== undefined,
        baseGeometryMetrics: entry?.geometryMetrics ? { ...entry.geometryMetrics } : null,
        baseLocalBounds: entry?.localBounds ? { ...entry.localBounds } : null,
        targetObj: entry,
      };
      return;
    }

    if (hit.role === "rotate") {
      const startAngle = Math.atan2(
        position.y - pivotWorld.y,
        position.x - pivotWorld.x,
      );
      this._activeGesture = {
        kind: "rotate",
        obb,
        pivotWorld: { ...pivotWorld },
        startAngle,
        baseGroupAngle: this._sessionGroupAngle,
        basePivotWorld: { ...pivotWorld },
        baseMembers,
      };
      return;
    }

    // 缩放手柄（无镜像翻转）
    this._activeGesture = {
      kind: "scale",
      handle: hit,
      obb,
      pivotWorld: { ...pivotWorld },
      startLocal: worldToObbLocal(obb, position),
      basePivotWorld: { ...pivotWorld },
      baseMembers,
    };
  }

  /**
   * 更新当前控制点或平移手势
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @returns {void}
   */
  update(modifier, interaction) {
    const gesture = this._activeGesture;
    const { position } = interaction;
    if (!gesture || !position) return;

    if (gesture.kind === "move") {
      this._dragProcessor.update(modifier, interaction);
      return;
    }

    if (gesture.kind === "pivot") {
      const local = worldToObbLocal(gesture.obb, position);
      const clampedLocal = {
        x: Math.max(-gesture.obb.halfW, Math.min(gesture.obb.halfW, local.x)),
        y: Math.max(-gesture.obb.halfH, Math.min(gesture.obb.halfH, local.y)),
      };
      const clampedWorld = obbLocalToWorld(gesture.obb, clampedLocal);
      if (gesture.baseMembers.length === 1) {
        const member = gesture.baseMembers[0];
        const inv = invertMatrix2x2(member.transform);
        if (!inv) return;
        const localPivot = applyMatrix2x2(inv, {
          x: clampedWorld.x - member.position.x,
          y: clampedWorld.y - member.position.y,
        });
        modifier.applyGesturePatch(
          member.obj,
          { property: { pivot: { x: localPivot.x, y: localPivot.y } } },
          interaction,
        );
      } else {
        this._sessionPivotWorld = clampedWorld;
        this._recordGroupPoseSnapshot(gesture.baseMembers.map((m) => m.obj));
      }
      return;
    }

    if (gesture.kind === "geometry") {
      if (!gesture.provider) return;
      const patch = gesture.provider.computePatch(gesture.handle, position, {
        entry: gesture.baseEntry,
        startWorldPos: gesture.startWorldPos,
        zoom: resolveZoom(interaction),
      });
      if (patch) {
        modifier.applyGesturePatch(gesture.targetObj, patch, interaction);
      }
      return;
    }

    const { shiftKey, altKey } = resolveModifiers(interaction);

    if (gesture.kind === "rotate") {
      let deltaAngle =
        Math.atan2(
          position.y - gesture.pivotWorld.y,
          position.x - gesture.pivotWorld.x,
        ) - gesture.startAngle;
      if (shiftKey) {
        deltaAngle =
          Math.round(deltaAngle / ROTATE_SNAP_STEP_RAD) * ROTATE_SNAP_STEP_RAD;
      }
      const rot = rotationMatrix2x2(deltaAngle);
      for (const member of gesture.baseMembers) {
        const nextTransform = mulMatrix2x2(rot, member.transform);
        const rel = {
          x: member.position.x - gesture.pivotWorld.x,
          y: member.position.y - gesture.pivotWorld.y,
        };
        const rotRel = applyMatrix2x2(rot, rel);
        modifier.applyGesturePatch(
          member.obj,
          {
            position: {
              x: gesture.pivotWorld.x + rotRel.x,
              y: gesture.pivotWorld.y + rotRel.y,
            },
            transform: nextTransform,
          },
          interaction,
        );
      }
      if (gesture.baseMembers.length > 1) {
        this._sessionGroupAngle = gesture.baseGroupAngle + deltaAngle;
        this._recordGroupPoseSnapshot(gesture.baseMembers.map((m) => m.obj));
      }
      return;
    }

    if (gesture.kind === "scale") {
      const { obb, handle, pivotWorld, baseMembers } = gesture;
      const sx = handle.meta?.sx ?? 0;
      const sy = handle.meta?.sy ?? 0;
      const zoom = resolveZoom(interaction);
      const minHalf = MIN_SCALE_SIZE_PX / zoom / 2;
      const cursorLocal = worldToObbLocal(obb, position);

      const anchorLocal = altKey
        ? worldToObbLocal(obb, pivotWorld)
        : { x: -sx * obb.halfW, y: -sy * obb.halfH };
      const anchorWorld = obbLocalToWorld(obb, anchorLocal);

      let scaleX = 1;
      let scaleY = 1;
      let canScaleX = false;
      let canScaleY = false;

      if (sx !== 0) {
        const rawWidth = obb.halfW * 2;
        if (rawWidth > MATH_EPSILON) {
          if (altKey) {
            const rawSpan = Math.abs(gesture.startLocal.x - anchorLocal.x);
            if (rawSpan > MATH_EPSILON) {
              const nextSpan = Math.max(minHalf, Math.abs(cursorLocal.x - anchorLocal.x));
              scaleX = nextSpan / rawSpan;
              canScaleX = true;
            }
          } else {
            const nextWidth = Math.max(minHalf * 2, sx * (cursorLocal.x - anchorLocal.x));
            scaleX = nextWidth / rawWidth;
            canScaleX = true;
          }
        }
      }

      if (sy !== 0) {
        const rawHeight = obb.halfH * 2;
        if (rawHeight > MATH_EPSILON) {
          if (altKey) {
            const rawSpan = Math.abs(gesture.startLocal.y - anchorLocal.y);
            if (rawSpan > MATH_EPSILON) {
              const nextSpan = Math.max(minHalf, Math.abs(cursorLocal.y - anchorLocal.y));
              scaleY = nextSpan / rawSpan;
              canScaleY = true;
            }
          } else {
            const nextHeight = Math.max(minHalf * 2, sy * (cursorLocal.y - anchorLocal.y));
            scaleY = nextHeight / rawHeight;
            canScaleY = true;
          }
        }
      }

      if (shiftKey && sx !== 0 && sy !== 0) {
        if (canScaleX || canScaleY) {
          let uniform;
          if (canScaleX && canScaleY) {
            uniform =
              Math.abs(scaleX - 1) >= Math.abs(scaleY - 1) ? scaleX : scaleY;
          } else {
            uniform = canScaleX ? scaleX : scaleY;
          }
          const minScaleX =
            canScaleX && obb.halfW > MATH_EPSILON ? minHalf / obb.halfW : uniform;
          const minScaleY =
            canScaleY && obb.halfH > MATH_EPSILON ? minHalf / obb.halfH : uniform;
          const clampedUniform = Math.max(uniform, minScaleX, minScaleY);
          scaleX = canScaleX ? clampedUniform : 1;
          scaleY = canScaleY ? clampedUniform : 1;
        } else {
          scaleX = 1;
          scaleY = 1;
        }
      }

      const scaleMat = scaleAlongAngleMatrix(obb.angle, scaleX, scaleY);
      for (const member of baseMembers) {
        const nextTransform = mulMatrix2x2(scaleMat, member.transform);
        const rel = {
          x: member.position.x - anchorWorld.x,
          y: member.position.y - anchorWorld.y,
        };
        const scaledRel = applyMatrix2x2(scaleMat, rel);
        modifier.applyGesturePatch(
          member.obj,
          {
            position: {
              x: anchorWorld.x + scaledRel.x,
              y: anchorWorld.y + scaledRel.y,
            },
            transform: nextTransform,
          },
          interaction,
        );
      }
      if (baseMembers.length > 1 && this._sessionPivotWorld && !altKey) {
        const relP = {
          x: gesture.basePivotWorld.x - anchorWorld.x,
          y: gesture.basePivotWorld.y - anchorWorld.y,
        };
        const scaledP = applyMatrix2x2(scaleMat, relP);
        this._sessionPivotWorld = {
          x: anchorWorld.x + scaledP.x,
          y: anchorWorld.y + scaledP.y,
        };
      }
      if (baseMembers.length > 1) {
        this._recordGroupPoseSnapshot(baseMembers.map((m) => m.obj));
      }
    }
  }

  /**
   * 结束当前手势
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @returns {void}
   */
  complete(modifier, interaction) {
    if (this._activeGesture?.kind === "move") {
      this._dragProcessor.complete(modifier, interaction);
    }
    this._activeGesture = null;
    if (Array.isArray(interaction?.objects) && interaction.objects.length > 1) {
      this._recordGroupPoseSnapshot(interaction.objects);
    }
  }

  /**
   * 取消当前手势并回滚到初始位姿（无分子回退路径）
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @returns {void}
   */
  cancel(modifier, interaction) {
    const gesture = this._activeGesture;
    if (gesture?.kind === "move") {
      this._dragProcessor.cancel(modifier, interaction);
    } else if (gesture?.kind === "geometry") {
      const target = gesture.targetObj;
      const baseData = gesture.baseMembers?.[0]?.data;
      const restoreData = baseData
        ? { ...baseData }
        : gesture.baseGeometryMetrics
          ? { ...gesture.baseGeometryMetrics }
          : undefined;
      const patch = {};
      if (restoreData) patch.data = restoreData;
      modifier.applyGesturePatch(target, patch, interaction);
      if (target && !gesture.hadInitialData && typeof target.setData !== "function") {
        delete target.data;
      }
      if (target && gesture.baseGeometryMetrics !== undefined) {
        target.geometryMetrics = gesture.baseGeometryMetrics
          ? { ...gesture.baseGeometryMetrics }
          : null;
      }
      if (target && gesture.baseLocalBounds !== undefined) {
        target.localBounds = gesture.baseLocalBounds
          ? { ...gesture.baseLocalBounds }
          : null;
      }
    } else if (gesture?.baseMembers) {
      for (const member of gesture.baseMembers) {
        const patch = {
          position: { ...member.position },
          transform: { ...member.transform },
        };
        if (member.data) patch.data = { ...member.data };
        if (gesture.kind === "pivot") {
          patch.property = { pivot: member.pivot ? { ...member.pivot } : null };
        }
        modifier.applyGesturePatch(member.obj, patch, interaction);
      }
      if (gesture.baseGroupAngle !== undefined) {
        this._sessionGroupAngle = gesture.baseGroupAngle;
      }
      if (gesture.basePivotWorld) {
        this._sessionPivotWorld = { ...gesture.basePivotWorld };
      }
    } else {
      this._dragProcessor.cancel(modifier, interaction);
    }
    this._activeGesture = null;
  }

  /**
   * 无状态位移增量（WASD 等）
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @returns {void}
   */
  displace(modifier, interaction) {
    this._dragProcessor.displace(modifier, interaction);
    if (this._sessionPivotWorld && interaction?.displacement) {
      this._sessionPivotWorld = {
        x: this._sessionPivotWorld.x + interaction.displacement.x,
        y: this._sessionPivotWorld.y + interaction.displacement.y,
      };
    }
    if (Array.isArray(interaction?.objects) && interaction.objects.length > 1) {
      this._recordGroupPoseSnapshot(interaction.objects);
    }
  }

  /**
   * 绕当前选区中心按屏幕水平/垂直轴镜像翻转选中对象
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Object} interaction - 交互上下文
   * @param {"horizontal" | "vertical"} axis - 镜像轴
   * @returns {void}
   */
  flip(modifier, interaction, axis) {
    const objects = interaction?.objects ?? [];
    if (objects.length === 0) return;

    this._syncSelectionSession(modifier, objects);
    const obb = this.getActiveObb(objects);
    if (!obb) return;

    const mirror =
      axis === "vertical"
        ? { a: 1, b: 0, c: 0, d: -1 }
        : { a: -1, b: 0, c: 0, d: 1 };
    const center = obb.center;

    for (const obj of objects) {
      const pos = modifier.resolveModifiedObjectPosition(obj) ?? { x: 0, y: 0 };
      const baseTransform = normalizeMatrix(obj?.transform);
      const nextTransform = mulMatrix2x2(mirror, baseTransform);
      const rel = { x: pos.x - center.x, y: pos.y - center.y };
      const mirroredRel = applyMatrix2x2(mirror, rel);
      modifier.applyGesturePatch(
        obj,
        {
          position: { x: center.x + mirroredRel.x, y: center.y + mirroredRel.y },
          transform: nextTransform,
        },
        interaction,
      );
    }

    if (objects.length > 1) {
      this._sessionGroupAngle = -this._sessionGroupAngle;
      if (this._sessionPivotWorld) {
        const relP = {
          x: this._sessionPivotWorld.x - center.x,
          y: this._sessionPivotWorld.y - center.y,
        };
        const mirroredP = applyMatrix2x2(mirror, relP);
        this._sessionPivotWorld = {
          x: center.x + mirroredP.x,
          y: center.y + mirroredP.y,
        };
      }
      this._recordGroupPoseSnapshot(objects);
    }
  }

  /**
   * 收集当前选区的 OBB 线框、旋转连线、辅助轴线与全部控制点 overlay 条目
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Array<Object>} displayEntries - 同帧锁步后的显示位姿条目
   * @param {import("../../../../components/orchestration/viewport.js").Viewport} viewport - 视口
   * @returns {Array<Object>} overlay 条目数组
   */
  collectOverlayEntries(modifier, displayEntries, viewport) {
    if (!Array.isArray(displayEntries) || displayEntries.length === 0) {
      return [];
    }
    this._syncSelectionSession(modifier, displayEntries);
    const rawZoom = viewport?.renderedZoom ?? viewport?.zoom;
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const sessionOverride =
      displayEntries.length > 1
        ? this._groupPoseHistory.get(computeGroupPoseFingerprint(displayEntries))
        : undefined;
    const { obb, handles } = this._buildHandlesForObjects(
      displayEntries,
      zoom,
      sessionOverride,
    );
    if (!obb) return [];

    const entries = [];

    // 1. OBB 闭合外框
    const frameEntry = createObbFrameOverlayEntry(obb, {
      source: "transform-obb-frame",
      strokeStyle: "#007aff",
      lineWidth: 1,
    });
    if (frameEntry) entries.push(frameEntry);

    // 2. 旋转柄连线与椭圆专属轴虚线引导
    for (const handle of handles) {
      if (handle.id === "rotate" && handle.meta?.stemFrom) {
        const stem = createPathOverlayEntry([handle.meta.stemFrom, handle.worldPos], {
          source: "transform-rotate-stem",
          strokeStyle: "#007aff",
          lineWidth: 1,
        });
        if (stem) entries.push(stem);
      } else if (handle.role === "geometry" && handle.meta?.guideFrom && handle.meta?.guideTo) {
        const guide = createPathOverlayEntry([handle.meta.guideFrom, handle.meta.guideTo], {
          source: `geometry-guide:${handle.id}`,
          strokeStyle: "#10b981",
          lineWidth: 1,
          lineDash: [3, 3],
        });
        if (guide) entries.push(guide);
      }
    }

    // 3. 全部控制点（按 priority 升序画，高优先级压在最上层）
    const sortedHandles = [...handles].sort((a, b) => a.priority - b.priority);
    for (const handle of sortedHandles) {
      const hEntry = createHandleOverlayEntry(handle);
      if (hEntry) entries.push(hEntry);
    }

    return entries;
  }

  /**
   * 外部状态同步（如 undo/redo 或远端回放更新对象位姿后对齐组角度与旋转中心）
   * @param {import("../object-modifier.js").ObjectModifierTool} modifier - 宿主工具
   * @param {Array<Object>} objects - 已同步后的当前选中对象集
   * @returns {void}
   */
  syncExternalState(modifier, objects) {
    if (!Array.isArray(objects) || objects.length <= 1) return;
    this._syncSelectionSession(modifier, objects);
    const snapshot = this._groupPoseHistory.get(computeGroupPoseFingerprint(objects));
    if (snapshot) {
      this._sessionGroupAngle = snapshot.groupAngle;
      this._sessionPivotWorld = snapshot.pivotWorld ? { ...snapshot.pivotWorld } : null;
    } else {
      this._sessionGroupAngle = 0;
      this._sessionPivotWorld = null;
      this._recordGroupPoseSnapshot(objects);
    }
  }

  /**
   * 重置手势与会话状态
   * @returns {void}
   */
  reset() {
    this._dragProcessor.reset();
    this._activeGesture = null;
    this._sessionGroupAngle = 0;
    this._sessionPivotWorld = null;
    this._selectionKey = "";
    this._lastPivotClick = null;
    this._groupPoseHistory.clear();
  }
}

export {
  MIN_SCALE_SIZE_PX,
  ROTATE_SNAP_STEP_RAD,
  PIVOT_DOUBLE_CLICK_MS,
  PIVOT_DOUBLE_CLICK_DIST_PX,
  TransformGestureProcessor,
};
