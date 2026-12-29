/**
 * @file CLI 参数解析与输出工具
 * @description 提供宽松 JSON 解析、坐标/矩阵/矩形规整、stdin 与文件读取以及结果格式化输出。
 * @module cli/commands/parse
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import { resolveBoardPath } from "../board-path.js";
import { t } from "../i18n.js";
import { usageError } from "../errors.js";

/**
 * 宽松化 JSON 文本：单引号转双引号、裸属性名补引号、裸字符串值补引号
 * @param {string} text - 原始文本
 * @returns {string} 宽松化后的文本
 *
 * @description
 * PowerShell 传参会吃掉内嵌双引号（如 `"#000"` 变成裸 token `#000`），故值位置上
 * 的裸 token（`#` 开头或字母开头，非 true/false/null）也补引号；数字、布尔、null、
 * 已带引号的字符串与嵌套结构不受影响。
 */
function relaxJsonText(text) {
  let relaxed = text.replace(/'/g, '"');
  relaxed = relaxed.replace(/([{,]\s*)([a-zA-Z_$][\w$]*)(\s*:)/g, '$1"$2"$3');
  relaxed = relaxed.replace(
    /([:\[,]\s*)(#[0-9a-fA-F]{3,8}|[a-zA-Z_$][\w$-]*)(\s*[,}\]])/g,
    (match, prefix, value, suffix) => {
      if (value === "true" || value === "false" || value === "null") {
        return match;
      }
      return `${prefix}"${value}"${suffix}`;
    },
  );
  return relaxed;
}

/**
 * 宽松解析 JSON：先试严格解析；失败则宽松化后重试
 * @param {string} text - 待解析文本
 * @returns {Object} 解析结果
 *
 * @description
 * PowerShell/cmd 手写 JSON 转义繁琐，宽松模式兼容 `'{radius: 20}'`、`{'a':1}`、
 * `{color: #000}`（引号被 shell 吃掉）这类写法。复杂结构仍建议写标准 JSON 或用 --data @文件。
 */
function parseLenientJson(text, flagName = "--data") {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(relaxJsonText(text));
    } catch (error) {
      throw usageError(
        t("err.invalidJson", { flag: flagName, message: error.message }),
      );
    }
  }
}

/**
 * 解析 --data 参数：@ 前缀从文件读取，否则按（宽松）JSON 解析
 * @param {string} dataText - --data 参数值（必传：对象数据无默认值）
 * @returns {Promise<Object>} 数据
 */
async function parseDataArgument(dataText) {
  if (typeof dataText !== "string" || dataText === "") {
    throw usageError(t("err.addNeedData"));
  }
  if (dataText.startsWith("@")) {
    const filePath = resolveBoardPath(dataText.slice(1));
    const text = await fs.readFile(filePath, "utf-8");
    return parseLenientJson(text);
  }
  return parseLenientJson(dataText);
}

/**
 * 解析位置参数
 * @param {string} [text] - "x,y" 形式的坐标文本
 * @returns {{x: number, y: number}} 位置（未提供时为原点）
 */
function parsePosition(text) {
  if (typeof text !== "string") return { x: 0, y: 0 };
  return parsePair(text, t("label.position"));
}

/**
 * 读取 stdin 全部文本
 * @returns {Promise<string>} 文本
 */
async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * 读取 JSON 文件并宽松解析
 * @param {string} filePath - 文件路径（支持 ~ 展开）
 * @param {string} flagName - 错误提示用的标志名
 * @returns {Promise<*>} 解析结果
 */
async function readJsonFile(filePath, flagName) {
  const resolved = resolveBoardPath(filePath);
  const text = await fs.readFile(resolved, "utf-8");
  return parseLenientJson(text, flagName);
}

/**
 * 读取 JSON 输入：`-` 读 stdin，其余读文件
 * @param {string} filePath - 文件路径或 `-`（stdin）
 * @param {string} flagName - 错误提示用的标志名
 * @returns {Promise<*>} 解析结果
 */
async function readJsonInput(filePath, flagName) {
  return filePath === "-"
    ? parseLenientJson(await readStdinText(), flagName)
    : readJsonFile(filePath, flagName);
}

/**
 * 归一化位置值（对象 / 数组 / "x,y" 文本）
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {{x: number, y: number}} 位置
 */
function normalizePosition(value, name) {
  if (Array.isArray(value)) {
    return parsePair(value.join(","), name);
  }
  if (typeof value === "string") {
    return parsePair(value, name);
  }
  if (value !== null && typeof value === "object") {
    const x = Number(value.x);
    const y = Number(value.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  throw usageError(
    t("err.invalidPair", { name, text: JSON.stringify(value) }),
  );
}

/**
 * 归一化矩阵值（对象 / 数组 / "a,b,c,d" 文本）
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {{a: number, b: number, c: number, d: number}} 矩阵
 */
function normalizeMatrix(value, name) {
  if (Array.isArray(value)) {
    return parseMatrix(value.join(","), name);
  }
  if (typeof value === "string") {
    return parseMatrix(value, name);
  }
  if (value !== null && typeof value === "object") {
    const a = Number(value.a);
    const b = Number(value.b);
    const c = Number(value.c);
    const d = Number(value.d);
    if ([a, b, c, d].every(Number.isFinite)) return { a, b, c, d };
  }
  throw usageError(
    t("err.invalidMatrix", { name, text: JSON.stringify(value) }),
  );
}

/**
 * 归一化 JSON 值：字符串按宽松 JSON 解析，其余原样返回
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {*} JSON 值
 */
function normalizeJsonValue(value, name) {
  return typeof value === "string" ? parseLenientJson(value, name) : value;
}

/**
 * 解析带下限的整数标志
 * @param {string} value - 标志值
 * @param {string} name - 标志名（错误提示用）
 * @param {number} min - 允许的最小值
 * @returns {number} 整数值
 */
function parseBoundedInteger(value, name, min) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw usageError(t("err.invalidInteger", { name, value, min }));
  }
  return parsed;
}

/**
 * 解析矩形范围参数
 * @param {string} text - "x,y,w,h" 文本
 * @param {string} name - 标志名（错误提示用）
 * @returns {{left: number, top: number, width: number, height: number}} 矩形范围
 */
function parseRect(text, name) {
  const [left, top, width, height] = String(text).split(",").map(Number);
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    width < 0 ||
    height < 0
  ) {
    throw usageError(t("err.invalidRect", { name, text }));
  }
  return { left, top, width, height };
}

/** 点查询使用的极小面积，保证退化矩形仍参与相交判定 */
const FIND_POINT_EPSILON = 1e-6;

/**
 * 按 --json 模式输出：--json 输出纯 JSON，默认输出人类可读文本
 * @param {Object} flags - 命令标志
 * @param {*} jsonValue - --json 模式下的输出值
 * @param {string} humanText - 默认模式下的输出文本
 * @returns {void}
 */
function printResult(flags, jsonValue, humanText) {
  if (flags.json === true) {
    console.log(JSON.stringify(jsonValue, null, 2));
  } else {
    console.log(humanText);
  }
}

/**
 * 解析逗号分隔的数对
 * @param {string} text - "x,y" 文本
 * @param {string} flagName - 标志名（错误提示用）
 * @returns {{x: number, y: number}} 坐标
 */
function parsePair(text, flagName) {
  const [x, y] = String(text).split(",").map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw usageError(t("err.invalidPair", { name: flagName, text }));
  }
  return { x, y };
}

