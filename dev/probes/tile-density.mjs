/**
 * @file 板对象密度统计探针
 * @description 读取板目录中的对象快照，按候选 tile 世界边长统计对象分布，为区块级 LOD 与切分粒度提供真实密度数据。
 * @author Zhou Chenyu
 */
import fs from "node:fs/promises";
import path from "node:path";
import { deserialize } from "../../src/kernel/objects/object-deserializer.js";
import { RectangleRange } from "../../src/kernel/range/rectangle.js";

const TILE_SIZES = [1024, 512, 256, 128];

/**
 * 取排序数组的分位数
 * @param {number[]} sorted - 升序数组
 * @param {number} ratio - 分位比例
 * @returns {number} 分位数
 */
function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return sorted[index];
}

/**
 * 统计单块 tile 边长下的对象密度
 * @param {RectangleRange[]} rects - 对象世界包围盒
 * @param {number} size - tile 世界边长
 * @returns {{ tiles: number, mean: number, p50: number, p90: number, max: number, singleRatio: number, denseRatio: number }} 统计结果
 */
function analyzeDensity(rects, size) {
  const counts = new Map();
  for (const rect of rects) {
    const minTx = Math.floor(rect.left / size);
    const maxTx = Math.ceil(rect.right / size) - 1;
    const minTy = Math.floor(rect.top / size);
    const maxTy = Math.ceil(rect.bottom / size) - 1;
    for (let ty = minTy; ty <= maxTy; ty++) {
      for (let tx = minTx; tx <= maxTx; tx++) {
        const key = `${tx},${ty}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const values = [...counts.values()].sort((a, b) => a - b);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    tiles: values.length,
    mean: values.length > 0 ? total / values.length : 0,
    p50: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: values.length > 0 ? values[values.length - 1] : 0,
    singleRatio: values.filter((value) => value === 1).length / (values.length || 1),
    denseRatio: values.filter((value) => value >= 4).length / (values.length || 1),
  };
}

/**
 * 读取板目录中的对象世界包围盒
 * @param {string} boardDir - 板目录
 * @returns {Promise<RectangleRange[]>} 对象包围盒集合
 */
async function loadBoardRects(boardDir) {
  const objectsDir = path.join(boardDir, "objects");
  const files = (await fs.readdir(objectsDir)).filter((name) =>
    name.endsWith(".json"),
  );
  const rects = [];
  for (const file of files) {
    const raw = await fs.readFile(path.join(objectsDir, file), "utf8");
    const object = deserialize(JSON.parse(raw));
    const range = object.getRange().withPosition(object.position);
    const rect = RectangleRange.from(range);
    if (rect) rects.push(rect);
  }
  return rects;
}

/**
 * 打印单块板的密度统计
 * @param {string} boardDir - 板目录
 * @returns {Promise<void>}
 */
async function inspectBoard(boardDir) {
  const rects = await loadBoardRects(boardDir);
  if (rects.length === 0) {
    console.log(`板 ${boardDir}: 无对象`);
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let areaSum = 0;
  const widths = [];
  const heights = [];
  for (const rect of rects) {
    minX = Math.min(minX, rect.left);
    minY = Math.min(minY, rect.top);
    maxX = Math.max(maxX, rect.right);
    maxY = Math.max(maxY, rect.bottom);
    widths.push(rect.width);
    heights.push(rect.height);
    areaSum += rect.width * rect.height;
  }
  widths.sort((a, b) => a - b);
  heights.sort((a, b) => a - b);
  const span = `${(maxX - minX).toFixed(0)}×${(maxY - minY).toFixed(0)}`;
  console.log(
    `板 ${boardDir}: 对象 ${rects.length}，世界范围 ${span}，对象宽中位 ${percentile(widths, 0.5).toFixed(1)}、高中位 ${percentile(heights, 0.5).toFixed(1)}，平均面积 ${(areaSum / rects.length).toFixed(0)}`,
  );
  console.log(
    "tile世界边长 | 占用块数 | 每块对象 均值/p50/p90/max | 单对象块占比 | 4+对象块占比",
  );
  for (const size of TILE_SIZES) {
    const stat = analyzeDensity(rects, size);
    console.log(
      `${String(size).padStart(12)} | ${String(stat.tiles).padStart(8)} | ${stat.mean.toFixed(2).padStart(5)}/${String(stat.p50).padStart(3)}/${String(stat.p90).padStart(3)}/${String(stat.max).padStart(3)} | ${(stat.singleRatio * 100).toFixed(1).padStart(10)}% | ${(stat.denseRatio * 100).toFixed(1).padStart(11)}%`,
    );
  }
}

const boardDirs = process.argv.slice(2);
if (boardDirs.length === 0) {
  console.log(
    "用法: node dev/probes/tile-density.mjs <板目录> [板目录...]\n只读取板目录下 objects/*.json，不打开会话、不写盘。",
  );
  process.exit(0);
}
for (const boardDir of boardDirs) {
  await inspectBoard(boardDir);
}
