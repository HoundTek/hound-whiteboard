/**
 * @file demo 对象剪贴板单元测试
 * @description 基于真实 BoardCore 与 BoardApi 验证复制、连续偏移粘贴、单步撤销整批副本及 duplicate。
 * @author Zhou Chenyu
 */

import { BoardCore } from "../../../kernel/board/board-core.js";
import { BoardApi } from "../../../kernel/api/board-api.js";
import { BOARD_API_ROUTES } from "../../../kernel/api/board-api-routes.js";
import { BoardApiRpc } from "../../../host/bridges/board-api-rpc.js";
import { createDefaultAomRenderHooks } from "../../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../../kernel/board/persistence-adapter.js";
import { BoardClipboard } from "../clipboard.js";

/**
 * 构建直连真实 BoardApi 的内存 RPC 代理，验证 Worker 代理面契约
 * @param {BoardApi} api - 真实 BoardApi 实例
 * @returns {BoardApiRpc} RPC 代理实例
 */
function createLoopbackRpc(api) {
  const listeners = new Set();
  const endpoint = {
    addEventListener(type, handler) {
      if (type === "message") listeners.add(handler);
    },
    removeEventListener(type, handler) {
      if (type === "message") listeners.delete(handler);
    },
    postMessage(message) {
      if (message?.type === "rpc") {
        const route = BOARD_API_ROUTES[message.method];
        Promise.resolve()
          .then(() => {
            if (!route) throw new Error(`Unknown RPC method: ${message.method}`);
            return route.invoke(api, message.params ?? {});
          })
          .then(
            (result) => {
              for (const handler of listeners) {
                handler({ data: { type: "rpc-response", msgId: message.msgId, result } });
              }
            },
            (error) => {
              for (const handler of listeners) {
                handler({
                  data: {
                    type: "rpc-response",
                    msgId: message.msgId,
                    error: { message: error?.message ?? String(error) },
                  },
                });
              }
            },
          );
      } else if (message?.type === "rpc-batch") {
        for (const item of message.items ?? []) {
          const { method, ...params } = item;
          BOARD_API_ROUTES[method]?.invoke(api, params);
        }
      }
    },
  };
  return new BoardApiRpc(endpoint);
}

function createTestApi() {
  const boardCore = new BoardCore({
    width: 1024,
    height: 1024,
    source: "test",
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

describe("BoardClipboard 复制粘贴与单步撤销", () => {
  test("未选中对象时 copy 返回 0，空剪贴板 paste 返回空数组", async () => {
    const { api } = createTestApi();
    const clipboard = new BoardClipboard();
    expect(await clipboard.copy(api)).toBe(0);
    expect(clipboard.hasItems()).toBe(false);
    expect(await clipboard.paste(api)).toEqual([]);
  });

  test("复制选中对象后连续粘贴按偏移递增，且 allocateId 模式下一步 undo 撤销整批副本", async () => {
    const { api } = createTestApi();
    const clipboard = new BoardClipboard();

    const id1 = await api.addObject("CircleObject", {
      position: { x: 10, y: 20 },
      data: { radius: 15 },
    });
    const id2 = await api.addObject("CircleObject", {
      position: { x: 50, y: 60 },
      data: { radius: 25 },
    });
    await api.addActiveObjects([id1, id2]);

    const copied = await clipboard.copy(api);
    expect(copied).toBe(2);
    expect(clipboard.size).toBe(2);

    let seq = 100;
    const allocateId = () => `test/${++seq}`;

    const batch1 = await clipboard.paste(api, { allocateId, offsetStep: 20 });
    expect(batch1).toHaveLength(2);
    expect(api.queryObject(batch1[0]).position).toEqual({ x: 30, y: 40 });
    expect(api.queryObject(batch1[1]).position).toEqual({ x: 70, y: 80 });

    const batch2 = await clipboard.paste(api, { allocateId, offsetStep: 20 });
    expect(batch2).toHaveLength(2);
    expect(api.queryObject(batch2[0]).position).toEqual({ x: 50, y: 60 });

    // 整批粘贴在单一超分子内，一步 undo 撤销 batch2 的全部 2 个副本
    const undone = api.undo();
    expect(undone.undone).toBe(true);
    expect(api.queryObject(batch2[0])).toBeNull();
    expect(api.queryObject(batch2[1])).toBeNull();
    expect(api.queryObject(batch1[0])).not.toBeNull();
  });

  test("duplicate 直接复制一份当前选中对象", async () => {
    const { api } = createTestApi();
    const clipboard = new BoardClipboard();

    const id = await api.addObject("CircleObject", {
      position: { x: 100, y: 200 },
      data: { radius: 12 },
    });
    await api.addActiveObjects([id]);

    const dupIds = await clipboard.duplicate(api);
    expect(dupIds).toHaveLength(1);
    expect(dupIds[0]).not.toBe(id);
    expect(api.queryObject(dupIds[0]).position).toEqual({ x: 120, y: 220 });
  });

  test("经 BoardApiRpc 代理执行 copy / paste / duplicate 正常工作", async () => {
    const { api } = createTestApi();
    const rpc = createLoopbackRpc(api);
    const clipboard = new BoardClipboard();

    const id = await api.addObject("CircleObject", {
      position: { x: 10, y: 30 },
      data: { radius: 8 },
    });
    await rpc.addActiveObjects([id]);

    expect(await clipboard.copy(rpc)).toBe(1);
    expect(clipboard.hasItems()).toBe(true);

    let seq = 200;
    const allocateId = () => `test/${++seq}`;

    const pastedIds = await clipboard.paste(rpc, { allocateId, offsetStep: 20 });
    expect(pastedIds).toHaveLength(1);
    expect(api.queryObject(pastedIds[0]).position).toEqual({ x: 30, y: 50 });

    const dupIds = await clipboard.duplicate(rpc, { allocateId, offsetStep: 20 });
    expect(dupIds).toHaveLength(1);
    expect(api.queryObject(dupIds[0]).position).toEqual({ x: 30, y: 50 });

    // 不传 allocateId 时应经 rpc.addObject 创建副本
    const autoIds = await clipboard.paste(rpc, { offsetStep: 20 });
    expect(autoIds).toHaveLength(1);
    expect(api.queryObject(autoIds[0]).position).toEqual({ x: 50, y: 70 });

    rpc.destroy();
  });
});
