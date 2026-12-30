// SPDX-License-Identifier: MIT

import { BoardCore } from "../../board/board-core.js";
import { BoardApi } from "../../api/board-api.js";
import { OperationLog } from "../../hit/operation-log.js";
import { PersistentOperationSet } from "../../hit/operation-set.js";
import { HistoryProjection } from "../history-projection.js";
import {
  createAddObjectOperation,
  createBranchGroupOperation,
  createChooseObjectOperation,
  createDeleteObjectOperation,
  createModifyObjectOperation,
  createRedoOperation,
  createUndoOperation,
} from "../../hit/operation.js";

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

    expect(boardCore.blobStore.get(projection.getObject("a/1").ref.hash).position.x).toBe(200);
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
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await b.api.addActiveObjects(["a/2"]);
    b.api.modifyObject("a/2", { position: { x: 250, y: 100 } });
    await b.api.commitObjects(["a/2"]);
    a.boardCore.blobStore.ingestObjectMap(b.boardCore.blobStore.entries());
    for (const record of b.boardCore.operationLog.toArray()) {
      a.boardCore.operationLog.append(record);
    }
    const incoming = fullSet(a.boardCore);
    const changed = history.projectChangedObjects({ operationSet: baseSet }, incoming);
    const full = new HistoryProjection({ log: a.boardCore.operationLog, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
    expect(a.boardCore.blobStore.get(changed.getObject("a/2").ref.hash).position.x).toBe(250);
    expect(changed.getObject("a/1").ref).toBe(baseProjection.getObject("a/1").ref);
    expect(changed.getObject("a/3").ref).toBe(baseProjection.getObject("a/3").ref);
  });

  test("日志预先加载后增量投影会为新增视图记录补建索引", () => {
    const log = new OperationLog();
    const makeData = (id) => ({
      type: "StrokeObject",
      id,
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    const add = (id, source, time, parentIds, objectId, groupId = "main") =>
      createAddObjectOperation({
        id,
        source,
        time,
        parentIds,
        parentId: parentIds[0] ?? null,
        groupId,
        chunkId: "1",
        objectId,
        data: makeData(objectId),
      });
    const records = [
      add("a/op-1", "a", 1, [], "a/1"),
      add("b/op-1", "b", 2, ["a/op-1"], "b/1"),
      createBranchGroupOperation({
        id: "a/op-2",
        source: "a",
        time: 3,
        parentIds: ["a/op-1"],
        parentId: "a/op-1",
        groupId: "group:a/op-2",
        originGroupId: "main",
        targetVersionId: "a/op-1",
      }),
      add("a/op-3", "a", 4, ["a/op-2"], "a/2", "group:a/op-2"),
    ];
    for (const record of records) {
      expect(log.append(record)).toEqual([]);
    }
    let featureSet = new PersistentOperationSet();
    for (const id of ["a/op-1", "a/op-2", "a/op-3"]) {
      featureSet = featureSet.add(id);
    }
    const incoming = featureSet.add("b/op-1");
    const history = new HistoryProjection({ log, width: 800, height: 600 });
    history.project(featureSet);

    const changed = history.projectChangedObjects({ operationSet: featureSet }, incoming);
    const full = new HistoryProjection({ log, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
    expect(changed.getObject("b/1").location).toBe("objects");
  });

  test("Redo 洗刷判定使用 Undo 与 Redo 之间的完整工作时间线", () => {
    const log = new OperationLog();
    const makeData = (id, x = 0) => ({
      type: "StrokeObject",
      id,
      position: { x, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    const records = [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, parentIds: [], parentId: null,
        chunkId: "1", objectId: "a/1", data: makeData("a/1"),
      }),
      createUndoOperation({
        id: "a/op-2", source: "a", time: 2, parentIds: ["a/op-1"], parentId: "a/op-1",
        targetOperationIds: ["a/op-1"],
      }),
      createAddObjectOperation({
        id: "a/op-3", source: "a", time: 3, parentIds: ["a/op-2"], parentId: "a/op-2",
        chunkId: "1", objectId: "a/2", data: makeData("a/2"),
      }),
      createRedoOperation({
        id: "a/op-4", source: "a", time: 4, parentIds: ["a/op-3"], parentId: "a/op-3",
        targetUndoId: "a/op-2",
      }),
      createAddObjectOperation({
        id: "a/op-5", source: "a", time: 5, parentIds: ["a/op-4"], parentId: "a/op-4",
        chunkId: "1", objectId: "a/3", data: makeData("a/3"),
      }),
      createChooseObjectOperation({
        id: "b/op-1", source: "b", time: 6, parentIds: ["a/op-5"], parentId: "a/op-5",
        chunkId: "1", objectId: "a/1",
      }),
    ];
    for (const record of records) {
      expect(log.append(record)).toEqual([]);
    }
    let baseSet = new PersistentOperationSet();
    for (const record of records.slice(0, 5)) baseSet = baseSet.add(record.id);
    const incoming = baseSet.add(records[5].id);
    const history = new HistoryProjection({ log, width: 800, height: 600 });
    history.project(baseSet);

    const changed = history.projectChangedObjects({ operationSet: baseSet }, incoming);
    const full = new HistoryProjection({ log, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
    expect(changed.getObject("a/1").location).toBe("absent");
  });

  test("撤销删除时增量层序与全量重建一致", () => {
    const log = new OperationLog();
    const makeData = (id) => ({
      type: "StrokeObject",
      id,
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    const records = [
      createAddObjectOperation({
        id: "a/op-1", source: "a", time: 1, parentIds: [], parentId: null,
        chunkId: "1", objectId: "a/1", data: makeData("a/1"),
      }),
      createAddObjectOperation({
        id: "a/op-2", source: "a", time: 2, parentIds: ["a/op-1"], parentId: "a/op-1",
        chunkId: "1", objectId: "a/2", data: makeData("a/2"),
      }),
      createDeleteObjectOperation({
        id: "a/op-3", source: "a", time: 3, parentIds: ["a/op-2"], parentId: "a/op-2",
        chunkId: "1", objectId: "a/1", data: makeData("a/1"), chunks: [],
      }),
      createUndoOperation({
        id: "a/op-4", source: "a", time: 4, parentIds: ["a/op-3"], parentId: "a/op-3",
        targetOperationIds: ["a/op-3"],
      }),
    ];
    for (const record of records) {
      expect(log.append(record)).toEqual([]);
    }
    let baseSet = new PersistentOperationSet();
    for (const record of records.slice(0, 3)) baseSet = baseSet.add(record.id);
    const incoming = baseSet.add(records[3].id);
    const history = new HistoryProjection({ log, width: 800, height: 600 });
    history.project(baseSet);

    const changed = history.projectChangedObjects({ operationSet: baseSet }, incoming);
    const full = new HistoryProjection({ log, width: 800, height: 600 }).project(incoming);

    expect(changed.stateHash).toBe(full.stateHash);
    expect(changed.layerHash).toBe(full.layerHash);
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

  test("splitFrom 血缘下并发竞争到达、乱序到达与撤销胜者时增量与全量投影一致", () => {
    const makeData = (id, x = 0) => ({
      type: "StrokeObject",
      id,
      position: { x, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    const rAddS1 = createAddObjectOperation({
      id: "a/op-1", source: "a", time: 1, parentIds: [], parentId: null,
      chunkId: "1", objectId: "s1", data: makeData("s1", 0),
      sourceWatermark: { a: 1 },
    });
    const rEraseMod = createModifyObjectOperation({
      id: "a/op-2", source: "a", time: 10, parentIds: ["a/op-1"], parentId: "a/op-1",
      chunkId: "1", objectId: "s1", properties: ["data"],
      before: makeData("s1", 0), after: makeData("s1", 1),
      sourceWatermark: { a: 2 },
    });
    const rSplitAdd = createAddObjectOperation({
      id: "a/op-3", source: "a", time: 10, parentIds: ["a/op-2"], parentId: "a/op-2",
      chunkId: "1", objectId: "a/core/1", data: makeData("a/core/1", 5),
      splitFrom: { objectId: "s1", recordId: "a/op-2" },
      sourceWatermark: { a: 3 },
    });
    const rRivalMod = createModifyObjectOperation({
      id: "b/op-1", source: "b", time: 20, parentIds: ["a/op-1"], parentId: "a/op-1",
      chunkId: "1", objectId: "s1", properties: ["position"],
      before: makeData("s1", 0), after: makeData("s1", 200),
      sourceWatermark: { a: 1, b: 1 },
    });
    const rUndoRival = createUndoOperation({
      id: "b/op-2", source: "b", time: 30, parentIds: ["b/op-1"], parentId: "b/op-1",
      targetOperationIds: ["b/op-1"],
      sourceWatermark: { a: 1, b: 2 },
    });

    // 1) 并发胜者后到（抑制分裂）-> 撤销胜者（复活分裂）
    const log1 = new OperationLog();
    const history1 = new HistoryProjection({ log: log1, width: 800, height: 600 });
    let s1 = new PersistentOperationSet();
    for (const r of [rAddS1, rEraseMod, rSplitAdd]) {
      expect(log1.append(r)).toEqual([]);
      s1 = s1.add(r.id);
    }
    history1.project(s1);

    expect(log1.append(rRivalMod)).toEqual([]);
    const s2 = s1.add(rRivalMod.id);
    const incSuppressed = history1.projectChangedObjects({ operationSet: s1 }, s2);
    const fullSuppressed = new HistoryProjection({ log: log1, width: 800, height: 600 }).project(s2);
    expect(incSuppressed.stateHash).toBe(fullSuppressed.stateHash);
    expect(incSuppressed.layerHash).toBe(fullSuppressed.layerHash);
    expect(incSuppressed.getObject("a/core/1").location).toBe("absent");

    expect(log1.append(rUndoRival)).toEqual([]);
    const s3 = s2.add(rUndoRival.id);
    const incRevived = history1.projectChangedObjects({ operationSet: s2 }, s3);
    const fullRevived = new HistoryProjection({ log: log1, width: 800, height: 600 }).project(s3);
    expect(incRevived.stateHash).toBe(fullRevived.stateHash);
    expect(incRevived.layerHash).toBe(fullRevived.layerHash);
    expect(incRevived.getObject("a/core/1").location).toBe("objects");

    // 2) 操作集视角下 splitAdd 先于 eraseRecord 出现（模拟乱序子集）且并发胜者已在基线
    const log2 = new OperationLog();
    const history2 = new HistoryProjection({ log: log2, width: 800, height: 600 });
    for (const r of [rAddS1, rEraseMod, rSplitAdd, rRivalMod]) {
      expect(log2.append(r)).toEqual([]);
    }
    const t1 = new PersistentOperationSet().add(rAddS1.id).add(rRivalMod.id);
    history2.project(t1);

    const t2 = t1.add(rSplitAdd.id);
    const incOutOfOrder1 = history2.projectChangedObjects({ operationSet: t1 }, t2);
    const fullOutOfOrder1 = new HistoryProjection({ log: log2, width: 800, height: 600 }).project(t2);
    expect(incOutOfOrder1.stateHash).toBe(fullOutOfOrder1.stateHash);
    expect(incOutOfOrder1.layerHash).toBe(fullOutOfOrder1.layerHash);

    const t3 = t2.add(rEraseMod.id);
    const incOutOfOrder2 = history2.projectChangedObjects({ operationSet: t2 }, t3);
    const fullOutOfOrder2 = new HistoryProjection({ log: log2, width: 800, height: 600 }).project(t3);
    expect(incOutOfOrder2.stateHash).toBe(fullOutOfOrder2.stateHash);
    expect(incOutOfOrder2.layerHash).toBe(fullOutOfOrder2.layerHash);
    expect(incOutOfOrder2.getObject("a/core/1").location).toBe("absent");
  });
});
