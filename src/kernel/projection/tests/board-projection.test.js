// SPDX-License-Identifier: MIT

import { jest } from "@jest/globals";

import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { HistoryProjection } from "../history-projection.js";

/**
 * 创建白板端
 * @param {string} source - 来源
 * @returns {{boardCore: BoardCore, api: BoardApi}} 白板端
 */
function createEnd(source) {
  const boardCore = new BoardCore({ source, width: 800, height: 600 });
  return { boardCore, api: new BoardApi(boardCore) };
}

/**
 * 创建并提交静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createStroke(api, id) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 100, y: 100 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  });
  await api.commitObjects([id]);
}

describe("BoardProjection 物化捕获", () => {
  test("本地提交与远端应用都捕获最终对象和静态图", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    await a.api.flushProjection();
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await b.api.flushProjection();

    for (const end of [a, b]) {
      expect(end.api.queryStateHash()).toBe(end.api.queryDerivedStateHash());
      expect(end.api.queryLayerHash()).toBe(end.api.queryDerivedLayerHash());
      expect(end.boardCore.getObjectById("a/1").position.x).toBe(100);
    }

    await a.api.addActiveObjects(["a/1"]);
    a.api.modifyObject("a/1", { position: { x: 200, y: 100 } });
    await a.api.commitObjects(["a/1"]);
    const delta = a.boardCore.operationLog.toJSON().slice(1);
    await b.api.applyRemoteOperations(delta, {
      blobs: a.boardCore.blobStore.entries(),
    });
    await Promise.all([a.api.flushProjection(), b.api.flushProjection()]);

    expect(a.api.queryStateHash()).toBe(b.api.queryStateHash());
    expect(a.api.queryLayerHash()).toBe(b.api.queryLayerHash());
    expect(b.boardCore.getObjectById("a/1").position.x).toBe(200);
  });

  test("当前组普通记录以旧操作集为 base 增量更新投影", async () => {
    const { boardCore, api } = createEnd("a");
    const changed = jest.spyOn(HistoryProjection.prototype, "projectChangedObjects");
    const full = jest.spyOn(HistoryProjection.prototype, "project");
    try {
      await createStroke(api, "a/1");

      expect(changed).toHaveBeenCalledTimes(1);
      const [base, incoming] = changed.mock.calls[0];
      expect(base.operationSet.ids()).toEqual([]);
      expect(incoming.ids()).toEqual(["a/op-1"]);
      expect(full).not.toHaveBeenCalled();
      expect(boardCore.getObjectById("a/1")).toBeDefined();
    } finally {
      changed.mockRestore();
      full.mockRestore();
    }
  });

  test("branch 后无关组记录只进入日志与 DAG，不改变投影且不重算", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    await createStroke(a.api, "a/2");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await a.api.branchFromVersion("a/op-1");
    await createStroke(a.api, "a/3");
    await createStroke(b.api, "b/1");
    const unrelated = b.boardCore.operationLog.get("b/op-1");
    const changed = jest.spyOn(HistoryProjection.prototype, "projectChangedObjects");
    const full = jest.spyOn(HistoryProjection.prototype, "project");

    try {
      const beforeHash = a.api.queryDerivedStateHash();
      await a.api.applyRemoteOperations([unrelated], {
        blobs: b.boardCore.blobStore.entries(),
      });
      await a.api.flushProjection();

      expect(a.boardCore.operationLog.has(unrelated.id)).toBe(true);
      expect(a.boardCore.historyGraph.getVersion(unrelated.id)).toBeDefined();
      expect(a.boardCore.getObjectById("b/1")).toBeUndefined();
      expect(a.boardCore.getObjectById("a/3")).toBeDefined();
      expect(a.api.queryDerivedStateHash()).toBe(beforeHash);
      expect(a.api.queryHistory().activeOperationIds).not.toContain(unrelated.id);
      expect(changed).not.toHaveBeenCalled();
      expect(full).not.toHaveBeenCalled();
    } finally {
      changed.mockRestore();
      full.mockRestore();
    }
  });
});
