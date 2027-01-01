/**
 * @file 笔画对象定义
 * @description 定义白板笔画对象的几何表示与渲染支持。
 * @module kernel/objects/stroke/stroke
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { Matrix, Vector } from "../../utils/math.js";
import {
  PathRange,
  RectangleRange,
  pointToPolylineDistance,
} from "../../range/index.js";
import { BasicObject } from "../basic-obj.js";

const DEFAULT_STROKE_PROPERTY = Object.freeze({
  /**
   * 笔画颜色
   */
  color: "#000000",

  /**
   * 笔画宽度
   */
  width: 1,

  /**
   * 线段连接处的样式
   */
  lineJoin: "round",

  /**
   * 线段端点的样式
   */
  lineCap: "round",
});

/**
 * 允许的线段连接样式
 * @description
 * miter 的尖角长度是 `miterLimit × width / 2`，默认 `miterLimit` 为 10，
 * 最坏可达 5 倍线宽，与包围盒没有比例关系：按包围盒加留白扩出的脏区仍会漏掉尖角。
 * 局部失效依赖「着墨范围 ⊆ 包围盒 ⊕ 留白」这条不变式（由绘制边界测试守住），
 * 因此只允许能守住它的取值。笔刷体系确定之前先只保留 round 与 bevel。
 * @type {ReadonlyArray<string>}
 */
const SUPPORTED_LINE_JOINS = Object.freeze(["round", "bevel"]);

/**
 * 允许的线段端点样式
 * @description
 * square 端点的方角斜向伸出 `width / 2 × √2`，超过按半线宽计算的留白；
 * 要支持它必须同时把留白放大到 `width / 2 × √2`。
 * @type {ReadonlyArray<string>}
 */
const SUPPORTED_LINE_CAPS = Object.freeze(["round", "butt"]);

/**
 * 归一化线段连接样式
 * @param {string} [value] - 原始取值
 * @returns {string} 可用取值
 */
function normalizeLineJoin(value) {
  return SUPPORTED_LINE_JOINS.includes(value)
    ? value
    : DEFAULT_STROKE_PROPERTY.lineJoin;
}

/**
 * 归一化线段端点样式
 * @param {string} [value] - 原始取值
 * @returns {string} 可用取值
 */
function normalizeLineCap(value) {
  return SUPPORTED_LINE_CAPS.includes(value)
    ? value
    : DEFAULT_STROKE_PROPERTY.lineCap;
}

/**
 * 计算点列的轴对齐包围盒
 * @description
 * 直接在原点上取极值，不复制点。
 * 这里不能走 `RectangleRange.from()`，因为那会先把整个点列克隆一遍；
 * 本函数在笔画逐点追加的热路径上被反复调用。
 * @param {Array<Vector>} points - 点列
 * @returns {RectangleRange} 包围盒，点列为空时返回零矩形
 */
function calculatePointBounds(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }

  if (minX === Infinity) return new RectangleRange(0, 0, 0, 0);
  return new RectangleRange(minX, minY, maxX - minX, maxY - minY);
}

/**
 * 几何区间计算浮点误差容忍值
 * @type {number}
 */
const ERASE_GEOMETRY_EPSILON = 1e-9;

/**
 * 计算线段参数区间与圆盘的交集
 * @param {{x: number, y: number}} start - 线段起点
 * @param {{x: number, y: number}} delta - 线段向量
 * @param {{x: number, y: number}} center - 圆盘圆心
 * @param {number} radius - 圆盘半径
 * @returns {?[number, number]} 落在圆盘内的参数区间；无交集时为 null
 */
function segmentDiskInterval(start, delta, center, radius) {
  const a = delta.x * delta.x + delta.y * delta.y;
  const fx = start.x - center.x;
  const fy = start.y - center.y;
  const c = fx * fx + fy * fy - radius * radius;
  if (a <= ERASE_GEOMETRY_EPSILON) {
    return c <= ERASE_GEOMETRY_EPSILON ? [0, 1] : null;
  }
  const b = 2 * (fx * delta.x + fy * delta.y);
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) return null;
  const root = Math.sqrt(Math.max(0, discriminant));
  const lo = Math.max(0, (-b - root) / (2 * a));
  const hi = Math.min(1, (-b + root) / (2 * a));
  if (hi < lo - ERASE_GEOMETRY_EPSILON) return null;
  return [lo, hi];
}

/**
 * 计算线段参数区间内线性量落在指定带内的部分
 * @param {number} value0 - 参数 0 处的取值
 * @param {number} value1 - 参数 1 处的取值
 * @param {number} low - 允许下界
 * @param {number} high - 允许上界
 * @returns {?[number, number]} 满足条件的参数区间；无交集时为 null
 */
