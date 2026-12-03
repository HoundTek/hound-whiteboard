/**
 * @file 对象创建参数校验
 * @description 对已提交对象的高层创建参数做类型与几何校验，供 BoardApi 与 CLI 共用。
 * @module kernel/objects/object-validation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { isSupportedObjectType } from "./object-deserializer.js";

/**
 * 对象创建校验问题
 * @typedef {Object} ObjectValidationIssue
 * @property {string} code - 机器可读问题码
 * @property {string} field - 出问题的字段路径
 * @property {string} message - 英文技术消息
 */

/**
 * 判断是否为普通对象
 * @param {*} value - 待检查值
 * @returns {boolean} 是否为 plain object
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 判断是否为有限坐标点
 * @param {*} value - 待检查值
 * @returns {boolean} 是否为 {x:number,y:number}
 */
function isFinitePoint(value) {
  return isPlainObject(value) && Number.isFinite(value.x) && Number.isFinite(value.y);
}

/**
 * 判断是否为非空有限点列
 * @param {*} value - 待检查值
 * @returns {boolean} 是否为非空点列
 */
function isPointList(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((point) => isFinitePoint(point))
  );
}

/**
 * 判断是否为有限数值矩阵
 * @param {*} value - 待检查值
 * @returns {boolean} 是否为 {a,b,c,d} 有限数值
 */
function isFiniteTransform(value) {
  return (
    isPlainObject(value) &&
    ["a", "b", "c", "d"].every((key) => Number.isFinite(value[key]))
  );
}

/**
 * 构造校验问题
 * @param {string} code - 机器可读问题码
 * @param {string} field - 字段路径
 * @param {string} message - 英文技术消息
 * @returns {ObjectValidationIssue} 校验问题
 */
function issue(code, field, message) {
  return { code, field, message };
}

/**
 * 校验已提交对象的创建参数
 * @param {string} type - 对象类型名
 * @param {Object} props - 创建属性（position / transform / property / data）
 * @returns {?ObjectValidationIssue} 问题；合法时为 null
 *
 * @description
 * 只约束高层「创建并提交」入口，不用于 GUI 手势草稿。类型必须在反序列化注册表中；
 * 已注册的自定义类型只做通用字段校验，data / property 允许携带类型额外字段。
 */
function validateObjectProps(type, props) {
  if (!isSupportedObjectType(type)) {
    return issue(
      "unknown_type",
      "type",
      `Unsupported object type: ${type}`,
    );
  }
  if (!isPlainObject(props)) {
    return issue("props_not_object", "props", "Object props must be a JSON object");
  }
  if (!isPlainObject(props.data)) {
    return issue(
      "data_not_object",
      "data",
      `${type} data must be a JSON object`,
    );
  }
  if (props.property !== undefined && !isPlainObject(props.property)) {
    return issue(
      "property_not_object",
      "property",
      `${type} property must be a JSON object`,
    );
  }
  if (props.position !== undefined && !isFinitePoint(props.position)) {
    return issue(
      "position_invalid",
      "position",
      `${type} position must be {x:number,y:number} with finite values`,
    );
  }
  if (props.transform !== undefined && !isFiniteTransform(props.transform)) {
    return issue(
      "transform_invalid",
      "transform",
      `${type} transform must be {a,b,c,d} with finite values`,
    );
  }
  if (
    (type === "StrokeObject" || type === "PolygonObject") &&
    !isPointList(props.data.points)
  ) {
    return issue(
      "points_invalid",
      "data.points",
      `${type} data.points must be a non-empty array of {x:number,y:number} finite points`,
    );
  }
  if (
    type === "CircleObject" &&
    !(Number.isFinite(props.data.radius) && props.data.radius > 0)
  ) {
    return issue(
      "radius_invalid",
      "data.radius",
      "CircleObject data.radius must be a finite number greater than 0",
    );
  }
  if (
    type === "EllipseObject" &&
    !(
      Number.isFinite(props.data.radiusX) &&
      props.data.radiusX > 0 &&
      Number.isFinite(props.data.radiusY) &&
      props.data.radiusY > 0
    )
  ) {
    return issue(
      "axes_invalid",
      "data.radiusX",
      "EllipseObject data.radiusX and data.radiusY must be finite numbers greater than 0",
    );
  }
  return null;
}

/**
 * 对象创建参数校验错误
 * @class
 * @author Zhou Chenyu
 */
class ObjectValidationError extends Error {
  /**
   * 机器可读错误码
   * @type {string}
   */
  code = "invalid_object_data";

  /**
   * 校验问题
   * @type {ObjectValidationIssue}
   */
  issue;

  /**
   * @param {ObjectValidationIssue} issue - 校验问题
   */
  constructor(issue) {
    super(issue.message);
    this.name = "ObjectValidationError";
    this.issue = issue;
  }
}

export { validateObjectProps, ObjectValidationError };
