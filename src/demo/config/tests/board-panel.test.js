/**
 * @file 侧栏板管理面板与键盘刷新回归测试
 * @description 验证 WKWebView 下 confirm 恒返回 false 时配置按钮仍可用，以及键盘提交/取消后选区计数及时刷新。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { attachBoardPanelAdapter } from "../board-panel.js";
import { attachSelectionPanelAdapter } from "../dom-adapters.js";
import { BoardClipboard } from "../clipboard.js";

/**
 * 创建最小 DOM 元素桩
 * @param {string} id - 元素 id
 * @param {Object} [extra={}] - 额外属性
 * @returns {Object} 元素桩
 */
function createFakeElement(id, extra = {}) {
  const listeners = new Map();
  return {
    id,
    value: "",
    textContent: "",
    disabled: false,
    hidden: false,
    tagName: "BUTTON",
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type, event = {}) {
      for (const handler of listeners.get(type) ?? []) {
        handler({ preventDefault() {}, ...event });
      }
    },
    ...extra,
  };
}

/**
 * 等待微任务清空
 * @returns {Promise<void>}
 */
async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("侧栏板管理面板与选区快速刷新", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalConfirm = globalThis.confirm;
  const originalHwb = globalThis.hwb;

  afterEach(() => {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.confirm = originalConfirm;
    globalThis.hwb = originalHwb;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test("confirm 恒返回 false 时点击应用并刷新与回离线仍应生效", async () => {
    const elements = {
      "board-status-summary": createFakeElement("board-status-summary"),
      "board-panel-error": createFakeElement("board-panel-error"),
      "board-path-input": createFakeElement("board-path-input", { tagName: "INPUT" }),
      "board-source-input": createFakeElement("board-source-input", { tagName: "INPUT" }),
      "board-relay-input": createFakeElement("board-relay-input", { tagName: "INPUT" }),
      "board-apply-btn": createFakeElement("board-apply-btn"),
      "board-off-btn": createFakeElement("board-off-btn"),
      "board-reconnect-btn": createFakeElement("board-reconnect-btn"),
      "board-export-png-btn": createFakeElement("board-export-png-btn"),
    };
    globalThis.document = {
      getElementById: (id) => elements[id] ?? null,
    };
    globalThis.confirm = jest.fn(() => false);
    const applyConfig = jest.fn(async () => {});
    const off = jest.fn();
    globalThis.hwb = {
      getStatus: () => ({
        board: "~/board",
        source: "Castle",
        relay: "ws://8.137.112.116:8377",
        effectiveBoard: "~/board",
        effectiveSource: "Castle",
        effectiveRelay: "ws://8.137.112.116:8377",
        online: true,
      }),
      applyConfig,
      off,
    };

    const panel = attachBoardPanelAdapter({}, {});

    // 应用并刷新不应被 confirm=false 拦截
    elements["board-relay-input"].value = "ws://127.0.0.1:8377";
    elements["board-apply-btn"].dispatch("click");
    await flushMicrotasks();
    expect(applyConfig).toHaveBeenNthCalledWith(1, {
      board: "~/board",
      source: "Castle",
      relay: "ws://127.0.0.1:8377",
    });

    // 回离线只清空 relay，且不依赖 confirm
    elements["board-off-btn"].dispatch("click");
    await flushMicrotasks();
    expect(elements["board-relay-input"].value).toBe("");
    expect(applyConfig).toHaveBeenNthCalledWith(2, { relay: "" });
    expect(off).not.toHaveBeenCalled();
    expect(globalThis.confirm).not.toHaveBeenCalled();

    panel.cleanup();
  });

  test("Enter / Escape 按键后选区面板应在 60ms 内刷新选中计数", async () => {
    jest.useFakeTimers();
    const elements = {
      "selection-count": createFakeElement("selection-count"),
      "selection-copy-btn": createFakeElement("selection-copy-btn"),
      "selection-paste-btn": createFakeElement("selection-paste-btn"),
      "selection-duplicate-btn": createFakeElement("selection-duplicate-btn"),
      "selection-deselect-btn": createFakeElement("selection-deselect-btn"),
      "selection-delete-btn": createFakeElement("selection-delete-btn"),
    };
    const windowListeners = new Map();
    globalThis.document = {
      getElementById: (id) => elements[id] ?? null,
    };
    globalThis.window = {
      addEventListener(type, handler) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(handler);
      },
      removeEventListener(type, handler) {
        windowListeners.get(type)?.delete(handler);
      },
    };
    let activeIds = ["Castle/1", "Castle/2"];
    const board = {
      getBoardApi: () => ({
        queryActiveObjectIds: jest.fn(async () => [...activeIds]),
      }),
    };
    const viewport = { canvas: createFakeElement("canvas") };
    const panel = attachSelectionPanelAdapter(board, viewport, new BoardClipboard());
    await flushMicrotasks();
    expect(elements["selection-count"].textContent).toBe("已选中 2 个对象");

    // 模拟 Enter 提交后活动集清空，推进 60ms（远小于 600ms 轮询间隔）
    activeIds = [];
    for (const handler of windowListeners.get("keydown") ?? []) {
      handler({ code: "Enter", repeat: false, target: viewport.canvas });
    }
    jest.advanceTimersByTime(60);
    await flushMicrotasks();
    expect(elements["selection-count"].textContent).toBe("未选中对象");

    // 再次选中后模拟 Escape 取消
    activeIds = ["Castle/3"];
    await panel.refresh();
    expect(elements["selection-count"].textContent).toBe("已选中 1 个对象");
    activeIds = [];
    for (const handler of windowListeners.get("keydown") ?? []) {
      handler({ code: "Escape", repeat: false, target: viewport.canvas });
    }
    jest.advanceTimersByTime(60);
    await flushMicrotasks();
    expect(elements["selection-count"].textContent).toBe("未选中对象");

    panel.cleanup();
  });
});
