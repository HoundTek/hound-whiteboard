/**
 * @file 历史 DAG 文本图渲染
 * @description 将共享历史 DAG 渲染为类 lazygit 的字符图（最新版本在顶部），供 CLI 与调试台共用同一渲染入口。
 * @module kernel/hit/history-dag-text
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

/** 参与当前投影的节点字形 */
const GLYPH_ACTIVE = "●";
/** 未参与当前投影（已撤销）的节点字形 */
const GLYPH_INACTIVE = "○";
/** 多父合并版本的节点字形 */
const GLYPH_MERGE = "◆";

/**
 * 连接行方向组合到字符的映射
 * @description 方向键按 u/d/l/r 规范序拼接；每个位置由经过该处的竖直段（u/d）与水平臂（l/r）组合查表。
 * @type {Map<string, string>}
 */
const EDGE_CHARS = new Map([
  ["ud", "│"],
  ["lr", "─"],
  ["dr", "╭"],
  ["dl", "╮"],
  ["ur", "╰"],
  ["ul", "╯"],
  ["udr", "├"],
  ["udl", "┤"],
  ["ulr", "┴"],
  ["dlr", "┬"],
  ["udlr", "┼"],
]);

/** 方向键的规范顺序（u/d/l/r） */
const DIR_ORDER = "udlr";

/**
 * 取节点在已知集合内的父版本 id 列表（去重、保持原顺序）
 * @param {Object} node - 历史展示节点
 * @param {Map<string, Object>} byId - id 到节点的索引
 * @returns {string[]} 已知父版本 id 列表
 */
function knownParentIds(node, byId) {
  const seen = new Set();
  const parents = [];
  for (const id of node.parentIds ?? []) {
    if (typeof id !== "string" || !byId.has(id) || seen.has(id)) continue;
    seen.add(id);
    parents.push(id);
  }
  return parents;
}

/**
 * 以最新优先的拓扑序排列节点（子版本先于父版本）
 * @description 输入顺序（旧→新）作为决胜优先级；Kahn 从各分支尖开始，保证父版本总在子版本之后输出。
 * 理论上不该出现的环按输入倒序补在末尾，保证渲染不丢节点。
 * @param {Object[]} nodes - 历史展示节点（旧→新）
 * @returns {Object[]} 新→旧拓扑序节点
 */
function orderNewestFirst(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const priority = new Map(nodes.map((node, index) => [node.id, index]));
  const childCount = new Map(nodes.map((node) => [node.id, 0]));
  for (const node of nodes) {
    for (const parentId of knownParentIds(node, byId)) {
      childCount.set(parentId, childCount.get(parentId) + 1);
    }
  }
  const ready = new Set(
    nodes.filter((node) => childCount.get(node.id) === 0).map((node) => node.id),
  );
  const ordered = [];
  while (ready.size > 0) {
    let best = null;
    for (const id of ready) {
      if (best === null || priority.get(id) > priority.get(best)) best = id;
    }
    ready.delete(best);
    const node = byId.get(best);
    ordered.push(node);
    for (const parentId of knownParentIds(node, byId)) {
      const count = childCount.get(parentId) - 1;
      childCount.set(parentId, count);
      if (count === 0) ready.add(parentId);
    }
  }
  if (ordered.length < nodes.length) {
    const emitted = new Set(ordered.map((node) => node.id));
    for (let index = nodes.length - 1; index >= 0; index--) {
      if (!emitted.has(nodes[index].id)) ordered.push(nodes[index]);
    }
  }
  return ordered;
}

/**
 * 取节点字形：多父合并为 ◆，未参与当前投影为 ○，其余为 ●
 * @param {Object} node - 历史展示节点
 * @returns {string} 节点字形
 */
function glyphOf(node) {
  if ((node.parentIds?.length ?? 0) > 1) return GLYPH_MERGE;
  return node.active === false ? GLYPH_INACTIVE : GLYPH_ACTIVE;
}

/**
 * 渲染节点行右侧的标签文本
 * @param {Object} node - 历史展示节点
 * @param {{view: string, write: string, undone: string}} labels - 标记文案
 * @returns {string} 标签文本（id、类型、来源与状态标记）
 */
function labelOf(node, labels) {
  const marks = [];
  if (node.isView) marks.push(labels.view);
  if (node.isWrite) marks.push(labels.write);
  if (node.active === false) marks.push(labels.undone);
  const suffix = marks.length > 0 ? `  [${marks.join(", ")}]` : "";
  return `${node.id}  ${node.type ?? "?"}  ${node.source ?? "?"}${suffix}`;
}

/**
 * 去除行尾空白
 * @param {string} line - 原始行
 * @returns {string} 去除行尾空白后的行
 */
function trimLineEnd(line) {
  return line.replace(/\s+$/, "");
}

/**
 * 将方向集合渲染为连接字符
 * @param {Set<string>} dirs - 方向集合（u/d/l/r 子集）
 * @returns {string} 连接字符；空集合为空格
 */
function edgeCharOf(dirs) {
  if (dirs.size === 0) return " ";
  const key = [...DIR_ORDER].filter((dir) => dirs.has(dir)).join("");
  return EDGE_CHARS.get(key) ?? "?";
}

