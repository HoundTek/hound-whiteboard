// SPDX-License-Identifier: MIT

import { BoardCore } from "../../board/board-core.js";
import { HistoryProjection } from "../../projection/history-projection.js";
import { INITIAL_VERSION_ID } from "../../hit/operation.js";
import { BoardApi } from "../board-api.js";

/**
 * 创建白板端
 * @param {string} [source="a"] - 记录来源
 * @returns {{boardCore: BoardCore, api: BoardApi}} 白板端
 */
function createEnd(source = "a") {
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

describe("历史版本预览、分支与恢复", () => {
  test("preview 只读且不写日志，returnToCurrent 后恢复写入", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    const logSize = boardCore.operationLog.size;

    const preview = await api.previewVersion("a/op-1");
    expect(preview.versionId).toBe("a/op-1");
    expect(boardCore.operationLog.size).toBe(logSize);
    expect(api.queryHistory().previewing).toBe(true);
    expect(api.queryHistory().writeParentIds).toEqual(["a/op-1"]);
    expect(api.queryHistory().viewCursor.key).toBe("a/op-1");
    expect(() => api.createObject("StrokeObject", {
      id: "a/2",
      position: { x: 0, y: 0 },
      data: { points: [] },
    })).toThrow("只读");

    await api.returnToCurrent();
    expect(api.queryHistory().previewing).toBe(false);
    await createStroke(api, "a/2");
    expect(boardCore.getObjectById("a/2")).toBeDefined();
  });

  test("preview 查询使用独立核心，权威 BoardCore 与写入 frontier 保留当前状态", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await createStroke(api, "a/2");

    await api.previewVersion("a/op-1");

    expect(api.queryObject("a/2")).toBeNull();
    expect(api.queryObject("a/1")).toBeDefined();
    expect(api.hasOperationInView("a/op-1")).toBe(true);
    expect(api.hasOperationInView("a/op-2")).toBe(false);
    expect(api.queryHistory().viewCursor.key).toBe("a/op-1");
    expect(api.queryHistory().writeParentIds).toEqual(["a/op-2"]);
    expect(boardCore.getObjectById("a/2")).toBeDefined();
    expect(() => JSON.stringify(api.queryHistory())).not.toThrow();
  });

  test("branch 创建真实新组，后续提交只包含分支操作集", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await createStroke(api, "a/2");

    const result = await api.branchFromVersion("a/op-1");
    expect(result).toEqual({
      targetVersionId: "a/op-1",
      branchId: "a/op-3",
      groupId: "group:a/op-3",
    });
    expect(api.queryHistory().writeParentIds).toEqual(["a/op-3"]);
    expect(result.writeVersionId).toBeUndefined();
    expect(boardCore.getObjectById("a/2")).toBeUndefined();
    expect(api.queryHistory().groupId).toBe("group:a/op-3");
    await createStroke(api, "a/3");
    const branch = api.queryHistory().versions.find((version) => version.id === "a/op-4");

    expect(branch.parentIds).toEqual(["a/op-3"]);
    expect(branch.operationIds).toContain("a/op-1");
    expect(branch.operationIds).toContain("a/op-3");
    expect(branch.operationIds).toContain("a/op-4");
    expect(branch.operationIds).not.toContain("a/op-2");
    expect(boardCore.operationLog.get("a/op-3").type).toBe("branch-group");
    expect(boardCore.getObjectById("a/3")).toBeDefined();
  });

  test("createGroup 默认从当前唯一版本建组且不迁移 origin follower", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });

    const result = await a.api.createGroup();

    expect(result).toEqual({
      branchId: "a/op-2",
      groupId: "group:a/op-2",
      targetVersionId: "a/op-1",
    });
    const control = a.boardCore.operationLog.get(result.branchId);
    expect(control.payload.originGroupId).toBeNull();
    expect(a.api.queryHistory().groupId).toBe(result.groupId);
    await createStroke(a.api, "a/free");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    expect(b.api.queryHistory().groupId).toBe("main");
    expect(b.boardCore.getObjectById("a/free")).toBeUndefined();

    await b.api.refollowGroup(result.groupId);
    expect(b.api.queryHistory().writeParentIds).toEqual(["a/op-3"]);
    expect(b.boardCore.getObjectById("a/free")).toBeDefined();
  });

  test("createGroup 空板锚定初始版本，多父时拒绝缺省锚点", async () => {
    const empty = createEnd("empty");
    const emptyResult = await empty.api.createGroup();
    expect(emptyResult.targetVersionId).toBe(INITIAL_VERSION_ID);
    expect(empty.api.queryHistory().groupId).toBe(emptyResult.groupId);

    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(a.api, "a/left");
    await createStroke(b.api, "b/right");
    await a.api.applyRemoteOperations(b.boardCore.operationLog.toJSON(), {
      blobs: b.boardCore.blobStore.entries(),
    });
    expect(a.api.queryHistory().writeParentIds).toHaveLength(2);
    const logSize = a.boardCore.operationLog.size;

    await expect(a.api.createGroup()).rejects.toThrow("多个父版本");
    expect(a.boardCore.operationLog.size).toBe(logSize);

    const result = await a.api.createGroup("a/op-1");
    expect(result.targetVersionId).toBe("a/op-1");
    expect(a.boardCore.operationLog.get(result.branchId).payload.originGroupId).toBeNull();
    expect(a.boardCore.getObjectById("a/left")).toBeUndefined();
    expect(a.boardCore.getObjectById("b/right")).toBeUndefined();
  });

  test("restore 在当前写入位置追加新基线", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await createStroke(api, "a/2");

    const result = await api.restoreVersion("a/op-1");
    expect(result.targetVersionId).toBe("a/op-1");
    expect(result.restoreId).not.toBe("a/op-1");
    const restore = boardCore.operationLog.get(result.restoreId);
    expect(restore.parentIds).toEqual(["a/op-2"]);
    expect(boardCore.getObjectById("a/2")).toBeUndefined();
  });

  test("preview 中 restore 后退出预览并指向更新后的 restore 记录", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await createStroke(api, "a/2");
    await api.previewVersion("a/op-1");
    expect(api.queryObject("a/2")).toBeNull();
    expect(api.hasOperationInView("a/op-2")).toBe(false);

    const result = await api.restoreVersion("a/op-2");

    expect(result.restoreId).toBe("a/op-3");
    expect(api.queryHistory().previewing).toBe(false);
    expect(api.queryHistory().viewCursor.key).toBe(result.restoreId);
    expect(api.queryHistory().writeParentIds).toEqual([result.restoreId]);
    expect(api.hasOperationInView("a/op-2")).toBe(true);
    expect(api.hasOperationInView(result.restoreId)).toBe(true);
    expect(api.queryObject("a/1")).toBeDefined();
    expect(api.queryObject("a/2")).toBeDefined();
    expect(boardCore.getObjectById("a/2")).toBeDefined();
  });

  test("restore 先闭合修改型在途 mol 再追加基线", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await createStroke(api, "a/2");
    await api.addActiveObjects(["a/2"]);
    const molId = api.beginMol(["a/2"]);
    api.amendMol(molId, { "a/2": { position: { x: 300, y: 100 } } });

    const result = await api.restoreVersion("a/op-1");

    expect(api.queryOpenMols()).toEqual([]);
    const records = boardCore.operationLog.toArray();
    const restore = boardCore.operationLog.get(result.restoreId);
    const molRecordIndex = records.findIndex((record) => record.molId === molId);
    expect(molRecordIndex).toBeGreaterThan(-1);
    expect(molRecordIndex).toBeLessThan(records.indexOf(restore));
    expect(restore.parentIds).toEqual([records[molRecordIndex].id]);
    expect(boardCore.getObjectById("a/2")).toBeUndefined();
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
  });

  test("restore 先闭合创建型在途 mol 再追加基线", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    api.createObject("StrokeObject", {
      id: "a/draft",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    });
    const molId = api.beginMol(["a/draft"], { create: true });
    api.amendMol(molId, { "a/draft": { position: { x: 20, y: 20 } } });

    const result = await api.restoreVersion("a/op-1");

    expect(api.queryOpenMols()).toEqual([]);
    expect(boardCore.getObjectById("a/draft")).toBeUndefined();
    const records = boardCore.operationLog.toArray();
    const draftRecord = records.find(
      (record) => record.type === "add-object" && record.payload?.objectId === "a/draft",
    );
    expect(draftRecord).toBeDefined();
    const restore = boardCore.operationLog.get(result.restoreId);
    expect(records.indexOf(draftRecord)).toBeLessThan(records.indexOf(restore));
    expect(restore.parentIds).toEqual([draftRecord.id]);
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
  });

  test("restore 目标版本不存在时不退出预览也不闭合在途 mol", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await api.addActiveObjects(["a/1"]);
    const molId = api.beginMol(["a/1"]);
    api.amendMol(molId, { "a/1": { position: { x: 200, y: 100 } } });
    await api.previewVersion("a/op-1");
    const logSize = boardCore.operationLog.size;

    await expect(api.restoreVersion("missing/op-1")).rejects.toThrow();

    expect(api.queryHistory().previewing).toBe(true);
    expect(api.queryOpenMols().map((mol) => mol.molId)).toEqual([molId]);
    expect(boardCore.operationLog.size).toBe(logSize);
  });

  test("未知 follow group 在退出预览或闭合 mol 前被拒绝", async () => {
    const { boardCore, api } = createEnd();
    await createStroke(api, "a/1");
    await api.previewVersion("a/op-1");

    await expect(api.followGroup("missing")).rejects.toThrow("未知 follow group");

    expect(api.queryHistory().previewing).toBe(true);
    expect(api.queryHistory().viewCursor.key).toBe("a/op-1");

    await api.returnToCurrent();
    await api.addActiveObjects(["a/1"]);
    const molId = api.beginMol(["a/1"]);
    api.amendMol(molId, { "a/1": { position: { x: 200, y: 100 } } });
    const logSize = boardCore.operationLog.size;

    await expect(api.refollowGroup("missing")).rejects.toThrow("未知 follow group");

    expect(api.queryOpenMols().map((mol) => mol.molId)).toEqual([molId]);
    expect(boardCore.operationLog.size).toBe(logSize);
  });

  test("远端 branch 自动迁移时中止修改型在途 mol", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await a.api.addActiveObjects(["a/1"]);
    const molId = a.api.beginMol(["a/1"]);
    a.api.amendMol(molId, { "a/1": { position: { x: 200, y: 100 } } });
    const amendEvents = [];
    a.boardCore.activityEventBus.on("amend", (event) => amendEvents.push(event));
    const branch = await b.api.branchFromVersion("a/op-1");
    const branchRecord = b.boardCore.operationLog.get(branch.branchId);

    await a.api.applyRemoteOperations([branchRecord]);

    expect(a.api.queryHistory().groupId).toBe(branch.groupId);
    expect(a.api.queryOpenMols()).toEqual([]);
    expect(a.api.amendMol(molId, { "a/1": { position: { x: 250, y: 100 } } })).toBe(false);
    expect(a.api.endMol(molId)).toBe(false);
    expect(a.boardCore.operationLog.toArray().some((record) => record.molId === molId)).toBe(false);
    expect(a.boardCore.getObjectById("a/1").serialize().position).toEqual({ x: 100, y: 100 });
    expect(amendEvents.find((event) =>
      event.kind === "abort-mol" && event.molId === molId,
    )).toMatchObject({
      kind: "abort-mol",
      molId,
      source: "a",
      groupId: "main",
    });
  });

  test("远端 branch 自动迁移时中止创建型在途 mol", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    a.api.createObject("StrokeObject", {
      id: "a/draft",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }] },
    });
    const molId = a.api.beginMol(["a/draft"], { create: true });
    a.api.amendMol(molId, { "a/draft": { position: { x: 20, y: 20 } } });
    const amendEvents = [];
    a.boardCore.activityEventBus.on("amend", (event) => amendEvents.push(event));
    const branch = await b.api.branchFromVersion("a/op-1");
    const branchRecord = b.boardCore.operationLog.get(branch.branchId);

    await a.api.applyRemoteOperations([branchRecord]);

    expect(a.api.queryOpenMols()).toEqual([]);
    expect(a.boardCore.getObjectById("a/draft")).toBeUndefined();
    expect(
      a.boardCore.operationLog.toArray().some(
        (record) => record.type === "add-object" && record.payload?.objectId === "a/draft",
      ),
    ).toBe(false);
    expect(amendEvents.find((event) =>
      event.kind === "abort-mol" && event.molId === molId,
    )).toMatchObject({
      kind: "abort-mol",
      molId,
      source: "a",
      groupId: "main",
    });
  });

  test("默认 main 的 undo/redo 与 queryHistory 新游标字段保持可用", async () => {
    const { boardCore, api } = createEnd();
    const empty = api.queryHistory();
    expect(empty).toMatchObject({
      groupId: "main",
      writeParentIds: [INITIAL_VERSION_ID],
      previewing: false,
    });
    expect(empty.viewCursor).toMatchObject({ groupId: "main", parentIds: [INITIAL_VERSION_ID] });
    expect(empty.viewVersionId).toBeUndefined();
    expect(empty.writeVersionId).toBeUndefined();

    await createStroke(api, "a/1");
    await createStroke(api, "a/2");
    api.undo();

    expect(boardCore.getObjectById("a/1")).toBeDefined();
    expect(boardCore.getObjectById("a/2")).toBeUndefined();
    const history = api.queryHistory();
    expect(history.activeOperationIds).toEqual(["a/op-1"]);
    expect(history.redoStack).toHaveLength(1);
    expect(history.viewCursor).toMatchObject({
      groupId: "main",
      key: "a/op-3",
      parentIds: ["a/op-3"],
    });
    expect(history.writeParentIds).toEqual(["a/op-3"]);
    expect(history.nodes.find((node) => node.id === "a/op-3")).toMatchObject({
      isView: true,
      isWrite: true,
    });

    api.redo();
    expect(boardCore.getObjectById("a/2")).toBeDefined();
  });

  test("默认 main 的并发普通写入通过 Join 汇合，下一次提交不产生自动 merge", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/1");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });

    await createStroke(a.api, "a/2");
    await createStroke(b.api, "b/1");
    const left = a.boardCore.operationLog.get("a/op-2");
    const right = b.boardCore.operationLog.get("b/op-1");
    await a.api.applyRemoteOperations([right], {
      blobs: b.boardCore.blobStore.entries(),
    });
    await b.api.applyRemoteOperations([left], {
      blobs: a.boardCore.blobStore.entries(),
    });

    for (const end of [a, b]) {
      expect(end.api.queryHistory().writeParentIds).toEqual([left.id, right.id]);
      expect(end.api.queryHistory().viewCursor.key).toMatch(/^join:/);
      expect(end.boardCore.getObjectById("a/2")).toBeDefined();
      expect(end.boardCore.getObjectById("b/1")).toBeDefined();
    }

    await createStroke(a.api, "a/3");
    const joined = a.boardCore.operationLog.get("a/op-3");
    expect(joined.type).toBe("add-object");
    expect(joined.parentIds).toEqual([left.id, right.id]);
    expect(a.boardCore.operationLog.toArray().some((record) => record.type === "merge-version")).toBe(false);

    await b.api.applyRemoteOperations([joined], {
      blobs: a.boardCore.blobStore.entries(),
    });
    expect(b.api.queryHistory().writeParentIds).toEqual([joined.id]);
    expect(b.boardCore.getObjectById("a/3")).toBeDefined();
  });

  test("branch 先闭合在途 mol，双端先后看到 V 与 V+A2", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(a.api, "a/after-v");
    await a.api.addActiveObjects(["a/after-v"]);
    const molId = a.api.beginMol(["a/after-v"]);
    a.api.amendMol(molId, { "a/after-v": { position: { x: 200, y: 200 } } });

    const result = await a.api.branchFromVersion("a/op-1");

    expect(result).toEqual({
      branchId: expect.any(String),
      groupId: expect.any(String),
      targetVersionId: "a/op-1",
    });
    expect(a.api.queryOpenMols()).toEqual([]);
    expect(a.boardCore.operationLog.getMoleculeMembers(molId)).toHaveLength(1);
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    for (const end of [a, b]) {
      expect(end.api.queryHistory().groupId).toBe(result.groupId);
      expect(end.boardCore.getObjectById("a/base")).toBeDefined();
      expect(end.boardCore.getObjectById("a/after-v")).toBeUndefined();
    }

    await createStroke(a.api, "a/branch-work");
    const branchWork = a.boardCore.operationLog.toArray().at(-1);
    await b.api.applyRemoteOperations([branchWork], {
      blobs: a.boardCore.blobStore.entries(),
    });
    for (const end of [a, b]) {
      expect(end.boardCore.getObjectById("a/base")).toBeDefined();
      expect(end.boardCore.getObjectById("a/branch-work")).toBeDefined();
      expect(end.boardCore.getObjectById("a/after-v")).toBeUndefined();
    }
  });

  test("mergeVersions 去重当前 frontier 与显式版本且不闭合在途 mol", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(a.api, "a/left");
    await createStroke(b.api, "b/right");
    const left = a.boardCore.operationLog.toArray().at(-1);
    const right = b.boardCore.operationLog.toArray().at(-1);
    await a.api.applyRemoteOperations([right], {
      blobs: b.boardCore.blobStore.entries(),
    });
    await b.api.applyRemoteOperations([left], {
      blobs: a.boardCore.blobStore.entries(),
    });
    a.api.createObject("StrokeObject", {
      id: "a/draft",
      position: { x: 0, y: 0 },
      data: { points: [] },
    });
    const molId = a.api.beginMol(["a/draft"], { create: true });
    a.api.amendMol(molId, { "a/draft": { position: { x: 20, y: 20 } } });

    const result = await a.api.mergeVersions([right.id, right.id, left.id]);

    expect(result).toEqual({
      mergeId: "a/op-3",
      parentIds: [left.id, right.id].sort(),
      groupId: "main",
    });
    expect(a.api.queryHistory().writeParentIds).toEqual([result.mergeId]);
    expect(a.api.queryOpenMols().map((mol) => mol.molId)).toEqual([molId]);
    expect(a.boardCore.operationLog.toArray().filter((record) => record.type === "merge-version")).toHaveLength(1);
    expect(a.boardCore.getObjectById("a/left")).toBeDefined();
    expect(a.boardCore.getObjectById("b/right")).toBeDefined();
    expect(a.boardCore.getObjectById("a/draft")).toBeDefined();
  });

  test("mergeVersions 未纳入的并发 head 在对端互投后保留且两端摘要一致", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(a.api, "a/left");
    await createStroke(b.api, "b/right");
    const left = a.boardCore.operationLog.toArray().at(-1);
    const right = b.boardCore.operationLog.toArray().at(-1);

    const merge = await a.api.mergeVersions([]);
    expect(merge.parentIds).toEqual([left.id]);

    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await a.api.applyRemoteOperations([right], {
      blobs: b.boardCore.blobStore.entries(),
    });

    const expectedParents = [merge.mergeId, right.id].sort();
    expect(a.api.queryHistory().writeParentIds).toEqual(expectedParents);
    expect(b.api.queryHistory().writeParentIds).toEqual(expectedParents);
    expect(a.boardCore.getObjectById("a/left")).toBeDefined();
    expect(a.boardCore.getObjectById("b/right")).toBeDefined();
    expect(b.boardCore.getObjectById("a/left")).toBeDefined();
    expect(b.boardCore.getObjectById("b/right")).toBeDefined();
    expect(b.api.queryStateHash()).toBe(a.api.queryStateHash());
    expect(b.api.queryDerivedStateHash()).toBe(a.api.queryDerivedStateHash());
    expect(b.api.queryLayerHash()).toBe(a.api.queryLayerHash());
    expect(b.api.queryDerivedLayerHash()).toBe(a.api.queryDerivedLayerHash());
    expect(b.api.queryHistoryHash()).toBe(a.api.queryHistoryHash());
  });

  test("冷加载含异组记录后 merge 增量投影包含完整异组对象", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await a.api.createGroup();
    await createStroke(a.api, "a/feature");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(b.api, "b/main");

    const reopenedCore = new BoardCore({
      width: 800,
      height: 600,
      source: "reopen",
      hitRecords: b.boardCore.operationLog.toJSON(),
      blobs: b.boardCore.blobStore.entries(),
    });
    const api = new BoardApi(reopenedCore);
    const merge = await api.mergeVersions(["a/op-3"]);

    expect(merge.parentIds).toEqual(["a/op-3", "b/op-1"]);
    expect(reopenedCore.getObjectById("a/base")).toBeDefined();
    expect(reopenedCore.getObjectById("a/feature")).toBeDefined();
    expect(reopenedCore.getObjectById("b/main")).toBeDefined();
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
    const full = new HistoryProjection({
      log: reopenedCore.operationLog,
      width: 800,
      height: 600,
    }).project(reopenedCore.historyGraph.getOperationSet(merge.mergeId));
    expect(api.queryDerivedStateHash()).toBe(full.stateHash);
    expect(api.queryDerivedLayerHash()).toBe(full.layerHash);
  });

  test("createGroup 后异组记录不推进当前视图", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });

    const detached = await a.api.createGroup();
    await createStroke(a.api, "a/free");
    const free = a.boardCore.operationLog.toArray().at(-1);
    expect(free.groupId).toBe(detached.groupId);
    expect(a.api.queryHistory().groupId).toBe(detached.groupId);
    expect(a.api.queryHistory().writeParentIds).toEqual([free.id]);

    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    expect(b.api.queryHistory().groupId).toBe("main");
    expect(b.boardCore.getObjectById("a/free")).toBeUndefined();

    await createStroke(b.api, "b/grouped");
    const grouped = b.boardCore.operationLog.toArray().at(-1);
    await a.api.applyRemoteOperations([grouped], {
      blobs: b.boardCore.blobStore.entries(),
    });
    expect(a.api.queryHistory().writeParentIds).toEqual([free.id]);
    expect(a.boardCore.getObjectById("b/grouped")).toBeUndefined();
  });

  test("同 source 异组记录只入共享日志、不物化进当前视图", async () => {
    const a = createEnd("a");
    const remote = createEnd("a");
    await createStroke(a.api, "a/base");
    const detached = await a.api.createGroup();
    await remote.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(remote.api, "a/remote-main");
    const remoteMain = remote.boardCore.operationLog.toArray().find(
      (record) => record.payload?.objectId === "a/remote-main",
    );

    await a.api.applyRemoteOperations([remoteMain], {
      blobs: remote.boardCore.blobStore.entries(),
    });

    expect(a.api.queryHistory().groupId).toBe(detached.groupId);
    expect(a.api.queryHistory().writeParentIds).toEqual([detached.branchId]);
    expect(a.boardCore.getObjectById("a/remote-main")).toBeUndefined();
    await a.boardCore.runAsSource("cli", () => createStroke(a.api, "cli/local-group"));
    const local = a.boardCore.operationLog.toArray().find(
      (record) => record.payload?.objectId === "cli/local-group",
    );
    expect(local.groupId).toBe(detached.groupId);
    expect(a.api.queryHistory().writeParentIds).toEqual([local.id]);
    expect(a.boardCore.getObjectById("cli/local-group")).toBeDefined();
  });

  test("refollow 精确选择旧组且不合并独立组工作，follow 才走 successor 链", async () => {
    const { boardCore, api } = createEnd("a");
    await createStroke(api, "a/base");
    const feature = await api.branchFromVersion("a/op-1");
    await createStroke(api, "a/feature-work");
    const featureWork = boardCore.operationLog.toArray().at(-1);
    const successor = await api.branchFromVersion(featureWork.id);
    await api.createGroup();
    await createStroke(api, "a/free-work");
    const freeWork = boardCore.operationLog.toArray().at(-1);

    const refollowed = await api.refollowGroup(feature.groupId);

    expect(refollowed.groupId).toBe(feature.groupId);
    expect(refollowed.viewCursor.key).toBe(featureWork.id);
    expect(api.queryHistory().writeParentIds).toEqual([featureWork.id]);
    expect(api.hasOperationInView(freeWork.id)).toBe(false);
    expect(boardCore.getObjectById("a/feature-work")).toBeDefined();
    expect(boardCore.getObjectById("a/free-work")).toBeUndefined();

    const followed = await api.followGroup("main");
    expect(followed.groupId).toBe(successor.groupId);
    expect(followed.viewCursor.key).toBe(successor.branchId);
    expect(api.hasOperationInView(freeWork.id)).toBe(false);
  });

  test("createGroup 保留 null origin 且不迁移 main follower", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });

    const result = await a.api.createGroup("a/op-1");
    const branch = a.boardCore.operationLog.get(result.branchId);

    expect(branch.originGroupId).toBeUndefined();
    expect(branch.payload.originGroupId).toBeNull();
    expect(branch.parentIds).toEqual(["a/op-1"]);
    await createStroke(a.api, "a/free");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    expect(b.api.queryHistory().groupId).toBe("main");
    expect(b.api.queryHistory().viewCursor.key).toBe("a/op-1");
    expect(b.api.queryHistory().writeParentIds).toEqual(["a/op-1"]);
    expect(b.boardCore.getObjectById("a/free")).toBeUndefined();
  });

  test("detached group 的 merge 只显式汇合点名版本并保持当前组", async () => {
    const a = createEnd("a");
    const b = createEnd("b");
    await createStroke(a.api, "a/base");
    await b.api.applyRemoteOperations(a.boardCore.operationLog.toJSON(), {
      blobs: a.boardCore.blobStore.entries(),
    });
    await createStroke(b.api, "b/grouped");
    const grouped = b.boardCore.operationLog.toArray().at(-1);
    await a.api.applyRemoteOperations([grouped], {
      blobs: b.boardCore.blobStore.entries(),
    });
    const detached = await a.api.createGroup();
    await createStroke(a.api, "a/free");
    const free = a.boardCore.operationLog.toArray().at(-1);

    const result = await a.api.mergeVersions([grouped.id]);

    expect(result).toEqual({
      mergeId: "a/op-4",
      parentIds: [free.id, grouped.id].sort(),
      groupId: detached.groupId,
    });
    expect(a.api.queryHistory().groupId).toBe(detached.groupId);
    expect(a.boardCore.operationLog.get(result.mergeId).groupId).toBe(detached.groupId);
    expect(a.boardCore.getObjectById("a/free")).toBeDefined();
    expect(a.boardCore.getObjectById("b/grouped")).toBeDefined();
  });

  test("returnToCurrent 只退出 preview，不改变当前组", async () => {
    const { api } = createEnd("a");
    await createStroke(api, "a/base");
    const detached = await api.createGroup();
    await createStroke(api, "a/free");
    const current = api.queryHistory().viewCursor.key;
    await api.previewVersion("a/op-1");
    expect(api.queryHistory().previewing).toBe(true);

    await api.returnToCurrent();

    expect(api.queryHistory()).toMatchObject({
      groupId: detached.groupId,
      previewing: false,
      writeParentIds: [current],
    });
    expect(api.queryHistory().viewCursor.key).toBe(current);
  });

  test("queryHistory 区分 inView 与 active", async () => {
    const { api } = createEnd("a");
    await createStroke(api, "a/base");
    await createStroke(api, "a/main-only");
    const branch = await api.branchFromVersion("a/op-1");
    await createStroke(api, "a/branch-work");
    api.undo();

    const history = api.queryHistory();
    const byId = new Map(history.nodes.map((node) => [node.id, node]));
    expect(byId.get("a/op-1")).toMatchObject({ inView: true, active: true });
    expect(byId.get("a/op-2")).toMatchObject({ inView: false, active: false });
    expect(byId.get(branch.branchId)).toMatchObject({ inView: true, active: null });
    expect(byId.get("a/op-4")).toMatchObject({ inView: true, active: false });
    expect(byId.get("a/op-5")).toMatchObject({ inView: true, active: null });
    expect(history.activeOperationIds).toEqual(["a/op-1"]);
  });
});
