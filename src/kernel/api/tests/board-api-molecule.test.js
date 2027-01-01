// SPDX-License-Identifier: MIT

import { BoardApi } from "../board-api.js";
import { BoardCore } from "../../board/board-core.js";
import { createDefaultAomRenderHooks } from "../../board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../board/persistence-adapter.js";
import { summarizeSnapshotRef } from "../../hit/blob-store.js";
import { Vector } from "../../utils/math.js";

/**
 * 构造一个测试端（BoardCore + BoardApi）
 * @param {string} [source] - 来源标识（缺省 "core"）
 * @param {number[]} [times] - 依次注入的物理时间（缺省真实时间）
 * @returns {{ boardCore: BoardCore, api: BoardApi }} 测试端
 */
function createEnd(source, times) {
  let tick = 0;
  const boardCore = new BoardCore({
    width: 800,
    height: 600,
    source,
    now: times ? () => times[Math.min(tick++, times.length - 1)] : undefined,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
  return { boardCore, api: new BoardApi(boardCore) };
}

function horizontalPoints() {
  return [
    { x: 0, y: 100 },
    { x: 10, y: 100 },
    { x: 20, y: 100 },
    { x: 30, y: 100 },
    { x: 40, y: 100 },
  ];
}

async function createStaticStroke(api, id, points = horizontalPoints()) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: { points },
  });
  await api.commitObjects([id]);
}

/**
 * 一次拖动手势（beginMol → amend → endMol）
 * @param {BoardApi} api -  BoardApi 实例
 * @param {string} id - 对象 id
 * @param {{ x: number, y: number }} to - 终点位置
 * @returns {string} 分子 id
 */
function dragOnce(api, id, to) {
  const molId = api.beginMol([id]);
  api.amendMol(molId, { [id]: { position: to } });
  api.endMol(molId);
  return molId;
}

/**
 * 日志记录的类型序列
 * @param {BoardCore} boardCore - 白板核心
 * @returns {string[]} 类型序列
 */
const recordTypes = (boardCore) => boardCore.operationLog.toArray().map((r) => r.type);

