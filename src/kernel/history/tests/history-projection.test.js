// SPDX-License-Identifier: MIT

import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { PersistentOperationSet } from "../operation-set.js";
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
 * @param {number} x - 横坐标
 * @returns {Promise<void>}
 */
async function createStroke(api, id, x = 100) {
  api.createObject("StrokeObject", {
    id,
    position: { x, y: 100 },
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

describe("HistoryProjection", () => {
  test("对象、trash 与层序可由操作集投影", async () => {
    const { boardCore, api } = createEnd("a");
    await createStroke(api, "a/1");
    await createStroke(api, "a/2", 110);
    await api.addActiveObjects(["a/1"]);
    api.modifyObject("a/1", { position: { x: 200, y: 100 } });
    await api.commitObjects(["a/1"]);
    api.deleteObjects(["a/2"]);
    api.undo();
    const projection = new HistoryProjection({ log: boardCore.operationLog, width: 800, height: 600 }).project(fullSet(boardCore));

    expect(projection.getObject("a/1").data.position.x).toBe(200);
    expect(projection.getObject("a/2").location).toBe("objects");
    expect(projection.getGraphEntries().length).toBeGreaterThan(0);
  });

  test("增量合并与全量重算一致，未变对象共享快照", async () => {
    const a = createEnd("a");
    await createStroke(a.api, "a/1");
    await createStroke(a.api, "a/2", 110);
    await createStroke(a.api, "a/3", 500);
    const baseSet = fullSet(a.boardCore);
    const history = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 });
    const baseProjection = history.project(baseSet);

    const b = createEnd("b");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON());
    await b.api.addActiveObjects(["a/2"]);
    b.api.modifyObject("a/2", { position: { x: 250, y: 100 } });
    await b.api.commitObjects(["a/2"]);
    for (const record of b.boardCore.operationLog.toArray()) {
      a.boardCore.operationLog.append(record);
    }
    const incoming = fullSet(a.boardCore);
    const changed = history.projectChangedObjects({ operationSet: baseSet }, incoming);
    const full = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
    expect(changed.getObject("a/2").data.position.x).toBe(250);
    expect(changed.getObject("a/1").data).toBe(baseProjection.getObject("a/1").data);
    expect(changed.getObject("a/3").data).toBe(baseProjection.getObject("a/3").data);
  });

  test("Redo 与同源工作洗刷均按完整操作集求值", async () => {
    const a = createEnd("a");
    await createStroke(a.api, "a/1");
    a.api.undo();
    const baseSet = fullSet(a.boardCore);
    const history = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 });

    await createStroke(a.api, "a/2", 500);
    a.boardCore.hitCommitter.commitRedo({ targetUndoId: "a/op-2" });
    const incoming = fullSet(a.boardCore);
    const changed = history.projectChangedObjects({ operationSet: baseSet }, incoming);
    const full = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.getObject("a/1").location).toBe("absent");
    expect(changed.getObject("a/2").location).toBe("objects");
  });
});
