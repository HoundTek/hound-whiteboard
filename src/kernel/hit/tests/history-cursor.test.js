// SPDX-License-Identifier: MIT

import { HistoryCursor } from "../history-cursor.js";
import { FollowGroupRegistry } from "../follow-group-registry.js";
import { HistoryGraph } from "../history-graph.js";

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
 * 创建历史图、注册表与游标
 * @param {Object[]} [records=[]] - 初始记录
 * @returns {{graph: HistoryGraph, registry: FollowGroupRegistry, cursor: HistoryCursor, records: Map<string, Object>}} 测试上下文
 */
function createContext(records = []) {
  const graph = new HistoryGraph();
  const recordMap = new Map();
  for (const record of records) {
    graph.applyRecord(record);
    recordMap.set(record.id, record);
  }
  const registry = new FollowGroupRegistry({
    log: { get: (id) => recordMap.get(id) ?? null },
    historyGraph: graph,
  });
  return {
    graph,
    registry,
    records: recordMap,
    cursor: new HistoryCursor({ historyGraph: graph, registry }),
  };
}

/**
 * 按生产顺序追加记录并推进本地游标
 * @param {{graph: HistoryGraph, registry: FollowGroupRegistry, cursor: HistoryCursor, records: Map<string, Object>}} context - 测试上下文
 * @param {Object} record - 新记录
 * @returns {void}
 */
function append(context, record) {
  context.graph.applyRecord(record);
  context.records.set(record.id, record);
  context.registry.applyRecord(record);
  context.cursor.advanceLocal(record);
}

