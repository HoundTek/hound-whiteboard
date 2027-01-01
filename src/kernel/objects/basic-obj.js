/**
 * @file 白板对象基类
 * @description 定义白板对象的基础属性、变换和边界接口。
 * @module kernel/objects/basic-obj
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { Matrix, Vector } from "../utils/math.js";
import { PolygonRange, RectangleRange, Range } from "../range/index.js";

/**
 * 白板对象基类
 * @abstract
 * @class
 * @description
 * 定义了所有白板对象的通用属性和方法，包括位置、变换、边界等。
 *
 * 白板上的所有对象都是零维的。
 * @author Zhou Chenyu
 */
class BasicObject {
  /**
   * 对象的 id
   * @type {string}
   */
  id;

  /**
   * 对象的位置
   * @type {Vector}
   * @description 对象在画布上的位置坐标。
   */
  position;

  /**
   * 变换矩阵
   * @type {Matrix}
   * @default Matrix.identity()
   * @description
   * 用于对象的几何变换。
   * 外界不应直接修改它，应使用 setTransform 或 applyTransform 方法。
   */
  transform = Matrix.identity();

  /**
   * 对象属性
   * @type {Record<string, any>}
   * @description 存放对象的渲染与行为属性，如颜色、描边宽度、字体等。
   */
  property = {};

  /**
   * 对象类型专属的持久化数据
   * @type {Record<string, any>}
   * @description 存放对象类型专属的原始数据，如圆的半径、多边形的顶点集、文本内容等。此字段直接参与序列化与反序列化。
   */
  data = {};

  /**
   * 几何版本号
   * @type {number}
   * @description 任何影响几何的变更都会自增，供渲染侧判定派生缓存是否过期。不参与序列化。
   */
  geometryVersion = 0;

  /**
   * 运行时计算派生的富数据
   * @type {Record<string, any>}
   * @description 存放从原始数据计算派生的运行时结构，如边界矩形、凸包、变换后的路径等。此字段不参与持久化。
   */
  rich = {};

  /**
   * 计算对象的边界矩形
   * @description 计算对象的边界矩形，子类应重写此方法以提供具体的计算逻辑。
   */
  calculateRectangle() {
    this.rich.boundingBox = new RectangleRange(0, 0, 0, 0);
  }

  /**
   * 计算对象的凸包
   * @description 统一 API，子类可重写此方法以计算对象的凸包。默认是矩形边界。
   */
  calculateConvexHull() {
    this.rich.convexHullRange = RectangleRange.from(this.rich.boundingBox);
  }

  /**
   * 获取对象的主判定范围
   * @description 统一 API，子类可重写此方法以返回更适合的判定范围。默认是矩形边界。
   * @returns {Range} 主判定范围
   */
  getRange() {
    return this.rich.boundingBox;
  }

  /**
   * 获取渲染包围盒
   * @description
   * 与 `getRange()` 的区别：`getRange()` 服务于命中测试，子类会返回完整几何（如笔画点列），
   * 每次取用都可能需要重建几何；本方法只返回盖住该几何的轴对齐矩形，供渲染侧做
   * 可见性、甩除与脏区判定。
   * 返回的矩形不含对象位置，调用方按需叠加 `position`。
   * @returns {RectangleRange} 渲染包围盒
   */
  getRenderBounds() {
    return this.rich.boundingBox;
  }

  /**
   * 获取未施加 transform 前的局部包围盒
   * @description
   * 供控制点与 OBB 选框在对象局部坐标系下推导定向包围盒；
   * 默认返回零尺寸矩形，子类按自身几何覆盖。
   * @returns {RectangleRange} 局部包围盒
   */
  getLocalBounds() {
    return new RectangleRange(0, 0, 0, 0);
  }

  /**
   * 获取对象专属几何控制点所需的轻量标量摘要
   * @description
   * 返回纯数据小对象（不得包含点列等大数组），供跨线程摘要与专属几何手柄读取；
   * 默认无专属几何标量，返回 null。
   * @returns {Record<string, number> | null} 几何标量摘要
   */
  getGeometryMetrics() {
    return null;
  }

  /**
   * 合并对象属性
   * @param {Record<string, any>} [property={}] - 待写入属性
   * @returns {Record<string, any>} 最新属性
   */
  setProperty(property = {}) {
    Object.assign(this.property, property);
    return this.property;
  }

  /**
   * 批量更新持久化数据，自动触发派生重算
   * @param {Record<string, any>} data - 待合并的字段
   * @returns {Record<string, any>} 最新 data
   */
  setData(data) {
    Object.assign(this.data, data);
    this._onDataChange(Object.keys(data));
    return this.data;
  }

  /**
   * 向列表型字段追加一项或多项
   * @param {string} key - 字段名
   * @param {...*} items - 待追加项
   */
  appendListItem(key, ...items) {
    if (!Array.isArray(this.data[key])) {
      this.data[key] = [];
    }
    this.data[key].push(...items);
    this._onDataChange([key]);
  }

