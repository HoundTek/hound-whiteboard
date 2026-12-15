// SPDX-License-Identifier: MIT

import { FollowGroupRegistry } from "../follow-group-registry.js";
import { HistoryGraph } from "../history-graph.js";
import { INITIAL_VERSION_ID } from "../operation.js";

/**
 * 创建测试记录
 * @param {string} id - 记录 id
 * @param {Object} [options={}] - 记录属性
 * @returns {Object} 测试记录
 */
function createRecord(id, options = {}) {
  const parentIds = options.parentIds ?? [];
  return {
    id,
    type: options.type ?? "add-object",
    source: options.source ?? id.split("/")[0],
    time: options.time ?? 1,
    parentId: parentIds[0] ?? null,
    parentIds,
    groupId: options.groupId === undefined ? "main" : options.groupId,
    ...(options.originGroupId === undefined ? {} : { originGroupId: options.originGroupId }),
  };
}

/**
 * 创建可回放的测试上下文
 * @param {Object[]} [records=[]] - 按拓扑顺序排列的记录
 * @returns {{graph: HistoryGraph, log: {get: (id: string) => Object|null}, registry: FollowGroupRegistry, records: Map<string, Object>}} 测试上下文
 */
function createContext(records = []) {
  const graph = new HistoryGraph();
  const recordMap = new Map();
  for (const record of records) {
    graph.applyRecord(record);
    recordMap.set(record.id, record);
  }
  const log = { get: (id) => recordMap.get(id) ?? null };
  return {
    graph,
    log,
    records: recordMap,
    registry: new FollowGroupRegistry({ log, historyGraph: graph }),
  };
}

/**
 * 向图和注册表追加记录
 * @param {{graph: HistoryGraph, records: Map<string, Object>, registry: FollowGroupRegistry}} context - 测试上下文
 * @param {Object} record - 新记录
 * @returns {void}
 */
function append(context, record) {
  context.graph.applyRecord(record);
  context.records.set(record.id, record);
  context.registry.applyRecord(record);
}

