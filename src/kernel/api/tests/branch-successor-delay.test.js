/**
 * @file 延迟同步下的分支后继迁移模拟
 * @description 用声明式虚拟同步场景复现三端并发分支：先到的分支被临时跟随，更晚的分支随后成为确定性 successor。
 * @module kernel/api/tests/branch-successor-delay.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { branch, defineSyncScenario, draw } from "./sync-scenario.js";

/**
 * 三端并发分支场景
 * @type {import("./sync-scenario.js").SyncScenario}
 *
 * @description
 * 初始 main 链：V -> A1(a/op-1) -> B1(b/op-1) -> X(c/op-1)。
 * T=0 B 画 b/first；T=0.1 A 从 A1 建组；T=0.4 A 画 a/feature；
 * T=0.5 B 从 B1 建组；T=0.6 B 画 b/second。端到端延迟为 1。
 */
const branchRace = defineSyncScenario({
  peers: ["a", "b", "c"],
  latency: 1,
  setup: [
    ["a", draw("a/base")],
    ["b", draw("b/base")],
    ["c", draw("c/base")],
  ],
  timeline: [
    { at: 0, source: "b", action: draw("b/first") },
    { at: 0.1, source: "a", action: branch("a/op-1") },
    { at: 0.4, source: "a", action: draw("a/feature") },
    { at: 0.5, source: "b", action: branch("b/op-1") },
    { at: 0.6, source: "b", action: draw("b/second") },
  ],
  checkpoints: {
    base: 0,
    "c-follows-a": 1.1,
    "b-stays": 1.4,
    "all-joined": 1.5,
    converged: 1.6,
  },
});

/**
 * 初始快照
 * @type {Object}
 */
const initial = {
  groupId: "main",
  following: true,
  previewing: false,
  viewKey: "c/op-1",
  writeParentIds: ["c/op-1"],
  objectIds: ["a/base", "b/base", "c/base"],
  recordIds: ["a/op-1", "b/op-1", "c/op-1"],
};

/**
 * C 在 1.1 的快照：只收到 A 的分支，先跟随该分支
 * @type {Object}
 */
const cFollowsA = {
  groupId: "group:a/op-2",
  following: true,
  previewing: false,
  viewKey: "a/op-2",
  writeParentIds: ["a/op-2"],
  objectIds: ["a/base"],
  recordIds: ["a/op-1", "a/op-2", "b/op-1", "b/op-2", "c/op-1"],
};

/**
 * B 在 1.4 的快照：始终保持在自己的更晚分支
 * @type {Object}
 */
const bStays = {
  groupId: "group:b/op-3",
  following: true,
  previewing: false,
  viewKey: "b/op-4",
  writeParentIds: ["b/op-4"],
  objectIds: ["a/base", "b/base", "b/second"],
  recordIds: [
    "a/op-1",
    "a/op-2",
    "a/op-3",
    "b/op-1",
    "b/op-2",
    "b/op-3",
    "b/op-4",
    "c/op-1",
  ],
};

/**
 * A、C 在 1.5 的快照：收到更晚的分支后迁到同一个组
 * @type {Object}
 */
const joined = {
  groupId: "group:b/op-3",
  following: true,
  previewing: false,
  viewKey: "b/op-3",
  writeParentIds: ["b/op-3"],
  objectIds: ["a/base", "b/base"],
  recordIds: [
    "a/op-1",
    "a/op-2",
    "a/op-3",
    "b/op-1",
    "b/op-2",
    "b/op-3",
    "c/op-1",
  ],
};

/**
 * 1.6 的最终快照：三端收敛
 * @type {Object}
 */
const final = {
  groupId: "group:b/op-3",
  following: true,
  previewing: false,
  viewKey: "b/op-4",
  writeParentIds: ["b/op-4"],
  objectIds: ["a/base", "b/base", "b/second"],
  recordIds: [
    "a/op-1",
    "a/op-2",
    "a/op-3",
    "b/op-1",
    "b/op-2",
    "b/op-3",
    "b/op-4",
    "c/op-1",
  ],
};

describe("延迟同步下的分支后继选择", () => {
  test("初始三端位于同一条 main 链", async () => {
    const sim = await branchRace.start();

    for (const source of ["a", "b", "c"]) {
      expect(sim.snapshot(source)).toEqual(initial);
    }
  });

  test("C 在只收到 A 的分支时先跟随该分支", async () => {
    const sim = await branchRace.start();
    const states = await sim.runTo("c-follows-a");

    expect(states.c).toEqual(cFollowsA);
  });

  test("B 不会被先到的 A 分支带走，始终保持在自己的更晚分支", async () => {
    const sim = await branchRace.start();
    const states = await sim.runTo("b-stays");

    expect(states.b).toEqual(bStays);
    expect(states.b.recordIds).toContain("a/op-3");
  });

  test("更晚的分支记录到达后，原组跟随者收敛到同一个组", async () => {
    const sim = await branchRace.start();
    const atJoined = await sim.runTo("all-joined");

    expect(atJoined.a).toEqual(joined);
    expect(atJoined.c).toEqual(joined);
    expect(atJoined.b).toEqual(bStays);

    const converged = await sim.runTo("converged");
    expect(converged).toEqual({ a: final, b: final, c: final });
  });
});
