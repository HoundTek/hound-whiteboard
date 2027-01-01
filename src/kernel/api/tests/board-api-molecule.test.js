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
 * @param {string} [supraKey] - 归属超分子 key
 * @returns {string} 分子 id
 */
function dragOnce(api, id, to, supraKey) {
  const molId = api.beginMol([id], { supraKey });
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

  test("beginMol 准入：非活动对象与未开启的超分子均抛错", async () => {
    const { api } = createEnd();
    await createStaticStroke(api, "s1");
    expect(() => api.beginMol(["s1"])).toThrow("不是活动对象");
    await api.addActiveObjects(["s1"]);
    expect(() => api.beginMol(["s1"], { supraKey: "nope" })).toThrow("未开启");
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
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");

    // 第二次拖动进行中（不松手）
    const mol2 = api.beginMol(["s1"], { supraKey: "S" });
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

  test("场景 2：未闭合超分子内逐分子撤销，撤到 choose 后会话可纯清理", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");

    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);
    api.undo();
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    // 撤到 choose 后会话终止：成员全在已撤销分支，abortSupra 退化为纯句柄清理
    const logSizeBefore = boardCore.operationLog.size;
    api.abortSupra("S");
    expect(boardCore.operationLog.size).toBe(logSizeBefore);
    expect(api.hasSupra?.("S") ?? boardCore.hitCommitter.hasSupra("S")).toBe(false);
  });

  test("场景 3：Enter 闭合后 Ctrl+Z 撤整个聚合节点，redo 正放", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");
    await api.commitObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");

    // {choose, mov1, mov2, unchoose} 按 supraId 组成逻辑撤销单元
    expect(boardCore.operationLog.getSupraIdMembers("core/supra-2")).toHaveLength(4);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);

    expect(api.redo().redone).toBe(true);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
  });

  test("场景 4：Esc 闭合（discard 型 unchoose）零撤销动作，事后撤销与 Enter 殊途同归", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");
    api.discardActiveObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");

    // Esc 闭合：位置回选择前快照、选择取消，无撤销动作
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    const records = boardCore.operationLog.toArray();
    const unchoose = records.find((r) => r.type === "unchoose-object");
    expect(unchoose.discard).toBe(true);
    expect(recordTypes(boardCore)).not.toContain("undo");

    // History DAG 展示保留 discard 后缀与 supraId 归属
    const history = api.queryHistory();
    const discard = history.nodes.find((node) => node.type === "unchoose-object(discard)");
    expect(discard).toBeDefined();
    expect(discard.supraId).toBe("core/supra-2");
    expect(boardCore.operationLog.getSupraIdMembers("core/supra-2").map((record) => record.type)).toEqual([
      "choose-object",
      "modify-object",
      "modify-object",
      "unchoose-object",
    ]);

    // 事后 Ctrl+Z 撤整个聚合节点：与 Enter 闭合的撤销殊途同归
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    expect(api.redo().redone).toBe(true);
    // redo 正放：choose → mov1 → mov2 → unchoose(discard) → 位置回选择前
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
  });

  test("会话内撤销单步修改后再 Esc（discard）：恢复到最初选择前快照并清除新增 property.pivot", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });

    // 修改 #1：移动并设置自定义 pivot
    const mol1 = api.beginMol(["s1"], { supraKey: "S" });
    api.amendMol(mol1, {
      s1: {
        position: { x: 30, y: 0 },
        property: { pivot: { x: 10, y: 10 } },
      },
    });
    api.endMol(mol1);

    // 修改 #2：继续移动
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");

    // 会话内 Cmd+Z：撤修改 #2，停在修改 #1 处且仍保持选中
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
    expect(boardCore.activeObjectManager.isActive("s1")).toBe(true);

    // Esc：放弃修改，必须回到最初选中前的 S0 并清除新增的 property.pivot
    api.discardActiveObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");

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

    api.beginSupra("S");
    await api.addActiveObjects(["obj1", "obj2"], { supraKey: "S" });

    // mol1：一起向右拖，使 obj2 跨入区块 1（x ∈ [-20, 80]）
    const mol1 = api.beginMol(["obj1", "obj2"], { supraKey: "S" });
    api.amendMol(mol1, {
      obj1: { position: { x: 100, y: 0 } },
      obj2: { position: { x: 100, y: 0 } },
    });
    api.endMol(mol1);

    // mol2：继续向右拖
    const mol2 = api.beginMol(["obj1", "obj2"], { supraKey: "S" });
    api.amendMol(mol2, {
      obj1: { position: { x: 140, y: 0 } },
      obj2: { position: { x: 140, y: 0 } },
    });
    api.endMol(mol2);

    // Cmd+Z 撤 mol2，再 Esc 放弃会话回到 S0
    api.undo();
    api.discardActiveObjects(["obj1", "obj2"], { supraKey: "S" });
    api.endSupra("S");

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
    api.beginSupra("S1");
    await api.addActiveObjects(["s1"], { supraKey: "S1" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S1");
    // 撤 modify、撤 choose：对象退出活动层，选择前快照仍残留（redo 路径依赖）
    api.undo();
    api.undo();
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });

    // 新会话先丢弃残留选择（chooser 换选语义）：已退出活动层，幂等空操作不产记录
    api.beginSupra("S2");
    api.discardActiveObjects(["s1"], { supraKey: "S2" });
    expect(
      boardCore.operationLog
        .toArray()
        .filter((r) => r.type === "unchoose-object"),
    ).toHaveLength(0);

    // 重新选择产生新的 choose 分子并挂入新超分子（残留快照不得拦截）
    await api.addActiveObjects(["s1"], { supraKey: "S2" });
    dragOnce(api, "s1", { x: 50, y: 0 }, "S2");
    dragOnce(api, "s1", { x: 80, y: 0 }, "S2");
    await api.commitObjects(["s1"], { supraKey: "S2" });
    api.endSupra("S2");

    // 新会话恰好 {choose, mov1, mov2, unchoose}，无 discard 泄漏
    const members = boardCore.operationLog.getSupraIdMembers("core/supra-3");
    expect(members.map((record) => record.type)).toEqual([
      "choose-object",
      "modify-object",
      "modify-object",
      "unchoose-object",
    ]);
    expect(api.queryObject("s1").position).toEqual({ x: 80, y: 0 });

    // 撤整个聚合回选择前，redo 回定格
    api.undo();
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
    api.undo();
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
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    const mol2 = dragOnce(api, "s1", { x: 80, y: 0 }, "S");
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });

    // 撤销后再拖动：mov3 的 before 取当前活动层位置（mov1 后）
    dragOnce(api, "s1", { x: 60, y: 0 }, "S");
    await api.commitObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");

    const members = boardCore.operationLog.getSupraIdMembers("core/supra-2");
    expect(members.map((record) => record.type)).toEqual([
      "choose-object",
      "modify-object",
      "modify-object",
      "modify-object",
      "unchoose-object",
    ]);
    // mov2 留在历史中，但不重新参与当前投影
    const mov2Records = boardCore.operationLog.getMoleculeMembers(mol2);
    expect(members.map((record) => record.id)).toContain(mov2Records[0].id);
    expect(api.queryHistory().activeOperationIds).not.toContain(mov2Records[0].id);
    // mov3 的 before = mov1 后的位置
    expect(boardCore.blobStore.get(members[3].payload.beforeRef.hash).position).toEqual({ x: 30, y: 0 });

    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    api.redo();
    expect(api.queryObject("s1").position).toEqual({ x: 60, y: 0 });
  });

  test("场景 9：成员被并发操作分隔时仍按 supraId 整体撤销", async () => {
    const alice = createEnd("alice", [100, 110, 120, 130, 140, 150]);
    const bob = createEnd("bob", [125]);
    await createStaticStroke(alice.api, "s1");
    alice.api.beginSupra("S");
    await alice.api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(alice.api, "s1", { x: 30, y: 0 }, "S");

    // 对端并发操作插入在超分子成员之间（时间标记 125 介于 mov1 与 mov2 之间）
    await createStaticStroke(bob.api, "b1", [{ x: 500, y: 500 }, { x: 510, y: 500 }]);
    await alice.api.applyRemoteOperations(bob.boardCore.operationLog.toArray(), {
      blobs: bob.boardCore.blobStore.entries(),
    });

    dragOnce(alice.api, "s1", { x: 80, y: 0 }, "S");
    await alice.api.commitObjects(["s1"], { supraKey: "S" });
    alice.api.endSupra("S");

    // 并发记录保留在独立版本分支，不改变 supraId 的逻辑聚合边界。
    expect(alice.boardCore.historyGraph.getVersion("bob/op-1")).toBeDefined();
    expect(alice.boardCore.operationLog.get("alice/op-5").supraId).toBe("alice/supra-2");

    // 各撤各的：撤销本端最近会话，直接展开全部 supraId 成员，不要求全局序号连续。
    alice.api.undo();
    expect(alice.api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(alice.boardCore.activeObjectManager.has("s1")).toBe(false);
    // 对端操作不受影响
    expect(alice.boardCore.getObjectById("b1")).toBeDefined();
  });

  test("场景 11：abortSupra 丢弃未闭合分子并逐个撤销已物化成员", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    // 在途分子（未物化）
    const molOpen = api.beginMol(["s1"], { supraKey: "S" });
    api.amendMol(molOpen, { s1: { position: { x: 99, y: 99 } } });

    api.abortSupra("S");

    // 在途分子的 amend 丢弃、实例还原；已物化成员（choose、mov1）逐个撤销
    expect(api.queryObject("s1").position).toEqual({ x: 0, y: 0 });
    expect(boardCore.activeObjectManager.has("s1")).toBe(false);
    expect(boardCore.operationLog.getMoleculeMembers(molOpen)).toHaveLength(0);
    const undoRecords = boardCore.operationLog.toArray().filter((r) => r.type === "undo");
    expect(undoRecords).toHaveLength(2);
    expect(api.queryHistory().activeOperationIds).toEqual(["core/op-1"]);
  });

  test("场景 14：增量式与即时分子混合在同一超分子内折叠", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    await createStaticStroke(api, "s2", [{ x: 300, y: 300 }, { x: 320, y: 300 }]);
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    // 即时分子（无 molId）：擦除式修改直接物化挂入同一超分子
    await api.eraseData({
      points: [new Vector(305, 295), new Vector(305, 305)],
      radius: 1,
      source: "core",
    }, { supraKey: "S" });
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");
    await api.commitObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");

    const members = boardCore.operationLog.getSupraIdMembers("core/supra-3");
    // 逻辑聚合只认 supraId：增量式（带 molId）与即时式（无 molId）混合成员全部在内
    expect(members.length).toBeGreaterThanOrEqual(5);
    expect(members[0].type).toBe("choose-object");
    expect(members.at(-1).type).toBe("unchoose-object");
    const molIds = members.map((r) => r.molId);
    expect(molIds[1]).not.toBeNull();
    expect(molIds[2]).toBeNull();
    expect(members.every((r) => r.supraId === members[0].supraId)).toBe(true);
  });
});

