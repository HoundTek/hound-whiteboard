/**
 * @file demo DOM 事件适配器
 * @description 将指针、键盘、工具栏按钮、窗口尺寸等 DOM 事件翻译为白板输入信号。
 * @module demo/config/dom-adapters
 * @author Zhou Chenyu
 */

import { Vector } from "../../kernel/utils/math.js";
import { SIGNAL_TYPES } from "../../ui/devices-dag/dag-core/signal-types.js";
import { switchTool } from "../../ui/devices-dag/tools/switch-tool.js";
import {
  DEMO_BUTTON_GROUP_STATE_KEY,
  DEMO_DEVICE_PATHS,
  DEMO_KEYBOARD_INPUT_CODES,
  DEMO_TOOL_NAMES,
  DEMO_WORKFLOW_NAMES,
  SUBMIT_KEY,
  CANCEL_KEY,
  TOOL_SWITCH_KEYS,
} from "./constants.js";
import { broadcastHitChanged } from "./hit-changed-broadcast.js";
import { collectLocalSelectedIds } from "./clipboard.js";

/**
 * 判断键盘事件目标是否为可编辑表单控件
 * @param {EventTarget|null} target - 事件目标
 * @returns {boolean} 是否为输入控件
 */
function isEditableTarget(target) {
  if (!target || typeof target !== "object") return false;
  const tag = String(target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable === true;
}

/**
 * 绑定指针事件适配器
 * @description
 * 使用 Pointer Events 统一处理鼠标、触摸和笔输入；pointerdown 时 setPointerCapture
 * 保证指针离开 canvas 后仍能收到后续事件。鼠标走 mouse 设备，触摸/笔走 touchscreen 设备。
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("./log.js").DemoLog} demoLog - demo 日志器
 * @returns {() => void} 解绑函数
 */
function attachPointerAdapter(viewport, board, demoLog) {
  const canvas = viewport.canvas;

  /**
   * 统一指针事件处理器
   * @param {PointerEvent} event
   * @returns {void}
   */
  const onPointer = (event) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const signals = [];

    if (event.type === "pointerdown") {
      canvas.setPointerCapture(event.pointerId);
      logPointerDown(event, demoLog);
    }

    const canvasPos = new Vector(
      event.clientX - rect.left,
      event.clientY - rect.top,
    );

    const baseContext = {
      value: canvasPos,
      pointerId: String(event.pointerId),
      button: event.button,
      buttons: event.buttons,
      pointerType: event.pointerType,
      domEvent: event.type,
      ctrlKey: Boolean(event.ctrlKey),
      shiftKey: Boolean(event.shiftKey),
      altKey: Boolean(event.altKey),
      metaKey: Boolean(event.metaKey),
    };

    if (event.type === "pointerdown" || event.type === "pointermove") {
      signals.push({ type: "position", context: { ...baseContext } });
    }
    if (event.type === "pointerup" || event.type === "pointerleave") {
      signals.push({ type: "end", context: { ...baseContext } });
    }
    if (event.type === "pointercancel") {
      signals.push({ type: "cancel", context: { ...baseContext } });
    }

    if (signals.length === 0) return;

    const devicePath =
      event.pointerType === "mouse"
        ? `/${viewport.viewportId}/mouse`
        : `/${viewport.viewportId}/touchscreen`;

    board.signalsEventBus.emit("input", { to: devicePath, signals });
  };

  const onContextmenu = (event) => event.preventDefault();
  const onDragstart = (event) => event.preventDefault();
  const onSelectstart = (event) => event.preventDefault();
  const onFocus = () => canvas.focus();

  canvas.addEventListener("pointerdown", onPointer);
  canvas.addEventListener("pointermove", onPointer);
  canvas.addEventListener("pointerup", onPointer);
  canvas.addEventListener("pointerleave", onPointer);
  canvas.addEventListener("pointercancel", onPointer);
  canvas.addEventListener("contextmenu", onContextmenu);
  canvas.addEventListener("dragstart", onDragstart);
  canvas.addEventListener("selectstart", onSelectstart);
  canvas.addEventListener("pointerdown", onFocus);

  return () => {
    canvas.removeEventListener("pointerdown", onPointer);
    canvas.removeEventListener("pointermove", onPointer);
    canvas.removeEventListener("pointerup", onPointer);
    canvas.removeEventListener("pointerleave", onPointer);
    canvas.removeEventListener("pointercancel", onPointer);
    canvas.removeEventListener("contextmenu", onContextmenu);
    canvas.removeEventListener("dragstart", onDragstart);
    canvas.removeEventListener("selectstart", onSelectstart);
    canvas.removeEventListener("pointerdown", onFocus);
  };
}