describe("增量式分子生命周期", () => {
  test("beginMol → amend → endMol：物化为分子记录上链，amend 不产生记录", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const logSizeBefore = boardCore.operationLog.size;

    const molId = api.beginMol(["s1"]);
    api.amendMol(molId, { s1: { position: { x: 10, y: 0 } } });
    api.amendMol(molId, { s1: { position: { x: 20, y: 0 } } });
    api.amendMol(molId, { s1: { position: { x: 30, y: 0 } } });
    // 原子（帧增量）永不落盘：amend 期间日志零增长，实例即时跟随
    expect(boardCore.operationLog.size).toBe(logSizeBefore);
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });

    api.endMol(molId);
    const records = boardCore.operationLog.toArray();
    const molRecords = boardCore.operationLog.getMoleculeMembers(molId);
    expect(molRecords).toHaveLength(1);
    expect(molRecords[0].type).toBe("modify-object");
    expect(molRecords[0].molId).toBe(molId);
    // before = 手势起点快照，after = 终点折叠
    expect(boardCore.blobStore.get(molRecords[0].payload.beforeRef.hash).position).toEqual({ x: 0, y: 0 });
    expect(boardCore.blobStore.get(molRecords[0].payload.afterRef.hash).position).toEqual({ x: 30, y: 0 });
    expect(records.at(-1).id).toBe(molRecords[0].id);
  });

  test("多对象手势归并为一个分子节点（一次撤销撤整个手势）", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await createStaticStroke(api, "s2", [{ x: 300, y: 300 }, { x: 320, y: 300 }]);
    await api.addActiveObjects(["s1", "s2"]);

    const molId = api.beginMol(["s1", "s2"]);
    api.amendMol(molId, {
      s1: { position: { x: 50, y: 50 } },
      s2: { position: { x: 350, y: 350 } },
    });
    api.endMol(molId);

    expect(boardCore.operationLog.getMoleculeMembers(molId)).toHaveLength(2);
    const members = boardCore.operationLog.getMoleculeMembers(molId);
    expect(members).toHaveLength(2);
    expect(members.every((record) => record.molId === molId)).toBe(true);

    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(api.queryObject("s2").position).toEqual({ x: 0, y: 0 });
  });

  test("abortMol：实例还原到手势起点，不产生记录", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const logSizeBefore = boardCore.operationLog.size;

    const molId = api.beginMol(["s1"]);
    api.amendMol(molId, { s1: { position: { x: 50, y: 50 } } });
    expect(api.abortMol(molId)).toBe(true);

    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.operationLog.size).toBe(logSizeBefore);
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
  });

  test("abortMol：清除分子期间新增的 property.pivot 字段", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const obj = boardCore.getObjectById("s1");
    expect("pivot" in obj.property).toBe(false);

    const molId = api.beginMol(["s1"]);
    api.amendMol(molId, { s1: { property: { pivot: { x: 12, y: 34 } } } });
    expect(obj.property.pivot).toEqual({ x: 12, y: 34 });

    expect(api.abortMol(molId)).toBe(true);
    expect(obj.property.pivot).toBeUndefined();
    expect("pivot" in obj.property).toBe(false);
    expect(api.queryObjects(["s1"])[0].pivot).toBeNull();
  });

  test("已关闭分子的 amend/end 幂等空操作（RPC 竞态防护）", async () => {
    const { api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const molId = api.beginMol(["s1"]);
    api.endMol(molId);
    expect(api.amendMol(molId, { s1: { position: { x: 99, y: 99 } } })).toBe(false);
    expect(api.endMol(molId)).toBe(false);
    expect(api.abortMol(molId)).toBe(false);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
  });

  test("beginMol 准入：非活动对象与非法 molId 均抛错", async () => {
    const { api } = createEnd();
    await createStaticStroke(api, "s1");
    expect(() => api.beginMol(["s1"])).toThrow("不是活动对象");
    await api.addActiveObjects(["s1"]);
    expect(() => api.beginMol(["s1"], { molId: "bad-id" })).toThrow("非法分子 id");
  });

  test("endMol 后 commitObjects 不重复产生修改分子（已物化水位）", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    dragOnce(api, "s1", { x: 50, y: 50 });
    await api.commitObjects(["s1"]);
    expect(recordTypes(boardCore)).toEqual([
      "add-object",
      "choose-object",
      "modify-object",
      "unchoose-object",
    ]);
  });

  test("queryOpenMols 列出未闭合分子清单", async () => {
    const { api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const molId = api.beginMol(["s1"]);
    api.amendMol(molId, { s1: { position: { x: 5, y: 0 } } });
    const open = api.queryOpenMols();
    expect(open).toHaveLength(1);
    expect(open[0].molId).toBe(molId);
    expect(open[0].seq).toBe(1);
    expect(open[0].entries[0].objectId).toBe("s1");
    expect(open[0].entries[0].before.position).toEqual({ x: 0, y: 0 });
    api.endMol(molId);
    expect(api.queryOpenMols()).toHaveLength(0);
  });
});

