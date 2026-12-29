/**
 * @file 声明式群组与游标同步场景测试
 * @description 用虚拟同步网络验证多跳链式后继乱序到达、同毫秒平局分支、只读预览穿越远端迁移、独立组与显式合并交错、以及非对称三端 Join 后撤销多父提交，并全程校验物化一致性。
 * @module kernel/api/tests/sync-group-scenarios.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  branch,
  custom,
  defineSyncScenario,
  draw,
  merge,
  sequence,
} from "./sync-scenario.js";

/**
 * 断言单个端的物化状态与应然投影逐位一致
 * @param {import("./sync-scenario.js").SyncScenarioHandle} sim - 场景实例
 * @param {string} peerId - 端标识
 * @returns {void}
 */
function expectSelfMaterialized(sim, peerId) {
  const { api } = sim.peer(peerId);
  expect(api.queryStateHash()).toBe(api.queryDerivedStateHash());
  expect(api.queryLayerHash()).toBe(api.queryDerivedLayerHash());
}

/**
 * 断言一组端在历史、应然与物化状态及层序上全部收敛一致
 * @param {import("./sync-scenario.js").SyncScenarioHandle} sim - 场景实例
 * @param {string[]} peerIds - 待校验端列表
 * @returns {void}
 */
function expectConvergedMaterialized(sim, peerIds) {
  const ref = sim.peer(peerIds[0]).api;
  const wantHistory = ref.queryHistoryHash();
  const wantState = ref.queryStateHash();
  const wantLayer = ref.queryLayerHash();
  for (const peerId of peerIds) {
    const { api } = sim.peer(peerId);
    expectSelfMaterialized(sim, peerId);
    expect(api.queryHistoryHash()).toBe(wantHistory);
    expect(api.queryStateHash()).toBe(wantState);
    expect(api.queryLayerHash()).toBe(wantLayer);
  }
}

