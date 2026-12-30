/**
 * @file 声明式并发冲突与橡皮分裂场景测试
 * @description 用虚拟同步网络验证同毫秒并发修改与撤销交错、restoreVersion 撞并发修改与擦除分裂、以及原子橡皮分裂与并发移动/删除/复活的碰撞，全程校验物化状态、层位边与 trash 互斥不变量。
 * @module kernel/api/tests/sync-conflict-scenarios.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { custom, defineSyncScenario, draw, sequence } from "./sync-scenario.js";

/**
 * 创建带可控点列的水平长笔画动作（供橡皮一刀切两段）
 * @param {string} id - 对象 id
 * @param {number} [y=100] - 笔画纵坐标
 * @returns {import("./sync-scenario.js").SyncAction} 动作
 */
function drawLongHorizontal(id, y = 100) {
  const points = [];
  for (let x = 0; x <= 80; x += 10) {
    points.push({ x, y });
  }
  return draw(id, { x: 0, y: 0, data: { points } });
}

/**
 * 选中、移动并提交单个对象的动作
 * @param {string} objectId - 对象 id
 * @param {number} x - 目标横坐标
 * @param {number} [y=0] - 目标纵坐标
 * @returns {import("./sync-scenario.js").SyncAction} 动作
 */
function moveObject(objectId, x, y = 0) {
  return async ({ api }) => {
    await api.addActiveObjects([objectId]);
    api.modifyObject(objectId, { position: { x, y } });
    await api.commitObjects([objectId]);
  };
}

/**
 * 用原子橡皮会话沿指定轨迹擦除并提交的动作
 * @param {Array<{x: number, y: number}>} points - 橡皮轨迹点
 * @param {number} [radius=2] - 橡皮半径
 * @returns {import("./sync-scenario.js").SyncAction} 动作
 */
function atomicErase(points, radius = 2) {
  return async ({ source, api }) => {
    const { sessionId } = api.beginEraseSession({ source, radius });
    await api.appendEraseTrail({ sessionId, points });
    await api.commitEraseSession({ sessionId });
  };
}

/**
 * 导出白板全部已载区块静态图的规范化边集合（供跨端逐边比对）
 * @param {import("../../board/board-core.js").BoardCore} boardCore - 白板核心
 * @returns {Array<[number, Array<[string, string[]]>]>} 排序后的图签名
 */
function collectLayerSignatures(boardCore) {
  return [...boardCore.chunkLoaded.values()]
    .map(({ chunk }) => [chunk.id, chunk.objectManager?.staticGraph])
    .filter(([, graph]) => graph && graph.getNodes().length > 0)
    .sort(([left], [right]) => left - right)
    .map(([chunkId, graph]) => [
      chunkId,
      [...graph.getNodes()]
        .sort()
        .map((id) => [id, [...graph.neighborsUnsafe(id)].sort()]),
    ]);
}

/**
 * 断言对象活体与 trash 严格互斥，且多端历史/对象/层序应然与物化全部收敛一致
 * @param {import("./sync-scenario.js").SyncScenarioHandle} sim - 场景实例
 * @param {string[]} peerIds - 待校验端列表
 * @returns {void}
 */
function expectFullMaterializedConvergence(sim, peerIds) {
  const refCore = sim.peer(peerIds[0]).boardCore;
  const refApi = sim.peer(peerIds[0]).api;
  const wantHistory = refApi.queryHistoryHash();
  const wantState = refApi.queryStateHash();
  const wantLayer = refApi.queryLayerHash();
  const wantTrash = [...refCore.trash.keys()].sort();
  const wantEdges = collectLayerSignatures(refCore);
  const wantObjects = Object.fromEntries(
    refCore
      .getAllObjects()
      .sort((l, r) => (l.id < r.id ? -1 : l.id > r.id ? 1 : 0))
      .map((obj) => [obj.id, obj.serialize()]),
  );

  for (const peerId of peerIds) {
    const { boardCore, api } = sim.peer(peerId);
    // 活体与 trash 严格互斥不变量
    for (const id of boardCore.trash.keys()) {
      expect(boardCore.getObjectById(id)).toBeUndefined();
    }
    expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
    expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
    expect(api.queryHistoryHash()).toBe(wantHistory);
    expect(api.queryStateHash()).toBe(wantState);
    expect(api.queryLayerHash()).toBe(wantLayer);
    expect([...boardCore.trash.keys()].sort()).toEqual(wantTrash);
    expect(collectLayerSignatures(boardCore)).toEqual(wantEdges);
    const actualObjects = Object.fromEntries(
      boardCore
        .getAllObjects()
        .sort((l, r) => (l.id < r.id ? -1 : l.id > r.id ? 1 : 0))
        .map((obj) => [obj.id, obj.serialize()]),
    );
    expect(actualObjects).toEqual(wantObjects);
  }
}