/**
 * 输出 pointerdown 时的输入分类日志
 * @param {PointerEvent} event - 指针事件
 * @param {import("./log.js").DemoLog} demoLog - demo 日志器
 * @returns {void}
 */
function logPointerDown(event, demoLog) {
  if (event.pointerType === "mouse") {
    if (event.button === 0) {
      const activeBtn = document.querySelector(".toolbar-btn.active");
      const toolLabel = activeBtn?.textContent?.trim() ?? "笔画";
      demoLog.logPointerInput(`左键 ${toolLabel}`);
    } else if (event.button === 2) {
      demoLog.logPointerInput("右键选择-修改");
    } else {
      demoLog.logPointerInput("鼠标输入");
    }
    return;
  }
  demoLog.logPointerInput(`触摸指针 ${event.pointerId}`);
}

/**
 * 绑定键盘事件适配器
 * @description
 * 仅处理 demo 关心的键位（见 DEMO_KEYBOARD_INPUT_CODES），跳过含 meta/ctrl 的组合键。
 * Enter/Escape 额外向 tool-switcher 发送 success/cancel，使左键选择工具也能响应确认/取消。
 * 数字键 Digit1..Digit9 按 tools 数组顺序映射为工具切换：经 switchTool 写入 sharedState，
 * 并把 tool-switch 信号 emit 到 tool-switcher；DOM 高亮经 store 订阅自动联动。
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("./log.js").DemoLog} demoLog - demo 日志器
 * @param {Array<{ name: string }>|null|undefined} [tools] - 工具列表（数字键映射依据；为空/null 时不映射）
 * @param {Object} [options={}] - 可选扩展（clipboard、onClipboardAction）
 * @returns {() => void} 解绑函数
 */