describe("声明式群组与游标同步场景", () => {
  test("场景 1：多跳链式 successor 乱序到达（G2 先于 G1 到 C），C 最终一步跳至 G2 且 c/late 留在 main 可找回", async () => {
    // a->b=0.2, b->c=0.2 很快；a->c=2.0 极慢
    // T=0: A 从 a/op-1 建 G1（origin=main）
    // T=0.3: B 已收到 G1，从 a/op-1 建 G2（origin=G1，因父版本 a/op-1 在 C 已存在，G2 会在 T=0.5 先于 G1 到达 C！）
    // T=0.4: B 在 G2 画 b/g2
    // T=0.6: C 仍未收到 G1（还在 main），在 main 画 c/late
    // T=2.0: G1 终于到达 C，打通 main -> G1 -> G2 链，C 一步跳到 G2
    const chainRace = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 0.2, c: 2.0 },
        b: { a: 0.2, c: 0.2 },
        c: { a: 0.2, b: 0.2 },
      },
      setup: [
        ["a", draw("a/base", { x: 10, y: 10 })],
        ["b", draw("b/base", { x: 100, y: 10 })],
      ],
      timeline: [
        { at: 0, source: "a", action: branch("a/op-1") },
        { at: 0.3, source: "b", action: branch("a/op-1") },
        { at: 0.4, source: "b", action: draw("b/g2", { x: 200, y: 10 }) },
        { at: 0.6, source: "c", action: draw("c/late", { x: 300, y: 10 }) },
      ],
      checkpoints: {
        "g2-early-at-c": 0.55,
        "c-wrote-main": 0.65,
        converged: 2.5,
      },
    });

    const sim = await chainRace.start();

    // T=0.55: G2(b/op-2, origin=group:a/op-2) 已到 C，但 G1(a/op-2) 尚未到，C 仍稳在 main
    const atEarly = await sim.runTo("g2-early-at-c");
    expect(atEarly.c.groupId).toBe("main");
    expect(atEarly.c.recordIds).toContain("b/op-2");
    expect(atEarly.c.recordIds).not.toContain("a/op-2");
    expectSelfMaterialized(sim, "c");

    // T=0.65: C 在 main 上提交 c/late，仍留在 main
    const atCWrite = await sim.runTo("c-wrote-main");
    expect(atCWrite.c.groupId).toBe("main");
    expect(atCWrite.c.objectIds).toEqual(["a/base", "b/base", "c/late"]);
    expectSelfMaterialized(sim, "c");

    // T=2.5: G1 到达 C 后，main -> G1 -> G2 链闭合，三端全收敛到 G2，c/late 不污染 G2
    const final = await sim.runTo("converged");
    for (const id of ["a", "b", "c"]) {
      expect(final[id].groupId).toBe("group:b/op-2");
      expect(final[id].objectIds).toEqual(["a/base", "b/g2"]);
      expect(final[id].writeParentIds).toEqual(["b/op-3"]);
    }
    expectConvergedMaterialized(sim, ["a", "b", "c"]);

    // 从 C 显式 refollow("main") 仍能完整找回留在 main 的 c/late，且物化一致
    await sim.peer("c").api.refollowGroup("main");
    expect(sim.snapshot("c").groupId).toBe("main");
    expect(sim.snapshot("c").objectIds).toEqual(["a/base", "b/base", "c/late"]);
    expectSelfMaterialized(sim, "c");
  });

  test("场景 2a：同毫秒（at=1）双端并发 branch，非对称延迟下三端按确定性平局决胜收敛到同一组", async () => {
    // A 与 B 在完全相同的虚拟时刻 at=1 同时从 main 分支：
    // a->c 快（0.1），b->c 慢（2.0），所以 C 先看到 A 的分支再看到 B 的分支
    // 无论谁先到，三端必须靠确定性 tie-break 收敛到同一个胜出组
    const sameTickBranch = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 1.5, c: 0.1 },
        b: { a: 1.5, c: 2.0 },
        c: { a: 0.5, b: 0.5 },
      },
      setup: [
        ["a", draw("a/base", { x: 0, y: 0 })],
        ["b", draw("b/base", { x: 50, y: 0 })],
      ],
      timeline: [
        { at: 1, source: "a", action: branch("a/op-1") },
        { at: 1, source: "b", action: branch("b/op-1") },
        { at: 1.2, source: "a", action: draw("a/only", { x: 100, y: 0 }) },
        { at: 1.2, source: "b", action: draw("b/only", { x: 200, y: 0 }) },
      ],
      checkpoints: {
        "c-saw-a-only": 1.5,
        converged: 4.0,
      },
    });

    const sim = await sameTickBranch.start();

    // T=1.5: C 先只收到 A 的分支并暂跟 A
    const mid = await sim.runTo("c-saw-a-only");
    expect(mid.c.groupId).toBe("group:a/op-2");
    expect(mid.c.objectIds).toEqual(["a/base", "a/only"]);
    expectSelfMaterialized(sim, "c");

    // T=4.0: 全部送达后，三端收敛到同一个胜出组（同 time 下按 source 字典序 b > a，故 group:b/op-2 胜出）
    const end = await sim.runTo("converged");
    expect(end.a.groupId).toBe("group:b/op-2");
    expect(end.b.groupId).toBe("group:b/op-2");
    expect(end.c.groupId).toBe("group:b/op-2");
    expect(end.a).toEqual(end.b);
    expect(end.b).toEqual(end.c);
    expect(end.c.objectIds).toEqual(["a/base", "b/base", "b/only"]);
    expectConvergedMaterialized(sim, ["a", "b", "c"]);
  });

  test("场景 3：preview 只读穿越远端 branch 与并发写，预览画面纹丝不动，returnToCurrent 后立即与全组收敛", async () => {
    const previewCrossing = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: 0.5,
      setup: [
        ["a", draw("a/v1", { x: 0, y: 0 })],
        ["b", draw("b/v2", { x: 80, y: 0 })],
      ],
      timeline: [
        {
          at: 0,
          source: "c",
          action: custom(({ api }) => api.previewVersion("a/op-1")),
        },
        { at: 0.2, source: "a", action: branch("a/op-1") },
        { at: 0.4, source: "a", action: draw("a/new", { x: 160, y: 0 }) },
        { at: 1.0, source: "b", action: draw("b/joined", { x: 240, y: 0 }) },
      ],
      checkpoints: {
        "during-preview": 2.0,
      },
    });

    const sim = await previewCrossing.start();
    const during = await sim.runTo("during-preview");

    // A、B 均已迁入新组并完成双父 Join
    expect(during.a.groupId).toBe("group:a/op-2");
    expect(during.b.groupId).toBe("group:a/op-2");
    expect(during.a.objectIds).toEqual(["a/new", "a/v1", "b/joined"]);
    expectConvergedMaterialized(sim, ["a", "b"]);

    // C 仍在只读预览 a/op-1：previewing 保持 true、视图锁定在 a/op-1，不被远端 branch 打断；
    // 底层日志与后台组状态已静默同步完毕
    expect(during.c.previewing).toBe(true);
    expect(during.c.viewKey).toBe("a/op-1");
    expect(during.c.recordIds).toEqual(during.a.recordIds);
    expect(sim.peer("c").api.queryObject("a/v1")).not.toBeNull();
    expect(sim.peer("c").api.queryObject("b/v2")).toBeNull();
    expect(sim.peer("c").api.queryObject("a/new")).toBeNull();

    // C 退出预览后立即落到最新迁好的组与 JoinCursor，三端完全一致
    await sim.peer("c").api.returnToCurrent();
    const afterReturn = sim.snapshotAll();
    expect(afterReturn.c.previewing).toBe(false);
    expect(afterReturn.c).toEqual(afterReturn.a);
    expect(afterReturn.c.objectIds).toEqual(["a/new", "a/v1", "b/joined"]);
    expectConvergedMaterialized(sim, ["a", "b", "c"]);
  });

  test("场景 4：createGroup 独立组与主组 branch 交错 + 跨组显式 merge，独立组不被劫走且主动 follow 可汇聚", async () => {
    const detachedAndBranch = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: 0.5,
      setup: [
        ["a", draw("a/base", { x: 0, y: 0 })],
        ["b", draw("b/base", { x: 60, y: 0 })],
      ],
      timeline: [
        // A 建独立组（originGroupId: null），B 建 main 后继组（带走 C 但不带走 A）
        { at: 0, source: "a", action: custom(({ api }) => api.createGroup()) },
        { at: 0.1, source: "b", action: branch("a/op-1") },
        { at: 0.3, source: "a", action: draw("a/free-work", { x: 120, y: 0 }) },
        { at: 0.4, source: "b", action: draw("b/next-work", { x: 180, y: 0 }) },
        // 等双方记录互通后，B 在 G_next 显式 merge A 的独立成果 a/op-3
        { at: 1.5, source: "b", action: merge(["a/op-3"]) },
      ],
      checkpoints: {
        "before-merge": 1.2,
        "after-merge": 2.5,
      },
    });

    const sim = await detachedAndBranch.start();

    // T=1.2: B 和 C 在 G_next，A 稳稳留在独立组 G_free，互不污染
    const beforeMerge = await sim.runTo("before-merge");
    expect(beforeMerge.a.groupId).toBe("group:a/op-2");
    expect(beforeMerge.a.objectIds).toEqual(["a/base", "a/free-work", "b/base"]);
    expect(beforeMerge.b.groupId).toBe("group:b/op-2");
    expect(beforeMerge.c.groupId).toBe("group:b/op-2");
    expect(beforeMerge.b.objectIds).toEqual(["a/base", "b/next-work"]);
    expect(beforeMerge.c.objectIds).toEqual(["a/base", "b/next-work"]);
    expectSelfMaterialized(sim, "a");
    expectConvergedMaterialized(sim, ["b", "c"]);

    // T=2.5: B 显式 merge 后，B 与 C 同时拥有 a/free-work、b/base 和 b/next-work，且单头收敛；A 仍留在 G_free
    const afterMerge = await sim.runTo("after-merge");
    expect(afterMerge.b.groupId).toBe("group:b/op-2");
    expect(afterMerge.c.groupId).toBe("group:b/op-2");
    expect(afterMerge.b.writeParentIds).toEqual(["b/op-4"]);
    expect(afterMerge.c.writeParentIds).toEqual(["b/op-4"]);
    expect(afterMerge.b.objectIds).toEqual([
      "a/base",
      "a/free-work",
      "b/base",
      "b/next-work",
    ]);
    expect(afterMerge.c).toEqual(afterMerge.b);
    expectConvergedMaterialized(sim, ["b", "c"]);

    expect(afterMerge.a.groupId).toBe("group:a/op-2");
    expect(afterMerge.a.objectIds).toEqual(["a/base", "a/free-work", "b/base"]);
    expectSelfMaterialized(sim, "a");

    // A 主动 follow("main") 顺着 main -> G_next 后继链汇聚到 B/C
    await sim.peer("a").api.followGroup("main");
    expect(sim.snapshot("a")).toEqual(sim.snapshot("b"));
    expectConvergedMaterialized(sim, ["a", "b", "c"]);
  });

  test("场景 7：非对称三端 Join → 局部双父提交 a/join2 → 慢端 c1 迟到并入 → 撤销多父提交不误伤他端对象", async () => {
    // A、B 互通快（0.2），C 极慢（3.0）
    // T=0: A、B、C 各自并发画一笔（a/1、b/1、c/1）
    // T=0.5: A 已收到 b/1（双父 [a/op-2, b/op-1]），直接画 a/join2（真实多父提交，无 merge-version）
    // T=3.2: C 的 c/1 迟到，三端自然形成 [a/op-3, c/op-1] 新双父 Join
    // T=4.0: A 执行 undo() 撤销自己的多父提交 a/join2
    const joinAndUndo = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: {
        a: { b: 0.2, c: 0.2 },
        b: { a: 0.2, c: 0.2 },
        c: { a: 3.0, b: 3.0 },
      },
      setup: [["a", draw("a/root", { x: 0, y: 0 })]],
      timeline: [
        { at: 0, source: "a", action: draw("a/1", { x: 40, y: 0 }) },
        { at: 0, source: "b", action: draw("b/1", { x: 80, y: 0 }) },
        { at: 0, source: "c", action: draw("c/1", { x: 120, y: 0 }) },
        { at: 0.5, source: "a", action: draw("a/join2", { x: 160, y: 0 }) },
        { at: 4.0, source: "a", action: custom(({ api }) => api.undo()) },
      ],
      checkpoints: {
        "partial-join": 1.0,
        "c-arrived": 3.5,
        "after-undo": 5.0,
      },
    });

    const sim = await joinAndUndo.start();

    // T=1.0: A、B 已汇合到单头 a/op-3（真实双父 [a/op-2, b/op-1]，零自动 merge-version）
    const atPartial = await sim.runTo("partial-join");
    expect(atPartial.a.writeParentIds).toEqual(["a/op-3"]);
    expect(atPartial.b.writeParentIds).toEqual(["a/op-3"]);
    const joinRecord = sim.peer("a").boardCore.operationLog.get("a/op-3");
    expect(joinRecord.type).toBe("add-object");
    expect([...joinRecord.parentIds].sort()).toEqual(["a/op-2", "b/op-1"]);
    expect(
      sim
        .peer("a")
        .boardCore.operationLog.toArray()
        .some((r) => r.type === "merge-version"),
    ).toBe(false);
    expectConvergedMaterialized(sim, ["a", "b"]);

    // T=3.5: C 的 c/1 迟到后，三端自动形成 [a/op-3, c/op-1] 双父 Join，全部 4 个对象均在场
    const atCArrived = await sim.runTo("c-arrived");
    for (const id of ["a", "b", "c"]) {
      expect([...atCArrived[id].writeParentIds].sort()).toEqual([
        "a/op-3",
        "c/op-1",
      ]);
      expect(atCArrived[id].objectIds).toEqual([
        "a/1",
        "a/join2",
        "a/root",
        "b/1",
        "c/1",
      ]);
    }
    expectConvergedMaterialized(sim, ["a", "b", "c"]);

    // T=5.0: A 撤销多父提交 a/join2 后，三端只移除 a/join2，b/1 与 c/1 完好无损且全量收敛
    const afterUndo = await sim.runTo("after-undo");
    for (const id of ["a", "b", "c"]) {
      expect(afterUndo[id].objectIds).toEqual(["a/1", "a/root", "b/1", "c/1"]);
      expect(afterUndo[id].writeParentIds).toEqual(["a/op-4"]);
    }
    expect(afterUndo.a).toEqual(afterUndo.b);
    expect(afterUndo.b).toEqual(afterUndo.c);
    expectConvergedMaterialized(sim, ["a", "b", "c"]);
  });
});
