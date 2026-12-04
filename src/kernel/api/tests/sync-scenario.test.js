/**
 * @file 声明式同步场景测试
 * @description 验证场景级与事件级延迟解析、默认零延迟、检查点推进与定义校验。
 * @module kernel/api/tests/sync-scenario.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { custom, defineSyncScenario, draw, sequence } from "./sync-scenario.js";

describe("声明式同步场景", () => {
  test("默认延迟为零，记录在同一虚拟时间送达", async () => {
    const scenario = defineSyncScenario({
      peers: ["a", "b"],
      timeline: [{ at: 0, source: "a", action: draw("a/1") }],
    });
    const sim = await scenario.start();

    expect(sim.snapshot("b").recordIds).toEqual([]);
    const states = await sim.runUntil(0);
    expect(states.b.recordIds).toEqual(["a/op-1"]);
    expect(states.b.objectIds).toEqual(["a/1"]);
  });

  test("场景矩阵按 source 与目的端解析", async () => {
    const scenario = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: { b: { default: 0.5, c: 3 } },
      timeline: [{ at: 0, source: "b", action: draw("b/1") }],
    });
    const sim = await scenario.start();

    const at04 = await sim.runUntil(0.4);
    expect(at04.a.recordIds).toEqual([]);
    expect(at04.c.recordIds).toEqual([]);

    const at05 = await sim.runUntil(0.5);
    expect(at05.a.recordIds).toEqual(["b/op-1"]);
    expect(at05.c.recordIds).toEqual([]);

    const at3 = await sim.runUntil(3);
    expect(at3.c.recordIds).toEqual(["b/op-1"]);
  });

  test("事件 map 未列目的端先落事件 default", async () => {
    const scenario = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: { b: 1 },
      timeline: [
        {
          at: 0,
          source: "b",
          action: draw("b/1"),
          latency: { default: 0.2, a: 0.5 },
        },
      ],
    });
    const sim = await scenario.start();

    const at03 = await sim.runUntil(0.3);
    expect(at03.a.recordIds).toEqual([]);
    expect(at03.c.recordIds).toEqual(["b/op-1"]);

    const at05 = await sim.runUntil(0.5);
    expect(at05.a.recordIds).toEqual(["b/op-1"]);
  });

  test("事件 map 没有 default 时未列目的端落场景值", async () => {
    const scenario = defineSyncScenario({
      peers: ["a", "b", "c"],
      latency: { b: 1 },
      timeline: [
        {
          at: 0,
          source: "b",
          action: draw("b/1"),
          latency: { a: 0.5 },
        },
      ],
    });
    const sim = await scenario.start();

    const at06 = await sim.runUntil(0.6);
    expect(at06.a.recordIds).toEqual(["b/op-1"]);
    expect(at06.c.recordIds).toEqual([]);

    const at1 = await sim.runUntil(1);
    expect(at1.c.recordIds).toEqual(["b/op-1"]);
  });

  test("非法场景定义在构造时被拒绝", () => {
    expect(() => defineSyncScenario({ peers: ["default", "a"] })).toThrow(
      /保留名/,
    );
    expect(() =>
      defineSyncScenario({ peers: ["a", "b"], latency: { a: -1 } }),
    ).toThrow(/非负/);
    expect(() =>
      defineSyncScenario({ peers: ["a", "b"], latency: { a: { c: 1 } } }),
    ).toThrow(/未知目的端/);
    expect(() =>
      defineSyncScenario({
        peers: ["a", "b"],
        timeline: [
          { at: 1, source: "a", action: draw("a/1") },
          { at: 0, source: "b", action: draw("b/1") },
        ],
      }),
    ).toThrow(/非递减/);
    expect(() =>
      defineSyncScenario({
        peers: ["a", "b"],
        timeline: [
          {
            at: 0,
            source: "a",
            action: draw("a/1"),
            latency: { a: 1 },
          },
        ],
      }),
    ).toThrow(/发送端自身/);
  });

  test("sequence 与 custom 可以组合多个动作", async () => {
    const scenario = defineSyncScenario({
      peers: ["a", "b"],
      timeline: [
        {
          at: 0,
          source: "a",
          action: sequence(
            draw("a/1"),
            custom(({ api }) => api.undo()),
          ),
        },
      ],
    });
    const sim = await scenario.start();
    const states = await sim.runUntil(0);

    expect(states.b.recordIds).toEqual(["a/op-1", "a/op-2"]);
    expect(states.b.objectIds).toEqual([]);
  });
});