function linearBandInterval(value0, value1, low, high) {
  if (Math.abs(value1) <= ERASE_GEOMETRY_EPSILON) {
    return value0 >= low - ERASE_GEOMETRY_EPSILON &&
      value0 <= high + ERASE_GEOMETRY_EPSILON
      ? [0, 1]
      : null;
  }
  const first = (low - value0) / value1;
  const second = (high - value0) / value1;
  const lo = Math.max(0, Math.min(first, second));
  const hi = Math.min(1, Math.max(first, second));
  if (hi < lo - ERASE_GEOMETRY_EPSILON) return null;
  return [lo, hi];
}

/**
 * 计算两段线段的参数交叠区间
 * @param {?[number, number]} left - 第一段参数区间
 * @param {?[number, number]} right - 第二段参数区间
 * @returns {?[number, number]} 交叠后的参数区间；无交集时为 null
 */
function intersectIntervals(left, right) {
  if (left === null || right === null) return null;
  const lo = Math.max(left[0], right[0]);
  const hi = Math.min(left[1], right[1]);
  if (hi < lo - ERASE_GEOMETRY_EPSILON) return null;
  return [lo, hi];
}

/**
 * 计算线段参数区间与 trail 胶囊形的交叠区间
 * @param {{x: number, y: number}} start - 线段起点
 * @param {{x: number, y: number}} delta - 线段向量
 * @param {Array<{x: number, y: number}>} trailPoints - 橡皮轨迹点列
 * @param {number} radius - 橡皮阈值（世界单位）
 * @returns {Array<[number, number]>} 合并后的参数区间列表
 */
function segmentEraseIntervals(start, delta, trailPoints, radius) {
  const intervals = [];
  if (trailPoints.length === 1) {
    const interval = segmentDiskInterval(start, delta, trailPoints[0], radius);
    if (interval !== null) intervals.push(interval);
    return intervals;
  }
  for (let i = 1; i < trailPoints.length; i += 1) {
    const trailStart = trailPoints[i - 1];
    const trailEnd = trailPoints[i];
    const startDisk = segmentDiskInterval(start, delta, trailStart, radius);
    if (startDisk !== null) intervals.push(startDisk);
    const endDisk = segmentDiskInterval(start, delta, trailEnd, radius);
    if (endDisk !== null) intervals.push(endDisk);
    const nx = trailEnd.x - trailStart.x;
    const ny = trailEnd.y - trailStart.y;
    const trailLengthSq = nx * nx + ny * ny;
    if (trailLengthSq <= ERASE_GEOMETRY_EPSILON) continue;
    const trailLength = Math.sqrt(trailLengthSq);
    const dx = start.x - trailStart.x;
    const dy = start.y - trailStart.y;
    const projectionInterval = linearBandInterval(
      dx * nx + dy * ny,
      delta.x * nx + delta.y * ny,
      0,
      trailLengthSq,
    );
    const cross0 = nx * dy - ny * dx;
    const cross1 = nx * delta.y - ny * delta.x;
    const limit = radius * trailLength;
    const perpendicularInterval = linearBandInterval(
      cross0,
      cross1,
      -limit,
      limit,
    );
    const stripInterval = intersectIntervals(
      projectionInterval,
      perpendicularInterval,
    );
    if (stripInterval !== null) intervals.push(stripInterval);
  }
  return mergeIntervals(intervals);
}

/**
 * 合并参数区间列表
 * @param {Array<[number, number]>} intervals - 原始区间列表
 * @returns {Array<[number, number]>} 合并重叠或相接后的区间列表
 */
function mergeIntervals(intervals) {
  const sorted = intervals
    .filter(
      (interval) =>
        interval[1] - interval[0] > ERASE_GEOMETRY_EPSILON,
    )
    .map((interval) => [
      Math.max(0, interval[0]),
      Math.min(1, interval[1]),
    ])
    .sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && interval[0] <= last[1] + ERASE_GEOMETRY_EPSILON) {
      last[1] = Math.max(last[1], interval[1]);
    } else {
      merged.push(interval);
    }
  }
  return merged;
}

/**
 * 取单位区间中未被擦除区间覆盖的部分
 * @param {Array<[number, number]>} erased - 已擦除参数区间列表
 * @returns {Array<[number, number]>} 保留参数区间列表
 */
function survivingIntervals(erased) {
  const surviving = [];
  let cursor = 0;
  for (const [lo, hi] of erased) {
    if (lo > cursor + ERASE_GEOMETRY_EPSILON) surviving.push([cursor, lo]);
    cursor = Math.max(cursor, hi);
  }
  if (cursor < 1 - ERASE_GEOMETRY_EPSILON) surviving.push([cursor, 1]);
  return surviving;
}

