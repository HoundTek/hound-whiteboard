/**
 * @file 历史 DAG 文本图渲染测试
 * @description 验证 formatHistoryDag 的拓扑排序、节点字形、状态标记与分支连接行渲染；
 * 含 lazygit graph 测试套件的 ground truth 用例（box 与 branch 两套字形）。
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

import { formatHistoryDag } from "../history-dag-text.js";

/**
 * 构造历史展示节点（queryHistory().nodes 形态）
 * @param {string} id - 版本 id
 * @param {string[]} parentIds - 父版本 id 列表
 * @param {Object} [rest={}] - 其余字段（type/source/active/isView/isWrite）
 * @returns {Object} 展示节点
 */
function node(id, parentIds, rest = {}) {
  return {
    id,
    parentIds,
    type: "add-object",
    source: "s",
    active: true,
    isView: false,
    isWrite: false,
    ...rest,
  };
}

/**
 * 按 lazygit 测试的形态构造用例节点
 * @description commits 为新→旧序（与 git log 输出序一致），转为 nodes 所需的旧→新序。
 * @param {Array<[string, string[]]>} commits - [id, parentIds] 列表（新→旧）
 * @returns {Object[]} 展示节点（旧→新）
 */
function fixtureNodes(commits) {
  return [...commits].reverse().map(([id, parentIds]) => node(id, parentIds));
}

/**
 * 从渲染结果取图区文本（去掉标签列）
 * @description 标签以「两个空格 + id」起始；图区字符不含连续两空格加 id 的形态，
 * 这里直接按预期图区行断言整行前缀。
 * @param {string} graph - 渲染结果
 * @returns {string[]} 各行
 */
function linesOf(graph) {
  return graph.split("\n");
}

/**
 * branch 私用区字符转 box 近似字符（对齐 lazygit 测试的 branchDrawingLookAlikes）
 * @description 节点字符区间 U+F5EE–U+F60D：偶数码点为合并版本（◎），奇数为普通版本（○）。
 * @param {string} text - branch 字形渲染结果
 * @returns {string} 近似 box 文本
 */
function branchLookAlikes(text) {
  // 连接格字符的近似映射（与 lazygit 测试的 branchDrawingLookAlikes 一致）
  const connections = new Map([
    [0xf5d0, "─"], [0xf5d1, "│"],
    [0xf5d6, "╭"], [0xf5d7, "╮"], [0xf5d8, "╰"], [0xf5d9, "╯"],
    [0xf5e0, "┬"], [0xf5e3, "┴"], [0xf5df, "┤"], [0xf5e8, "┼"],
  ]);
  let out = "";
  for (const char of text) {
    const cp = char.codePointAt(0);
    if (cp >= 0xf5ee && cp <= 0xf60d) out += (cp - 0xf5ee) % 2 === 0 ? "◎" : "○";
    else out += connections.get(cp) ?? char;
  }
  return out;
}

