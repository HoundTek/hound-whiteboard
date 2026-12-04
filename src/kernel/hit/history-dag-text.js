/**
 * @file 历史 DAG 文本图渲染
 * @description 将共享历史 DAG 渲染为类 lazygit 的字符图（最新版本在顶部），供 CLI 与调试台共用同一渲染入口。
 * @module kernel/hit/history-dag-text
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

/**
 * 图区字形集
 * @description box：通用 box-drawing 字符（○ 普通版本、◎ 合并版本，对齐 lazygit 的 CommitSymbol/MergeSymbol）；
 * branch：kitty/ghostty 私用区平滑分支字符（U+F5D0–U+F60D，终端自行绘制，空心圆普通版本、实心圆合并版本）。
 * @enum {string}
 */
const SYMBOLS_BOX = "box";
const SYMBOLS_BRANCH = "branch";

/**
 * 车道竖线在格子内的走向
 * @description 数值供字符表索引；借道水平臂时竖线向臂的方向弯曲，branch 字形集需要区分弯曲方向。
 * @enum {number}
 */
const LINE_NONE = 0;
const LINE_STRAIGHT = 1;
const LINE_TO_LEFT = 2;
const LINE_TO_RIGHT = 3;

/** box 字形集的普通版本节点字符（对齐 lazygit 的 CommitSymbol） */
const BOX_COMMIT_SYMBOL = "○";
/** box 字形集的合并版本节点字符（对齐 lazygit 的 MergeSymbol） */
const BOX_MERGE_SYMBOL = "◎";

/** branch 字形集的水平线字符（对齐 lazygit 的 branchDrawingHorizontal） */
const BRANCH_HORIZONTAL = "\uf5d0";

/**
 * branch 字形集的连接格字符表（对齐 lazygit 的 branchDrawingConnections）
 * @description 键为 `${up},${down},${horizontal}`（up/down 为 LINE_* 走向，horizontal 为 0/1）；
 * 私用区字符能表达「竖线向某侧弯曲」与「水平线从竖线前穿过」等 box 字符无法表达的组合。
 * @type {Map<string, string>}
 */
const BRANCH_CONNECTION_CHARS = new Map([
  [`${LINE_NONE},${LINE_NONE},0`, " "],
  [`${LINE_NONE},${LINE_NONE},1`, "\uf5d0"],
  [`${LINE_STRAIGHT},${LINE_STRAIGHT},0`, "\uf5d1"],
  [`${LINE_STRAIGHT},${LINE_STRAIGHT},1`, "\uf5d1"],
  [`${LINE_TO_LEFT},${LINE_NONE},0`, "\uf5d9"],
  [`${LINE_TO_RIGHT},${LINE_NONE},0`, "\uf5d8"],
  [`${LINE_NONE},${LINE_TO_LEFT},0`, "\uf5d7"],
  [`${LINE_NONE},${LINE_TO_RIGHT},0`, "\uf5d6"],
  [`${LINE_TO_LEFT},${LINE_NONE},1`, "\uf5e3"], // ╯ on ─
  [`${LINE_TO_RIGHT},${LINE_NONE},1`, "\uf5e4"], // ╰ on ─
  [`${LINE_NONE},${LINE_TO_LEFT},1`, "\uf5e0"], // ╮ on ─
  [`${LINE_NONE},${LINE_TO_RIGHT},1`, "\uf5e1"], // ╭ on ─
  [`${LINE_TO_LEFT},${LINE_TO_LEFT},0`, "\uf5df"], // ╯ and ╮
  [`${LINE_TO_RIGHT},${LINE_TO_RIGHT},0`, "\uf5dc"], // ╰ and ╭
  [`${LINE_TO_LEFT},${LINE_TO_LEFT},1`, "\uf5e8"], // ╯ and ╮ on ─
  [`${LINE_TO_RIGHT},${LINE_TO_RIGHT},1`, "\uf5e9"], // ╰ and ╭ on ─
  [`${LINE_TO_LEFT},${LINE_TO_RIGHT},1`, "\uf5ec"], // ╯ and ╭ on ─
  [`${LINE_TO_RIGHT},${LINE_TO_LEFT},1`, "\uf5ed"], // ╰ and ╮ on ─
]);

