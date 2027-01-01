/**
 * @file Board API 只读查询与命中检测服务
 * @description
 * 封装 BoardApi 的板信息、对象列表/详情、操作日志、命名选择、区块对象查询与范围命中检测。
 * @module kernel/api/board-api-query
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { buildObjectDetails, buildObjectSummary } from "./object-summary.js";
import { intersectsRanges, RectangleRange } from "../range/index.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";

/**
 * BoardApi 只读查询与命中检测服务
 * @class
 * @description 由 BoardApi 持有并委托执行所有只读查询与 hitTest。
 * @author Zhou Chenyu
 */
class BoardApiQueryService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 查询板概要信息（meta、日志规模、历史与本地 cursor、对象与 trash 计数）
   * @returns {Object} 板概要
   */
  queryBoardInfo() {
    const boardCore = this.#host.boardCore;
    const meta = boardCore.collectSessionMeta();
    return {
      boardConfig: meta.boardConfig,
      records: boardCore.operationLog.size,
      historyHash: boardCore.historyGraph.historyHash,
      ...this.#host.historyService.queryCursorState(),
      objects: boardCore.getKnownObjectIds().size,
      trash: boardCore.trash.size,
      coreIdCounters: meta.coreIdCounters,
      objectIdCounters: meta.objectIdCounters,
    };
  }

  /**
   * 列出活动与 trash 对象
   * @returns {{objects: Array<{id: string, type: string}>, trash: string[]}} 对象清单
   */
  queryObjectList() {
    const boardCore = this.#host.getBoardCore();
    return {
      objects: boardCore.getKnownObjectEntries().map((entry) => ({
        id: entry.id,
        type: entry.type ?? "Unknown",
      })),
      trash: [...boardCore.trash.keys()],
    };
  }

  /**
   * 查询单个对象的序列化数据
   * @param {string} objectId - 对象 id
   * @returns {Object|null} 序列化数据；对象不存在时为 null
   */
  queryObject(objectId) {
    return this.#host.getBoardCore().getObjectById(objectId)?.serialize() ?? null;
  }

  /**
   * 查询操作日志记录明细
   * @description 过滤先于 limit：先按来源/类型筛选，再取末尾 limit 条（最新侧）。
   * @param {Object} [options] - 查询选项
   * @param {string} [options.source] - 按记录来源过滤
   * @param {string} [options.type] - 按分子操作类型过滤
   * @param {number} [options.limit] - 仅保留末尾 N 条
   * @returns {Array<Object>} 操作记录数组（含 id、type、source、time、parentId、supraOpId、molId、supraId、discard、properties、payload）
   */
  queryOperations(options = {}) {
    let records = this.#host.boardCore.operationLog.toJSON();
    if (typeof options.source === "string" && options.source !== "") {
      records = records.filter((record) => record.source === options.source);
    }
    if (typeof options.type === "string" && options.type !== "") {
      records = records.filter((record) => record.type === options.type);
    }
    if (Number.isInteger(options.limit) && options.limit > 0) {
      records = records.slice(-options.limit);
    }
    return records;
  }


  /**
   * 按 id 查询对象摘要
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../types/types.js").ObjectSummary[]} 对象摘要列表
   */
  queryObjects(ids) {
    return this.#collectObjects(ids).map((obj) =>
      buildObjectSummary(this.#host.getBoardCore(), obj),
    );
  }

  /**
   * 按 id 查询对象详情
   * @description
   * 在摘要之外带回几何数据快照、属性快照、引用计数与覆盖区块，供调试与命令行诊断。
   * 返回体会随几何复杂度增长（一条笔迹带完整点数组），不得用在框选、手势等高频路径。
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../types/types.js").ObjectDetails[]} 对象详情列表
   */
  queryObjectDetails(ids) {
    return this.#collectObjects(ids).map((obj) =>
      buildObjectDetails(this.#host.getBoardCore(), obj),
    );
  }

  /**
   * 按 id 收集已驻留对象
   * @param {string[]} ids - 对象 id 列表
   * @returns {import("../objects/basic-obj.js").BasicObject[]} 存在的对象
   * @private
   */
  #collectObjects(ids) {
    const boardCore = this.#host.getBoardCore();
    const idList = Array.isArray(ids) ? ids : [];
    return idList
      .map((objectId) => boardCore.getObjectById(objectId))
      .filter(Boolean);
  }

  /**
   * 列出本端的命名选择
   * @returns {{ name: string, ids: string[] }[]} 命名选择列表（匿名选择不暴露）
   *
   * @description
   * AOM 注册表是命名选择的权威状态：列出的对象必然在活动集中，不存在与影子状态漂移的问题。
   */
  queryChoices() {
    return this.#host.boardCore.activeObjectManager.queryLocalChoices();
  }

  /**
   * 列出当前本端所有活动对象 id（含匿名选择与命名选择）
   * @returns {string[]} 活动对象 id 列表
   */
  queryActiveObjectIds() {
    const ids = [];
    for (const hold of this.#host.boardCore.activeObjectManager.queryLocalActivity()) {
      for (const id of hold.ids) ids.push(id);
    }
    return ids;
  }

  /**
   * 列出全部远程命名选择（awareness 查询面）
   * @returns {{ source: string, name: string|undefined, ids: string[] }[]} 远程选择列表（匿名为 name undefined）
   *
   * @description
   * 远程注册表经 ephemeral 活动事件、日志回放与断线清理三路维护；UI 选中装饰据此按来源着色。
   */
  queryRemoteChoices() {
    return this.#host.boardCore.activeObjectManager.queryRemoteChoices();
  }


  /**
   * 按区块查询对象 id
   * @param {number[]} chunkIds - 区块 id 列表
   * @returns {string[]} 对象 id 列表
   */
  queryChunkObjects(chunkIds) {
    const boardCore = this.#host.getBoardCore();
    const ids = Array.isArray(chunkIds) ? chunkIds : [];
    const seen = new Set();

    for (const chunkId of ids) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk?.objectManager?.staticGraph) continue;
      for (const objectId of chunk.objectManager.staticGraph.getNodes()) {
        seen.add(objectId);
      }
    }

    return [...seen];
  }

  /**
   * 在合并视图上执行命中查询
   * @param {import("../range/range.js").Range | import("../types/types.js").Rect} range - 命中范围
   * @param {string} [mode] - 命中模式
   * @returns {Promise<string[]>} 命中的 objectId 列表
   */
  async hitTest(range, mode) {
    const boardCore = this.#host.getBoardCore();

    let queryRange;
    if (range instanceof RectangleRange) {
      queryRange = range;
    } else if (typeof range?.left === "number") {
      queryRange = RectangleRange.fromRectLike(range);
    } else {
      queryRange = range;
    }
    if (!queryRange) return [];

    return this.collectHitObjects(boardCore, queryRange);
  }

  /**
   * 收集与查询范围相交的对象 id
   * @description
   * 若查询范围覆盖未加载或仅临时加载的区块，会先 FullLoad 使对象实例就绪，
   * 执行命中检测后销毁 loader 释放引用。
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {RectangleRange} queryRange - 查询范围
   * @returns {Promise<string[]>} 命中的对象 id 列表
   * @private
   */
  async collectHitObjects(boardCore, queryRange) {
    let chunkIds;
    let loader;
    if (
      boardCore.width > 0 &&
      boardCore.height > 0 &&
      typeof queryRange.left === "number"
    ) {
      chunkIds = ChunkObjectManager.calculateCoveredChunkIdsForRange(
        queryRange,
        boardCore.width,
        boardCore.height,
      );
      const chunksToLoad = [...chunkIds]
        .map((id) => boardCore.getChunkById(id))
        .filter((chunk) => chunk && (chunk.isTempLoad || !chunk.isLoad));

      if (chunksToLoad.length > 0) {
        loader = await boardCore.loadChunksAndWaitComplete(
          chunksToLoad,
          `hit-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        );
      }
    }

    const hits = this.#runHitTest(boardCore, queryRange, chunkIds);
    loader?.destroy(300);
    return hits;
  }

  /**
   * 在当前已加载对象中执行命中检测
   * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
   * @param {RectangleRange} queryRange - 查询范围
   * @param {Set<number>} [chunkIds] - 查询范围覆盖的区块 id 集合，用于粗筛
   * @returns {string[]}
   * @private
   */
  #runHitTest(boardCore, queryRange, chunkIds) {
    const hits = [];

    for (const [objectId] of boardCore.objectLoaded) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;

      if (chunkIds) {
        const coverChunks = boardCore.getObjectCoverChunks(objectId);
        if (coverChunks && !this.#chunkSetsOverlap(coverChunks, chunkIds)) {
          continue;
        }
      }

      const worldRange = obj.getRange()?.withPosition(obj.position);
      if (!worldRange) continue;

      if (intersectsRanges(worldRange, queryRange)) {
        hits.push(objectId);
      }
    }

    return hits;
  }

  /**
   * 判断两个区块 id 集合是否有交集
   * @param {Set<number>} a - 集合 a
   * @param {Set<number>} b - 集合 b
   * @returns {boolean}
   * @private
   */
  #chunkSetsOverlap(a, b) {
    const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
    for (const id of smaller) {
      if (larger.has(id)) return true;
    }
    return false;
  }

}

export { BoardApiQueryService };
