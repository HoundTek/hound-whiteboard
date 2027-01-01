/**
 * @file 本地撤销分组管理器测试
 * @description 验证会话内单步撤销、闭合后整组撤销/重做、Esc 放弃后撤销找回修改、空选区不消耗撤销与交错操作语义。
 * @module ui/history/tests/local-undo-group-manager.test
 * @author Zhou Chenyu
 */

import { BoardApi } from "../../../kernel/api/board-api.js";
import { BoardCore } from "../../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../../kernel/board/persistence-adapter.js";
import { LocalUndoGroupManager } from "../local-undo-group-manager.js";

/**
 * 创建测试端（BoardCore + BoardApi + LocalUndoGroupManager）
 * @returns {{ boardCore: BoardCore, api: BoardApi, manager: LocalUndoGroupManager }} 测试端
 */
function createFixture() {
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    source: "alice",
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  const api = new BoardApi(boardCore);
  const manager = new LocalUndoGroupManager();
  return { boardCore, api, manager };
}

/**
 * 创建并提交一条静态笔画
 * @param {BoardApi} api - 内核 API
 * @param {string} id - 对象 id
 * @param {Array<{x: number, y: number}>} [points] - 点列
 * @returns {Promise<void>}
 */
async function createStaticStroke(api, id, points) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: {
      points: points ?? [
        { x: 0, y: 100 },
        { x: 40, y: 100 },
      ],
    },
  });
  await api.commitObjects([id]);
}

/**
 * 判断区块静态图中是否存在层位边（below 在 above 之下）
 * @param {BoardCore} boardCore - 白板核心
 * @param {string} below - 下方对象 id
 * @param {string} above - 上方对象 id
 * @returns {boolean} 是否存在边
 */
function hasLayerEdge(boardCore, below, above) {
  for (const { chunk } of boardCore.chunkLoaded.values()) {
    if (chunk?.objectManager?.staticGraph?.hasEdge?.(below, above)) return true;
  }
  return false;
}

