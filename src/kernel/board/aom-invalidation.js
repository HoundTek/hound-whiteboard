/**
 * @file AOM 静态图回写渲染失效追踪器
 * @description
 * 管理对象进入动态图前的基线世界范围快照、覆盖区块快照以及清层退出对象队列，
 * 在回写静态图时统一收集失效对象并触发渲染钩子。
 * @module kernel/board/aom-invalidation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BasicObject } from "../objects/basic-obj.js";
import { RectangleRange } from "../range/index.js";

/**
 * AOM 静态图回写渲染失效追踪器
 * @class
 * @description 由 ActiveObjectManager 持有，隔离渲染脏区旧包围盒追踪与核心动态图操作。
 * @author Zhou Chenyu
 */
class AomInvalidationTracker {
  /**
   * 宿主能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 活动对象进入动态图前的世界范围快照
   * @type {Map<string, RectangleRange>}
   */
  worldRanges = new Map();

  /**
   * 活动对象进入动态图前的覆盖区块快照
   * @type {Map<string, Set<number>>}
   */
  coverChunks = new Map();

  /**
   * 清层后待随静态失效提交的退出对象
   * @type {Map<string, BasicObject>}
   */
  pendingExitingObjects = new Map();

  /**
   * @param {Object} host - 宿主能力适配器
   * @param {(obj: *) => BasicObject} host.requireObjectInstance - 断言对象实例
   * @param {(obj: BasicObject) => import("../range/index.js").Range | undefined} host.getObjectWorldRange - 获取对象世界范围
   * @param {(obj: BasicObject) => Set<number>} host.calculateCoveredChunkIds - 计算对象覆盖区块
   * @param {(objectId: string) => BasicObject | undefined} host.findBoardObjectInstance - 查找板对象实例
   * @param {() => import("./aom-render-hooks.js").AomRenderHooks} host.getRenderHooks - 获取当前渲染钩子
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 记录对象进入活动层前的世界范围快照
   * @param {Iterable<BasicObject>} [objects=[]] - 待记录对象集合
   * @returns {void}
   */
  captureWorldRanges(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.#host.requireObjectInstance(entry);
      if (this.worldRanges.has(objectInstance.id)) continue;

      const worldRange = this.#host.getObjectWorldRange(objectInstance);
      if (!worldRange) continue;

      this.worldRanges.set(
        objectInstance.id,
        RectangleRange.from(worldRange),
      );
    }
  }

  /**
   * 记录对象进入活动层前的覆盖区块快照
   * @param {Iterable<BasicObject>} [objects=[]] - 待记录对象集合
   * @returns {void}
   */
  captureCoverChunks(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.#host.requireObjectInstance(entry);
      if (this.coverChunks.has(objectInstance.id)) continue;

      const coveredChunkIds = this.#host.calculateCoveredChunkIds(objectInstance);
      this.coverChunks.set(objectInstance.id, new Set(coveredChunkIds));
    }
  }

  /**
   * 清理对象的静态层旧范围快照
   * @param {Iterable<BasicObject>} [objects=[]] - 待清理对象集合
   * @returns {void}
   */
  clearSnapshots(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.#host.requireObjectInstance(entry);
      this.worldRanges.delete(objectInstance.id);
      this.coverChunks.delete(objectInstance.id);
    }
  }

  /**
   * 解析静态层对象级失效集合
   * @param {Iterable<BasicObject>} [objects=[]] - 起始对象集合
   * @param {Array<{ coveredChunkIds: Set<number>, relatedObjectIds?: Iterable<string> }>} [contexts=[]] - 关联上下文
   * @returns {BasicObject[]}
   */
  collectInvalidationObjects(objects = [], contexts = []) {
    const invalidationObjectMap = new Map();

    for (const entry of objects ?? []) {
      const objectInstance = this.#host.requireObjectInstance(entry);
      invalidationObjectMap.set(objectInstance.id, objectInstance);
    }

    for (const context of contexts ?? []) {
      for (const objectId of context?.relatedObjectIds ?? []) {
        if (invalidationObjectMap.has(objectId)) continue;

        const objectInstance = this.#host.findBoardObjectInstance(objectId);
        if (!(objectInstance instanceof BasicObject)) continue;

        invalidationObjectMap.set(objectId, objectInstance);
      }
    }

    return [...invalidationObjectMap.values()];
  }

  /**
   * 请求所有 viewport 按对象范围刷新静态层
   * @param {Iterable<BasicObject>} [objects=[]] - 受影响对象集合
   * @param {Iterable<import("../chunk/chunk.js").Chunk>} [fallbackChunks=[]] - 回退区块集合
   * @returns {void}
   */
  requestStaticRenderForObjects(objects = [], fallbackChunks = []) {
    const normalizedObjects = Array.from(objects, (item) =>
      this.#host.requireObjectInstance(item),
    );

    if (this.pendingExitingObjects.size > 0) {
      const seen = new Set(normalizedObjects.map((item) => item.id));
      for (const [objectId, objectInstance] of this.pendingExitingObjects) {
        if (seen.has(objectId)) continue;
        normalizedObjects.push(objectInstance);
      }
      this.pendingExitingObjects.clear();
    }

    const normalizedChunks = Array.from(fallbackChunks).filter(Boolean);
    const previousWorldRects = new Map(this.worldRanges);

    this.#host.getRenderHooks().requestStaticRenderForObjects(
      normalizedObjects,
      normalizedChunks,
      previousWorldRects,
    );
  }
}

export { AomInvalidationTracker };
