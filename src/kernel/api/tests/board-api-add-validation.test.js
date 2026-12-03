// SPDX-License-Identifier: MIT

/**
 * @file BoardApi.addObject 校验与回滚测试
 * @description 验证非法创建参数在分配 id 前被拒绝，以及 commit 失败时回滚半提交对象。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import { BoardApi } from "../board-api.js";
import { BoardCore } from "../../board/board-core.js";
import { createDefaultAomRenderHooks } from "../../board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../board/persistence-adapter.js";
import { ObjectValidationError } from "../../objects/object-validation.js";

/**
 * 构造一个测试端（BoardCore + BoardApi）
 * @returns {{ boardCore: BoardCore, api: BoardApi }} 测试端
 */
function createEnd() {
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    source: "test",
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

describe("BoardApi.addObject 校验与回滚", () => {
  test("非法参数在分配 id 与创建前拒绝，不留下对象或记录", async () => {
    const { boardCore, api } = createEnd();
    await expect(
      api.addObject("StrokeObject", { data: { points: [] } }),
    ).rejects.toBeInstanceOf(ObjectValidationError);
    await expect(
      api.addObject("NopeObject", { data: {} }),
    ).rejects.toBeInstanceOf(ObjectValidationError);
    expect(api.queryObjectList().objects).toEqual([]);
    expect(api.queryBoardInfo().objects).toBe(0);
    expect(boardCore.operationLog.size).toBe(0);
    expect(boardCore.objectLoaded.size).toBe(0);
  });

  test("commit 失败时回滚半提交对象，后续创建仍可用", async () => {
    const { boardCore, api } = createEnd();
    jest
      .spyOn(api, "commitObjects")
      .mockRejectedValueOnce(new Error("commit boom"));

    await expect(
      api.addObject("CircleObject", { data: { radius: 10 } }),
    ).rejects.toThrow("commit boom");
    expect(api.queryObjectList().objects).toEqual([]);
    expect(api.queryBoardInfo().objects).toBe(0);
    expect(boardCore.operationLog.size).toBe(0);
    expect(boardCore.objectLoaded.size).toBe(0);

    const id = await api.addObject("CircleObject", {
      data: { radius: 20 },
    });
    expect(id).toBe("test/2");
    expect(api.queryObjectList().objects).toEqual([
      { id, type: "CircleObject" },
    ]);
    expect(boardCore.operationLog.size).toBe(1);
  });
});