describe("声明式并发冲突与橡皮分裂场景", () => {
  test("场景 2b：同毫秒（at=1）并发修改同一对象并交错 undo/redo，三端确定性收敛", async () => {
    const sameTickModify = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.0, c: 0.2 },
        b: { a: 1.0, c: 1.5 },
        c: { a: 0.5, b: 0.5 },
      },
      setup: [["a", draw("s1", { x: 0, y: 0 })]],
      timeline: [
        // 同毫秒并发把 s1 移到不同位置
        { at: 1, source: "a", action: moveObject("s1", 100, 0) },
        { at: 1, source: "b", action: moveObject("s1", 250, 0) },
        // B 紧接着撤销自己的移动（让 A 的 100 胜出），随后又重做（让 B 的 250 再次胜出）
        { at: 3.0, source: "b", action: custom(({ api }) => api.undo()) },
        { at: 5.0, source: "b", action: custom(({ api }) => api.redo()) },
      ],
      checkpoints: {
        "after-conflict": 2.6,
        "after-b-undo": 4.6,
        "after-b-redo": 7.0,
      },
    });

    const sim = await sameTickModify.start();

    // 同毫秒冲突：b > a，三端都收敛到 x=250
    await sim.runTo("after-conflict");
    expect(sim.peer("a").boardCore.getObjectById("s1").position.x).toBe(250);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // B 撤销自己的移动后，A 的移动留在激活集中，三端一致回落到 x=100
    await sim.runTo("after-b-undo");
    expect(sim.peer("c").boardCore.getObjectById("s1").position.x).toBe(100);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // B 重做后，三端一致回到 x=250
    await sim.runTo("after-b-redo");
    expect(sim.peer("c").boardCore.getObjectById("s1").position.x).toBe(250);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 5：restoreVersion 撞并发 modify 与原子橡皮分裂，非对称延迟下三端收敛且无僵尸对象", async () => {
    // 初始：a/op-1 创建 x，a/op-2 创建 y（长横线）
    // T=0: A 对 V1(a/op-1) 执行 restoreVersion（清除 y、保留旧位置 x）
    // T=0.1: B（未收到 restore）移动 x 到 200 并用原子橡皮把 y 一刀切两段
    // A 先 restore 后收 B 的 modify+split；B 先 modify+split 后收 A 的 restore；C 交错接收
    const restoreConflict = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.0, c: 0.3 },
        b: { a: 1.0, c: 1.2 },
        c: { a: 0.5, b: 0.5 },
      },
      setup: [
        ["a", draw("x", { x: 10, y: 10 })],
        ["a", drawLongHorizontal("y", 100)],
      ],
      timeline: [
        {
          at: 0,
          source: "a",
          action: custom(({ api }) => api.restoreVersion("a/op-1")),
        },
        {
          at: 0.1,
          source: "b",
          action: sequence(
            moveObject("x", 200, 10),
            atomicErase([
              { x: 40, y: 95 },
              { x: 40, y: 105 },
            ]),
          ),
        },
      ],
      checkpoints: {
        "a-restored-only": 0.5,
        converged: 3.0,
      },
    });

    const sim = await restoreConflict.start();

    // T=0.5: A 与 C 只看到 restore，y 已被清、x 在原点 10
    const mid = await sim.runTo("a-restored-only");
    expect(mid.a.objectIds).toEqual(["x"]);
    expect(mid.c.objectIds).toEqual(["x"]);
    expect(sim.peer("a").boardCore.getObjectById("x").position.x).toBe(10);
    expectFullMaterializedConvergence(sim, ["a", "c"]);

    // T=3.0: 三端全部送达，不同到达序下（A 先 restore，B 先 modify+split）完全收敛
    // B 的 x 移动晚于 restore 生效（x=200）；y 已被 restore 基线清除，对其的 modify 不应复活 y；
    // 分裂段 b/core/1 作为独立 add-object 记录保留且三端一致
    const end = await sim.runTo("converged");
    expect(end.a.objectIds).toEqual(end.b.objectIds);
    expect(end.b.objectIds).toEqual(end.c.objectIds);
    expect(end.a.objectIds).not.toContain("y");
    expect(end.a.objectIds).toContain("x");
    expect(sim.peer("a").boardCore.getObjectById("x").position.x).toBe(200);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 5b：restoreVersion(@init) 空板基线撞并发 choose+modify+unchoose，且随后撤销空板恢复三端收敛", async () => {
    // 初始：a/op-1 创建 x，a/op-2 创建 y
    // T=0: A 恢复到 @init（空快照），清空全部对象
    // T=0.1: B（未收到 restore）对 y 执行移动（产生 choose + modify + unchoose 及层位边）
    // T=2.5: A 撤销空板 restoreVersion(@init)，x 与 y 恢复且应用 B 的移动结果
    const restoreInitConflict = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 0.8, c: 0.2 },
        b: { a: 0.8, c: 1.2 },
        c: { a: 0.4, b: 0.4 },
      },
      setup: [
        ["a", draw("x", { x: 10, y: 10 })],
        ["a", draw("y", { x: 20, y: 20 })],
      ],
      timeline: [
        {
          at: 0,
          source: "a",
          action: custom(({ api }) => api.restoreVersion("@init")),
        },
        {
          at: 0.1,
          source: "b",
          action: moveObject("y", 300, 20),
        },
        {
          at: 2.5,
          source: "a",
          action: custom(({ api }) => api.undo()),
        },
      ],
      checkpoints: {
        "after-empty-restore": 2.0,
        "after-undo-restore": 4.2,
      },
    });

    const sim = await restoreInitConflict.start();

    // T=2.0: 三端板面均为空，B 对已清除对象 y 的 modify/unchoose 不得在对象或静态图中制造幽灵节点
    const empty = await sim.runTo("after-empty-restore");
    expect(empty.a.objectIds).toEqual([]);
    expect(empty.b.objectIds).toEqual([]);
    expect(empty.c.objectIds).toEqual([]);
    expect(collectLayerSignatures(sim.peer("a").boardCore)).toEqual([]);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // T=4.2: 撤销空快照 restore 后，x 与 y 在三端一致恢复，且 y 保留 B 的移动位置 300
    const restored = await sim.runTo("after-undo-restore");
    expect(restored.a.objectIds).toEqual(["x", "y"]);
    expect(restored.b.objectIds).toEqual(["x", "y"]);
    expect(restored.c.objectIds).toEqual(["x", "y"]);
    expect(sim.peer("a").boardCore.getObjectById("y").position.x).toBe(300);
    expect(sim.peer("c").boardCore.getObjectById("y").position.x).toBe(300);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 6a：原子橡皮会话分裂（含层位继承）vs 并发移动同一对象，及随后撤销整次擦除", async () => {
    // s1 被 cover-l（左）和 cover-r（右）两条笔画压在上面
    // T=0: A 用原子橡皮把 s1 从 x=45 切两段（左段留 s1，右段分裂为 a/core/1 并继承 cover-r 在其上）
    // T=0.1: B（未收到擦除）把 s1 整体平移到 (0, 200)
    // T=2.5: 三端收敛后，A 一步 undo() 撤销整次擦除超分子
    const eraseVsMove = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 0.8, c: 0.2 },
        b: { a: 0.8, c: 1.2 },
        c: { a: 0.4, b: 0.4 },
      },
      setup: [
        ["a", drawLongHorizontal("s1", 100)],
        [
          "a",
          draw("cover-l", {
            x: 0,
            y: 0,
            data: {
              points: [
                { x: 10, y: 100 },
                { x: 30, y: 100 },
              ],
            },
          }),
        ],
        [
          "a",
          draw("cover-r", {
            x: 0,
            y: 0,
            data: {
              points: [
                { x: 55, y: 100 },
                { x: 75, y: 100 },
              ],
            },
          }),
        ],
      ],
      timeline: [
        {
          at: 0,
          source: "a",
          action: atomicErase([
            { x: 45, y: 95 },
            { x: 45, y: 105 },
          ]),
        },
        { at: 0.1, source: "b", action: moveObject("s1", 0, 200) },
        { at: 2.5, source: "a", action: custom(({ api }) => api.undo()) },
        { at: 4.5, source: "b", action: custom(({ api }) => api.undo()) },
      ],
      checkpoints: {
        "a-erased-only": 0.4,
        "after-conflict": 2.0,
        "after-erase-undo": 4.0,
        "after-b-undo": 6.0,
      },
    });

    const sim = await eraseVsMove.start();

    // T=0.4: A 与 C 已看到原子擦除，分裂段 a/core/1 继承 cover-r 在其上的层位边
    const atErase = await sim.runTo("a-erased-only");
    expect(atErase.a.objectIds).toEqual(["a/core/1", "cover-l", "cover-r", "s1"]);
    const cChunk1 = sim.peer("c").boardCore.getChunkById(1).objectManager.staticGraph;
    expect(cChunk1.hasEdge("a/core/1", "cover-r")).toBe(true);
    expect(cChunk1.hasEdge("s1", "cover-l")).toBe(true);
    expectFullMaterializedConvergence(sim, ["a", "c"]);

    // T=2.0: 擦除与移动并发汇合，B 的移动时间标记更晚（0.1 > 0），A 的擦除及其分裂段 a/core/1 被抑制
    const atConflict = await sim.runTo("after-conflict");
    expect(atConflict.a.objectIds).toEqual(["cover-l", "cover-r", "s1"]);
    expect(sim.peer("a").boardCore.getObjectById("s1").position.y).toBe(200);
    expect(sim.peer("a").boardCore.getObjectById("s1").data.points).toHaveLength(9);
    expect(sim.peer("b").boardCore.getObjectById("a/core/1")).toBeUndefined();
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // T=4.0: A 的 undo() 按 Undo/Redo 基线正确撤销自己被抑制的擦除超分子，不误撤 cover-r，B 的移动结果保留
    const afterUndo = await sim.runTo("after-erase-undo");
    expect(afterUndo.a.objectIds).toEqual(["cover-l", "cover-r", "s1"]);
    expect(sim.peer("c").boardCore.getObjectById("a/core/1")).toBeUndefined();
    expect(sim.peer("c").boardCore.getObjectById("s1").position.y).toBe(200);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // T=6.0: B 也撤销自己的移动后，A 已经撤过的擦除与分裂段 a/core/1 不会复活，s1 回到原位且完整保留 9 个点
    const afterBUndo = await sim.runTo("after-b-undo");
    expect(afterBUndo.a.objectIds).toEqual(["cover-l", "cover-r", "s1"]);
    expect(sim.peer("c").boardCore.getObjectById("a/core/1")).toBeUndefined();
    expect(sim.peer("c").boardCore.getObjectById("s1").position.y).toBe(0);
    expect(sim.peer("c").boardCore.getObjectById("s1").data.points).toHaveLength(9);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 6b：原子橡皮分裂 vs 并发删除进 trash + 随后撤销删除复活，活体与 trash 严格互斥且三端收敛", async () => {
    // T=0: A 用原子橡皮把 s1 切两段（s1 + a/core/1）
    // T=0.1: B（未收到擦除）删除 s1 进 trash
    // T=2.5: B 撤销删除，复活 s1
    const eraseVsDelete = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.0, c: 0.2 },
        b: { a: 1.0, c: 1.4 },
        c: { a: 0.3, b: 0.3 },
      },
      setup: [["a", drawLongHorizontal("s1", 100)]],
      timeline: [
        {
          at: 0,
          source: "a",
          action: atomicErase([
            { x: 45, y: 95 },
            { x: 45, y: 105 },
          ]),
        },
        {
          at: 0.1,
          source: "b",
          action: custom(({ api }) => api.deleteObjects(["s1"])),
        },
        { at: 2.5, source: "b", action: custom(({ api }) => api.undo()) },
      ],
      checkpoints: {
        "after-delete-conflict": 2.0,
        "after-revive": 4.5,
      },
    });

    const sim = await eraseVsDelete.start();

    // T=2.0: 并发擦除 + 删除汇合后，s1 在 trash，落败擦除的分裂段 a/core/1 被抑制（不留幽灵残段）
    const atConflict = await sim.runTo("after-delete-conflict");
    expect(atConflict.a.objectIds).toEqual([]);
    expect(atConflict.b.objectIds).toEqual([]);
    expect(atConflict.c.objectIds).toEqual([]);
    for (const id of ["a", "b", "c"]) {
      expect(sim.peer(id).boardCore.trash.has("s1")).toBe(true);
    }
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // T=4.5: B 撤销删除复活 s1 后，A 的擦除与分裂段 a/core/1 一并复活且三端全量收敛
    const afterRevive = await sim.runTo("after-revive");
    expect(afterRevive.a.objectIds).toEqual(["a/core/1", "s1"]);
    for (const id of ["a", "b", "c"]) {
      expect(sim.peer(id).boardCore.trash.has("s1")).toBe(false);
      // 复活后 s1 应反映 A 的擦除切割（不再是 9 个原始点）
      expect(
        sim.peer(id).boardCore.getObjectById("s1").data.points.length,
      ).toBeLessThan(9);
    }
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 6c：离线并发双向擦除同一对象（零双胞胎），撤销胜者后败者擦除与分裂段完整复活", async () => {
    const eraseVsErase = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.0, c: 0.2 },
        b: { a: 1.0, c: 1.2 },
        c: { a: 0.3, b: 0.3 },
      },
      setup: [["a", drawLongHorizontal("s1", 100)]],
      timeline: [
        {
          at: 0,
          source: "a",
          action: atomicErase([
            { x: 25, y: 95 },
            { x: 25, y: 105 },
          ]),
        },
        {
          at: 0.1,
          source: "b",
          action: atomicErase([
            { x: 55, y: 95 },
            { x: 55, y: 105 },
          ]),
        },
        { at: 2.5, source: "b", action: custom(({ api }) => api.undo()) },
      ],
      checkpoints: {
        "after-conflict": 2.0,
        "after-undo-winner": 4.5,
      },
    });

    const sim = await eraseVsErase.start();

    // T=2.0: 胜者 B（0.1 > 0）的切割与分裂段 b/core/1 存活；败者 A 的分裂段 a/core/1 被抑制
    const atConflict = await sim.runTo("after-conflict");
    expect(atConflict.a.objectIds).toEqual(["b/core/1", "s1"]);
    expect(atConflict.b.objectIds).toEqual(["b/core/1", "s1"]);
    expect(atConflict.c.objectIds).toEqual(["b/core/1", "s1"]);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    // T=4.5: B 撤销胜者擦除后，A 的切割与分裂段 a/core/1 在三端复活且全量收敛
    const afterUndo = await sim.runTo("after-undo-winner");
    expect(afterUndo.a.objectIds).toEqual(["a/core/1", "s1"]);
    expect(afterUndo.b.objectIds).toEqual(["a/core/1", "s1"]);
    expect(afterUndo.c.objectIds).toEqual(["a/core/1", "s1"]);
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 6d：在线因果擦除后移动同一对象，分裂段完好保留不被误抑制", async () => {
    const causalEraseThenMove = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 0.2, c: 0.2 },
        b: { a: 0.2, c: 0.2 },
        c: { a: 0.2, b: 0.2 },
      },
      setup: [["a", drawLongHorizontal("s1", 100)]],
      timeline: [
        {
          at: 0,
          source: "a",
          action: atomicErase([
            { x: 45, y: 95 },
            { x: 45, y: 105 },
          ]),
        },
        { at: 1.0, source: "b", action: moveObject("s1", 0, 200) },
      ],
      checkpoints: {
        converged: 2.0,
      },
    });

    const sim = await causalEraseThenMove.start();
    const end = await sim.runTo("converged");
    expect(end.a.objectIds).toEqual(["a/core/1", "s1"]);
    expect(sim.peer("a").boardCore.getObjectById("s1").position.y).toBe(200);
    expect(sim.peer("a").boardCore.getObjectById("a/core/1")).toBeDefined();
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });

  test("场景 6e：并发删除时间早于并发擦除时仍抑制分裂段，撤销删除后擦除与分裂段共同复活", async () => {
    const deleteBeforeErase = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.0, c: 0.2 },
        b: { a: 1.0, c: 1.4 },
        c: { a: 0.3, b: 0.3 },
      },
      setup: [["a", drawLongHorizontal("s1", 100)]],
      timeline: [
        {
          at: 0,
          source: "b",
          action: custom(({ api }) => api.deleteObjects(["s1"])),
        },
        {
          at: 0.1,
          source: "a",
          action: atomicErase([
            { x: 45, y: 95 },
            { x: 45, y: 105 },
          ]),
        },
        { at: 2.5, source: "b", action: custom(({ api }) => api.undo()) },
      ],
      checkpoints: {
        "after-conflict": 2.0,
        "after-revive": 4.5,
      },
    });

    const sim = await deleteBeforeErase.start();
    const atConflict = await sim.runTo("after-conflict");
    expect(atConflict.a.objectIds).toEqual([]);
    expect(atConflict.b.objectIds).toEqual([]);
    expect(atConflict.c.objectIds).toEqual([]);
    for (const id of ["a", "b", "c"]) {
      expect(sim.peer(id).boardCore.trash.has("s1")).toBe(true);
    }
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);

    const afterRevive = await sim.runTo("after-revive");
    expect(afterRevive.a.objectIds).toEqual(["a/core/1", "s1"]);
    for (const id of ["a", "b", "c"]) {
      expect(sim.peer(id).boardCore.trash.has("s1")).toBe(false);
      expect(
        sim.peer(id).boardCore.getObjectById("s1").data.points.length,
      ).toBeLessThan(9);
    }
    expectFullMaterializedConvergence(sim, ["a", "b", "c"]);
  });
});
