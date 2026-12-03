/**
 * @file 历史 DAG 文本图渲染测试
 * @description 验证 formatHistoryDag 的拓扑排序、节点字形、状态标记与分支连接行渲染。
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

describe("formatHistoryDag", () => {
  test("线性历史按新到旧渲染为单列竖线", () => {
    const graph = formatHistoryDag([
      node("s/op-1", []),
      node("s/op-2", ["s/op-1"]),
      node("s/op-3", ["s/op-2"], { isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "● s/op-3  add-object  s  [视图, 写入]",
        "● s/op-2  add-object  s",
        "● s/op-1  add-object  s",
      ].join("\n"),
    );
  });

  test("未参与当前投影的节点渲染为 ○ 并标 [已撤销]", () => {
    const graph = formatHistoryDag([
      node("s/op-1", []),
      node("s/op-2", ["s/op-1"], { active: false }),
      node("s/op-3", ["s/op-2"], { type: "undo", isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "● s/op-3  undo  s  [视图, 写入]",
        "○ s/op-2  add-object  s  [已撤销]",
        "● s/op-1  add-object  s",
      ].join("\n"),
    );
  });

  test("分叉与合并渲染多列结构与连接行", () => {
    const graph = formatHistoryDag([
      node("a", []),
      node("b", ["a"]),
      node("c", ["a"]),
      node("m", ["b", "c"], { type: "merge-version", isView: true, isWrite: true }),
    ]);
    expect(graph).toBe(
      [
        "◆ m  merge-version  s  [视图, 写入]",
        "├╮",
        "│● c  add-object  s",
        "●│ b  add-object  s",
        "●│ a  add-object  s",
        "╰╯",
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
        "◆ m  merge-version  s",
        "├╮",
        "│● d  add-object  s",
        "││● c  add-object  s",
        "●││ b  add-object  s",
        "●││ a  add-object  s",
        "╰┴╯",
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
        "● b  add-object  s",
        "● c  add-object  s",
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

  test("空历史返回空串", () => {
    expect(formatHistoryDag([])).toBe("");
  });
});