/**
 * branch 字形集的节点字符表（对齐 lazygit 的 branchDrawingCommitSymbols）
 * @description 键为 `${up},${down},${left},${right}`（各边是否有连线，0/1），值为 [普通版本, 合并版本] 字符；
 * 空心圆为普通版本、实心圆为合并版本，字符自带接入线。
 * @type {Map<string, [string, string]>}
 */
const BRANCH_NODE_CHARS = new Map([
  ["0,0,0,0", ["\uf5ef", "\uf5ee"]],
  ["0,0,0,1", ["\uf5f1", "\uf5f0"]],
  ["0,0,1,0", ["\uf5f3", "\uf5f2"]],
  ["0,0,1,1", ["\uf5f5", "\uf5f4"]],
  ["0,1,0,0", ["\uf5f7", "\uf5f6"]],
  ["1,0,0,0", ["\uf5f9", "\uf5f8"]],
  ["1,1,0,0", ["\uf5fb", "\uf5fa"]],
  ["0,1,0,1", ["\uf5fd", "\uf5fc"]],
  ["0,1,1,0", ["\uf5ff", "\uf5fe"]],
  ["1,0,0,1", ["\uf601", "\uf600"]],
  ["1,0,1,0", ["\uf603", "\uf602"]],
  ["1,1,0,1", ["\uf605", "\uf604"]],
  ["1,1,1,0", ["\uf607", "\uf606"]],
  ["0,1,1,1", ["\uf609", "\uf608"]],
  ["1,0,1,1", ["\uf60b", "\uf60a"]],
  ["1,1,1,1", ["\uf60d", "\uf60c"]],
]);

/**
 * 管道类型：汇入本行节点 / 从本行节点分出 / 原样穿过本行
 * @description 数值顺序用于同位置管道的稳定排序（TERMINATES < STARTS < CONTINUES）。
 * @enum {number}
 */
const PIPE_TERMINATES = 0;
const PIPE_STARTS = 1;
const PIPE_CONTINUES = 2;

/**
 * 状态标记文案默认值
 * @description group/groupHead 中的 `{name}` 由组名替换；
 * members 中的 `{names}` 由组成员列表替换（按各来源最后一条写入记录确定归属），仅追加在组 frontier 头节点上。
 * @type {{view: string, write: string, undone: string, group: string, groupHead: string, members: string}}
 */
const DEFAULT_LABELS = Object.freeze({
  view: "视图",
  write: "写入",
  undone: "已撤销",
  group: "组：{name}",
  groupHead: "组：{name}（头）",
  members: "成员：{names}",
});

/**
 * 取节点在已知集合内的父版本 id 列表（去重、保持原顺序）
 * @description 仅供拓扑排序使用：未知父版本没有对应节点行，不参与排序。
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
 * 取节点声明的父版本 id 列表（去重、保持原顺序）
 * @description 不过滤未知 id：父版本不在节点集内时其车道悬空垂到底部，与 lazygit 渲染截断历史的行为一致。
 * @param {Object} node - 历史展示节点
 * @returns {string[]} 父版本 id 列表
 */
