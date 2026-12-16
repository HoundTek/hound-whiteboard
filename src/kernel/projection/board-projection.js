/**
 * @file 白板投影协调器
 * @description 连接操作集应然投影与 BoardCore 物化摘要，提供局部分歧定位和定点重捕。
 * @module kernel/projection/board-projection
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { DerivedBoardProjection } from "./derived-board-projection.js";
import { HistoryProjection } from "./history-projection.js";
import { MaterializedBoardProjection } from "./materialized-board-projection.js";
import { collectRecordChunkIds } from "../api/undo-transition.js";
import { CHUNK_LOAD_EVENTS } from "../chunk/chunk-loader.js";

/**
 * 白板投影协调器
 * @class
 * @author Zhou Chenyu
 */
class BoardProjection {
  /**
   * 白板核心
   * @type {import("../board/board-core.js").BoardCore}
   * @private
   */
  #boardCore;

  /**
   * 应然投影
   * @type {DerivedBoardProjection}
   * @private
   */
  #derived;

  /**
   * 物化摘要
   * @type {MaterializedBoardProjection}
   * @private
   */
  #materialized;

  /**
   * 待重捕对象 id
   * @type {Set<string>}
   * @private
   */
  #pendingObjectIds = new Set();

  /**
   * 待重捕区块 id
   * @type {Set<number>}
   * @private
   */
  #pendingChunkIds = new Set();

  /**
   * 待重捕层序影响对象 id
   * @type {Set<string>}
   * @private
   */
  #pendingLayerObjectIds = new Set();

  /**
   * 已排定的微任务重捕
   * @type {Promise<void>|null}
   * @private
   */
  #scheduledCapture = null;

  /**
   * 历史版本投影器
   * @type {HistoryProjection}
   * @private
   */
  #historyProjection;

  /**
   * 当前应然投影对应版本
   * @type {?Object}
   * @private
   */
  #derivedOperationSet = null;

  /**
   * 应然投影变化回调
   * @type {?Function}
   * @private
   */
  #onDerivedChange = null;

  /**
   * 构造投影协调器
   * @param {import("../board/board-core.js").BoardCore} boardCore - 白板核心
   * @param {{operationSet?: import("../hit/operation-set.js").PersistentOperationSet, onChunkLoad?: (chunkId: number) => void, onDerivedChange?: () => void, historyProjection?: HistoryProjection}} [options] - 当前操作集与区块加载、应然变化回调，以及可复用的历史投影器
   */
  constructor(
    boardCore,
    { operationSet, onChunkLoad, onDerivedChange, historyProjection } = {},
  ) {
    this.#boardCore = boardCore;
    this.#onDerivedChange = onDerivedChange ?? null;
    this.#historyProjection =
      historyProjection ??
      new HistoryProjection({
        log: boardCore.operationLog,
        width: boardCore.width,
        height: boardCore.height,
      });
    this.#derivedOperationSet = operationSet ?? null;
    this.#derived = operationSet === undefined
      ? new DerivedBoardProjection({ width: boardCore.width, height: boardCore.height })
      : this.#historyProjection.project(operationSet);
    this.#materialized = new MaterializedBoardProjection(boardCore, this.#derived);
    this.refreshMaterialized();
    boardCore.chunkLoadEventBus.on(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, ({ chunkId }) => {
      onChunkLoad?.(chunkId);
      const chunk = boardCore.getChunkById(chunkId);
      const objectIds = chunk?.objectManager?.staticGraph.getNodes() ?? [];
      this.refreshMaterialized({ objectIds, chunkIds: [chunkId] });
    });
  }

  /**
   * 应然对象状态根哈希
   * @type {string}
   */
  get derivedStateHash() {
    return this.#derived.stateHash;
  }

  /**
   * 物化对象状态根哈希
   * @type {string}
   */
  get stateHash() {
    this.#capturePendingNow();
    return this.#materialized.stateHash;
  }

  /**
   * 应然层序根哈希
   * @type {string}
   */
  get derivedLayerHash() {
    return this.#derived.layerHash;
  }

  /**
   * 物化层序根哈希
   * @type {string}
   */
  get layerHash() {
    this.#capturePendingNow();
    return this.#materialized.layerHash;
  }

