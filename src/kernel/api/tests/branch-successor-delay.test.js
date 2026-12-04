/**
 * @file 延迟同步下的分支后继迁移模拟
 * @description 用虚拟同步网络复现三端并发分支：先到的分支被临时跟随，更晚的分支随后成为确定性 successor。
 * @module kernel/api/tests/branch-successor-delay.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { createVirtualSyncNetwork } from "./virtual-sync-network.js";

/**
 * 创建并提交一笔静态笔画
 * @param {import("../board-api.js").BoardApi} api - 端 API
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createStroke(api, id) {
  api.createObject("StrokeObject", {
    id,
    position: { x: 0, y: 0 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  });
  await api.commitObjects([id]);
}

/**
 * 构建三端并发分支场景
 * @returns {Promise<Object>} 已排好事件的虚拟网络
 *
 * @description
 * 初始 main 链：V -> A1(a/op-1) -> B1(b/op-1) -> X(c/op-1)。
 * T=0 B 画 b/first；T=0.1 A 从 A1 建组；T=0.4 A 画 a/feature；
 * T=0.5 B 从 B1 建组；T=0.6 B 画 b/second。端到端延迟为 1。
 */
async function createBranchRaceScenario() {
  const sim = createVirtualSyncNetwork({ peers: ["a", "b", "c"], latency: 1 });
  await sim.seed([
    ["a", ({ api }) => createStroke(api, "a/base")],
    ["b", ({ api }) => createStroke(api, "b/base")],
    ["c", ({ api }) => createStroke(api, "c/base")],
  ]);
  sim.at(0, "b", ({ api }) => createStroke(api, "b/first"));
  sim.at(0.1, "a", ({ api }) => api.branchFromVersion("a/op-1"));
  sim.at(0.4, "a", ({ api }) => createStroke(api, "a/feature"));
  sim.at(0.5, "b", ({ api }) => api.branchFromVersion("b/op-1"));
  sim.at(0.6, "b", ({ api }) => createStroke(api, "b/second"));
  return sim;
}

describe("延迟同步下的分支后继选择", () => {
  test("初始三端位于同一条 main 链", async () => {
    const sim = await createBranchRaceScenario();

    for (const source of ["a", "b", "c"]) {
      expect(sim.snapshot(source)).toEqual({
        groupId: "main",
        viewKey: "c/op-1",
        writeParentIds: ["c/op-1"],
        objectIds: ["a/base", "b/base", "c/base"],
      });
    }
  });

  test("C 在只收到 A 的分支时先跟随该分支", async () => {
    const sim = await createBranchRaceScenario();
    await sim.runUntil(1.1);

    expect(sim.snapshot("c")).toEqual({
      groupId: "group:a/op-2",
      viewKey: "a/op-2",
      writeParentIds: ["a/op-2"],
      objectIds: ["a/base"],
    });
  });

  test("B 不会被先到的 A 分支带走，始终保持在自己的更晚分支", async () => {
    const sim = await createBranchRaceScenario();
    await sim.runUntil(1.4);

    expect(sim.snapshot("b")).toEqual({
      groupId: "group:b/op-3",
      viewKey: "b/op-4",
      writeParentIds: ["b/op-4"],
      objectIds: ["a/base", "b/base", "b/second"],
    });
    expect(sim.peer("b").boardCore.operationLog.has("a/op-3")).toBe(true);
  });

  test("更晚的分支记录到达后，原组跟随者收敛到同一个组", async () => {
    const sim = await createBranchRaceScenario();
    const final = {
      groupId: "group:b/op-3",
      viewKey: "b/op-4",
      writeParentIds: ["b/op-4"],
      objectIds: ["a/base", "b/base", "b/second"],
    };

    await sim.runUntil(1.5);
    expect(sim.snapshot("a")).toEqual({
      groupId: "group:b/op-3",
      viewKey: "b/op-3",
      writeParentIds: ["b/op-3"],
      objectIds: ["a/base", "b/base"],
    });
    expect(sim.snapshot("c")).toEqual({
      groupId: "group:b/op-3",
      viewKey: "b/op-3",
      writeParentIds: ["b/op-3"],
      objectIds: ["a/base", "b/base"],
    });
    expect(sim.snapshot("b")).toEqual(final);

    await sim.runUntil(1.6);
    expect(sim.snapshot("a")).toEqual(final);
    expect(sim.snapshot("b")).toEqual(final);
    expect(sim.snapshot("c")).toEqual(final);
  });
});