function declaredParentIds(node) {
  const seen = new Set();
  const parents = [];
  for (const id of node.parentIds ?? []) {
    if (typeof id !== "string" || seen.has(id)) continue;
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
 * 管道另一端相对本端的方向（对齐 lazygit 的 lineTowards）
 * @param {number} pos - 本端车道位置
 * @param {number} otherPos - 另一端车道位置
 * @returns {number} LINE_* 走向
 */
function lineTowards(pos, otherPos) {
  if (otherPos < pos) return LINE_TO_LEFT;
  if (otherPos > pos) return LINE_TO_RIGHT;
  return LINE_STRAIGHT;
}

/**
 * 渲染节点行右侧的标签文本
 * @param {Object} node - 历史展示节点
 * @param {{view: string, write: string, undone: string, group: string, groupHead: string, members: string}} labels - 标记文案
 * @param {Map<string, Set<string>>} headIdsByGroup - 组 id 到 frontier 头节点 id 集合的索引
 * @param {Map<string, Set<string>>} membersByGroup - 组 id 到组成员（写入来源）集合的索引
 * @returns {string} 标签文本（id、类型、来源与状态标记）
 */
function labelOf(node, labels, headIdsByGroup, membersByGroup) {
  const marks = [];
  if (typeof node.groupId === "string" && node.groupId !== "") {
    const isHead = headIdsByGroup.get(node.groupId)?.has(node.id) === true;
    marks.push((isHead ? labels.groupHead : labels.group).replace("{name}", node.groupId));
    if (isHead) {
      const members = [...(membersByGroup.get(node.groupId) ?? [])].sort();
      if (members.length > 0) {
        marks.push(labels.members.replace("{names}", members.join(", ")));
      }
    }
  }
  if (node.isView) marks.push(labels.view);
  if (node.isWrite) marks.push(labels.write);
  if (node.active === false) marks.push(labels.undone);
  const suffix = marks.length > 0 ? `  [${marks.join(", ")}]` : "";
  return `${node.id}  ${node.type ?? "?"}  ${node.source ?? "-"}${suffix}`;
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
 * 推进车道管道到下一个节点（对齐 lazygit 的 getNextPipes）
 * @description 每个管道是「本行 fromPos → 下一行 toPos」的一段线，水平移动画在本行。
 * 汇入本节点的管道 TERMINATES（汇合臂画在节点行）；节点到各父版本分出 STARTS 管道；
 * 其余管道 CONTINUES 并向左压实填充空位，保持图窄。
 * 合并行的车道顺序对齐 lazygit：父版本按年龄升序排列（较早的分支在左、直行；较晚的分支在右、分出水平臂），
 * 与持久化的 parentIds 顺序（字典序）无关；未知父版本排在最后。
 * @param {Array<{fromId: ?string, toId: ?string, fromPos: number, toPos: number, kind: number}>} prevPipes - 上一行推进后的管道
 * @param {Object} node - 本行节点
 * @param {Map<string, number>} ageRank - id 到年龄序位的索引（越小越早）
 * @returns {{pipes: Array<Object>, commitPos: number}} 推进后的管道与节点所在位置
 */
function advancePipes(prevPipes, node, ageRank) {
  // 父版本按年龄升序（早左晚右）；不在节点集内的未知父版本排最后，保持声明顺序
  const parents = declaredParentIds(node);
  if (parents.length > 1) {
    parents.sort((a, b) => (ageRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (ageRank.get(b) ?? Number.MAX_SAFE_INTEGER));
  }
  // 汇入上一行的管道与根版本向下的空挂管道不带入本行
  const current = prevPipes.filter((pipe) => pipe.kind !== PIPE_TERMINATES && pipe.toId !== null);

  let maxPos = -1;
  for (const pipe of current) maxPos = Math.max(maxPos, pipe.toPos);
  // 节点优先落在等待它的第一个车道上，否则排到最右
  let pos = maxPos + 1;
  for (const pipe of current) {
    if (pipe.toId === node.id) {
      pos = pipe.toPos;
      break;
    }
  }

  /** @type {Set<number>} 本行已被管道端点占用的位置 */
  const taken = new Set();
  /** @type {Set<number>} 本行已被管道线经过的位置 */
  const traversed = new Set();
  /** @type {Set<number>} 穿行管道的原位置（新管道端点不可落在此处） */
  const continuingFrom = new Set();
  for (const pipe of current) {
    if (pipe.toId !== node.id) continuingFrom.add(pipe.toPos);
  }

  const newPipes = [];
  // 节点自身管道：连向第一父版本；根版本 toId 为 null，不画下行线
  newPipes.push({
    fromId: node.id,
    toId: parents.length > 0 ? parents[0] : null,
    fromPos: pos,
    toPos: pos,
    kind: PIPE_STARTS,
  });

  /**
   * 标记一段水平移动经过的位置并占用终点
   * @param {number} from - 起点位置
   * @param {number} to - 终点位置
   * @returns {void}
   */
  const traverse = (from, to) => {
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) traversed.add(i);
    taken.add(to);
  };
  /** @returns {number} 穿行管道可移动到的最左空位 */
  const nextContinuingPos = () => {
    let i = 0;
    while (traversed.has(i)) i++;
    return i;
  };
  /** @returns {number} 新管道端点可用的最左位置 */
  const nextNewPos = () => {
    let i = 0;
    while (taken.has(i) || continuingFrom.has(i)) i++;
    return i;
  };

  for (const pipe of current) {
    if (pipe.toId === node.id) {
      // 汇入本节点：汇合臂从原车道画到节点位置
      newPipes.push({ fromId: pipe.fromId, toId: pipe.toId, fromPos: pipe.toPos, toPos: pos, kind: PIPE_TERMINATES });
      traverse(pipe.toPos, pos);
    } else if (pipe.toPos < pos) {
      // 节点左侧的穿行管道：向左压实
      const available = nextContinuingPos();
      newPipes.push({ fromId: pipe.fromId, toId: pipe.toId, fromPos: pipe.toPos, toPos: available, kind: PIPE_CONTINUES });
      traverse(pipe.toPos, available);
    }
  }

  // 额外父版本（合并来源）从节点位置分出新车道
  for (const parentId of parents.slice(1)) {
    const available = nextNewPos();
    newPipes.push({ fromId: node.id, toId: parentId, fromPos: pos, toPos: available, kind: PIPE_STARTS });
    taken.add(available);
  }

  for (const pipe of current) {
    if (pipe.toId === node.id || pipe.toPos <= pos) continue;
    // 节点右侧的穿行管道：尽量向左填空位
    let last = pipe.toPos;
    for (let i = pipe.toPos; i > pos; i--) {
      if (taken.has(i) || traversed.has(i)) break;
      last = i;
    }
    newPipes.push({ fromId: pipe.fromId, toId: pipe.toId, fromPos: pipe.toPos, toPos: last, kind: PIPE_CONTINUES });
    traverse(pipe.toPos, last);
  }

  newPipes.sort((a, b) => (a.toPos - b.toPos) || (a.kind - b.kind));
  return { pipes: newPipes, commitPos: pos };
}

/**
 * 车道格子转两个字符（对齐 lazygit 的 getBoxDrawingChars）
 * @description 每个车道占两字符宽：第一字符承载竖线与转角，第二字符承载向右延伸的水平臂。
 * @param {boolean} up - 上边有连线
 * @param {boolean} down - 下边有连线
 * @param {boolean} left - 左边有连线
 * @param {boolean} right - 右边有连线
 * @returns {[string, string]} 两个字符
 */
function cellChars(up, down, left, right) {
  if (up && down) return ["│", right ? "─" : " "];
  if (up) {
    if (left && right) return ["┴", "─"];
    if (left) return ["╯", " "];
    if (right) return ["╰", "─"];
    return ["╵", " "];
  }
  if (down) {
    if (left && right) return ["┬", "─"];
    if (left) return ["╮", " "];
    if (right) return ["╭", "─"];
    return ["╷", " "];
  }
  if (left && right) return ["─", "─"];
  if (left) return ["─", " "];
  if (right) return ["╶", "─"];
  return [" ", " "];
}

/**
 * 渲染节点格的两个字符
 * @description box 字形集为 ○/◎（对齐 lazygit 的 CommitSymbol/MergeSymbol）；
 * branch 字形集按四边连线查空心圆/实心圆私用区字符。
 * @param {{up: number, down: number, left: boolean, right: boolean}} cell - 车道格子
 * @param {boolean} isMerge - 是否多父合并版本
 * @param {string} symbols - 字形集（SYMBOLS_BOX / SYMBOLS_BRANCH）
 * @returns {[string, string]} 两个字符
 */
function nodeCellChars(cell, isMerge, symbols) {
  if (symbols === SYMBOLS_BRANCH) {
    const key = `${cell.up !== LINE_NONE ? 1 : 0},${cell.down !== LINE_NONE ? 1 : 0},${cell.left ? 1 : 0},${cell.right ? 1 : 0}`;
    const pair = BRANCH_NODE_CHARS.get(key);
    return [isMerge ? pair[1] : pair[0], cell.right ? BRANCH_HORIZONTAL : " "];
  }
  const [, second] = cellChars(cell.up !== LINE_NONE, cell.down !== LINE_NONE, cell.left, cell.right);
  return [isMerge ? BOX_MERGE_SYMBOL : BOX_COMMIT_SYMBOL, second];
}

/**
 * 渲染连接格的两个字符
 * @description branch 字形集查连接格字符表，未覆盖的组合回退到 box 字符（对齐 lazygit 的兜底分支）。
 * @param {{up: number, down: number, left: boolean, right: boolean, horizontal: boolean}} cell - 车道格子
 * @param {string} symbols - 字形集（SYMBOLS_BOX / SYMBOLS_BRANCH）
 * @returns {[string, string]} 两个字符
 */
function connectionCellChars(cell, symbols) {
  if (symbols === SYMBOLS_BRANCH) {
    const second = cell.right ? BRANCH_HORIZONTAL : " ";
    const branchChar = BRANCH_CONNECTION_CHARS.get(`${cell.up},${cell.down},${cell.horizontal ? 1 : 0}`);
    if (branchChar !== undefined) return [branchChar, second];
    return [cellChars(cell.up !== LINE_NONE, cell.down !== LINE_NONE, cell.left, cell.right)[0], second];
  }
  return cellChars(cell.up !== LINE_NONE, cell.down !== LINE_NONE, cell.left, cell.right);
}

/**
 * 渲染一个节点行的图区文本（对齐 lazygit 的 renderPipeSet）
 * @description 先画从本节点分出的管道，再画汇入与穿行的管道；
 * 垂直汇入本节点的管道只记上行线，根版本向下的空挂管道不画下行线。
 * 节点字形由管道结构决定：分出多条下行管道的节点为合并版本（◎/实心圆），其余为普通版本（○/空心圆）。
 * @param {Array<{fromId: ?string, toId: ?string, fromPos: number, toPos: number, kind: number}>} pipes - 本行推进后的管道
 * @param {number} commitPos - 节点所在位置
 * @param {string} symbols - 字形集（SYMBOLS_BOX / SYMBOLS_BRANCH）
 * @returns {string} 图区文本（不含标签）
 */
function renderPipeRow(pipes, commitPos, symbols) {
  let maxPos = 0;
  let startCount = 0;
  for (const pipe of pipes) {
    if (pipe.kind === PIPE_STARTS) startCount++;
    maxPos = Math.max(maxPos, pipe.fromPos, pipe.toPos);
  }
  const cells = [];
  for (let i = 0; i <= maxPos; i++) {
    cells.push({ up: LINE_NONE, down: LINE_NONE, left: false, right: false, horizontal: false });
  }

  /**
   * 把一条管道画进车道格子
   * @param {{toId: ?string, fromPos: number, toPos: number, kind: number}} pipe - 管道
   * @returns {void}
   */
  const renderPipe = (pipe) => {
    const left = Math.min(pipe.fromPos, pipe.toPos);
    const right = Math.max(pipe.fromPos, pipe.toPos);
    if (left !== right) {
      for (let i = left + 1; i < right; i++) {
        cells[i].left = true;
        cells[i].right = true;
        cells[i].horizontal = true;
      }
      cells[left].right = true;
      cells[right].left = true;
    }
    if (pipe.kind === PIPE_STARTS || pipe.kind === PIPE_CONTINUES) {
      cells[pipe.toPos].down = lineTowards(pipe.toPos, pipe.fromPos);
    }
    if (pipe.kind === PIPE_TERMINATES || pipe.kind === PIPE_CONTINUES) {
      cells[pipe.fromPos].up = lineTowards(pipe.fromPos, pipe.toPos);
    }
  };

  for (const pipe of pipes) {
    if (pipe.kind === PIPE_STARTS) renderPipe(pipe);
  }
  for (const pipe of pipes) {
    if (pipe.kind === PIPE_STARTS) continue;
    if (pipe.kind === PIPE_TERMINATES && pipe.fromPos === commitPos && pipe.toPos === commitPos) {
      // 垂直汇入本节点的管道只记上行线；引导首节点的人工管道上方没有更晚的节点，不画线
      if (pipe.fromId !== null) cells[commitPos].up = LINE_STRAIGHT;
      continue;
    }
    renderPipe(pipe);
  }
  // 根版本向下的空挂管道不画下行线（下方没有更早的节点）
  for (const pipe of pipes) {
    if (pipe.kind === PIPE_STARTS && pipe.toId === null) cells[pipe.toPos].down = LINE_NONE;
  }

  const isMerge = startCount > 1;
  const parts = [];
  for (let i = 0; i <= maxPos; i++) {
    const [first, second] = i === commitPos
      ? nodeCellChars(cells[i], isMerge, symbols)
      : connectionCellChars(cells[i], symbols);
    parts.push(first, second);
  }
  return trimLineEnd(parts.join(""));
}

/**
 * 将共享历史 DAG 渲染为类 lazygit 的字符图
 * @description 最新版本在顶部；每行一个节点，左侧为分支结构，右侧为 id、类型、来源与状态标记。
 * 车道按 lazygit 的管道模型绘制：每个车道两字符宽，汇合臂与分叉臂直接画在节点行上，
 * 转角用圆角字符（╭╮╰╯），穿行车道逐行向左压实。
 * 节点字形由管道结构决定（对齐 lazygit）：分出多条下行管道的多父合并版本为 ◎，其余版本为 ○；
 * 被 Undo 的白板操作不以字形区分，由 [已撤销] 标记表达。空历史返回空串，由调用方决定占位文案。
 * 合并行的父版本按年龄升序排列（较早的分支在左直行、较晚的在右分出水平臂），
 * 与持久化的 parentIds 顺序无关，仅影响图形展示。
 * options.symbols 为 branch 时改用 kitty/ghostty 私用区平滑分支字符（空心圆/实心圆节点、线条直接接入圆圈），
 * 仅支持该字符集的终端可自行绘制的环境传入，其余环境保持 box。
 * 所有版本（含其他 follow group 的分支）一律入图，不按当前跟随组过滤；
 * 节点携带 groupId 时追加组标记：组成员标组名，组 frontier 头节点标头并在其后列出组成员
 * （按各来源最后一条写入记录确定当前归属；由 nodes 的 source 归集，不写记录的跟随者不可见，非实时在线名单）。
 * groupId 缺省（未携带）时不标组，保持旧调用方输出不变。
 * @param {Array<{id: string, parentIds?: string[], type?: ?string, source?: ?string, groupId?: string, active?: boolean|null, isView?: boolean, isWrite?: boolean}>} nodes - 历史展示节点（旧→新，即 queryHistory().nodes）
 * @param {Object} [options={}] - 渲染选项
 * @param {{view?: string, write?: string, undone?: string, group?: string, groupHead?: string, members?: string}} [options.labels] - 状态标记文案（默认中文；group/groupHead 中 `{name}` 为组名占位，members 中 `{names}` 为成员列表占位）
 * @param {Array<{groupId: string, headIds?: string[]}>} [options.groups] - follow group 快照（queryGroups() 结果），用于标记组 frontier 头节点
 * @param {string} [options.symbols="box"] - 字形集："box" 为 box-drawing 字符，"branch" 为 kitty/ghostty 私用区平滑分支字符
 * @returns {string} 多行字符图；空历史为空串
 */
function formatHistoryDag(nodes, options = {}) {
  const labels = { ...DEFAULT_LABELS, ...(options.labels ?? {}) };
  const symbols = options.symbols === SYMBOLS_BRANCH ? SYMBOLS_BRANCH : SYMBOLS_BOX;
  const headIdsByGroup = new Map();
  for (const group of options.groups ?? []) {
    if (group && typeof group.groupId === "string") {
      headIdsByGroup.set(group.groupId, new Set(group.headIds ?? []));
    }
  }
  if (!Array.isArray(nodes) || nodes.length === 0) return "";
  const byId = new Map();
  // 按各来源的最后一条记录确定其当前组归属：nodes 为旧→新序，遍历即得最后活动
  const lastGroupBySource = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== "string") continue;
    byId.set(node.id, node);
    if (typeof node.source === "string" && node.source !== "" &&
        typeof node.groupId === "string" && node.groupId !== "") {
      lastGroupBySource.set(node.source, node.groupId);
    }
  }
  const membersByGroup = new Map();
  for (const [source, groupId] of lastGroupBySource) {
    if (typeof groupId !== "string" || groupId === "") continue;
    if (!membersByGroup.has(groupId)) membersByGroup.set(groupId, new Set());
    membersByGroup.get(groupId).add(source);
  }
  if (byId.size === 0) return "";
  // 年龄序位：nodes 为旧→新序，下标越小越早；用于合并行按分支年龄排车道（早左晚右）
  const ageRank = new Map([...byId.keys()].map((id, index) => [id, index]));
  const ordered = orderNewestFirst([...byId.values()]);
  const lines = [];
  /** 上一行推进后的车道管道 @type {Array<{fromId: ?string, toId: ?string, fromPos: number, toPos: number, kind: number}>} */
  let pipes = [];
  // 首个人工引导管道（对齐 lazygit 的 START 管道）：保证首节点落在 0 位且不画上行线
  if (ordered.length > 0) {
    pipes.push({ fromId: null, toId: ordered[0].id, fromPos: 0, toPos: 0, kind: PIPE_STARTS });
  }
  for (const node of ordered) {
    const advanced = advancePipes(pipes, node, ageRank);
    const graph = renderPipeRow(advanced.pipes, advanced.commitPos, symbols);
    lines.push(`${graph} ${labelOf(node, labels, headIdsByGroup, membersByGroup)}`);
    pipes = advanced.pipes;
  }
  return lines.join("\n");
}

export { formatHistoryDag };