  /**
   * 找出应然与物化静态图不同的区块
   * @returns {number[]} 分歧区块 id
   */
  diffLayerKeys() {
    this.#capturePendingNow();
    return this.#derived.getLayerHashes()
      .diffKeys(this.#materialized.getLayerHashes())
      .map(Number);
  }

  /**
   * 读取应然区块静态图
   * @param {number} chunkId - 区块 id
   * @returns {import("../utils/directed-graph.js").DirectedGraph|undefined} 静态图
   */
  getDerivedGraph(chunkId) {
    return this.#derived.getGraph(chunkId);
  }

  /**
   * 按当前游标的新操作集增量更新应然投影
   * @param {{record: Object, operationSet: import("../hit/operation-set.js").PersistentOperationSet}} change - 新记录与当前游标操作集
   * @returns {void}
   */
  applyHistoryChange({ record, operationSet }) {
    const previousSet = this.#derivedOperationSet;
    if (previousSet?.rootHash === operationSet.rootHash) return;
    let layerObjectIds = new Set();
    this.#derived = previousSet
      ? this.#historyProjection.projectChangedObjects(
        { operationSet: previousSet },
        operationSet,
        { onLayerObjects: (ids) => { layerObjectIds = ids; } },
      )
      : this.#historyProjection.project(operationSet);
    this.#derivedOperationSet = operationSet;
    this.#onDerivedChange?.();
    this.#scheduleCapture([record], layerObjectIds);
  }

  /**
   * 从当前操作集重建应然投影
   * @returns {void}
   */
  rebuildDerived() {
    this.#derived = this.#derivedOperationSet
      ? this.#historyProjection.project(this.#derivedOperationSet)
      : new DerivedBoardProjection({
        width: this.#boardCore.width,
        height: this.#boardCore.height,
      });
    this.refreshMaterialized();
  }

  /**
   * 从纯数据快照恢复应然投影并重捕物化状态
   * @param {{objects?: Object[], trash?: Object[], chunkMetadataList?: Array}} snapshot - 完整快照
   * @param {import("../hit/operation-set.js").PersistentOperationSet} [operationSet] - 快照对应的操作集
   * @returns {void}
   */
  restoreDerived(snapshot, operationSet) {
    // 不原地改写共享 HistoryProjection 缓存中的投影，另行恢复到新实例
    const derived = new DerivedBoardProjection({
      width: this.#boardCore.width,
      height: this.#boardCore.height,
    });
    derived.restore(snapshot);
    this.#derived = derived;
    this.#materialized.setDerived(derived);
    if (operationSet !== undefined) this.#derivedOperationSet = operationSet;
    this.refreshMaterialized();
  }

  /**
   * 找出应然与物化状态不同的对象
   * @returns {string[]} 分歧对象 id
   */
  diffStateKeys() {
    this.#capturePendingNow();
    return this.#derived.getStateHashes().diffKeys(this.#materialized.getStateHashes());
  }

  /**
   * 读取应然对象投影
   * @param {string} id - 对象 id
   * @returns {Object} 对象投影
   */
  getDerivedObject(id) {
    return this.#derived.getObject(id);
  }

  /**
   * 重捕实际物化状态
   * @param {{objectIds?: Iterable<string>, chunkIds?: Iterable<number>}} [options] - 定点重捕选项
   * @returns {void}
   */
  refreshMaterialized(options = {}) {
    if (Object.keys(options).length === 0) {
      this.#materialized.refresh();
      return;
    }
    this.#materialized.refresh({
      ...options,
      layerObjectIds: options.layerObjectIds ?? options.objectIds,
    });
  }

  /**
   * 等待已排定的物化重捕完成
   * @returns {Promise<void>}
   */
  async flush() {
    if (this.#scheduledCapture !== null) await this.#scheduledCapture;
    this.#capturePendingNow();
  }

  /**
   * 将记录影响范围排入微任务重捕
   * @param {import("../hit/operation.js").OperationRecord[]} records - 变化记录
   * @param {Iterable<string>} [layerObjectIds] - 应然投影重算的层序影响对象
   * @returns {void}
   * @private
   */
  #scheduleCapture(records, layerObjectIds = []) {
    for (const id of layerObjectIds) this.#pendingLayerObjectIds.add(id);
    for (const record of records) {
      if (typeof record.payload?.objectId === "string") {
        this.#pendingObjectIds.add(record.payload.objectId);
      }
    }
    for (const chunkId of collectRecordChunkIds(this.#boardCore, records)) {
      this.#pendingChunkIds.add(chunkId);
    }
    if (this.#scheduledCapture === null) {
      this.#scheduledCapture = Promise.resolve()
        .then(() => this.#capturePendingNow())
        .finally(() => {
          this.#scheduledCapture = null;
        });
    }
  }

  /**
   * 同步重捕当前待处理范围
   * @returns {void}
   * @private
   */
  #capturePendingNow() {
    if (
      this.#pendingObjectIds.size === 0 &&
      this.#pendingChunkIds.size === 0 &&
      this.#pendingLayerObjectIds.size === 0
    ) return;
    const objectIds = [...this.#pendingObjectIds];
    const chunkIds = [...this.#pendingChunkIds];
    const layerObjectIds = [...this.#pendingLayerObjectIds];
    this.#pendingObjectIds.clear();
    this.#pendingChunkIds.clear();
    this.#pendingLayerObjectIds.clear();
    this.refreshMaterialized({ objectIds, chunkIds, layerObjectIds });
  }
}

export { BoardProjection };