/**
 * 在两点之间线性插值
 * @param {{x: number, y: number}} start - 起点
 * @param {{x: number, y: number}} end - 终点
 * @param {number} t - 插值参数
 * @returns {{x: number, y: number}} 插值点
 */
function interpolatePoint(start, end, t) {
  return {
    x: start.x + (end.x - start.x) * t,
    y: start.y + (end.y - start.y) * t,
  };
}

/**
 * 笔画类
 * @class
 * @todo 现在的这个笔画类的结构是不支持更换笔刷的。要想有这个功能，必须重构。
 * @author Zhou Chenyu
 */
class StrokeObject extends BasicObject {
  constructor(id, position, property = {}, data = {}) {
    super(id, position, property, data);
    this.property = { ...DEFAULT_STROKE_PROPERTY, ...this.property };
    this.property.lineJoin = normalizeLineJoin(this.property.lineJoin);
    this.property.lineCap = normalizeLineCap(this.property.lineCap);
    this.rich.localPathRange = new PathRange([]);
    /**
     * 世界坐标点列的惰性缓存
     * @type {{ version: number, pathRange: PathRange } | null}
     */
    this.rich.worldPathRangeCache = null;
    this._onDataChange(Object.keys(data));
  }

  isErasable() {
    return true;
  }

  getLocalBounds() {
    const points = this.rich.localPathRange?.points ?? [];
    if (points.length === 0) {
      return new RectangleRange(0, 0, 0, 0);
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of points) {
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }
    return new RectangleRange(minX, minY, maxX - minX, maxY - minY);
  }