describe("LocalUndoGroupManager", () => {
  test("会话未闭合期间按单步 molId 撤销并保持选中态", async () => {
    const { boardCore, api, manager } = createFixture();
    await createStaticStroke(api, "s1");

    manager.beginGroup("sess/1");
    const mChoose = api.allocateMolId();
    manager.recordMol("sess/1", mChoose);
    await api.addActiveObjects(["s1"], { molId: mChoose });

    const m1 = api.beginMol(["s1"]);
    manager.recordMol("sess/1", m1);
    api.amendMol(m1, { s1: { position: { x: 30, y: 0 } } });
    api.endMol(m1);

    const m2 = api.beginMol(["s1"]);
    manager.recordMol("sess/1", m2);
    api.amendMol(m2, { s1: { position: { x: 80, y: 0 } } });
    api.endMol(m2);

    expect(manager.hasOpenGroup()).toBe(true);
    const res1 = await manager.undo(api);
    expect(res1.undone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);

    const res2 = await manager.undo(api);
    expect(res2.undone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
  });

  test("正常提交闭合后一把撤回选前，对象保持未选中并恢复选前层序，重做整段恢复", async () => {
    const { boardCore, api, manager } = createFixture();
    await createStaticStroke(api, "x");
    await createStaticStroke(api, "a");
    expect(hasLayerEdge(boardCore, "x", "a")).toBe(true);

    manager.beginGroup("sess/1");
    const mChoose = api.allocateMolId();
    manager.recordMol("sess/1", mChoose);
    await api.addActiveObjects(["a"], { molId: mChoose });

    const mMove = api.beginMol(["a"]);
    manager.recordMol("sess/1", mMove);
    api.amendMol(mMove, { a: { position: { x: 500, y: 500 } } });
    api.endMol(mMove);

    const mScale = api.beginMol(["a"]);
    manager.recordMol("sess/1", mScale);
    api.amendMol(mScale, { a: { transform: { a: 2, b: 0, c: 0, d: 2 } } });
    api.endMol(mScale);

    const mCommit = api.allocateMolId();
    manager.recordMol("sess/1", mCommit);
    await api.commitObjects(["a"], { molId: mCommit });
    manager.endGroup("sess/1");

    expect(hasLayerEdge(boardCore, "x", "a")).toBe(false);

    const undoCountBefore = boardCore.operationLog
      .toArray()
      .filter((r) => r.type === "undo").length;
    const res = await manager.undo(api);
    expect(res.undone).toBe(true);
    expect(
      boardCore.operationLog.toArray().filter((r) => r.type === "undo"),
    ).toHaveLength(undoCountBefore + 1);
    expect(res.targetOperationIds).toHaveLength(4);
    expect(api.queryObject("a").position).toEqual({ x: 0, y: 0 });
    expect(api.queryObject("a").transform).toEqual({ a: 1, b: 0, c: 0, d: 1 });
    expect(boardCore.activeObjectManager.has("a")).toBe(false);
    expect(hasLayerEdge(boardCore, "x", "a")).toBe(true);

    expect(api.redo().redone).toBe(true);
    expect(api.queryObject("a").position).toEqual({ x: 500, y: 500 });
    expect(api.queryObject("a").transform).toEqual({ a: 2, b: 0, c: 0, d: 2 });
    expect(boardCore.activeObjectManager.has("a")).toBe(false);
    expect(hasLayerEdge(boardCore, "x", "a")).toBe(false);
  });

  test("按 Esc 中止分组后再 discard，紧接着撤销仅撤回 discard 以找回修改", async () => {
    const { boardCore, api, manager } = createFixture();
    await createStaticStroke(api, "s1");

    manager.beginGroup("sess/esc");
    const mChoose = api.allocateMolId();
    manager.recordMol("sess/esc", mChoose);
    await api.addActiveObjects(["s1"], { molId: mChoose });

    const mMove = api.beginMol(["s1"]);
    manager.recordMol("sess/esc", mMove);
    api.amendMol(mMove, { s1: { position: { x: 80, y: 0 } } });
    api.endMol(mMove);

    // Esc 语义：先中止分组，再 discard（不登记进分组）
    manager.abortGroup("sess/esc");
    api.discardActiveObjects(["s1"]);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    const res = await manager.undo(api);
    expect(res.undone).toBe(true);
    expect(res.targetOperationIds).toHaveLength(1);
    expect(boardCore.operationLog.get(res.targetOperationIds[0]).discard).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
  });

  test("空选区（选中未改直接点空白）不消耗撤销", async () => {
    const { api, manager } = createFixture();
    await createStaticStroke(api, "s1");

    manager.beginGroup("sess/empty");
    const mChoose = api.allocateMolId();
    manager.recordMol("sess/empty", mChoose);
    await api.addActiveObjects(["s1"], { molId: mChoose });
    const mCommit = api.allocateMolId();
    manager.recordMol("sess/empty", mCommit);
    await api.commitObjects(["s1"], { molId: mCommit });
    manager.endGroup("sess/empty");

    // 默认最新实质可撤操作应跳过纯选区批次，直接撤掉 s1 的创建
    const res = await manager.undo(api);
    expect(res.undone).toBe(true);
    expect(api.queryObject("s1")).toBeNull();
  });

  test("交错操作：会话 1 闭合后画对象 B，先撤 B 再撤一把撤回会话 1", async () => {
    const { boardCore, api, manager } = createFixture();
    await createStaticStroke(api, "a");

    manager.beginGroup("sess/1");
    const mChoose = api.allocateMolId();
    manager.recordMol("sess/1", mChoose);
    await api.addActiveObjects(["a"], { molId: mChoose });
    const mMove = api.beginMol(["a"]);
    manager.recordMol("sess/1", mMove);
    api.amendMol(mMove, { a: { position: { x: 40, y: 0 } } });
    api.endMol(mMove);
    const mCommit = api.allocateMolId();
    manager.recordMol("sess/1", mCommit);
    await api.commitObjects(["a"], { molId: mCommit });
    manager.endGroup("sess/1");

    await createStaticStroke(api, "b", [
      { x: 200, y: 200 },
      { x: 240, y: 200 },
    ]);

    const resB = await manager.undo(api);
    expect(resB.undone).toBe(true);
    expect(api.queryObject("b")).toBeNull();
    expect(api.queryObject("a").position).toEqual({ x: 40, y: 0 });

    const resA = await manager.undo(api);
    expect(resA.undone).toBe(true);
    expect(resA.targetOperationIds).toHaveLength(3);
    expect(api.queryObject("a").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("a")).toBe(false);
  });
});