describe("恢复重建与旧日志兼容", () => {
  test("重放日志重建后逻辑成员与撤销语义一致", async () => {
    const { boardCore, api } = createEnd("alice");
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    dragOnce(api, "s1", { x: 30, y: 0 }, "S");
    dragOnce(api, "s1", { x: 80, y: 0 }, "S");
    await api.commitObjects(["s1"], { supraKey: "S" });
    api.endSupra("S");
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
    const members = rebuilt.operationLog.getSupraIdMembers("alice/supra-2");
    expect(members).toHaveLength(4);
    expect(rebuilt.historyGraph.getVersion("alice/op-6").operationSet.ids()).toContain("alice/op-5");
    expect(rebuilt.operationLog.getSupraClose("alice/supra-2")).not.toBeNull();
    // 续号不撞号（两个拖动分子 + 两个超分子已占号）
    expect(rebuilt.hitCommitter.allocateMolId()).toBe("alice/mol-3");
    rebuilt.hitCommitter.beginSupra("S2");
    expect(rebuilt.hitCommitter.getSupraId("S2")).toBe("alice/supra-3");
  });

  test("旧日志（无 molId/supraId/discard 字段）读取为即时分子形态", async () => {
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
        supraOpId: null,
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
        supraOpId: "alice/op-2",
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
        supraOpId: "alice/op-2",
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
    // 旧形态超分子（supraOpId 首分子自指）成员序列仍可展开
    expect(rebuilt.operationLog.getSupraMembers("alice/op-2").map((record) => record.id)).toEqual([
      "alice/op-2",
      "alice/op-3",
    ]);
    expect(rebuilt.historyGraph.getMergedOperationSet().ids()).toEqual([
      "alice/op-1",
      "alice/op-2",
      "alice/op-3",
    ]);
    // 读入归一化：新字段补默认值
    const record = rebuilt.operationLog.get("alice/op-2");
    expect(record.molId).toBeNull();
    expect(record.supraId).toBeNull();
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
    // 两次手势各自拥有独立 molId，未闭合超分子内按分子撤销
    expect(boardCore.operationLog.size).toBe(4);
    api.undo();
    expect(api.queryObject("s1").position).toEqual({ x: 30, y: 0 });
  });

  test("endSupra 自动闭合其下未闭合的分子", async () => {
    const { boardCore, api } = createEnd();
    await createStaticStroke(api, "s1");
    api.beginSupra("S");
    await api.addActiveObjects(["s1"], { supraKey: "S" });
    const molId = api.beginMol(["s1"], { supraKey: "S" });
    api.amendMol(molId, { s1: { position: { x: 42, y: 0 } } });
    api.endSupra("S");

    expect(api.queryOpenMols()).toHaveLength(0);
    expect(boardCore.operationLog.getMoleculeMembers(molId)).toHaveLength(1);
    // choose + modify 同属一个逻辑撤销单元
    expect(boardCore.operationLog.getSupraIdMembers("core/supra-2")).toHaveLength(2);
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
