/**
 * @file 信号类型注册表与严格模式 payload 契约校验
 * @description 提供设备图框架级信号类型的单一事实源、payload 契约说明及 strict 模式校验函数。
 * @module ui/devices-dag/dag-core/signal-types
 * @author Zhou Chenyu
 */

import { isPlainObject } from "./dag-utils.js";

/**
 * 设备图框架级信号类型注册表
 * @readonly
 * @enum {string}
 * @description
 * 信道契约的单一事实源：设备/工具/wrapper 生产或消费框架级信号时，
 * 必须使用本注册表中的值，禁止在模块内另起本地枚举。
 * 应用/演示级自定义信号类型（如 demo 的 radius、debug:*）不进注册表，
 * 由应用层自行声明。
 * @author Zhou Chenyu
 */
const SIGNAL_TYPES = Object.freeze({
  /** 世界坐标绝对位置（context.value 携带 Vector 兼容值，兼容遗留 context.position），驱动手势状态机 */
  POSITION: "position",
  /** 相对位移（context.value 携带 Vector 兼容值），无状态增量，无准入检测 */
  DISPLACEMENT: "displacement",
  /** 手势结束 */
  END: "end",
  /** 手势取消 */
  CANCEL: "cancel",
  /** 多手势对象结束 */
  OBJECT_END: "object-end",
  /** 多手势对象取消 */
  OBJECT_CANCEL: "object-cancel",
  /** 显式提交动作 */
  SUCCESS: "success",
  /** 删除持有对象（对象修改工具消费，删除当前持有的活动对象） */
  DELETE: "delete",
  /** 翻转持有对象（对象修改工具消费，context.axis 为 "horizontal" | "vertical"） */
  FLIP: "flip",
  /** 外部强制结束动作（如 tool-switcher 切换时终结当前工具动作） */
  END_ACTION: "end-action",
  /** prefix 注入的对象属性（context.value 携带属性纯对象） */
  PROPERTY: "property",
  /** 工具切换（button-group 设备 → tool-switcher，context.activeTool 携带目标工具名） */
  TOOL_SWITCH: "tool-switch",
  /** 按钮按下（DOM → button-group 设备，context.toolName 携带按钮对应工具名） */
  BUTTON_PRESS: "button-press",
  /** 触摸触点聚合（touchscreen 设备输出，context.contacts 携带触点列表） */
  TOUCH_CONTACTS: "touch-contacts",
  /** 键盘触发（keyboard 设备输出，keydown 非重复） */
  TRIGGER: "trigger",
  /** 键盘重复触发（keyboard 设备输出，keydown 按住重复） */
  TRIGGER_REPEAT: "trigger-repeat",
  /** 键盘释放（keyboard 设备输出，keyup 或等效结束） */
  RELEASE: "release",
});

/**
 * 判断值是否为含有限数值坐标 `{ x, y }` 的 Vector 兼容对象
 * @param {*} value - 待检查值
 * @returns {boolean}
 */
function isVectorLike(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y)
  );
}

/**
 * 框架级信号 payload 校验规则表（仅校验有明确 payload 形状要求的框架信号）
 * @type {Readonly<Record<string, (context: Object) => string|null>>}
 */
const SIGNAL_PAYLOAD_VALIDATORS = Object.freeze({
  [SIGNAL_TYPES.POSITION]: (context) => {
    const pos = context?.value ?? context?.position;
    return isVectorLike(pos)
      ? null
      : 'signal "position" requires finite numeric { x, y } in context.value.';
  },
  [SIGNAL_TYPES.DISPLACEMENT]: (context) =>
    isVectorLike(context?.value)
      ? null
      : 'signal "displacement" requires finite numeric { x, y } in context.value.',
  [SIGNAL_TYPES.PROPERTY]: (context) =>
    isPlainObject(context?.value)
      ? null
      : 'signal "property" requires a plain object in context.value.',
  [SIGNAL_TYPES.TOOL_SWITCH]: (context) =>
    typeof context?.activeTool === "string" && context.activeTool.length > 0
      ? null
      : 'signal "tool-switch" requires a non-empty string in context.activeTool.',
  [SIGNAL_TYPES.BUTTON_PRESS]: (context) =>
    typeof context?.toolName === "string" && context.toolName.length > 0
      ? null
      : 'signal "button-press" requires a non-empty string in context.toolName.',
  [SIGNAL_TYPES.TOUCH_CONTACTS]: (context) =>
    Array.isArray(context?.contacts)
      ? null
      : 'signal "touch-contacts" requires an array in context.contacts.',
  [SIGNAL_TYPES.FLIP]: (context) =>
    context?.axis === "horizontal" || context?.axis === "vertical"
      ? null
      : 'signal "flip" requires context.axis to be "horizontal" or "vertical".',
});

/**
 * 校验单条信号是否满足框架级 payload 契约
 * @description
 * 应用级自定义信号（不在 `SIGNAL_PAYLOAD_VALIDATORS` 中）只要具备非空字符串 `type` 即视为合法。
 * @param {*} signal - 待校验信号对象
 * @returns {{ valid: boolean, reason?: string }} 校验结果
 */
function validateSignal(signal) {
  if (!signal || typeof signal !== "object") {
    return { valid: false, reason: "signal must be a non-null object." };
  }
  if (typeof signal.type !== "string" || signal.type.length === 0) {
    return { valid: false, reason: "signal.type must be a non-empty string." };
  }
  const validator = SIGNAL_PAYLOAD_VALIDATORS[signal.type];
  if (!validator) {
    return { valid: true };
  }
  const reason = validator(signal.context);
  return reason ? { valid: false, reason } : { valid: true };
}

/**
 * 断言信号包内所有信号均满足框架级契约（供 strict 模式调用）
 * @param {import("./signal.js").SignalPacket} packet - 信号包
 * @param {string} [path=""] - 当前节点路径（用于错误定位）
 * @throws {Error} 任一信号违背契约时抛出
 * @returns {void}
 */
function assertValidSignalPacket(packet, path = "") {
  const signals = packet?.signals;
  if (!Array.isArray(signals) || signals.length === 0) return;

  for (let i = 0; i < signals.length; i++) {
    const check = validateSignal(signals[i]);
    if (!check.valid) {
      throw new Error(
        `[DevicesDAGNode] Invalid signal at "${path}" (index ${i}): ${check.reason}`,
      );
    }
  }
}

export {
  SIGNAL_TYPES,
  validateSignal,
  assertValidSignalPacket,
};