/**
 * 解析四元矩阵参数
 * @param {string} text - "a,b,c,d" 文本
 * @param {string} flagName - 标志名（错误提示用）
 * @returns {{a: number, b: number, c: number, d: number}} 矩阵线性部分
 */
function parseMatrix(text, flagName) {
  const [a, b, c, d] = String(text).split(",").map(Number);
  if (![a, b, c, d].every(Number.isFinite)) {
    throw usageError(t("err.invalidMatrix", { name: flagName, text }));
  }
  return { a, b, c, d };
}

/**
 * 2x2 矩阵左乘：返回 delta × current
 * @param {{a: number, b: number, c: number, d: number}} delta - 增量矩阵
 * @param {{a: number, b: number, c: number, d: number}} current - 当前矩阵
 * @returns {{a: number, b: number, c: number, d: number}} 乘积
 */
function multiplyMatrix(delta, current) {
  return {
    a: delta.a * current.a + delta.b * current.c,
    b: delta.a * current.b + delta.b * current.d,
    c: delta.c * current.a + delta.d * current.c,
    d: delta.c * current.b + delta.d * current.d,
  };
}

export {
  relaxJsonText,
  parseLenientJson,
  parseDataArgument,
  parsePosition,
  readStdinText,
  readJsonFile,
  readJsonInput,
  normalizePosition,
  normalizeMatrix,
  normalizeJsonValue,
  parseBoundedInteger,
  parseRect,
  printResult,
  parsePair,
  parseMatrix,
  multiplyMatrix,
};