  /**
   * 替换列表型字段中指定索引的项
   * @param {string} key - 字段名
   * @param {number} index - 索引
   * @param {*} item - 新值
   */
  replaceListItem(key, index, item) {
    if (!Array.isArray(this.data[key])) return;
    if (index < 0 || index >= this.data[key].length) return;
    this.data[key][index] = item;
    this._onDataChange([key]);
  }

  /**
   * 移除列表型字段中指定索引的项
   * @param {string} key - 字段名
   * @param {number} index - 索引
   */
  removeListItem(key, index) {
    if (!Array.isArray(this.data[key])) return;
    this.data[key].splice(index, 1);
    this._onDataChange([key]);
  }

  /**
   * 数据变更回调，子类重写以触发派生重算
   * @param {string[]} keys - 变更的字段名列表
   * @protected
   */
  _onDataChange(keys) { }

  /**
   * 让几何版本号自增
   * @description 几何或变换发生变化时调用，使渲染侧的路径缓存与派生缓存作废。
   * @protected
   */
  bumpGeometryVersion() {
    this.geometryVersion += 1;
  }

  /**
   * 获取对象渲染额外留白
   * @description
   * 返回值单位为对象空间中的长度，供活动层 dirty rect 在换算到屏幕空间后补足描边、端点与抗锯齿留白。
   * canvas 描边宽度随 transform 缩放，因此描边留白需乘以 transform 的最大轴向缩放，
   * 保证带变换对象的脏区仍能覆盖实际渲染范围。
   * @returns {number} 额外留白
   */
  getRenderPadding() {
    const strokeWidthCandidates = [
      this.property.strokeWidth,
      this.property.width,
      this.property.outlineWidth,
    ].filter((value) => Number.isFinite(value) && value > 0);

    if (strokeWidthCandidates.length === 0) {
      return 0;
    }

    const transform = this.transform;
    const scaleX = Math.hypot(transform.a, transform.b);
    const scaleY = Math.hypot(transform.c, transform.d);

    return (Math.max(...strokeWidthCandidates) / 2) * Math.max(scaleX, scaleY);
  }

  /**
   * 该对象是否是可擦对象
   * @type {boolean}
   * @static
   * @readonly
   * @description 可擦对象可以被对象擦除工具擦除。
   */
  isErasable() {
    throw new Error("Method not implemented.");
  }

  /**
   * 按橡皮轨迹擦除对象数据
   * @description
   * 数据擦除的多态入口，与 isErasable 配对：isErasable() 返回 true 的子类必须重写本方法。
   * 返回对象自描述的擦除结果：
   * - `null`：未命中，无变化
   * - `{ kind: "delete" }`：整对象被擦除
   * - `{ kind: "replace", patch, splits? }`：原对象按 `patch` 原地更新，可选分裂出若干新对象描述（缺省字段继承原对象）
   * @param {Array<{x: number, y: number}>} trailPoints - 橡皮轨迹点列（世界坐标）
   * @param {number} radius - 橡皮半径（世界单位）
   * @returns {null | { kind: "delete" } | { kind: "replace", patch: Record<string, any>, splits?: Array<Record<string, any>> }}
   */
  eraseData(trailPoints, radius) {
    throw new Error("Method not implemented.");
  }

  /**
   * @param {string} id - 对象 id
   * @param {Vector} position - 对象的初始位置
   * @param {Record<string, any>} [property={}] - 对象属性
   * @param {Record<string, any>} [data={}] - 对象类型专属数据
   * @constructor
   */
  constructor(id, position, property = {}, data = {}) {
    this.id = id;
    this.position = position;
    this.property = { ...this.property, ...property };
    this.data = data;
    this.rich = {};
  }

  /**
   * 设置对象的变换矩阵
   * @param {Matrix} trans - 新的变换矩阵
   * @description
   * 你应该使用此方法而不是直接修改 transform 字段。
   * 因为默认实现中，设置变换矩阵会触发边界矩形的重新计算。
   */
  setTransform(trans) {
    this.transform = trans;
    this.bumpGeometryVersion();
    this.calculateRectangle();
  }

  /**
   * 应用变换矩阵到对象
   * @param {Matrix} trans - 要应用的变换矩阵
   * @description 将变换矩阵与当前变换矩阵相乘。
   */
  applyTransform(trans) {
    this.setTransform(this.transform.mul(trans));
  }

  /**
   * 将此对象序列化以持久化对象
   * @abstract
   * @returns {Object} 序列化后的对象
   * @description 子类必须实现此方法以支持对象的持久化
   */
  serialize() {
    return {
      id: this.id,
      position: this.position.serialize(),
      transform: this.transform.serialize(),
      property: { ...(this.property ?? {}) },
      data: {},
    };
  }

  /**
   * 将序列化的对象转化为对象实例
   * @abstract
   * @param {object} obj - 被序列化的对象
   * @returns {BasicObject} 对象实例
   * @static
   * @description 子类必须实现此方法以支持对象的持久化
   */
  static parse(obj) {
    throw new Error("Method not implemented.");
  }
}

export { BasicObject };
