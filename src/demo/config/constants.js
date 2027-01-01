/**
 * @file demo 配置常量
 * @description 集中管理 demo 的工具属性、工具名、workflow 名与键盘按键映射，作为挂载与日志分类的单一事实源。
 * @module demo/config/constants
 * @author Zhou Chenyu
 */


/** 笔画颜色（鼠标左键与触摸多指笔画共用） */
const DEMO_PRIMARY_STROKE_COLOR = "#ff0000";

/** 圆工具描边颜色 */
const DEMO_CIRCLE_STROKE_COLOR = "#00aa00";

/** 通用描边宽度 */
const DEMO_STROKE_WIDTH = 2;

/** 默认橡皮擦大小（世界像素直径） */
const DEMO_ERASER_SIZE = 32;

/** 侧栏颜色预设列表 */
const DEMO_COLOR_PRESETS = Object.freeze([
  { name: "黑", value: "#1f2937" },
  { name: "红", value: "#ef4444" },
  { name: "蓝", value: "#007aff" },
  { name: "绿", value: "#10b981" },
  { name: "橙", value: "#f59e0b" },
  { name: "紫", value: "#8b5cf6" },
]);

/** 侧栏线宽预设列表 */
const DEMO_STROKE_WIDTH_PRESETS = Object.freeze([2, 4, 8, 14]);

/** 侧栏橡皮大小预设列表 */
const DEMO_ERASER_SIZE_PRESETS = Object.freeze([16, 32, 64]);

/** 视口平移步长（zoom=1 时） */
const DEMO_VIEWPORT_POSITION_STEP = 200;

/** 视口缩放因子 */
const DEMO_VIEWPORT_SCALE_FACTOR = 0.5;

/**
 * demo 工具名枚举
 * @readonly
 * @enum {string}
 */
const DEMO_TOOL_NAMES = Object.freeze({
  STROKE: "stroke",
  CIRCLE: "circle",
  CIRCLE_DIAMETER: "circle-diameter",
  ELLIPSE: "ellipse",
  SELECT: "select",
  ERASER: "eraser",
});

/**
 * demo 按钮组设备写入共享状态 store 的键
 * @description 按钮组设备的 stateKey 无默认值，由接线层显式注册；多个按钮组共存时各自注册互不相同的键。
 * @type {string}
 */
const DEMO_BUTTON_GROUP_STATE_KEY = "activeTool";

/**
 * demo 设备路径注册表
 * @description 设备在设备图中的挂载路径，作为挂载与连边的单一事实源。
 * @readonly
 * @enum {string}
 */
const DEMO_DEVICE_PATHS = Object.freeze({
  MOUSE: "mouse",
  MOUSE_PRIMARY: "mouse/primary",
  KEYBOARD: "keyboard",
  TOUCHSCREEN: "touchscreen",
  TOUCHSCREEN_CONTACTS: "touchscreen/contacts",
  TOOLBAR_BUTTON_GROUP: "toolbar/button-group",
});

/**
 * demo workflow 名注册表
 * @readonly
 * @enum {string}
 */
const DEMO_WORKFLOW_NAMES = Object.freeze({
  PRIMARY_STROKE: "primary-stroke",
  SECONDARY_CHOOSER: "secondary-chooser",
  RANDOM_CIRCLE: "create-circle",
  DEBUG: "debug",
  VIEWPORT: "viewport",
  TOUCH_STROKE: "touch-stroke",
  TOOL_SWITCHER: "tool-switcher",
});

/**
 * WASD 位移键配置，同时用于 handoff 边级 prefix 挂载与日志分类
 * @type {ReadonlyArray<{ code: string, vector: { x: number, y: number } }>}
 */
const WASD_KEYS = Object.freeze([
  { code: "KeyW", vector: { x: 0, y: -1 } },
  { code: "KeyA", vector: { x: -1, y: 0 } },
  { code: "KeyS", vector: { x: 0, y: 1 } },
  { code: "KeyD", vector: { x: 1, y: 0 } },
]);

/**
 * 视口平移键配置
 * @type {ReadonlyArray<{ code: string, direction: { x: number, y: number } }>}
 */
const VIEWPORT_POSITION_KEYS = Object.freeze([
  { code: "ArrowUp", direction: { x: 0, y: -1 } },
  { code: "ArrowDown", direction: { x: 0, y: 1 } },
  { code: "ArrowLeft", direction: { x: -1, y: 0 } },
  { code: "ArrowRight", direction: { x: 1, y: 0 } },
]);