  calculateRichDatas() {
    const points = this.rich.localPathRange.points;
    this.rich.worldPathRangeCache = null;
    this.bumpGeometryVersion();

    if (points.length === 0) {
      this.rich.boundingBox = new RectangleRange(0, 0, 0, 0);
      return;
    }

    // 精确包围盒仍需逐点变换，但不再把世界点数组留在内存里
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of points) {
      const world = Vector.mulMatrix(this.transform, point);
      if (world.x < minX) minX = world.x;
      if (world.y < minY) minY = world.y;
      if (world.x > maxX) maxX = world.x;
      if (world.y > maxY) maxY = world.y;
    }
    this.rich.boundingBox = new RectangleRange(minX, minY, maxX - minX, maxY - minY);
  }

  /**
   * 取世界坐标点列
   * @description
   * 首次调用时按当前变换物化并缓存，几何变更后由 `geometryVersion` 判定过期。
   * 派生数据只在这一步产生，不在构造期常驻。
   * @returns {PathRange} 世界坐标点列
   */
  getWorldPathRange() {
    const cached = this.rich.worldPathRangeCache;
    if (cached && cached.version === this.geometryVersion) {
      return cached.pathRange;
    }

    const pathRange = StrokeObject.createWorldPathRange(this.data, this.transform);
    this.rich.worldPathRangeCache = {
      version: this.geometryVersion,
      pathRange,
    };
    return pathRange;
  }

  /**
   * 从原始点列构造世界路径范围
   * @param {Record<string, any>} data - 点列数据
   * @param {Matrix} transform - 变换矩阵
   * @returns {PathRange} 世界路径范围
   */
  static createWorldPathRange(data, transform) {
    const points = (data.points ?? []).map((point) =>
      Vector.mulMatrix(transform, new Vector(point.x, point.y)),
    );
    return new PathRange(points);
  }

  /**
   * 从序列化快照构造世界路径范围
   * @param {Object} serialized - 序列化快照
   * @returns {PathRange} 世界路径范围
   */
  static rangeFromSerialized(serialized) {
    return StrokeObject.createWorldPathRange(serialized.data ?? {}, Matrix.parse(serialized.transform));
  }

  _onDataChange(keys) {
    if (keys.includes("points") && Array.isArray(this.data.points)) {
      const vecs = this.data.points.map((p) => new Vector(p.x, p.y));
      this.rich.localPathRange = new PathRange(vecs);
      this.calculateRichDatas();
    }
  }

  setTransform(trans) {
    this.transform = trans;
    this.calculateRichDatas();
  }

  /**
   * 按橡皮轨迹擦除笔画点段
   * @description 按胶囊形擦除区域精确裁剪每条线段：阈值 = 橡皮半径 + 笔画世界宽度的一半
   * （宽度随 transform 缩放，按 sqrt(|det|) 折算到世界坐标）。
   * 仅移除线段真正落入擦除区域的部分，切割边界以插值点写入；
   * 保留的极大连续未擦线段链聚合为剩余点段返回，未移动的原顶点直接复用原对象。
   * @override
   * @param {Array<{x: number, y: number}>} trailPoints - 橡皮轨迹点列（世界坐标）
   * @param {number} radius - 橡皮半径（世界单位）
   * @returns {null | { kind: "delete" } | { kind: "replace", patch: { data: { points: Array<{x: number, y: number}> } }, splits?: Array<{ data: { points: Array<{x: number, y: number}> } }> }} 对象自描述擦除结果
   */
  eraseData(trailPoints, radius) {
    const localPoints = Array.isArray(this.data.points)
      ? this.data.points
      : [];
    const pointCount = localPoints.length;

    if (
      pointCount === 0 ||
      !Array.isArray(trailPoints) ||
      trailPoints.length === 0
    ) {
      return null;
    }

    const scale = Math.sqrt(Math.abs(this.transform.det()));
    const threshold = radius + (this.property.width * scale) / 2;

    // 逐点变换到世界坐标，与 data.points 保持索引对应；
    // 裁剪边界按同一线性参数映射回局部坐标写回
    const worldPoints = localPoints.map((point) => {
      const transformed = Vector.mulMatrix(this.transform, point);
      return new Vector(
        this.position.x + transformed.x,
        this.position.y + transformed.y,
      );
    });

    if (pointCount === 1) {
      return pointToPolylineDistance(worldPoints[0], trailPoints) <= threshold
        ? { kind: "delete" }
        : null;
    }

    const runs = [];
    let currentRun = null;
    let hasErased = false;
    for (let i = 0; i < pointCount - 1; i += 1) {
      const worldStart = worldPoints[i];
      const worldEnd = worldPoints[i + 1];
      const delta = {
        x: worldEnd.x - worldStart.x,
        y: worldEnd.y - worldStart.y,
      };
      const erased = segmentEraseIntervals(
        worldStart,
        delta,
        trailPoints,
        threshold,
      );
      if (erased.length === 0) {
        const start = localPoints[i];
        const end = localPoints[i + 1];
        if (currentRun !== null) {
          currentRun.push(end);
        } else {
          currentRun = [start, end];
        }
        continue;
      }
      hasErased = true;
      const surviving = survivingIntervals(erased);
      if (surviving.length === 0) {
        if (currentRun !== null) {
          runs.push(currentRun);
          currentRun = null;
        }
        continue;
      }
      for (const [startT, endT] of surviving) {
        const start =
          startT <= ERASE_GEOMETRY_EPSILON
            ? localPoints[i]
            : interpolatePoint(localPoints[i], localPoints[i + 1], startT);
        const end =
          endT >= 1 - ERASE_GEOMETRY_EPSILON
            ? localPoints[i + 1]
            : interpolatePoint(localPoints[i], localPoints[i + 1], endT);
        if (startT <= ERASE_GEOMETRY_EPSILON && currentRun !== null) {
          if (currentRun[currentRun.length - 1] !== start) {
            currentRun.push(start);
          }
          currentRun.push(end);
        } else {
          if (currentRun !== null) {
            runs.push(currentRun);
          }
          currentRun = [start, end];
        }
        if (endT < 1 - ERASE_GEOMETRY_EPSILON) {
          runs.push(currentRun);
          currentRun = null;
        }
      }
    }
    if (currentRun !== null) runs.push(currentRun);

    if (!hasErased) {
      return null;
    }
    if (runs.length === 0) {
      return { kind: "delete" };
    }
    const result = {
      kind: "replace",
      patch: { data: { points: runs[0] } },
    };
    if (runs.length > 1) {
      result.splits = runs.slice(1).map((points) => ({
        data: { points },
      }));
    }
    return result;
  }
  getRange() {
    return this.getWorldPathRange();
  }

  /**
   * 获取笔画渲染留白
   * @description renderStroke 在世界坐标系下以未缩放的 `property.width` 描边，留白固定为半线宽，不随 transform 缩放放大。
   * @override
   * @returns {number} 额外留白
   */
  getRenderPadding() {
    const width = this.property.width;
    return Number.isFinite(width) && width > 0 ? width / 2 : 0;
  }

  serialize() {
    return {
      ...super.serialize(),
      type: "StrokeObject",
      data: { ...this.data },
    };
  }

  static parse(serialized) {
    if (serialized.type !== "StrokeObject") {
      throw new TypeError("Invalid type for StrokeObject parsing");
    }

    const obj = new StrokeObject(
      serialized.id,
      Vector.parse(serialized.position),
      { ...DEFAULT_STROKE_PROPERTY, ...(serialized.property ?? {}) },
      serialized.data ?? {},
    );

    obj.setTransform(Matrix.parse(serialized.transform));
    return obj;
  }
}

export { DEFAULT_STROKE_PROPERTY, StrokeObject };