describe("FollowGroupRegistry", () => {
  test("main 总是存在，初始 frontier 落在内置初始版本，未知 group 有明确读取语义", () => {
    const { registry } = createContext();

    // 空板的 main frontier 是内置初始版本，第一次写入以它为父
    expect(registry.getGroup("main")).toMatchObject({ groupId: "main", headIds: [INITIAL_VERSION_ID] });
    expect(registry.getHeadIds("main")).toEqual([INITIAL_VERSION_ID]);
    expect(registry.getCursor("main").parentIds).toEqual([INITIAL_VERSION_ID]);
    expect(registry.getGroup("missing")).toBeUndefined();
    expect(registry.getHeadIds("missing")).toEqual([]);
    expect(() => registry.getCursor("missing")).toThrow("未知");
  });

  test("真实记录进组后初始版本退出 frontier", () => {
    const context = createContext();
    // 无父记录（历史数据形态）同样把初始版本顶出 frontier
    append(context, createRecord("main/op-1", { time: 1 }));
    expect(context.registry.getHeadIds("main")).toEqual(["main/op-1"]);
  });

  test("普通并发写入形成真实多父 frontier，下一次提交直接汇合", () => {
    const base = createRecord("main/op-1", { time: 1 });
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });
    const context = createContext([base]);

    append(context, left);
    append(context, right);

    expect(context.registry.getHeadIds("main")).toEqual([left.id, right.id]);
    const cursor = context.registry.getCursor("main");
    expect(cursor.parentIds).toEqual([left.id, right.id]);
    expect(cursor.operationSet.ids()).toEqual([left.id, right.id, base.id]);
    expect(cursor.operationSet.has(cursor.key)).toBe(false);

    const joined = createRecord("main/op-3", { parentIds: cursor.parentIds, time: 4 });
    append(context, joined);
    expect(context.registry.getHeadIds("main")).toEqual([joined.id]);
    expect(context.registry.getCursor("main").parentIds).toEqual([joined.id]);
    expect(context.graph.getVersion(cursor.key)).toBeUndefined();
    expect(context.records.has(cursor.key)).toBe(false);
  });

  test("并发记录到达顺序不影响 frontier 与 Join 操作集", () => {
    const base = createRecord("main/op-1", { time: 1 });
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });
    const first = createContext([base]);
    const second = createContext([base]);

    append(first, left);
    append(first, right);
    append(second, right);
    append(second, left);

    expect(second.registry.getHeadIds("main")).toEqual(first.registry.getHeadIds("main"));
    expect(second.registry.getCursor("main").operationSetRoot)
      .toBe(first.registry.getCursor("main").operationSetRoot);
    expect(second.registry.getCursor("main").key).toBe(first.registry.getCursor("main").key);
  });

  test("普通多父记录从旧 head 移除对应 parent 后成为汇合点", () => {
    const base = createRecord("main/op-1");
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });
    const joined = createRecord("main/op-3", {
      parentIds: [right.id, left.id],
      time: 4,
    });
    const context = createContext([base, left, right, joined]);

    expect(context.registry.getHeadIds("main")).toEqual([joined.id]);
    expect(context.registry.getCursor("main").operationSet.ids()).toEqual([
      left.id,
      right.id,
      base.id,
      joined.id,
    ]);
    expect(context.records.get(joined.id).type).not.toBe("merge-version");
  });

  test("显式 merge-version 将 head 归一为真实 merge id", () => {
    const base = createRecord("main/op-1");
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });
    const merge = createRecord("m/op-1", {
      type: "merge-version",
      parentIds: [right.id, left.id],
      time: 4,
    });
    const context = createContext([base, left, right]);
    append(context, merge);

    expect(context.registry.getHeadIds("main")).toEqual([merge.id]);
    expect(context.registry.getCursor("main").key).toBe(merge.id);
    expect(context.registry.getCursor("main").operationSet.ids()).toEqual([
      left.id,
      right.id,
      merge.id,
      base.id,
    ]);
  });

  test("显式 merge-version 保留未被纳入的并发 head 且与到达顺序无关", () => {
    const base = createRecord("main/op-1");
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });
    const merge = createRecord("a/op-3", {
      type: "merge-version",
      parentIds: [left.id],
      time: 4,
    });

    const rightFirst = createContext([base, left]);
    append(rightFirst, right);
    append(rightFirst, merge);
    const mergeFirst = createContext([base, left]);
    append(mergeFirst, merge);
    append(mergeFirst, right);

    const expected = [merge.id, right.id].sort();
    expect(rightFirst.registry.getHeadIds("main")).toEqual(expected);
    expect(mergeFirst.registry.getHeadIds("main")).toEqual(expected);
    expect(createContext([base, left, right, merge]).registry.getHeadIds("main")).toEqual(expected);
    expect(rightFirst.registry.getCursor("main").operationSet.ids())
      .toEqual(expect.arrayContaining([base.id, left.id, right.id, merge.id]));
  });

  test("branch-group 新组以 branch 记录为 head 且不推进 origin", () => {
    const base = createRecord("main/op-1");
    const next = createRecord("main/op-2", { parentIds: [base.id], time: 2 });
    const branch = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "feature",
      originGroupId: "main",
      parentIds: [next.id],
      time: 3,
    });
    const context = createContext([base, next]);
    append(context, branch);

    expect(context.registry.getHeadIds("main")).toEqual([next.id]);
    expect(context.registry.getGroup("feature")).toMatchObject({
      groupId: "feature",
      originGroupId: "main",
      headIds: [branch.id],
    });
    expect(context.registry.getCursor("feature").operationSet.ids()).toEqual([
      branch.id,
      base.id,
      next.id,
    ]);
  });

  test("groupId null 或缺失被注册表拒绝", () => {
    const base = createRecord("main/op-1");
    const nullGroup = createRecord("free/op-1", {
      groupId: null,
      parentIds: [base.id],
      time: 2,
    });
    const missingGroup = {
      id: "free/op-2",
      type: "add-object",
      source: "free",
      time: 3,
      parentId: base.id,
      parentIds: [base.id],
    };
    const context = createContext([base]);

    expect(() => context.registry.applyRecord(nullGroup)).toThrow("缺少有效 groupId");
    expect(() => context.registry.applyRecord(missingGroup)).toThrow("缺少有效 groupId");
  });

  test("successor 按 compareRecords 选择且各 branch 可独立继续写入", () => {
    const base = createRecord("main/op-1");
    const later = createRecord("later/op-1", {
      type: "branch-group",
      groupId: "later",
      originGroupId: "main",
      parentIds: [base.id],
      time: 20,
    });
    const earlier = createRecord("earlier/op-1", {
      type: "branch-group",
      groupId: "earlier",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const context = createContext([base, later, earlier]);
    const reversed = createContext([base, earlier, later]);

    expect(context.registry.getSuccessor("main").groupId).toBe("later");
    expect(reversed.registry.getSuccessor("main").groupId).toBe("later");
    expect(context.registry.getCursor("later").parentIds).toEqual([later.id]);
    expect(context.registry.getCursor("earlier").parentIds).toEqual([earlier.id]);

    const laterWork = createRecord("later/op-2", {
      groupId: "later",
      parentIds: [later.id],
      time: 21,
    });
    const earlierWork = createRecord("earlier/op-2", {
      groupId: "earlier",
      parentIds: [earlier.id],
      time: 11,
    });
    append(context, laterWork);
    append(context, earlierWork);

    expect(context.registry.getHeadIds("later")).toEqual([laterWork.id]);
    expect(context.registry.getHeadIds("earlier")).toEqual([earlierWork.id]);
    expect(context.registry.getHeadIds("main")).toEqual([base.id]);
  });

  test("successor 在相同 time 时按 source 决胜且各组可独立查询", () => {
    const base = createRecord("main/op-1");
    const alpha = createRecord("alpha/op-1", {
      type: "branch-group",
      groupId: "alpha",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const zeta = createRecord("zeta/op-1", {
      type: "branch-group",
      groupId: "zeta",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });

    for (const records of [[base, alpha, zeta], [base, zeta, alpha]]) {
      const { registry } = createContext(records);
      expect(registry.getSuccessor("main").groupId).toBe("zeta");
      expect(registry.getCursor("alpha").parentIds).toEqual([alpha.id]);
      expect(registry.getCursor("zeta").parentIds).toEqual([zeta.id]);
    }
  });

  test("successor 在相同 time 和 source 时按 seq 决胜且各组可独立查询", () => {
    const base = createRecord("main/op-1");
    const first = createRecord("shared/op-1", {
      type: "branch-group",
      groupId: "first",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const second = createRecord("shared/op-2", {
      type: "branch-group",
      groupId: "second",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });

    for (const records of [[base, first, second], [base, second, first]]) {
      const { registry } = createContext(records);
      expect(registry.getSuccessor("main").groupId).toBe("second");
      expect(registry.getCursor("first").parentIds).toEqual([first.id]);
      expect(registry.getCursor("second").parentIds).toEqual([second.id]);
    }
  });

  test("构造器按 historyGraph 版本顺序回放日志", () => {
    const base = createRecord("main/op-1");
    const branch = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "feature",
      originGroupId: "main",
      parentIds: [base.id],
      time: 2,
    });
    const work = createRecord("branch/op-2", {
      groupId: "feature",
      parentIds: [branch.id],
      time: 3,
    });
    const context = createContext([base, branch, work]);

    expect(context.registry.getHeadIds("main")).toEqual([base.id]);
    expect(context.registry.getHeadIds("feature")).toEqual([work.id]);
    expect(context.registry.getSuccessor("main").groupId).toBe("feature");
  });
});
