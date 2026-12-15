// SPDX-License-Identifier: MIT

import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { PersistentOperationSet } from "../operation-set.js";
import { HistoryProjection } from "../../projection/history-projection.js";

/**
 * 创建白板端
 * @param {string} source - 来源
 * @param {() => number} [now] - 确定性时间源
 * @returns {{boardCore: BoardCore, api: BoardApi}} 白板端
 */
function createEnd(source, now) {
  const boardCore = new BoardCore({ source, width: 800, height: 600, now });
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

describe("restore-version", () => {
  test("恢复形成新基线，Undo restore 显露原投影且离线操作仍保留", async () => {
    const a = createEnd("a");
    await createStroke(a.api, "a/1");
    const firstSet = fullSet(a.boardCore);
    const history = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 });
    const firstProjection = history.project(firstSet);
    await createStroke(a.api, "a/2");
    const restore = a.boardCore.hitCommitter.commitRestore({
      targetVersionId: "a/op-1",
      snapshot: firstProjection.snapshot(),
    });
    expect(restore.parentId).not.toBe("a/op-1");

    const restoredSet = fullSet(a.boardCore);
    const restored = history.project(restoredSet);
    expect(restored.getObject("a/1").location).toBe("objects");
    expect(restored.getObject("a/2").location).toBe("absent");

    const b = createEnd("b");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON());
    await createStroke(b.api, "b/1");
    for (const record of b.boardCore.operationLog.toArray()) {
      a.boardCore.operationLog.append(record);
    }
    const withOfflineWork = history.project(fullSet(a.boardCore));
    expect(withOfflineWork.getObject("b/1").location).toBe("objects");

    a.boardCore.hitCommitter.commitUndo({ targetOperationIds: [restore.id] });
    const afterUndo = history.project(fullSet(a.boardCore));
    expect(afterUndo.getObject("a/2").location).toBe("objects");
    expect(afterUndo.getObject("b/1").location).toBe("objects");
    expect(afterUndo.stateHash).not.toBe(restored.stateHash);
    expect(afterUndo.layerHash).not.toBe(restored.layerHash);
  });

  test("早于 restore 的迟到远端 MODIFY 可回放且被恢复基线遮盖", async () => {
    let tick = 0;
    const now = () => ++tick;
    const a = createEnd("a", now);
    const b = createEnd("b", now);
    await createStroke(a.api, "a/1");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON());
    await createStroke(b.api, "b/late");
    await b.api.addActiveObjects(["b/late"]);
    b.api.modifyObject("b/late", { position: { x: 300, y: 100 } });
    await b.api.commitObjects(["b/late"]);
    const baseIds = new Set(a.boardCore.operationLog.toJSON().map((record) => record.id));
    const lateRecords = b.boardCore.operationLog.toJSON().filter((record) => !baseIds.has(record.id));
    const addRecord = lateRecords.find((record) => record.type === "add-object");

    await a.api.restoreVersion("a/op-1");
    await a.api.applyRemoteOperations([addRecord]);
    const rest = lateRecords.filter((record) => record !== addRecord);
    await expect(a.api.applyRemoteOperations(rest)).resolves.toEqual({ applied: rest.length });
    expect(a.boardCore.getObjectById("b/late")).toBeUndefined();
    expect(a.boardCore.operationLog.has(rest.at(-1).id)).toBe(true);
  });

  test("早于 restore 的迟到新增不会越过恢复基线", async () => {
    let tick = 0;
    const now = () => ++tick;
    const a = createEnd("a", now);
    const b = createEnd("b", now);
    await createStroke(a.api, "a/1");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON());
    await createStroke(b.api, "b/before-restore");

    const history = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 });
    const firstSet = fullSet(a.boardCore);
    const firstProjection = history.project(firstSet);
    a.boardCore.hitCommitter.commitRestore({
      targetVersionId: "a/op-1",
      snapshot: firstProjection.snapshot(),
    });
    const restoredSet = fullSet(a.boardCore);
    history.project(restoredSet);

    const late = b.boardCore.operationLog.toArray().at(-1);
    a.boardCore.operationLog.append(late);
    const mergedSet = fullSet(a.boardCore);
    const changed = history.projectChangedObjects({ operationSet: restoredSet }, mergedSet);
    const full = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 }).project(mergedSet);
    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
    expect(changed.getObject("b/before-restore").location).toBe("absent");
  });
});