describe("撤销语义三分（场景推演）", () => {
  test("场景 1：拖动中 Ctrl+Z 先闭合当前分子再撤销，位置回退选择保留", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    dragOnce(api, "s1", { x: 30, y: 0 });

    // 第二次拖动进行中（不松手）
    const mol2 = api.beginMol(["s1"]);
    api.amendMol(mol2, { s1: { position: { x: 80, y: 0 } } });
    const result = api.undo();

    // 先物化 mol2 再撤销：所有操作都有记录
    expect(result.forcedEndMolIds).toEqual([mol2]);
    expect(result.undone).toBe(true);
    const mol2Records = boardCore.operationLog.getMoleculeMembers(mol2);
    expect(mol2Records).toHaveLength(1);
    // 位置回第一次拖动后，选择保留
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
  });

  test("场景 2：会话内逐分子撤销，跳过纯 choose 境界，显式目标可撤 choose", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    const chooseRecord = boardCore.operationLog.toArray().find((r) => r.type === "choose-object");
    dragOnce(api, "s1", { x: 30, y: 0 });
    dragOnce(api, "s1", { x: 80, y: 0 });

    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
    // 显式指定 choose 可退出选择
    api.undo(chooseRecord.id);
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("场景 3：正常提交后传 targetMolIds 合并为单条 undo 撤回选前，redo 正放", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    const mChoose = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose });
    const m1 = dragOnce(api, "s1", { x: 30, y: 0 });
    const m2 = dragOnce(api, "s1", { x: 80, y: 0 });
    const mCommit = api.allocateMolId();
    await api.commitObjects(["s1"], { molId: mCommit });

    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    const res = api.undo({ targetMolIds: [mChoose, m1, m2, mCommit] });
    expect(res.undone).toBe(true);
    expect(res.targetOperationIds).toHaveLength(4);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    expect(api.redo().redone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("场景 4：Esc 闭合（discard 型 unchoose）独立于会话之外，默认 undo 可找回修改", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    const mChoose = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose });
    dragOnce(api, "s1", { x: 30, y: 0 });
    dragOnce(api, "s1", { x: 80, y: 0 });
    api.discardActiveObjects(["s1"]);

    // Esc 闭合：位置回选择前快照、选择取消，无撤销动作
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    const records = boardCore.operationLog.toArray();
    const unchoose = records.find((r) => r.type === "unchoose-object");
    expect(unchoose.discard).toBe(true);
    expect(recordTypes(boardCore)).not.toContain("undo");

    // History DAG 展示保留 discard 后缀
    const history = api.queryHistory();
    const discard = history.nodes.find((node) => node.type === "unchoose-object(discard)");
    expect(discard).toBeDefined();

    // 方案 B：紧接着默认 undo 撤销 discard，恢复被放弃的修改与选中态
    const undone = api.undo();
    expect(undone.undone).toBe(true);
    expect(undone.targetOperationIds).toEqual([unchoose.id]);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);

    // redo 重新放弃修改
    expect(api.redo().redone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("撤销 discard 后保留选择前快照与已物化水位：再次 discard 回 P0，直接 commit 不重复产 modify", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    dragOnce(api, "s1", { x: 80, y: 0 });
    api.discardActiveObjects(["s1"]);

    // 撤销 discard：恢复到 P1=(80,0) 且保持活动态
    const undone = api.undo();
    expect(undone.undone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);

    // 再次 discard：必须回到最初选前 P0=(0,0)
    api.discardActiveObjects(["s1"]);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    // 另一条分支：撤销 discard 后直接 commitObjects 不应重复产生 modify-object
    const { boardCore: core2, api: api2 } = createEnd("bob");
    await createStaticStroke(api2, "s2");
    await api2.addActiveObjects(["s2"]);
    dragOnce(api2, "s2", { x: 60, y: 0 });
    api2.discardActiveObjects(["s2"]);
    api2.undo();
    expect(api2.queryObject("s2").position).toEqual({ x: 60, y: 0 });

    const modifyCountBefore = core2.operationLog
      .toArray()
      .filter((r) => r.type === "modify-object").length;
    await api2.commitObjects(["s2"]);
    const modifyCountAfter = core2.operationLog
      .toArray()
      .filter((r) => r.type === "modify-object").length;
    expect(modifyCountAfter).toBe(modifyCountBefore);
    expect(api2.queryObject("s2").position).toEqual({ x: 60, y: 0 });
    expect(core2.activeObjectManager.has("s2")).toBe(false);
  });

  test("会话内撤销单步修改后再 Esc（discard）：恢复到最初选择前快照并清除新增 property.pivot", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);

    // 修改 #1：移动并设置自定义 pivot
    const mol1 = api.beginMol(["s1"]);
    api.amendMol(mol1, {
      s1: {
        position: { x: 30, y: 0 },
        property: { pivot: { x: 10, y: 10 } },
      },
    });
    api.endMol(mol1);

    // 修改 #2：继续移动
    dragOnce(api, "s1", { x: 80, y: 0 });

    // 会话内 Cmd+Z：撤修改 #2，停在修改 #1 处且仍保持选中
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);

    // Esc：放弃修改，必须回到最初选中前的 S0 并清除新增的 property.pivot
    api.discardActiveObjects(["s1"]);

    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect("pivot" in boardCore.getObjectById("s1").property).toBe(false);
    expect(api.queryObjects(["s1"])[0].pivot).toBeNull();
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("多选跨区块拖动后 undo 再 Esc（discard）：不产生跨区块层序环且拓扑序保留全部对象", async () => {
    const { DirectedGraph } = await import("../../utils/directed-graph.js");
    const { boardCore, api } = createEnd();
    // obj1 跨区块 6(x<0) 与区块 1(x>=0)
    await createStaticStroke(api, "obj1", [
      { x: -100, y: 100 },
      { x: 100, y: 100 },
    ]);
    // obj2 初始只在区块 6，且在区块 6 位于 obj1 之下
    await createStaticStroke(api, "obj2", [
      { x: -120, y: 100 },
      { x: -20, y: 100 },
    ]);
    // 确保 obj2 -> obj1 顺序（后加者在上面，所以手动置顶 obj1 保证 obj2 在下）
    const chunk6 = boardCore.getChunkById(6);
    expect(chunk6).toBeDefined();
    chunk6.objectManager.staticGraph.deleteEdge("obj1", "obj2");
    if (!chunk6.objectManager.staticGraph.hasEdge("obj2", "obj1")) {
      chunk6.objectManager.staticGraph.addEdge("obj2", "obj1");
    }

    await api.addActiveObjects(["obj1", "obj2"]);

    // mol1：一起向右拖，使 obj2 跨入区块 1（x ∈ [-20, 80]）
    const mol1 = api.beginMol(["obj1", "obj2"]);
    api.amendMol(mol1, {
      obj1: { position: { x: 100, y: 0 } },
      obj2: { position: { x: 100, y: 0 } },
    });
    api.endMol(mol1);

    // mol2：继续向右拖
    const mol2 = api.beginMol(["obj1", "obj2"]);
    api.amendMol(mol2, {
      obj1: { position: { x: 140, y: 0 } },
      obj2: { position: { x: 140, y: 0 } },
    });
    api.endMol(mol2);

    // Cmd+Z 撤 mol2，再 Esc 放弃会话回到 S0
    api.undo();
    api.discardActiveObjects(["obj1", "obj2"]);

    const chunk1 = boardCore.getChunkById(1);
    expect(chunk1.objectManager.staticGraph.hasNode("obj2")).toBe(false);

    // 合并所有区块静态图检查无环且包含两个对象
    const merged = new DirectedGraph();
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      const g = chunk.objectManager.staticGraph;
      for (const n of g.getNodes()) {
        if (!merged.hasNode(n)) merged.addNode(n);
      }
    }
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      const g = chunk.objectManager.staticGraph;
      for (const n of g.getNodes()) {
        for (const nb of g.neighborsUnsafe(n) ?? []) {
          if (!merged.hasEdge(n, nb)) merged.addEdge(n, nb);
        }
      }
    }
    const order = merged.getTopologicalOrder();
    expect(order).toContain("obj1");
    expect(order).toContain("obj2");
  });

  test("撤销 choose 后重新选择：残留快照不产 discard 泄漏，重新选择重新上链", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    const mChoose1 = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose1 });
    const mMov0 = dragOnce(api, "s1", { x: 30, y: 0 });
    api.undo({ targetMolIds: [mChoose1, mMov0] });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });

    // 新会话先丢弃残留选择（chooser 换选语义）：已退出活动层，幂等空操作不产记录
    api.discardActiveObjects(["s1"]);
    expect(
      boardCore.operationLog
        .toArray()
        .filter((r) => r.type === "unchoose-object"),
    ).toHaveLength(0);

    // 重新选择产生新的 choose 分子（残留快照不得拦截）
    const mChoose2 = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose2 });
    const mMov1 = dragOnce(api, "s1", { x: 50, y: 0 });
    const mMov2 = dragOnce(api, "s1", { x: 80, y: 0 });
    const mCommit2 = api.allocateMolId();
    await api.commitObjects(["s1"], { molId: mCommit2 });

    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });

    // 撤整个批次序列回选择前，redo 回定格
    api.undo({ targetMolIds: [mChoose2, mMov1, mMov2, mCommit2] });
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    expect(api.redo().redone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
  });

  test("撤销提交型 unchoose 后再操作：回放再激活补捕快照，再提交不抛错", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    // 无差异提交：只产取消选择分子，选择前快照随之删除
    await api.commitObjects(["s1"]);
    const unchoose = boardCore.operationLog.toArray().find((r) => r.type === "unchoose-object");
    api.undo(unchoose.id);
    // 撤 unchoose：对象经回放再激活（快照需补捕，否则后续提交抛「缺选择前快照」）
    expect(boardCore.activeObjectManager.has("s1")).toBe(true);

    const molId = dragOnce(api, "s1", { x: 60, y: 0 });
    await expect(api.commitObjects(["s1"])).resolves.toEqual(["s1"]);
    expect(api.queryObject("s1").position).toEqual({ x: 60, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    // 手势已物化修改分子（before 为再激活时刻状态），提交只补取消选择分子
    expect(boardCore.operationLog.getMoleculeMembers(molId)).toHaveLength(1);
    expect(recordTypes(boardCore).at(-1)).toBe("unchoose-object");
  });

  test("场景 6/7：未闭合撤销分子后再拖，历史保留全部成员且已撤销分子不重新激活", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    const mChoose = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose });
    const m1 = dragOnce(api, "s1", { x: 30, y: 0 });
    const m2 = dragOnce(api, "s1", { x: 80, y: 0 });
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });

    // 撤销后再拖动：mov3 的 before 取当前活动层位置（mov1 后）
    const m3 = dragOnce(api, "s1", { x: 60, y: 0 });
    const mCommit = api.allocateMolId();
    await api.commitObjects(["s1"], { molId: mCommit });

    const mov2Records = boardCore.operationLog.getMoleculeMembers(m2);
    const mov3Records = boardCore.operationLog.getMoleculeMembers(m3);
    expect(api.queryHistory().activeOperationIds).not.toContain(mov2Records[0].id);
    // mov3 的 before = mov1 后的位置
    expect(boardCore.blobStore.get(mov3Records[0].payload.beforeRef.hash).position).toEqual({ x: 30, y: 0 });

    api.undo({ targetMolIds: [mChoose, m1, m2, m3, mCommit] });
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    api.redo();
    expect(api.queryObject("s1").position).toEqual({ x: 60, y: 0 });
  });

  test("场景 9：成员被并发操作分隔时显式 targetMolIds 仍可整体撤销", async () => {
    const alice = createEnd("alice", [100, 110, 120, 130, 140, 150]);
    const bob = createEnd("bob", [125]);
    await createStaticStroke(alice.api, "s1");
    const mChoose = alice.api.allocateMolId();
    await alice.api.addActiveObjects(["s1"], { molId: mChoose });
    const m1 = dragOnce(alice.api, "s1", { x: 30, y: 0 });

    // 对端并发操作插入在成员之间（时间标记 125 介于 mov1 与 mov2 之间）
    await createStaticStroke(bob.api, "b1", [{ x: 500, y: 500 }, { x: 510, y: 500 }]);
    await alice.api.applyRemoteOperations(bob.boardCore.operationLog.toArray(), {
      blobs: bob.boardCore.blobStore.entries(),
    });

    const m2 = dragOnce(alice.api, "s1", { x: 80, y: 0 });
    const mCommit = alice.api.allocateMolId();
    await alice.api.commitObjects(["s1"], { molId: mCommit });

    expect(alice.boardCore.historyGraph.getVersion("bob/op-1")).toBeDefined();

    alice.api.undo({ targetMolIds: [mChoose, m1, m2, mCommit] });
    expect(alice.api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(alice.boardCore.activeObjectManager.has("s1")).toBe(false);
    // 对端操作不受影响
    expect(alice.boardCore.getObjectById("b1")).toBeDefined();
  });

  test("场景 14：增量式与即时分子共享同一 molId 即可整批查询与撤销", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await createStaticStroke(api, "s2", [{ x: 300, y: 300 }, { x: 320, y: 300 }]);
    const batchMol = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: batchMol });
    const m1 = dragOnce(api, "s1", { x: 30, y: 0 });
    await api.eraseData({
      points: [new Vector(305, 295), new Vector(305, 305)],
      radius: 1,
      source: "core",
    }, { molId: batchMol });
    const m2 = dragOnce(api, "s1", { x: 80, y: 0 });
    await api.commitObjects(["s1"], { molId: batchMol });

    const members = boardCore.operationLog.getMoleculeMembers(batchMol);
    expect(members.length).toBeGreaterThanOrEqual(3);
    expect(members[0].type).toBe("choose-object");
    expect(members.at(-1).type).toBe("unchoose-object");
    expect(members.every((r) => r.molId === batchMol)).toBe(true);

    api.undo({ targetMolIds: [batchMol, m1, m2] });
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.getObjectById("s2").data.points).toHaveLength(2);
  });
});