/**
 * 视口缩放键配置
 * @type {ReadonlyArray<{ code: string, scale: "in" | "out" }>}
 */
const VIEWPORT_SCALE_KEYS = Object.freeze([
  { code: "Equal", scale: "in" },
  { code: "NumpadAdd", scale: "in" },
  { code: "Minus", scale: "out" },
  { code: "NumpadSubtract", scale: "out" },
]);

/** 视口刷新键编码列表 */
const VIEWPORT_FLUSH_KEYS = Object.freeze(["KeyR"]);

/**
 * 调试键配置，同时用于 debug 边级 prefix 挂载与日志分类
 * @type {ReadonlyArray<{ code: string, type: string | ((signals: object[]) => string | { type: string, context?: Object }), context?: Object }>}
 */
const DEBUG_KEYS = Object.freeze([
  {
    code: "KeyC",
    type: (signals) =>
      signals.some((s) => s?.context?.shiftKey)
        ? "debug:chunkdetails"
        : "debug:chunkload",
  },
  {
    code: "KeyO",
    type: (signals) =>
      signals.some((s) => s?.context?.shiftKey)
        ? "debug:objectdetails"
        : "debug:objectload",
  },
  { code: "KeyM", type: "debug:viewport" },
  { code: "KeyU", type: "debug:hit" },
  { code: "KeyG", type: "debug:hitgraph" },
  {
    code: "KeyB",
    type: (signals) =>
      signals.some((s) => s?.context?.shiftKey)
        ? "debug:aom"
        : "debug:board",
  },
  {
    code: "KeyT",
    type: (signals) =>
      signals.some((s) => s?.context?.shiftKey)
        ? { type: "debug:devices", context: { mode: "mermaid" } }
        : "debug:devices",
  },
]);

/** 触发随机圆的键编码 */
const RANDOM_CIRCLE_KEY = "Space";

/** 提交修改的键编码 */
const SUBMIT_KEY = "Enter";

/** 取消修改的键编码 */
const CANCEL_KEY = "Escape";

/**
 * 删除持有对象的键编码列表
 * @description 经右键 handoff 边级 prefix 转为 delete 信号，删除 modifier 持有的选中对象。
 * @type {ReadonlyArray<string>}
 */
const DELETE_KEYS = Object.freeze(["Delete", "Backspace"]);

/**
 * 数字键切工具的键编码列表
 * @description 按工具栏工具列表顺序映射：`Digit1` 对应第一个工具，以此类推；按键在集合内但无对应工具时跳过。
 * @type {ReadonlyArray<string>}
 */
const TOOL_SWITCH_KEYS = Object.freeze([
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
  "Digit6",
  "Digit7",
  "Digit8",
  "Digit9",
]);

/** 所有需要 demo 处理的键盘编码集合，由各键配置派生 */
const DEMO_KEYBOARD_INPUT_CODES = Object.freeze([
  ...new Set([
    RANDOM_CIRCLE_KEY,
    SUBMIT_KEY,
    CANCEL_KEY,
    ...DELETE_KEYS,
    ...TOOL_SWITCH_KEYS,
    ...WASD_KEYS.map((k) => k.code),
    ...VIEWPORT_POSITION_KEYS.map((k) => k.code),
    ...VIEWPORT_SCALE_KEYS.map((k) => k.code),
    ...VIEWPORT_FLUSH_KEYS,
    ...DEBUG_KEYS.map((k) => k.code),
  ]),
]);

export {
  CANCEL_KEY,
  DEBUG_KEYS,
  DELETE_KEYS,
  DEMO_BUTTON_GROUP_STATE_KEY,
  DEMO_CIRCLE_STROKE_COLOR,
  DEMO_COLOR_PRESETS,
  DEMO_DEVICE_PATHS,
  DEMO_ERASER_SIZE,
  DEMO_ERASER_SIZE_PRESETS,
  DEMO_KEYBOARD_INPUT_CODES,
  DEMO_PRIMARY_STROKE_COLOR,
  DEMO_STROKE_WIDTH,
  DEMO_STROKE_WIDTH_PRESETS,
  DEMO_TOOL_NAMES,
  DEMO_VIEWPORT_POSITION_STEP,
  DEMO_VIEWPORT_SCALE_FACTOR,
  DEMO_WORKFLOW_NAMES,
  RANDOM_CIRCLE_KEY,
  SUBMIT_KEY,
  TOOL_SWITCH_KEYS,
  VIEWPORT_FLUSH_KEYS,
  VIEWPORT_POSITION_KEYS,
  VIEWPORT_SCALE_KEYS,
  WASD_KEYS,
};
