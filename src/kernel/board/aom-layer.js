/**
 * @file AOM 层结构与纯几何关系计算
 * @description
 * 定义 AOM 的 Layer 层模型，并提供无副作用的对象世界范围、相交判定、覆盖区块与层成员集合计算辅助函数。
 * @module kernel/board/aom-layer
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { DirectedGraph } from "../utils/directed-graph.js";
import { Chunk } from "../chunk/chunk.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { BasicObject } from "../objects/basic-obj.js";
import {
  RANGE_EPSILON,
  RectangleRange,
  getRangeSegments,
  intersectsRanges,
  segmentSegmentDistance,
} from "../range/index.js";

/**
 * 层类
 * @description
 * 每一层包含一个 `activeObjects` 集合、一个 `inactiveGraph` 子图，
 * 以及一个表示该层当前是否仍为活动层的 `active` 标记。
 * 当 `active === false` 时，`activeObjects` 中的对象按 inactive 语义处理。
 * @class
 * @author Zhou Chenyu
 */
class Layer {
  /**
   * 层 id
   * @type {number}
   */
  id;

  /**
   * 该层上的活动对象 id 集合
   * @description 当 `active === false` 时，该集合中的对象按 inactive 语义处理
   * @type {Set<string>}
   */
  activeObjects;

  /**
   * 该层上的非活动对象子图
   * @type {DirectedGraph<number>}
   */
  inactiveGraph;

  /**
   * 该层当前是否仍是活动层
   * @type {boolean}
   */
  active;

  /**
   * 该层对象是否已写回静态图但仍保留为层序锚点
   * @description 当 inactive 层位于 lower active 层上方时，对象立即写入静态图，
   * 层保留在 layerOrder 中用于后续跨层关系计算，直到不再需要层序锚点后被清理。
   * @type {boolean}
   */
  sealed;

  /**
   * @constructor
   * @param {number} id - 层 id
   */
  constructor(id) {
    this.id = id;
    this.activeObjects = new Set();
    this.inactiveGraph = new DirectedGraph();
    this.active = true;
    this.sealed = false;
  }

  /**
   * 清空该层并重置为默认 active 状态
   * @returns {void}
   */
  clear() {
    this.activeObjects.clear();
    this.inactiveGraph.clear();
    this.active = true;
    this.sealed = false;
    if (this._dormantInstances) {
      this._dormantInstances.clear();
    }
  }
}

/**
 * 获取对象的世界坐标范围
 * @param {BasicObject} obj - 对象实例
 * @returns {import("../range/index.js").Range | undefined} 世界坐标范围
 */
function getObjectWorldRange(obj) {
  if (!(obj instanceof BasicObject)) return undefined;
  if (!obj.position || typeof obj.getRange !== "function") return undefined;
  const range = obj.getRange();
  if (!range || typeof range.withPosition !== "function") return undefined;
  return range.withPosition(obj.position);
}

/**
 * 解析对象在世界空间下的描边渲染留白
 * @param {BasicObject} obj - 对象实例
 * @returns {number} 世界空间留白（无有效留白时返回 0）
 */
function resolveObjectWorldPadding(obj) {
  const padding = obj?.getRenderPadding?.();
  return Number.isFinite(padding) && padding > 0 ? padding : 0;
}

/**
 * 收集范围边界线段，单点退化路径转为零长线段
 * @param {import("../range/index.js").Range} range - 目标范围
 * @returns {Array<[object, object]>} 线段列表
 */
function collectRangeSegments(range) {
  const segments = getRangeSegments(range);
  if (segments.length > 0) return segments;
  const points = range.toPoints?.() ?? [];
  if (points.length === 1) {
    return [[points[0], points[0]]];
  }
  return [];
}

/**
 * 判断两个对象在世界坐标下是否相交（计入对象描边留白）
 * @param {BasicObject} left - 左侧对象
 * @param {BasicObject} right - 右侧对象
 * @returns {boolean} 是否相交
 */
function intersectsObjects(left, right) {
  const leftRange = getObjectWorldRange(left);
  const rightRange = getObjectWorldRange(right);
  if (!leftRange || !rightRange) return false;
  if (intersectsRanges(leftRange, rightRange)) return true;

  const leftPadding = resolveObjectWorldPadding(left);
  const rightPadding = resolveObjectWorldPadding(right);
  const threshold = leftPadding + rightPadding;
  if (!(threshold > 0)) return false;

  const leftBounds = RectangleRange.from(leftRange);
  const rightBounds = RectangleRange.from(rightRange);
  if (
    !intersectsRanges(
      leftBounds.inflate(leftPadding),
      rightBounds.inflate(rightPadding),
    )
  ) {
    return false;
  }

  const leftSegments = collectRangeSegments(leftRange);
  const rightSegments = collectRangeSegments(rightRange);
  if (leftSegments.length === 0 || rightSegments.length === 0) return false;

  const maxDistance = threshold + RANGE_EPSILON;
  for (const [leftStart, leftEnd] of leftSegments) {
    for (const [rightStart, rightEnd] of rightSegments) {
      if (
        segmentSegmentDistance(leftStart, leftEnd, rightStart, rightEnd) <=
        maxDistance
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 计算对象覆盖的区块 id 集合
 * @param {BasicObject} obj - 对象实例
 * @param {number} boardWidth - 区块宽度
 * @param {number} boardHeight - 区块高度
 * @returns {Set<number>} 覆盖区块 id 集合
 */
function calculateCoveredChunkIds(obj, boardWidth, boardHeight) {
  if (!(obj instanceof BasicObject)) {
    return new Set();
  }

  const worldRange = getObjectWorldRange(obj);
  if (!worldRange || boardWidth <= 0 || boardHeight <= 0) {
    const chunkId = Chunk.worldToChunkId(obj.position, boardWidth, boardHeight);
    return new Set(chunkId != null ? [chunkId] : []);
  }

  const chunkIds = ChunkObjectManager.calculateCoveredChunkIdsForRange(
    worldRange,
    boardWidth,
    boardHeight,
  );

  if (chunkIds.size === 0) {
    const chunkId = Chunk.worldToChunkId(obj.position, boardWidth, boardHeight);
    if (chunkId != null) chunkIds.add(chunkId);
  }
  return chunkIds;
}

/**
 * 收集某层按 inactive 语义参与计算的对象 id
 * @param {Layer | null | undefined} layer - 层实例
 * @returns {Set<string>} 非活动语义对象 id 集合
 */
function collectLayerSemanticInactiveObjectIds(layer) {
  const objectIds = new Set(layer?.inactiveGraph?.getNodes?.() ?? []);

  if (layer?.active === false) {
    for (const objectId of layer.activeObjects ?? []) {
      objectIds.add(objectId);
    }
  }

  return objectIds;
}

/**
 * 收集层在静态关系计算中参与排序的全部对象 id
 * @param {Layer | null | undefined} layer - 层实例
 * @returns {Set<string>} 参与层位比较的对象 id 集合
 */
function collectLayerRelationObjectIds(layer) {
  const objectIds = collectLayerSemanticInactiveObjectIds(layer);
  for (const objectId of layer?.activeObjects ?? []) {
    objectIds.add(objectId);
  }
  return objectIds;
}

export {
  Layer,
  getObjectWorldRange,
  intersectsObjects,
  calculateCoveredChunkIds,
  collectLayerSemanticInactiveObjectIds,
  collectLayerRelationObjectIds,
};