describe("恢复重建与旧日志兼容", () => {
  test("重放日志重建后逻辑成员与撤销语义一致", async () => {
    const { boardCore, api } = createEnd("alice");
    await createStaticStroke(api, "s1");
    const mChoose = api.allocateMolId();
    await api.addActiveObjects(["s1"], { molId: mChoose });
    dragOnce(api, "s1", { x: 30, y: 0 });
    dragOnce(api, "s1", { x: 80, y: 0 });
    const mCommit = api.allocateMolId();
    await api.commitObjects(["s1"], { molId: mCommit });
    const records = boardCore.operationLog.toJSON();

    // 模拟恢复：从日志重建共享历史 DAG
    const rebuilt = new BoardCore({
      width: 800,
      height: 600,
      source: "alice",
      hitRecords: records,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    expect(rebuilt.operationLog.getMoleculeMembers(mChoose)).toHaveLength(1);
    expect(rebuilt.operationLog.getMoleculeMembers(mCommit)).toHaveLength(1);
    // 续号不撞号（s1 内部 add mol-1 + mChoose mol-2 + 两个拖动 mol-3/mol-4 + mCommit mol-5）
    expect(rebuilt.hitCommitter.allocateMolId()).toBe("alice/mol-6");
  });

  test("旧日志（无 molId/discard 字段）读取归一化", async () => {
    const legacySnapshot = {
      type: "StrokeObject",
      id: "o1",
      position: { x: 0, y: 0 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: {},
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    };
    const legacyRef = summarizeSnapshotRef(legacySnapshot);
    const legacyRecords = [
      {
        id: "alice/op-1",
        type: "add-object",
        source: "alice",
        time: 100,
        groupId: "main",
        parentId: null,
        properties: [],
        payload: {
          chunkId: "1",
          objectId: "o1",
          ref: legacyRef,
          layerStackSnapshot: ["o1"],
        },
      },
      {
        id: "alice/op-2",
        type: "choose-object",
        source: "alice",
        time: 110,
        groupId: "main",
        parentId: "alice/op-1",
        properties: [],
        payload: { chunkId: "1", objectId: "o1" },
      },
      {
        id: "alice/op-3",
        type: "unchoose-object",
        source: "alice",
        time: 120,
        groupId: "main",
        parentId: "alice/op-2",
        properties: [],
        payload: { chunkId: "1", objectId: "o1" },
      },
    ];
    const rebuilt = new BoardCore({
      width: 800,
      height: 600,
      source: "alice",
      hitRecords: legacyRecords,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    expect(rebuilt.historyGraph.getMergedOperationSet().ids()).toEqual([
      "alice/op-1",
      "alice/op-2",
      "alice/op-3",
    ]);
    // 读入归一化：新字段补默认值
    const record = rebuilt.operationLog.get("alice/op-2");
    expect(record.molId).toBeNull();
    expect(record.discard).toBe(false);
  });
});

describe("分子归并与物化边界", () => {
  test("同分子多对象记录相邻归并，手势间各自独立", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);
    dragOnce(api, "s1", { x: 30, y: 0 });
    dragOnce(api, "s1", { x: 80, y: 0 });
    expect(boardCore.operationLog.size).toBe(4);
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
  });

  test("beginMol 接受合法预分配 molId 并推进序号，拒绝非法、跨源或重复 molId", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await api.addActiveObjects(["s1"]);

    // 非法格式、非正序号与跨源均在建分子前拒绝
    expect(() => api.beginMol(["s1"], { molId: "bad-id" })).toThrow("非法分子 id");
    expect(() => api.beginMol(["s1"], { molId: "core/mol-0" })).toThrow("非法分子 id");
    expect(() => api.beginMol(["s1"], { molId: "other/mol-1" })).toThrow("非法分子 id");
    expect(api.queryOpenMols()).toHaveLength(0);

    // 预分配跳号 mol-5：接受并推进内核 molSeq，后续自动分配从 mol-6 起不撞号
    const preId = api.beginMol(["s1"], { molId: "core/mol-5" });
    expect(preId).toBe("core/mol-5");
    expect(boardCore.hitCommitter.molSeq).toBe(5);
    expect(() => api.beginMol(["s1"], { molId: "core/mol-5" })).toThrow("重复分子 id");

    api.amendMol(preId, { s1: { position: { x: 25, y: 0 } } });
    api.endMol(preId);
    expect(boardCore.operationLog.getMoleculeMembers("core/mol-5")).toHaveLength(1);

    // 已物化进日志的 molId 不允许重复使用
    expect(() => api.beginMol(["s1"], { molId: "core/mol-5" })).toThrow("重复分子 id");

    // 后续自动分配延续序号
    const nextId = api.beginMol(["s1"]);
    expect(nextId).toBe("core/mol-6");
    api.abortMol(nextId);
  });
});
