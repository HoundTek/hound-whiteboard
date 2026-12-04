/**
 * @file 历史图终端字形探测
 * @description 按终端能力为 history graph 选择字形集：box-drawing 字符或 kitty/ghostty 私用区平滑分支字符。
 * @module cli/graph-symbols
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

/**
 * 能自行绘制分支字形（U+F5D0–U+F60D）的终端与最低版本（对齐 lazygit 的 terminalsWithBranchDrawingSymbols）
 * @type {Object<string, number[]>}
 */
const BRANCH_SYMBOL_MIN_VERSIONS = {
  kitty: [0, 36, 2],
  ghostty: [1, 0, 0],
};

/**
 * 解析版本号开头的点分数字段（对齐 lazygit 的 versionNumbers）
 * @description 非数字开头的字段截断解析，如 "1.3.0-dev+abc" 解析为 [1, 3, 0]。
 * @param {string} text - 版本字符串
 * @returns {number[]} 数字字段
 */
function versionNumbers(text) {
  const numbers = [];
  for (const part of String(text).split(".")) {
    const match = part.match(/^\d+/);
    if (match === null) break;
    numbers.push(Number.parseInt(match[0], 10));
  }
  return numbers;
}

/**
 * 逐字段比较两个版本数组（对齐 Go slices.Compare 的字典序）
 * @param {number[]} a - 版本 a
 * @param {number[]} b - 版本 b
 * @returns {number} a < b 为负，相等为 0，a > b 为正
 */
function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * 为 history graph 选择字形集
 * @description HWB_GRAPH_SYMBOLS=box|branch 可强制覆盖。否则按 TERM_PROGRAM/TERM_PROGRAM_VERSION
 * 识别支持私用区分支字形的终端（对齐 lazygit 的 TerminalDrawsBranchDrawingSymbols）；
 * kitty 不设置 TERM_PROGRAM，用 KITTY_WINDOW_ID 或 TERM=xterm-kitty 兜底识别
 * （分支字形自 kitty 0.36.2 起支持，无版本来源时按支持处理，旧版 kitty 可用 HWB_GRAPH_SYMBOLS=box 回退）。
 * 无法确认终端能力时返回 box。
 * @param {Object} [env=process.env] - 环境变量
 * @returns {"box"|"branch"} 字形集
 */
function detectGraphSymbols(env = process.env) {
  const override = typeof env.HWB_GRAPH_SYMBOLS === "string"
    ? env.HWB_GRAPH_SYMBOLS.trim().toLowerCase()
    : "";
  if (override === "box" || override === "branch") return override;
  let name = typeof env.TERM_PROGRAM === "string" ? env.TERM_PROGRAM.toLowerCase() : "";
  if (name === "") {
    if (typeof env.KITTY_WINDOW_ID === "string" && env.KITTY_WINDOW_ID !== "") name = "kitty";
    else if (typeof env.TERM === "string" && env.TERM.includes("kitty")) name = "kitty";
    else if (typeof env.GHOSTTY_RESOURCES_DIR === "string" && env.GHOSTTY_RESOURCES_DIR !== "") name = "ghostty";
  }
  const minVersion = BRANCH_SYMBOL_MIN_VERSIONS[name];
  if (minVersion === undefined) return "box";
  const version = versionNumbers(
    typeof env.TERM_PROGRAM_VERSION === "string" ? env.TERM_PROGRAM_VERSION : "",
  );
  // kitty 不经环境变量上报版本：识别到 kitty 即视为支持；其余终端必须有版本且达标
  if (version.length === 0) return name === "kitty" ? "branch" : "box";
  return compareVersions(version, minVersion) >= 0 ? "branch" : "box";
}

export { detectGraphSymbols };