function attachKeyboardAdapter(viewport, board, demoLog, tools, options = {}) {
  const canvas = viewport.canvas;
  const clipboard = options.clipboard ?? null;
  const onClipboardAction = options.onClipboardAction ?? null;
  const keyboardInputCodes = new Set(DEMO_KEYBOARD_INPUT_CODES);

  // 数字键 → 工具名映射：Digit1 对应 tools[0]，最多 9 个，超出忽略
  /** @type {Map<string, string>} */
  const digitToolMap = new Map();
  const toolNames = Array.isArray(tools)
    ? tools.map((t) => t.name).filter(Boolean)
    : [];
  TOOL_SWITCH_KEYS.forEach((code, index) => {
    if (index < toolNames.length) {
      digitToolMap.set(code, toolNames[index]);
    }
  });

  /**
   * 是否处理该键盘事件
   * @param {KeyboardEvent} event
   * @returns {boolean}
   */
  const shouldHandle = (event) => {
    if (event.metaKey || event.ctrlKey) return false;
    return keyboardInputCodes.has(event.code);
  };

  /**
   * 向各工具 workflow 广播 hit 变更信号（撤销/重做后工具清理失效对象引用）
   * @param {Object} [hitContext] - hit:changed 信号上下文
   * @returns {void}
   */
  const notifyHitChanged = (hitContext = {}) => {
    broadcastHitChanged(board, viewport.viewportId, hitContext);
  };

  /**
   * 处理撤销/重做快捷键（Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y）
   * @description 组合键不进入设备图，直接经 BoardApi 路由调用；返回 true 表示事件已被消费。
   * 内核 undo 自动闭合的在途分子 id（forcedEndMolIds）随 hit:changed 信号 context 透传，
   * 命中当前手势分子的工具据此结束手势复位。
   * @param {KeyboardEvent} event - 键盘事件
   * @returns {boolean} 是否已消费
   */
  const handleHistoryHotkey = (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
    if (event.code !== "KeyZ" && event.code !== "KeyY") return false;
    if (event.type !== "keydown" || event.repeat) {
      event.preventDefault();
      return true;
    }
    event.preventDefault();
    const api = board.getBoardApi();
    if (!api) return true;
    const isRedo = event.code === "KeyY" || event.shiftKey;
    demoLog.logKeyInput(isRedo ? "重做" : "撤销");
    const pending = isRedo
      ? api.redo()
      : typeof board.undo === "function"
        ? board.undo()
        : api.undo();
    Promise.resolve(pending)
      .then((result) => {
        notifyHitChanged({
          forcedEndMolIds: result?.forcedEndMolIds ?? [],
        });
      })
      .catch((error) => {
        console.error("[whiteboard] undo/redo failed:", error);
        notifyHitChanged();
      });
    return true;
  };

  /**
   * 处理复制/粘贴/复制一份快捷键（Ctrl/Cmd + C / V / D）
   * @param {KeyboardEvent} event - 键盘事件
   * @returns {boolean} 是否已消费
   */
  const handleClipboardHotkey = (event) => {
    if (!clipboard) return false;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
    if (event.code !== "KeyC" && event.code !== "KeyV" && event.code !== "KeyD") return false;
    if (event.type !== "keydown" || event.repeat) {
      event.preventDefault();
      return true;
    }
    event.preventDefault();
    const api = board.getBoardApi();
    if (!api) return true;
    const allocateId =
      typeof board.allocateObjectId === "function"
        ? () => board.allocateObjectId()
        : undefined;
    if (event.code === "KeyC") {
      demoLog.logKeyInput("复制");
      void clipboard.copy(api).then(() => onClipboardAction?.()).catch((error) => {
        console.error("[whiteboard] copy failed:", error);
      });
    } else if (event.code === "KeyV") {
      demoLog.logKeyInput("粘贴");
      void clipboard
        .paste(api, { allocateId, commitExistingActive: true })
        .then(() => {
          notifyHitChanged();
          onClipboardAction?.();
        })
        .catch((error) => {
          console.error("[whiteboard] paste failed:", error);
        });
    } else if (event.code === "KeyD") {
      demoLog.logKeyInput("复制一份");
      void clipboard
        .duplicate(api, { allocateId, commitExistingActive: true })
        .then(() => {
          notifyHitChanged();
          onClipboardAction?.();
        })
        .catch((error) => {
          console.error("[whiteboard] duplicate failed:", error);
        });
    }
    return true;
  };

  /**
   * 全局快捷键处理器（确保侧栏按钮点击后无需重新聚焦画布也能响应 Cmd/Ctrl+C/V/D/Z/Y）
   * @param {KeyboardEvent} event - 键盘事件
   * @returns {void}
   */
  const onWindowKey = (event) => {
    if (event.target === canvas) return;
    if (isEditableTarget(event.target)) return;
    if (handleHistoryHotkey(event)) return;
    handleClipboardHotkey(event);
  };

  /**
   * 键盘事件处理器
   * @param {KeyboardEvent} event
   * @returns {void}
   */
  const onKey = (event) => {
    if (isEditableTarget(event.target)) return;
    if (handleHistoryHotkey(event)) return;
    if (handleClipboardHotkey(event)) return;
    if (!shouldHandle(event)) return;
    event.preventDefault();
    if (event.type === "keydown") {
      demoLog.logKeyInput(event.code);
    }

    board.signalsEventBus.emit("input", {
      to: `/${viewport.viewportId}/keyboard`,
      signals: [
        {
          type: event.type,
          context: {
            key: event.key,
            code: event.code,
            repeat: Boolean(event.repeat),
            ctrlKey: Boolean(event.ctrlKey),
            shiftKey: Boolean(event.shiftKey),
            altKey: Boolean(event.altKey),
            metaKey: Boolean(event.metaKey),
            domEvent: event.type,
          },
        },
      ],
    });

    // Enter/Escape → 仅在 keydown 且非连发时转发到 tool-switcher，避免 keyup 二次触发提交/取消
    if (
      event.type === "keydown" &&
      !event.repeat &&
      (event.code === SUBMIT_KEY || event.code === CANCEL_KEY)
    ) {
      const signalType = event.code === SUBMIT_KEY ? "success" : "cancel";
      board.signalsEventBus.emit("input", {
        to: `/${viewport.viewportId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
        signals: [{ type: signalType, context: {} }],
      });
    }

    // 数字键 → 切工具：写 sharedState 并把 tool-switch 信号 emit 到 tool-switcher
    if (event.type === "keydown" && !event.repeat) {
      const toolName = digitToolMap.get(event.code);
      if (toolName) {
        const { switched, signal } = switchTool({
          sharedState: board.sharedState,
          stateKey: DEMO_BUTTON_GROUP_STATE_KEY,
          toolName,
          allowedTools: toolNames,
        });
        if (switched) {
          demoLog.logToolSwitch(toolName);
          board.signalsEventBus.emit("input", {
            to: `/${viewport.viewportId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
            signals: [signal],
          });
        }
      }
    }
  };

  /**
   * blur 时向键盘设备发送 end，终结未释放的按键
   * @returns {void}
   */
  const onBlur = () => {
    board.signalsEventBus.emit("input", {
      to: `/${viewport.viewportId}/keyboard`,
      signals: [{ type: "end", context: { domEvent: "blur" } }],
    });
  };

  canvas.addEventListener("keydown", onKey);
  canvas.addEventListener("keyup", onKey);
  canvas.addEventListener("blur", onBlur);
  window.addEventListener("keydown", onWindowKey);

  return () => {
    canvas.removeEventListener("keydown", onKey);
    canvas.removeEventListener("keyup", onKey);
    canvas.removeEventListener("blur", onBlur);
    window.removeEventListener("keydown", onWindowKey);
  };
}

