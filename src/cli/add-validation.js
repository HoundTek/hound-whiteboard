/**
 * @file CLI add 参数校验
 * @description 复用 kernel 对象契约校验器，把校验问题映射为本地化用法错误，并拒绝 add 不支持的 transform。
 * @module cli/add-validation
 * @author Zhou Chenyu
 */

import { validateObjectProps } from "../kernel/objects/object-validation.js";
import { getSupportedObjectTypes } from "../kernel/objects/object-deserializer.js";
import { usageError } from "./errors.js";
import { t } from "./i18n.js";

/**
 * 校验问题码到错误文案 key 的映射
 * @type {Object<string, string>}
 */
const ISSUE_MESSAGE_KEYS = {
  props_not_object: "err.addPropsInvalid",
  data_not_object: "err.addDataMustBeObject",
  property_not_object: "err.addPropertyMustBeObject",
  position_invalid: "err.addPositionInvalid",
  transform_invalid: "err.addTransformInvalid",
  points_invalid: "err.addPointsInvalid",
  radius_invalid: "err.addRadiusInvalid",
  axes_invalid: "err.addAxesInvalid",
};

/**
 * 校验 add 的创建参数，失败时抛出本地化用法错误
 * @param {string} type - 对象类型名
 * @param {Object} props - 创建属性
 * @param {string} [subject="add"] - 错误消息里的主体（如 add、objects[0]）
 * @returns {void}
 * @throws {CliError} 参数不符合对象契约时抛出
 */
function assertAddProps(type, props, subject = "add") {
  const issue = validateObjectProps(type, props);
  if (issue === null) return;
  if (issue.code === "unknown_type") {
    throw usageError(
      t("err.unknownObjectType", {
        type,
        types: getSupportedObjectTypes().join(", "),
      }),
    );
  }
  const key = ISSUE_MESSAGE_KEYS[issue.code] ?? "err.addPropsInvalid";
  throw usageError(
    t(key, {
      subject,
      type,
      field: issue.field,
    }),
  );
}

/**
 * 拒绝 add / add --file / batch 中不支持的 transformDelta 字段
 * @param {Object} spec - 对象规格
 * @param {string} subject - 错误消息里的主体
 * @returns {void}
 * @throws {CliError} 出现 transformDelta 时抛出
 */
function assertAddSpecHasNoTransformDelta(spec, subject) {
  if (
    spec !== null &&
    typeof spec === "object" &&
    spec.transformDelta !== undefined
  ) {
    throw usageError(t("err.addTransformDeltaUnsupported", { subject }));
  }
}

export { assertAddProps, assertAddSpecHasNoTransformDelta };
