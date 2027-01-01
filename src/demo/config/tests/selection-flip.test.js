/**
 * @file 侧栏水平/垂直翻转按钮与悬停光标适配器测试
 * @description 验证侧栏翻转按钮禁用状态、SIGNAL_TYPES.FLIP 派发与 hover cursor 切换。
 * @module demo/config/tests/selection-flip
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import {
  attachSelectionPanelAdapter,
  attachHoverCursorAdapter,
} from "../dom-adapters.js";
import { SIGNAL_TYPES } from "../../../ui/devices-dag/dag-core/signal-types.js";
import { DEMO_WORKFLOW_NAMES } from "../constants.js";

function makeFakeButton(id) {
  const listeners = new Map();
  return {
    id,
    disabled: false,
    textContent: "",
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    click() {
      for (const fn of listeners.get("click") ?? []) {
        fn({ preventDefault: jest.fn() });
      }
    },
  };
}

describe("Demo selection flip & hover cursor", () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;

  afterEach(() => {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    jest.useRealTimers();
  });

  test("侧栏翻转按钮随选中态启用/禁用并向选择器与 tool-switcher 派发 SIGNAL_TYPES.FLIP", async () => {
    jest.useFakeTimers();
    const elements = new Map([
      ["selection-count", { textContent: "" }],
      ["selection-copy-btn", makeFakeButton("selection-copy-btn")],
      ["selection-paste-btn", makeFakeButton("selection-paste-btn")],
      ["selection-duplicate-btn", makeFakeButton("selection-duplicate-btn")],
      ["selection-flip-h-btn", makeFakeButton("selection-flip-h-btn")],
      ["selection-flip-v-btn", makeFakeButton("selection-flip-v-btn")],
      ["selection-deselect-btn", makeFakeButton("selection-deselect-btn")],
      ["selection-delete-btn", makeFakeButton("selection-delete-btn")],
    ]);
    globalThis.document = {
      getElementById: (id) => elements.get(id) ?? null,
    };
    globalThis.window = {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    let activeIds = [];
    const emitted = [];
    const board = {
      getBoardApi: () => ({
        queryActiveObjectIds: async () => activeIds,
        queryChoices: async () => ({}),
      }),
      signalsEventBus: {
        emit: (event, payload) => emitted.push({ event, payload }),
      },
    };
    const viewport = {
      viewportId: "vp",
      canvas: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    };
    const clipboard = { hasItems: () => false };

    const panel = attachSelectionPanelAdapter(board, viewport, clipboard);
    await panel.refresh();
    expect(elements.get("selection-flip-h-btn").disabled).toBe(true);
    expect(elements.get("selection-flip-v-btn").disabled).toBe(true);

    activeIds = ["s/1"];
    await panel.refresh();
    expect(elements.get("selection-flip-h-btn").disabled).toBe(false);
    expect(elements.get("selection-flip-v-btn").disabled).toBe(false);

    elements.get("selection-flip-h-btn").click();
    elements.get("selection-flip-v-btn").click();

    expect(emitted).toEqual([
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
          signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis: "horizontal" } }],
        },
      },
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
          signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis: "horizontal" } }],
        },
      },
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
          signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis: "vertical" } }],
        },
      },
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
          signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis: "vertical" } }],
        },
      },
    ]);

    panel.cleanup();
  });

  test("attachHoverCursorAdapter 在无按键悬停时按命中控制点更新 canvas 光标", () => {
    const listeners = new Map();
    const canvas = {
      style: { cursor: "" },
      getBoundingClientRect: () => ({ left: 50, top: 30, width: 400, height: 300 }),
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => listeners.delete(type),
    };
    const viewport = {
      canvas,
      zoom: 1,
      origin: { x: 0, y: 0 },
      screenToWorld: (p) => {
        const rect = canvas.getBoundingClientRect();
        return { x: p.x - rect.left, y: p.y - rect.top };
      },
    };
    const modifier = {
      hitTestHoverHandle: jest.fn((pos) =>
        pos.x === 100 && pos.y === 50 ? { cursor: "nwse-resize" } : null,
      ),
    };

    const cleanup = attachHoverCursorAdapter(viewport, [modifier]);
    const onMove = listeners.get("pointermove");

    // clientX = 150, clientY = 80 with rect (50, 30) => world (100, 50)
    onMove({ clientX: 150, clientY: 80, buttons: 0 });
    expect(modifier.hitTestHoverHandle).toHaveBeenCalledWith(
      { x: 100, y: 50 },
      viewport,
    );
    expect(canvas.style.cursor).toBe("nwse-resize");

    onMove({ clientX: 250, clientY: 80, buttons: 0 });
    expect(canvas.style.cursor).toBe("");

    // 按住按键时不覆盖拖拽光标
    onMove({ clientX: 150, clientY: 80, buttons: 1 });
    expect(canvas.style.cursor).toBe("");

    cleanup();
    expect(listeners.size).toBe(0);
  });

  test("侧栏取消选择按钮向选择器与 tool-switcher 派发 SIGNAL_TYPES.CANCEL，仅在仍有残留活动对象时兜底 discardActiveObjects", async () => {
    jest.useFakeTimers();
    const elements = new Map([
      ["selection-count", { textContent: "" }],
      ["selection-copy-btn", makeFakeButton("selection-copy-btn")],
      ["selection-paste-btn", makeFakeButton("selection-paste-btn")],
      ["selection-duplicate-btn", makeFakeButton("selection-duplicate-btn")],
      ["selection-flip-h-btn", makeFakeButton("selection-flip-h-btn")],
      ["selection-flip-v-btn", makeFakeButton("selection-flip-v-btn")],
      ["selection-deselect-btn", makeFakeButton("selection-deselect-btn")],
      ["selection-delete-btn", makeFakeButton("selection-delete-btn")],
    ]);
    globalThis.document = {
      getElementById: (id) => elements.get(id) ?? null,
    };
    globalThis.window = {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    let activeIds = ["s/1"];
    const emitted = [];
    const discardActiveObjects = jest.fn(async () => {});
    const board = {
      allocateMolId: jest.fn(() => "demo/mol-10"),
      getBoardApi: () => ({
        queryActiveObjectIds: async () => activeIds,
        queryChoices: async () => ({}),
        discardActiveObjects,
      }),
      signalsEventBus: {
        emit: (event, payload) => {
          emitted.push({ event, payload });
          if (payload.signals?.[0]?.type === SIGNAL_TYPES.CANCEL && activeIds.includes("s/1")) {
            activeIds = activeIds.filter((id) => id !== "s/1");
          }
        },
      },
    };
    const viewport = {
      viewportId: "vp",
      canvas: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    };
    const clipboard = { hasItems: () => false };

    const panel = attachSelectionPanelAdapter(board, viewport, clipboard);
    await panel.refresh();
    expect(elements.get("selection-deselect-btn").disabled).toBe(false);

    elements.get("selection-deselect-btn").click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(emitted).toEqual([
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.SECONDARY_CHOOSER}`,
          signals: [{ type: SIGNAL_TYPES.CANCEL, context: {} }],
        },
      },
      {
        event: "input",
        payload: {
          to: `/vp/workflows/${DEMO_WORKFLOW_NAMES.TOOL_SWITCHER}`,
          signals: [{ type: SIGNAL_TYPES.CANCEL, context: {} }],
        },
      },
    ]);
    expect(discardActiveObjects).not.toHaveBeenCalled();

    // 当存在未被 handoff 消费的残留活动对象时，兜底携带预分配 molId 丢弃
    activeIds = ["orphan/1"];
    await panel.refresh();
    elements.get("selection-deselect-btn").click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(discardActiveObjects).toHaveBeenCalledWith(["orphan/1"], { molId: "demo/mol-10" });

    panel.cleanup();
  });
});