/**
 * 绑定撤销/重做按钮适配器
 * @description 侧栏按钮直接经 BoardApi 路由调用，不进入设备图；完成后向工具 workflow 广播 hit 变更。
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @returns {() => void} 解绑函数
 */
function attachHistoryAdapter(board, viewport) {
  /** @type {Array<() => void>} */
  const unbinds = [];

  /**
   * 绑定单个按钮
   * @param {string} id - 按钮元素 id
   * @param {() => void} run - 点击行为
   * @returns {void}
   */
  const bind = (id, run) => {
    const button = document.getElementById(id);
    if (!button) return;
    const onClick = (event) => {
      event.preventDefault();
      run();
    };
    button.addEventListener("click", onClick);
    unbinds.push(() => button.removeEventListener("click", onClick));
  };

  /**
   * 经 BoardApi 调用并兜底异常，完成后广播 hit 变更
   * @param {string} method - 方法名（undo / redo）
   * @returns {void}
   */
  const invoke = (method) => {
    const api = board.getBoardApi();
    if (!api) return;
    const pending =
      method === "redo"
        ? api.redo()
        : typeof board.undo === "function"
          ? board.undo()
          : api.undo();
    Promise.resolve(pending)
      .catch((error) => {
        console.error(`[whiteboard] ${method} failed:`, error);
      })
      .finally(() => {
        broadcastHitChanged(board, viewport.viewportId);
      });
  };

  bind("undo-btn", () => invoke("undo"));
  bind("redo-btn", () => invoke("redo"));
  return () => unbinds.forEach((fn) => fn());
}

/**
 * 绑定删除按钮适配器
 * @description 「操作」区的「删除」按钮向 tool-switcher workflow 发送 delete 信号；
 * 信号经 switcher 路由到当前激活工具，仅当切到「选择+修改」handoff 且 modifier
 * 持有对象时，由对象修改工具消费并删除持有对象。
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @returns {() => void} 解绑函数
 */
