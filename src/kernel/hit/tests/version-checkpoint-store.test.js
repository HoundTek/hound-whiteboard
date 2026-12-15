// SPDX-License-Identifier: MIT

import { jest } from "@jest/globals";
import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { PersistentOperationSet } from "../operation-set.js";
import { HistoryProjection } from "../../projection/history-projection.js";
import { VersionCheckpointStore } from "../version-checkpoint-store.js";

/**
 * 创建白板端
 * @returns {{boardCore: BoardCore, api: BoardApi}} 白板端
 */
function createEnd() {
  const boardCore = new BoardCore({ source: "a", width: 800, height: 600 });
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

/**
 * 从日志全部 id 创建操作集合
 * @param {BoardCore} boardCore - 白板核心
 * @returns {PersistentOperationSet} 操作集合
 */
function fullSet(boardCore) {
  let set = new PersistentOperationSet();
  for (const record of boardCore.operationLog.toArray()) set = set.add(record.id);
  return set;
}

describe("VersionCheckpointStore 与 repairFrom", () => {
  test("检查点尾部重放与全量投影一致且固定项不被驱逐", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    const firstSet = fullSet(boardCore);
    const history = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 });
    const first = history.project(firstSet);
    const store = new VersionCheckpointStore({ limit: 2 });
    store.pin("a/op-1", first, firstSet);
    await createStroke(api, "a/2");
    const secondSet = fullSet(boardCore);
    store.put("a/op-2", history.project(secondSet), secondSet);
    await createStroke(api, "a/3");
    const thirdSet = fullSet(boardCore);
    store.put("a/op-3", history.project(thirdSet), thirdSet);

    expect(store.get("a/op-1")).toBeDefined();
    expect(store.get("a/op-2")).toBeUndefined();
    const tail = boardCore.operationLog.toArray().filter((record) => record.id !== "a/op-1");
    const repaired = history.repairFrom(store.get("a/op-1"), tail);
    const full = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 }).project(thirdSet);
    expect(repaired.stateHash).toBe(full.stateHash);
    expect(repaired.layerHash).toBe(full.layerHash);
    expect(store.get("a/op-1").projection.getObject("a/2").location).toBe("absent");
  });

  test("空尾部与单记录尾部均不导出检查点完整操作集", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    const firstSet = fullSet(boardCore);
    const history = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 });
    const checkpoint = new VersionCheckpointStore().pin("a/op-1", history.project(firstSet), firstSet);
    const exportIds = jest.spyOn(checkpoint.operationSet, "ids");

    const unchanged = history.repairFrom(checkpoint, []);
    expect(unchanged.stateHash).toBe(checkpoint.stateHash);
    expect(unchanged.layerHash).toBe(checkpoint.layerHash);

    await createStroke(api, "a/2");
    const tail = boardCore.operationLog.toArray().at(-1);
    const repaired = history.repairFrom(checkpoint, [tail]);
    const full = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 }).project(fullSet(boardCore));
    expect(repaired.stateHash).toBe(full.stateHash);
    expect(repaired.layerHash).toBe(full.layerHash);
    expect(repaired.getObject("a/2").location).toBe("objects");
    expect(checkpoint.projection.getObject("a/2").location).toBe("absent");
    expect(exportIds).not.toHaveBeenCalled();
  });

  test("操作集根不匹配时拒绝检查点", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    const set = fullSet(boardCore);
    const history = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 });
    const checkpoint = new VersionCheckpointStore().pin("a/op-1", history.project(set), set);
    checkpoint.operationSetRoot = "bad-root";

    expect(() => history.repairFrom(checkpoint, [])).toThrow("不匹配");
  });
});
