/**
 * @file 历史版本检查点存储
 * @description 以版本与操作集根哈希缓存纯数据投影，支持固定检查点和有界 LRU。
 * @module kernel/history/version-checkpoint-store
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/** 默认普通检查点预算。 */
const DEFAULT_CHECKPOINT_LIMIT = 64;

/**
 * 历史版本检查点存储
 * @class
 * @author Zhou Chenyu
 */
class VersionCheckpointStore {
  /**
   * 检查点表
   * @type {Map<string, Object>}
   * @private
   */
  #checkpoints = new Map();

  /**
   * 普通检查点预算
   * @type {number}
   * @private
   */
  #limit;

  /**
   * 构造检查点存储
   * @param {{limit?: number}} [options] - 普通检查点预算
   */
  constructor({ limit = DEFAULT_CHECKPOINT_LIMIT } = {}) {
    this.#limit = limit;
  }

  /**
   * 固定保存一个检查点
   * @param {string} versionId - 版本 id
   * @param {import("../projection/derived-board-projection.js").DerivedBoardProjection} projection - 版本投影
   * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 版本操作集合
   * @returns {Object} 检查点
   */
  pin(versionId, projection, operationSet) {
    const checkpoint = {
      versionId,
      operationSet,
      operationSetRoot: operationSet.rootHash,
      stateHash: projection.stateHash,
      layerHash: projection.layerHash,
      projection: projection.clone(),
      pinned: true,
    };
    this.#checkpoints.delete(versionId);
    this.#checkpoints.set(versionId, checkpoint);
    return checkpoint;
  }

  /**
   * 保存普通 LRU 检查点
   * @param {string} versionId - 版本 id
   * @param {import("../projection/derived-board-projection.js").DerivedBoardProjection} projection - 版本投影
   * @param {import("./operation-set.js").PersistentOperationSet} operationSet - 版本操作集合
   * @returns {Object} 检查点
   */
  put(versionId, projection, operationSet) {
    const checkpoint = this.pin(versionId, projection, operationSet);
    checkpoint.pinned = false;
    this.#evict();
    return checkpoint;
  }

  /**
   * 当前检查点数量
   * @type {number}
   */
  get size() {
    return this.#checkpoints.size;
  }

  /**
   * 读取检查点
   * @param {string} versionId - 版本 id
   * @returns {Object|undefined} 检查点；不存在时为 undefined
   */
  get(versionId) {
    return this.#checkpoints.get(versionId);
  }

  /**
   * 删除检查点
   * @param {string} versionId - 版本 id
   * @returns {void}
   */
  delete(versionId) {
    this.#checkpoints.delete(versionId);
  }

  /**
   * 清空检查点
   * @returns {void}
   */
  clear() {
    this.#checkpoints.clear();
  }

  /**
   * 驱逐超出预算的普通检查点
   * @returns {void}
   * @private
   */
  #evict() {
    for (const [versionId, checkpoint] of this.#checkpoints) {
      if (this.#checkpoints.size <= this.#limit) return;
      if (!checkpoint.pinned) this.#checkpoints.delete(versionId);
    }
  }
}

export { VersionCheckpointStore };
