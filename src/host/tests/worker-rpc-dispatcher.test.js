/**
 * @file Core Worker RPC 分发器测试
 * @description 验证 WorkerRpcDispatcher 的单条 RPC、批处理容错汇总与 owner 关闭拦截。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { WorkerRpcDispatcher } from "../worker-rpc-dispatcher.js";

/**
 * 构造测试用宿主替身
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function createMockHost(overrides = {}) {
  const posted = [];
  let queue = Promise.resolve();
  return {
    posted,
    log: { warn: jest.fn(), error: jest.fn() },
    postMessage: (msg) => posted.push(msg),
    enqueueBoardOp: (fn) => {
      const next = queue.then(() => fn());
      queue = next.catch(() => {});
      return next;
    },
    createBoard: jest.fn(async (p) => ({ ok: true, ...p })),
    destroyBoard: jest.fn(async () => ({ ok: true })),
    createViewport: jest.fn(),
    destroyViewport: jest.fn(),
    invokeBoardApi: jest.fn(async (method, params) => ({ method, params })),
    isOwnerRpcClosing: () => false,
    getBoardCore: () => null,
    getBoardApi: () => null,
    getJournaler: () => null,
    scheduleFlushRenderFrames: jest.fn(),
    ...overrides,
  };
}

describe("WorkerRpcDispatcher", () => {
  test("handleRpcMessage 应正确返回成功响应与结构化错误响应", async () => {
    const host = createMockHost({
      invokeBoardApi: jest.fn(async (method) => {
        if (method === "boom") {
          const err = new Error("bad op");
          err.code = "INVALID_OP";
          throw err;
        }
        return { ok: method };
      }),
    });
    const dispatcher = new WorkerRpcDispatcher(host);

    dispatcher.handleRpcMessage({ msgId: "1", method: "queryBoardInfo", params: {} });
    dispatcher.handleRpcMessage({ msgId: "2", method: "boom", params: {} });

    await new Promise((r) => setTimeout(r, 10));

    expect(host.posted).toEqual([
      { type: "rpc-response", msgId: "1", result: { ok: "queryBoardInfo" } },
      {
        type: "rpc-response",
        msgId: "2",
        error: { code: "INVALID_OP", message: "bad op" },
      },
    ]);
  });

  test("handleBatchMessage 单项失败不阻断其余项并统一回传 rpc-batch-error", async () => {
    const host = createMockHost({
      invokeBoardApi: jest.fn(async (method) => {
        if (method === "failMe") throw new Error("item failed");
        return true;
      }),
    });
    const dispatcher = new WorkerRpcDispatcher(host);

    dispatcher.handleBatchMessage({
      batchId: 7,
      items: [
        { method: "modifyObject", objectId: "a" },
        { method: "failMe", objectId: "b" },
        { method: "modifyObject", objectId: "c" },
      ],
    });

    await new Promise((r) => setTimeout(r, 10));

    expect(host.invokeBoardApi).toHaveBeenCalledTimes(3);
    expect(host.posted).toEqual([
      {
        type: "rpc-batch-error",
        batchId: 7,
        errors: [
          {
            index: 1,
            method: "failMe",
            code: "INTERNAL_ERROR",
            message: "item failed",
          },
        ],
      },
    ]);
  });

  test("owner RPC 正在关闭时应直接拒绝请求", () => {
    const host = createMockHost({ isOwnerRpcClosing: () => true });
    const dispatcher = new WorkerRpcDispatcher(host);

    dispatcher.handleOwnerRpcMessage({ requestId: "req-1", route: "queryBoardInfo" });

    expect(host.posted).toEqual([
      {
        type: "owner-rpc-response",
        requestId: "req-1",
        ok: false,
        error: "owner 正在关闭",
      },
    ]);
  });
});