/**
 * 渲染一行连接行字符
 * @param {Array<?string>} columns - 节点行使用的列状态（各列等待的版本 id）
 * @param {Array<?string>} next - 推进后的列状态
 * @param {number} nodeCol - 本节点所在列
 * @param {number} parentCount - 本节点的已知父版本数
 * @param {number[]} endpoints - 水平臂的端点列（汇入列与分叉目标列）
 * @returns {string} 连接行文本
 */
function renderEdgeRow(columns, next, nodeCol, parentCount, endpoints) {
  const width = Math.max(columns.length, next.length);
  const collapsing = new Set(endpoints.filter((col) => next[col] === null || next[col] === undefined));
  const arms = new Map();
  /**
   * 给某列追加水平臂方向
   * @param {number} col - 列号
   * @param {"l"|"r"} dir - 臂方向
   * @returns {void}
   */
  const addArm = (col, dir) => {
    if (!arms.has(col)) arms.set(col, new Set());
    arms.get(col).add(dir);
  };
  for (const endpoint of endpoints) {
    if (endpoint === nodeCol) continue;
    addArm(nodeCol, endpoint > nodeCol ? "r" : "l");
    addArm(endpoint, endpoint > nodeCol ? "l" : "r");
    for (let col = Math.min(nodeCol, endpoint) + 1; col < Math.max(nodeCol, endpoint); col++) {
      addArm(col, "l");
      addArm(col, "r");
    }
  }
  const chars = [];
  for (let col = 0; col < width; col++) {
    const dirs = new Set(arms.get(col) ?? []);
    const above = columns[col] !== undefined && columns[col] !== null;
    const below = next[col] !== undefined && next[col] !== null;
    if (col === nodeCol) {
      dirs.add("u");
      if (parentCount > 0) dirs.add("d");
    } else if (collapsing.has(col)) {
      dirs.add("u");
    } else {
      if (above) dirs.add("u");
      if (below) dirs.add("d");
    }
    chars.push(edgeCharOf(dirs));
  }
  return trimLineEnd(chars.join(""));
}

/**
 * 将共享历史 DAG 渲染为类 lazygit 的字符图
 * @description 最新版本在顶部；每行一个节点，左侧为分支结构，右侧为 id、类型、来源与状态标记。
 * 节点字形：● 参与当前投影，○ 未参与（已撤销），◆ 多父合并版本。空历史返回空串，由调用方决定占位文案。
 * @param {Array<{id: string, parentIds?: string[], type?: ?string, source?: ?string, active?: boolean, isView?: boolean, isWrite?: boolean}>} nodes - 历史展示节点（旧→新，即 queryHistory().nodes）
 * @param {Object} [options={}] - 渲染选项
 * @param {{view?: string, write?: string, undone?: string}} [options.labels] - 状态标记文案（默认中文）
 * @returns {string} 多行字符图；空历史为空串
 */
function formatHistoryDag(nodes, options = {}) {
  const labels = { view: "视图", write: "写入", undone: "已撤销", ...(options.labels ?? {}) };
  if (!Array.isArray(nodes) || nodes.length === 0) return "";
  const byId = new Map();
  for (const node of nodes) {
    if (node && typeof node.id === "string") byId.set(node.id, node);
  }
  if (byId.size === 0) return "";
  const ordered = orderNewestFirst([...byId.values()]);
  const lines = [];
  /** 各列正在等待出现的版本 id（null 为空列） @type {Array<?string>} */
  let columns = [];
  for (const node of ordered) {
    const parents = knownParentIds(node, byId);
    const hitCols = [];
    for (let col = 0; col < columns.length; col++) {
      if (columns[col] === node.id) hitCols.push(col);
    }
    if (hitCols.length === 0) {
      let col = columns.indexOf(null);
      if (col === -1) {
        columns.push(node.id);
        col = columns.length - 1;
      } else {
        columns[col] = node.id;
      }
      hitCols.push(col);
    }
    const nodeCol = hitCols[0];
    const collapsing = hitCols.slice(1);

    const row = columns.map((expected, col) => {
      if (col === nodeCol) return glyphOf(node);
      return expected === null ? " " : "│";
    });
    lines.push(`${trimLineEnd(row.join(""))} ${labelOf(node, labels)}`);

    const next = [...columns];
    for (const col of collapsing) next[col] = null;
    next[nodeCol] = parents.length > 0 ? parents[0] : null;
    const forkTargets = [];
    for (const parentId of parents.slice(1)) {
      const existing = next.indexOf(parentId);
      if (existing !== -1) {
        forkTargets.push(existing);
        continue;
      }
      let col = next.indexOf(null, nodeCol + 1);
      if (col === -1) col = next.indexOf(null);
      if (col === -1) {
        next.push(parentId);
        col = next.length - 1;
      } else {
        next[col] = parentId;
      }
      forkTargets.push(col);
    }

    const endpoints = [...collapsing, ...forkTargets];
    if (endpoints.length > 0) {
      lines.push(renderEdgeRow(columns, next, nodeCol, parents.length, endpoints));
    }
    while (next.length > 0 && next[next.length - 1] === null) next.pop();
    columns = next;
  }
  return lines.join("\n");
}

export { formatHistoryDag };