function attachDeleteAdapter(board, viewport) {
  const button = document.getElementById("delete-btn");
  if (!button) return () => {};

  /**
   * 点击删除按钮：向 tool-switcher workflow 发送 delete 信号
   * @param {MouseEvent} event - 点击事件
   * @returns {void}
   */
  const onClick = (event) => {
    event.preventDefault();
    board.signalsEventBus.emit("input", {
      to: `/${viewport.viewportId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
      signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }],
    });
  };

  button.addEventListener("click", onClick);
  return () => button.removeEventListener("click", onClick);
}

/**
 * 绑定工具栏按钮适配器
 * @description
 * 读取 .toolbar-btn 按钮列表，将 pointerdown 翻译为 button-press 信号发往按钮组设备；
 * 订阅 sharedState 的激活工具键同步 DOM 高亮（订阅后立即应用一次当前值）。
 * 返回工具列表与默认工具名，供 mountToolSwitcher 使用。
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @returns {{ tools: Array<{ name: string }>, defaultTool: string, cleanup: () => void } | null}
 */
function attachToolbarAdapter(board, viewport) {
  const vpId = viewport.viewportId;
  const buttons = document.querySelectorAll(".toolbar-btn");
  if (!buttons.length) return null;

  /** @type {Array<() => void>} */
  const unbinds = [];

  for (const btn of buttons) {
    const toolName = btn.dataset.tool;
    if (!toolName) continue;

    const onPointerDown = (event) => {
      event.preventDefault();
      board.signalsEventBus.emit("input", {
        to: `/${vpId}/${DEMO_DEVICE_PATHS.TOOLBAR_BUTTON_GROUP}`,
        signals: [{ type: "button-press", context: { toolName } }],
      });
    };
    btn.addEventListener("pointerdown", onPointerDown);
    unbinds.push(() => btn.removeEventListener("pointerdown", onPointerDown));
  }

  const tools = Array.from(buttons)
    .map((btn) => btn.dataset.tool)
    .filter(Boolean)
    .map((name) => ({ name }));

  const defaultTool = buttons[0]?.dataset.tool ?? DEMO_TOOL_NAMES.STROKE;

  /**
   * 同步 DOM 按钮 active 类
   * @param {string} activeTool - 当前激活工具名
   * @returns {void}
   */
  const applyActiveTool = (activeTool) => {
    buttons.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === activeTool);
    });
  };

  // 订阅 sharedState 同步高亮；订阅后立即应用一次当前值（无值时用默认工具兜底）
  const unsubscribe = board.sharedState.subscribe(
    DEMO_BUTTON_GROUP_STATE_KEY,
    (activeTool) => applyActiveTool(activeTool ?? defaultTool),
  );
  applyActiveTool(
    board.sharedState.get(DEMO_BUTTON_GROUP_STATE_KEY) ?? defaultTool,
  );
  unbinds.push(unsubscribe);

  return {
    tools,
    defaultTool,
    cleanup: () => unbinds.forEach((fn) => fn()),
  };
}

/**
 * 绑定滚轮事件适配器
 * @description
 * 监听 #app-left 上的滚轮事件，将滚动偏移转换为视口平移信号（scroll-to-pan）。
 * 支持 Magic Mouse、触控板与鼠标滚轮。使用 passive: false 确保能 preventDefault。
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {HTMLElement} appLeft - 左侧容器元素
 * @param {Object} [options={}] - 可选参数
 * @param {number} [options.sensitivity=1] - 滚动敏感度系数（越大平移越快）
 * @param {number} [options.pinchPixelsPerDoubling=100] - 捏合放大一倍的纵向像素量（越小缩放越快）
 * @returns {() => void} 解绑函数
 */
function attachWheelAdapter(viewport, board, appLeft, options = {}) {
  const sensitivity = options.sensitivity ?? 1;
  // 捏合缩放的换算口径：纵向捏合多少像素相当于放大一倍
  const pixelsPerDoubling = options.pinchPixelsPerDoubling ?? 100;

  // 不同 deltaMode 到像素的转换因子
  const LINE_HEIGHT = 16;
  const PAGE_FACTOR = 0.8;

  /**
   * 将 wheel delta 统一转换为像素值
   * @param {WheelEvent} event
   * @returns {{ x: number, y: number }}
   */
  const deltaToPixels = (event) => {
    let dx = event.deltaX;
    let dy = event.deltaY;
    const mode = event.deltaMode;

    if (mode === 1) {
      // DOM_DELTA_LINE
      dx *= LINE_HEIGHT;
      dy *= LINE_HEIGHT;
    } else if (mode === 2) {
      // DOM_DELTA_PAGE
      dx *= appLeft.clientWidth * PAGE_FACTOR;
      dy *= appLeft.clientHeight * PAGE_FACTOR;
    }

    return { x: dx, y: dy };
  };

  /**
   * 事件是否为捏合缩放
   * @description
   * 触控板捏合在各平台都以 `wheel` + `ctrlKey` 派发（macOS 触控板、Windows 精确触控板一致），
   * 普通滚轮不会带修饰键，因此这个判据不会误伤双指滚动平移。
   * @param {WheelEvent} event - 滚轮事件
   * @returns {boolean} 是否捏合缩放
   */
  const isPinchZoom = (event) => event.ctrlKey === true;

  /**
   * 由滚动量推导缩放倍率
   * @description
   * 指数映射：相邻事件倍率相乘，捏合过程连续且与事件频率无关。
   * 口径是「纵向捏合 `pixelsPerDoubling` 像素放大一倍」，与滚轮缩放同向（下滚缩小）。
   * @param {number} deltaY - 归一化后的纵向滚动像素
   * @returns {number} 缩放倍率
   */
  const resolveZoomFactor = (deltaY) => 2 ** (-deltaY / pixelsPerDoubling);

  /**
   * 计算指针在画布上的 CSS 坐标
   * @param {WheelEvent} event - 滚轮事件
   * @returns {Vector} 画布坐标
   */
  const resolveCanvasPoint = (event) => {
    const rect = appLeft.getBoundingClientRect?.();
    return new Vector(
      event.clientX - (rect?.left ?? 0),
      event.clientY - (rect?.top ?? 0),
    );
  };

  /**
   * 滚轮事件处理器
   * @description
   * 带 `ctrlKey` 的滚轮是捏合缩放：以指针为锚点调整倍率，锚点下的世界坐标保持不动。
   * 其余滚轮是平移。两者的信号类型不同，缩放走 `scale`、平移走 `position`。
   * @param {WheelEvent} event - 滚轮事件
   * @returns {void}
   */
  const onWheel = (event) => {
    event.preventDefault();

    const zoom = viewport.zoom ?? 1;
    const pixelDelta = deltaToPixels(event);
    const to = `/${viewport.viewportId}/workflows/${DEMO_WORKFLOW_NAMES.VIEWPORT}`;

    if (isPinchZoom(event)) {
      board.signalsEventBus.emit("input", {
        to,
        signals: [
          {
            type: "scale",
            context: {
              value: zoom * resolveZoomFactor(pixelDelta.y),
              anchor: resolveCanvasPoint(event),
              sourceType: "pinch",
            },
          },
        ],
      });
      return;
    }

    const origin = viewport.origin;
    const newOrigin = new Vector(
      origin.x + (pixelDelta.x * sensitivity) / zoom,
      origin.y + (pixelDelta.y * sensitivity) / zoom,
    );

    board.signalsEventBus.emit("input", {
      to,
      signals: [
        {
          type: "position",
          context: {
            value: newOrigin,
            sourceType: "wheel",
          },
        },
      ],
    });
  };

  appLeft.addEventListener("wheel", onWheel, { passive: false });
  return () => appLeft.removeEventListener("wheel", onWheel);
}

/**
 * 绑定窗口尺寸适配器
 * @description 窗口 resize 时同步视口根元素与各渲染层尺寸。
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {HTMLElement} appLeft - 左侧容器元素
 * @returns {() => void} 解绑函数
 */
function attachResizeAdapter(viewport, appLeft) {
  const resize = () => {
    const width = appLeft.clientWidth;
    const height = window.innerHeight;
    viewport.rootElement.style.width = `${width}px`;
    viewport.rootElement.style.height = `${height}px`;
    viewport.resizeRenderLayers(width, height);
  };

  resize();
  window.addEventListener("resize", resize);
  return () => window.removeEventListener("resize", resize);
}

/**
 * 绑定侧栏「选中对象」操作区适配器
 * @description 实时展示当前选中数量，并提供复制、粘贴、复制一份、删除与取消选择按钮。
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {import("./clipboard.js").BoardClipboard} clipboard - 剪贴板实例
 * @returns {{ refresh: () => Promise<void>, cleanup: () => void }} 控制句柄
 */
function attachSelectionPanelAdapter(board, viewport, clipboard) {
  const countEl = document.getElementById("selection-count");
  const copyBtn = document.getElementById("selection-copy-btn");
  const pasteBtn = document.getElementById("selection-paste-btn");
  const duplicateBtn = document.getElementById("selection-duplicate-btn");
  const flipHBtn = document.getElementById("selection-flip-h-btn");
  const flipVBtn = document.getElementById("selection-flip-v-btn");
  const deselectBtn = document.getElementById("selection-deselect-btn");
  const deleteBtn = document.getElementById("selection-delete-btn");

  /** @type {Array<() => void>} */
  const unbinds = [];
  let selectedIds = [];

  const updateUi = () => {
    const count = selectedIds.length;
    if (countEl) {
      countEl.textContent = count > 0 ? `已选中 ${count} 个对象` : "未选中对象";
    }
    const hasSelection = count > 0;
    if (copyBtn) copyBtn.disabled = !hasSelection;
    if (duplicateBtn) duplicateBtn.disabled = !hasSelection;
    if (flipHBtn) flipHBtn.disabled = !hasSelection;
    if (flipVBtn) flipVBtn.disabled = !hasSelection;
    if (deselectBtn) deselectBtn.disabled = !hasSelection;
    if (deleteBtn) deleteBtn.disabled = !hasSelection;
    if (pasteBtn) pasteBtn.disabled = !clipboard.hasItems();
  };

  const refresh = async () => {
    const api = board.getBoardApi();
    if (!api) return;
    try {
      selectedIds =
        typeof api.queryActiveObjectIds === "function"
          ? await Promise.resolve(api.queryActiveObjectIds())
          : collectLocalSelectedIds(await Promise.resolve(api.queryChoices()));
    } catch {
      selectedIds = [];
    }
    updateUi();
  };

  const allocateId =
    typeof board.allocateObjectId === "function"
      ? () => board.allocateObjectId()
      : undefined;

  const bindClick = (el, handler) => {
    if (!el) return;
    const onClick = (event) => {
      event.preventDefault();
      void Promise.resolve(handler()).finally(() => refresh());
    };
    el.addEventListener("click", onClick);
    unbinds.push(() => el.removeEventListener("click", onClick));
  };

  bindClick(copyBtn, async () => {
    const api = board.getBoardApi();
    if (api) await clipboard.copy(api);
  });

  bindClick(pasteBtn, async () => {
    const api = board.getBoardApi();
    if (!api) return;
    await clipboard.paste(api, { allocateId, commitExistingActive: true });
    broadcastHitChanged(board, viewport.viewportId);
  });

  bindClick(duplicateBtn, async () => {
    const api = board.getBoardApi();
    if (!api) return;
    await clipboard.duplicate(api, { allocateId, commitExistingActive: true });
    broadcastHitChanged(board, viewport.viewportId);
  });

  bindClick(deselectBtn, async () => {
    const vpId = viewport.viewportId;
    const targets = [
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
    ];
    for (const to of targets) {
      board.signalsEventBus.emit("input", {
        to,
        signals: [{ type: SIGNAL_TYPES.CANCEL, context: {} }],
      });
    }
    const api = board.getBoardApi();
    if (!api) return;
    let remainingIds = [];
    try {
      remainingIds =
        typeof api.queryActiveObjectIds === "function"
          ? await Promise.resolve(api.queryActiveObjectIds())
          : collectLocalSelectedIds(await Promise.resolve(api.queryChoices()));
    } catch {
      remainingIds = [];
    }
    if (Array.isArray(remainingIds) && remainingIds.length > 0) {
      const molId =
        typeof board.allocateMolId === "function"
          ? board.allocateMolId()
          : null;
      await Promise.resolve(
        molId
          ? api.discardActiveObjects(remainingIds, { molId })
          : api.discardActiveObjects(remainingIds),
      );
      broadcastHitChanged(board, viewport.viewportId);
    }
  });

  const emitFlip = (axis) => {
    const vpId = viewport.viewportId;
    const targets = [
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
    ];
    for (const to of targets) {
      board.signalsEventBus.emit("input", {
        to,
        signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis } }],
      });
    }
  };

  bindClick(flipHBtn, () => emitFlip("horizontal"));
  bindClick(flipVBtn, () => emitFlip("vertical"));

  bindClick(deleteBtn, () => {
    const vpId = viewport.viewportId;
    const targets = [
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
      `/${vpId}/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
    ];
    for (const to of targets) {
      board.signalsEventBus.emit("input", {
        to,
        signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }],
      });
    }
  });

  let keyRefreshTimer = null;
  const onPointerUp = () => {
    setTimeout(() => void refresh(), 30);
  };
  const onActionKeyDown = (event) => {
    if (event.repeat || isEditableTarget(event.target)) return;
    if (
      event.code !== SUBMIT_KEY &&
      event.code !== CANCEL_KEY &&
      event.code !== "Delete" &&
      event.code !== "Backspace"
    ) {
      return;
    }
    if (keyRefreshTimer !== null) {
      clearTimeout(keyRefreshTimer);
    }
    keyRefreshTimer = setTimeout(() => {
      keyRefreshTimer = null;
      void refresh();
    }, 50);
  };
  viewport.canvas?.addEventListener("pointerup", onPointerUp);
  unbinds.push(() => viewport.canvas?.removeEventListener("pointerup", onPointerUp));
  window.addEventListener("keydown", onActionKeyDown);
  unbinds.push(() => {
    window.removeEventListener("keydown", onActionKeyDown);
    if (keyRefreshTimer !== null) {
      clearTimeout(keyRefreshTimer);
      keyRefreshTimer = null;
    }
  });

  const timer = setInterval(() => void refresh(), 600);
  unbinds.push(() => clearInterval(timer));

  void refresh();

  return {
    refresh,
    cleanup: () => unbinds.forEach((fn) => fn()),
  };
}