describe("formatHistoryDag", () => {
  test("线性历史按新到旧渲染为单列竖线", () => {
    const graph = formatHistoryDag([
      node("s/op-1", []),
      node("s/op-2", ["s/op-1"]),
      node("s/op-3", ["s/op-2"], { isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "○ s/op-3  add-object  s  [视图, 写入]",
        "○ s/op-2  add-object  s",
        "○ s/op-1  add-object  s",
      ].join("\n"),
    );
  });

  test("被 Undo 的节点字形与普通版本一致，以 [已撤销] 标记区分", () => {
    const graph = formatHistoryDag([
      node("s/op-1", []),
      node("s/op-2", ["s/op-1"], { active: false }),
      node("s/op-3", ["s/op-2"], { type: "undo", isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "○ s/op-3  undo  s  [视图, 写入]",
        "○ s/op-2  add-object  s  [已撤销]",
        "○ s/op-1  add-object  s",
      ].join("\n"),
    );
  });

  test("分叉与合并在节点行渲染圆角连接臂", () => {
    const graph = formatHistoryDag([
      node("a", []),
      node("b", ["a"]),
      node("c", ["a"]),
      node("m", ["b", "c"], { type: "merge-version", isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "◎─╮ m  merge-version  s  [视图, 写入]",
        "│ ○ c  add-object  s",
        "○ │ b  add-object  s",
        "○─╯ a  add-object  s",
      ].join("\n"),
    );
  });

  test("合并跨过分支列时渲染跨列连接字符", () => {
    const graph = formatHistoryDag([
      node("a", []),
      node("b", ["a"]),
      node("c", ["a"]),
      node("d", ["a"]),
      node("m", ["b", "d"], { type: "merge-version" }),
    ]);
    expect(graph).toBe(
      [
        "◎─╮ m  merge-version  s",
        "│ ○ d  add-object  s",
        "│ │ ○ c  add-object  s",
        "○ │ │ b  add-object  s",
        "○─┴─╯ a  add-object  s",
      ].join("\n"),
    );
  });

  test("时间序与父子序冲突时仍保证子版本先于父版本", () => {
    // 输入为旧→新时间序；c 是 b 的父但时间更晚（时钟偏移），拓扑序须把 c 排在 b 之后
    const graph = formatHistoryDag([
      node("b", ["c"]),
      node("c", []),
    ]);
    expect(graph).toBe(
      [
        "○ b  add-object  s",
        "○ c  add-object  s",
      ].join("\n"),
    );
  });

  test("labels 选项替换状态标记文案", () => {
    const graph = formatHistoryDag(
      [node("s/op-1", [], { active: false, isView: true, isWrite: true })],
      { labels: { view: "view", write: "write", undone: "undone" } },
    );
    expect(graph).toBe("○ s/op-1  add-object  s  [view, write, undone]");
  });

  test("携带 groupId 的节点标注组名，frontier 头节点标注头并列出组成员", () => {
    const graph = formatHistoryDag(
      [
        node("a", [], { groupId: "main", source: "u1" }),
        node("b", ["a"], { groupId: "main", source: "u1" }),
        node("c", ["a"], { groupId: "group:x", source: "u2", isView: true, isWrite: true }),
      ],
      { groups: [{ groupId: "main", headIds: ["b"] }, { groupId: "group:x", headIds: ["c"] }] },
    );
    expect(graph).toBe(
      [
        "○ c  add-object  u2  [组：group:x（头）, 成员：u2, 视图, 写入]",
        "│ ○ b  add-object  u1  [组：main（头）, 成员：u1]",
        "○─╯ a  add-object  u1  [组：main]",
      ].join("\n"),
    );
  });

  test("组成员按各来源最后一条记录确定归属，最后活动在异组的来源离开原组", () => {
    const graph = formatHistoryDag(
      [
        node("a", [], { groupId: "main", source: "u2" }),
        node("b", ["a"], { groupId: "main", source: "u1" }),
        node("c", ["a"], { groupId: "group:y", source: "u2" }),
      ],
      { groups: [{ groupId: "main", headIds: ["b"] }] },
    );
    // u2 最后一条记录 c 在 group:y，不再是 main 成员；成员只出现在组头节点
    expect(graph).toContain("[组：main（头）, 成员：u1]");
    expect(graph).toContain("c  add-object  u2  [组：group:y]");
    expect(graph.match(/成员：/g)).toHaveLength(1);
  });

  test("控制记录 active 为 null 时不标已撤销", () => {
    const graph = formatHistoryDag([
      node("a", [], { groupId: "main" }),
      node("b", ["a"], { groupId: "main", type: "undo", active: null }),
    ]);
    expect(graph).toBe(
      [
        "○ b  undo  s  [组：main]",
        "○ a  add-object  s  [组：main]",
      ].join("\n"),
    );
  });

  test("未携带 groupId 的节点不标组（旧调用方输出不变）", () => {
    const graph = formatHistoryDag([node("a", [])], { groups: [{ groupId: "main", headIds: ["a"] }] });
    expect(graph).toBe("○ a  add-object  s");
  });

  test("分叉支线在 base 节点行汇入主线", () => {
    // op-2 与 op-3 同从 base op-1 分叉：op-2 的支线在 op-1 行以圆角臂汇入主线，不在 op-1 下方收口
    const graph = formatHistoryDag([
      node("op-1", []),
      node("op-2", ["op-1"], { active: false }),
      node("op-3", ["op-1"], { type: "branch-group" }),
      node("op-4", ["op-3"], { isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "○ op-4  add-object  s  [视图, 写入]",
        "○ op-3  branch-group  s",
        "│ ○ op-2  add-object  s  [已撤销]",
        "○─╯ op-1  add-object  s",
      ].join("\n"),
    );
  });

  test("空历史返回空串", () => {
    expect(formatHistoryDag([])).toBe("");
  });
});

describe("formatHistoryDag 与 lazygit 的 box 字形输出一致（ground truth）", () => {
  // 用例移植自 lazygit pkg/gui/presentation/graph/graph_test.go 的 TestRenderCommitGraph；
  // 去重与自环用例（重复 hash、自指 parent）超出本 DAG 的数据契约，不移植。
  // 期望行的格式：lazygit 期望的图区文本 + 我们的标签列。
  // 注意：渲染前合并父版本按年龄升序重排（早左晚右，对齐 lazygit 在 git 提交父序下的表现），
  // 因此 parents 非年龄升序的用例期望与 lazygit 原始期望不同，为手工推导值。
  const cases = [
    {
      name: "路径可向左压实",
      commits: [["1", ["2"]], ["2", ["3", "4"]], ["4", ["3", "5"]], ["3", ["5"]], ["5", ["6"]], ["6", ["7"]]],
      expected: [
        "○ 1",
        "◎─╮ 2",
        "│ ◎─╮ 4",
        "○─│─╯ 3",
        "○─╯ 5",
        "○ 6",
      ],
    },
    {
      name: "根版本后接无关历史",
      commits: [["1", ["2"]], ["2", []], ["A", ["B"]], ["B", []]],
      expected: [
        "○ 1",
        "○ 2",
        "○ A",
        "○ B",
      ],
    },
    {
      name: "合并无关历史",
      commits: [["1", ["2", "A"]], ["2", ["3"]], ["A", []], ["3", []]],
      expected: [
        "◎─╮ 1",
        "│ ○ 2",
        "○ │ A",
        "  ○ 3",
      ],
    },
    {
      name: "压实后车道继续穿行",
      commits: [["1", ["2"]], ["2", ["3", "4"]], ["3", ["5", "4"]], ["5", ["7", "8"]], ["4", ["7"]], ["7", ["11"]]],
      expected: [
        "○ 1",
        "◎─╮ 2",
        "│ ◎─╮ 3",
        "│ │ ◎─╮ 5",
        "○─╯ │ │ 4",
        "○───╯ │ 7",
      ],
    },
    {
      name: "多条线汇入同一节点",
      commits: [["1", ["2"]], ["2", ["3", "4"]], ["3", ["5", "4"]], ["5", ["7", "8"]], ["7", ["4", "A"]], ["4", ["B"]], ["B", ["C"]]],
      expected: [
        "○ 1",
        "◎─╮ 2",
        "│ ◎─╮ 3",
        "│ │ ◎─╮ 5",
        "│ │ ◎─│─╮ 7",
        "○─┴─╯ │ │ 4",
        "○ ╭───╯ │ B",
      ],
    },
    {
      name: "多条线汇入同一节点并继续",
      commits: [["1", ["2"]], ["2", ["3", "4"]], ["3", ["5", "4"]], ["5", ["7", "8"]], ["7", ["4", "A"]], ["4", ["B"]], ["B", ["C"]], ["C", ["D"]]],
      expected: [
        "○ 1",
        "◎─╮ 2",
        "│ ◎─╮ 3",
        "│ │ ◎─╮ 5",
        "│ │ ◎─│─╮ 7",
        "○─┴─╯ │ │ 4",
        "○ ╭───╯ │ B",
        "○ │ ╭───╯ C",
      ],
    },
    {
      name: "压实后新车道与穿行车道交错",
      commits: [["1", ["2"]], ["2", ["3", "4"]], ["3", ["5", "4"]], ["5", ["7", "G"]], ["7", ["8", "A"]], ["8", ["4", "E"]], ["4", ["B"]], ["B", ["C"]], ["C", ["D"]], ["D", ["F"]]],
      expected: [
        "○ 1",
        "◎─╮ 2",
        "│ ◎─╮ 3",
        "│ │ ◎─╮ 5",
        "│ │ ◎─│─╮ 7",
        "│ │ ◎─│─│─╮ 8",
        "○─┴─╯ │ │ │ 4",
        "○ ╭───╯ │ │ B",
        "○ │ ╭───╯ │ C",
        "○ │ │ ╭───╯ D",
      ],
    },
    {
      name: "新合并车道填补穿行车道左侧空位",
      commits: [["1", ["2", "3", "4", "5"]], ["4", ["2"]], ["2", ["A"]], ["A", ["6", "B"]], ["B", ["C"]]],
      expected: [
        "◎─┬─┬─╮ 1",
        "│ ○ │ │ 4",
        "○─╯ │ │ 2",
        "◎─╮ │ │ A",
        "○ │ │ │ B",
      ],
    },
    {
      name: "节点分出与汇入共用车道",
      commits: [["1", ["2", "3"]], ["3", ["2"]], ["2", ["4", "5"]], ["4", ["6", "7"]], ["6", ["8"]]],
      expected: [
        "◎─╮ 1",
        "│ ○ 3",
        "◎─│ 2",
        "◎─│─╮ 4",
        "○ │ │ 6",
      ],
    },
  ];

  for (const { name, commits, expected } of cases) {
    test(name, () => {
      const graph = formatHistoryDag(fixtureNodes(commits));
      const lines = linesOf(graph);
      expect(lines).toHaveLength(expected.length);
      expected.forEach((prefix, index) => {
        // 标签列固定为 `<id>  add-object  s`，此处只断言图区与 id 前缀
        expect(lines[index]).toBe(`${prefix}  add-object  s`);
      });
    });
  }
});

describe("formatHistoryDag 的 branch 字形集（kitty/ghostty 私用区字符）", () => {
  // 用例移植自 lazygit 的 TestRenderCommitGraphWithBranchDrawingSymbols，
  // 经 branchLookAlikes 近似映射后与 box 形态对照。
  test("从合并版本分叉的分支", () => {
    const graph = formatHistoryDag(
      fixtureNodes([["1", ["2", "3"]], ["3", ["5"]], ["2", ["5", "4"]], ["4", ["5"]], ["5", ["6", "7"]], ["7", ["6"]], ["6", ["8"]]]),
      { symbols: "branch" },
    );
    const lines = linesOf(branchLookAlikes(graph));
    const expected = [
      "◎─╮ 1",
      "│ ○ 3",
      "◎─│─╮ 2",
      "│ │ ○ 4",
      "◎─┼─╯ 5",
      "│ ○ 7",
      "○─╯ 6",
    ];
    expect(lines).toHaveLength(expected.length);
    expected.forEach((prefix, index) => {
      expect(lines[index]).toBe(`${prefix}  add-object  s`);
    });
  });

  test("branch 字形集输出不含 box 连接字符", () => {
    const graph = formatHistoryDag(
      fixtureNodes([["1", ["2"]], ["2", ["3", "4"]], ["3", ["5", "4"]], ["5", ["7", "8"]], ["7", ["4", "A"]], ["4", ["B"]], ["B", ["C"]]]),
      { symbols: "branch" },
    );
    // 图区（标签列之前）不应出现 box 绘制区间的字符
    const graphPart = linesOf(graph).map((line) => line.split("  add-object  s")[0]).join("\n");
    expect(graphPart).not.toMatch(/[─-╿]/);
  });
});