describe("HistoryCursor", () => {
  test("默认跟随 main，并发普通写入通过 Join 汇合且不创建 merge-version", () => {
    const base = createRecord("main/op-1");
    const context = createContext([base]);
    const left = createRecord("a/op-2", { parentIds: [base.id], time: 2 });
    const right = createRecord("b/op-2", { parentIds: [base.id], time: 3 });

    expect(context.cursor.groupId).toBe("main");
    expect(context.cursor.getViewCursor().key).toBe(base.id);
    append(context, left);
    append(context, right);

    expect(context.cursor.getWriteParentIds()).toEqual([left.id, right.id]);
    expect(context.cursor.getViewCursor().key).toMatch(/^join:/);
    expect(context.cursor.getOperationSet().ids()).toEqual([left.id, right.id, base.id]);

    const joined = createRecord("main/op-3", {
      parentIds: context.cursor.getWriteParentIds(),
      time: 4,
    });
    append(context, joined);

    expect(context.cursor.getWriteParentIds()).toEqual([joined.id]);
    expect(context.cursor.getViewCursor().key).toBe(joined.id);
    expect(context.graph.listVersions().some((version) => version.id.startsWith("join:"))).toBe(false);
    expect(context.records.get(joined.id).type).not.toBe("merge-version");
  });

  test("preview 只替换视图，当前组与写入 frontier 可继续独立前进", () => {
    const base = createRecord("main/op-1");
    const current = createRecord("main/op-2", { parentIds: [base.id], time: 2 });
    const context = createContext([base, current]);

    context.cursor.preview(base.id);

    expect(context.cursor.previewing).toBe(true);
    expect(context.cursor.groupId).toBe("main");
    expect(context.cursor.getWriteParentIds()).toEqual([current.id]);
    expect(context.cursor.getViewCursor().key).toBe(base.id);
    expect(context.cursor.getViewCursor().operationSet.ids()).toEqual([base.id]);
    expect(context.cursor.getOperationSet().ids()).toEqual([base.id, current.id]);

    const next = createRecord("main/op-3", { parentIds: [current.id], time: 3 });
    append(context, next);
    expect(context.cursor.getWriteParentIds()).toEqual([next.id]);
    expect(context.cursor.getViewCursor().key).toBe(base.id);
    expect(context.cursor.previewing).toBe(true);

    context.cursor.returnToCurrent();
    expect(context.cursor.getViewCursor().key).toBe(next.id);
    expect(context.cursor.previewing).toBe(false);
  });

  test("refollow 精确加入指定组，其他组记录不推进当前视图", () => {
    const base = createRecord("main/op-1");
    const branch = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "feature",
      originGroupId: "main",
      parentIds: [base.id],
      time: 2,
    });
    const successor = createRecord("branch/op-2", {
      type: "branch-group",
      groupId: "successor",
      originGroupId: "feature",
      parentIds: [branch.id],
      time: 3,
    });
    const context = createContext([base, branch, successor]);

    expect(context.cursor.groupId).toBe("successor");
    context.cursor.refollow("feature");
    expect(context.cursor.groupId).toBe("feature");
    expect(context.cursor.getWriteParentIds()).toEqual([branch.id]);

    const next = createRecord("branch/op-3", {
      groupId: "feature",
      parentIds: [branch.id],
      time: 4,
    });
    append(context, next);
    expect(context.cursor.groupId).toBe("feature");
    expect(context.cursor.getWriteParentIds()).toEqual([next.id]);
    expect(context.cursor.getViewCursor().key).toBe(next.id);

    const other = createRecord("other/op-1", {
      groupId: "other",
      parentIds: [next.id],
      time: 5,
    });
    append(context, other);
    expect(context.cursor.groupId).toBe("feature");
    expect(context.cursor.getWriteParentIds()).toEqual([next.id]);
    expect(context.cursor.getViewCursor().key).toBe(next.id);
  });

  test("同一 origin 的并发分支按两种顺序到达都选择确定性 successor", () => {
    const base = createRecord("main/op-1");
    const earlier = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "earlier",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const later = createRecord("branch/op-2", {
      type: "branch-group",
      groupId: "later",
      originGroupId: "main",
      parentIds: [base.id],
      time: 20,
    });

    for (const records of [[earlier, later], [later, earlier]]) {
      const context = createContext([base]);
      for (const record of records) append(context, record);

      expect(context.registry.getSuccessor("main").groupId).toBe("later");
      expect(context.cursor.groupId).toBe("later");
      expect(context.cursor.getWriteParentIds()).toEqual([later.id]);
      expect(context.cursor.getViewCursor().key).toBe(later.id);
    }
  });

  test("后继链乱序到达时迁移到链尾且与构造回放结果一致", () => {
    const base = createRecord("main/op-1");
    const first = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "first",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const second = createRecord("branch/op-2", {
      type: "branch-group",
      groupId: "second",
      originGroupId: "first",
      parentIds: [base.id],
      time: 11,
    });
    const third = createRecord("branch/op-3", {
      type: "branch-group",
      groupId: "third",
      originGroupId: "second",
      parentIds: [base.id],
      time: 12,
    });
    const live = createContext([base]);
    for (const record of [third, second, first]) append(live, record);
    const replayed = createContext([base, first, second, third]);

    expect(live.cursor.groupId).toBe("third");
    expect(live.cursor.getWriteParentIds()).toEqual([third.id]);
    expect(live.cursor.groupId).toBe(replayed.cursor.groupId);
    expect(live.cursor.getWriteParentIds()).toEqual(replayed.cursor.getWriteParentIds());
    expect(live.registry.getSuccessor("main").groupId).toBe("first");
    expect(live.registry.getSuccessor("first").groupId).toBe("second");
    expect(live.registry.getSuccessor("second").groupId).toBe("third");
  });

  test("已有 successor 时收到非 successor 分支不改变当前组", () => {
    const base = createRecord("main/op-1");
    const successor = createRecord("branch/op-1", {
      type: "branch-group",
      groupId: "successor",
      originGroupId: "main",
      parentIds: [base.id],
      time: 20,
    });
    const other = createRecord("branch/op-2", {
      type: "branch-group",
      groupId: "other",
      originGroupId: "main",
      parentIds: [base.id],
      time: 10,
    });
    const context = createContext([base, successor]);
    context.cursor.refollow("main");

    append(context, other);

    expect(context.registry.getSuccessor("main").groupId).toBe("successor");
    expect(context.cursor.groupId).toBe("main");
    expect(context.cursor.getWriteParentIds()).toEqual([base.id]);
    expect(context.cursor.getViewCursor().key).toBe(base.id);
  });
});