/**
 * 绑定控制点悬停光标适配器
 * @description 无按键悬停时按命中控制点动态更新 canvas.style.cursor；按住按键时保持当前拖拽光标。
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {Array<{ hitTestHoverHandle?: Function }>} [modifiers=[]] - 待查询的修改工具集合
 * @returns {() => void} 解绑函数
 */
function attachHoverCursorAdapter(viewport, modifiers = []) {
  const canvas = viewport?.canvas;
  if (!canvas) return () => {};

  const activeModifiers = Array.isArray(modifiers)
    ? modifiers.filter((m) => typeof m?.hitTestHoverHandle === "function")
    : [];

  const toWorldPoint = (event) => {
    if (typeof viewport.screenToWorld === "function") {
      return viewport.screenToWorld({ x: event.clientX, y: event.clientY });
    }
    const rect = canvas.getBoundingClientRect();
    const zoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
    const origin = viewport.origin ?? { x: 0, y: 0 };
    return {
      x: (event.clientX - rect.left) / zoom + origin.x,
      y: (event.clientY - rect.top) / zoom + origin.y,
    };
  };

  const onPointerMove = (event) => {
    if (event.buttons !== 0) return;
    const worldPos = toWorldPoint(event);
    let cursor = "";
    for (const modifier of activeModifiers) {
      const hit = modifier.hitTestHoverHandle(worldPos, viewport);
      if (hit?.cursor) {
        cursor = hit.cursor;
        break;
      }
    }
    canvas.style.cursor = cursor;
  };

  canvas.addEventListener("pointermove", onPointerMove);
  return () => {
    canvas.removeEventListener("pointermove", onPointerMove);
  };
}

export {
  attachDeleteAdapter,
  attachHistoryAdapter,
  attachHoverCursorAdapter,
  attachKeyboardAdapter,
  attachPointerAdapter,
  attachResizeAdapter,
  attachSelectionPanelAdapter,
  attachToolbarAdapter,
  attachWheelAdapter,
};
