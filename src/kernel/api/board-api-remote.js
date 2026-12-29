/**
 * @file Board API 远端操作接入与共驻留校验服务
 * @description
 * 封装 applyRemoteOperations 流程：校验与去重远端操作记录、补齐随行快照、
 * 确保受影响区块共驻留，并按视图可见性应用到当前白板投影。
 * @module kernel/api/board-api-remote
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  OPERATION_TYPES,
  compareRecords,
  normalizeOperationRecord,
  validateOperation,
} from "../hit/operation.js";
import { canonicalJson } from "../utils/canonical-json.js";
import { HistoryGraph } from "../hit/history-graph.js";
import { HistoryProjection } from "../projection/history-projection.js";
import { HistoryCursor } from "../hit/history-cursor.js";
import { FollowGroupRegistry } from "../hit/follow-group-registry.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import { collectRecordChunkIds } from "./undo-transition.js";

/**
 * 判断两条操作记录内容是否完全等价
 * @param {Object} a - 记录 A
 * @param {Object} b - 记录 B
 * @returns {boolean}
 */
function sameOperationRecord(a, b) {
  return (
    canonicalJson(normalizeOperationRecord(a)) ===
    canonicalJson(normalizeOperationRecord(b))
  );
}

/**
 * BoardApi 远端操作接入服务
 * @class
 * @description 由 BoardApi 持有并委托执行远端分子操作批量接入。
 * @author Zhou Chenyu
 */
class BoardApiRemoteService {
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
   * 应用远端到达的分子操作记录
   * @description 同步插件的入口：先校验/去重并注入可选快照字典、确保记录点名的区块共驻留，
   * 再追加到 OperationLog。HistoryGraph、FollowGroupRegistry、当前 cursor 与投影按追加顺序
   * 更新当前组白板，目标事件的反向索引负责唤醒迟到 Undo/Redo 的关联记录。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Object} [options] - 可选参数
   * @param {Record<string, Object>|Map<string, Object>|Iterable<[string, Object]>} [options.blobs] - 随记录附带的快照映射
   * @returns {Promise<{ applied: number }>} 应用条数
   */
  async applyRemoteOperations(records, options = {}) {
    const list = this.#filterIncomingRecords(records);
    if (options?.blobs !== undefined) {
      this.#host.boardCore.blobStore.ingestObjectMap(options.blobs);
    }
    const release = await this.#ensureRecordsCoResident(list);
    try {
      return this.#applyIncomingRecords(list);
    } finally {
      release?.();
    }
  }

  /**
   * 校验远端记录并过滤已存在的重复项
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {import("../hit/operation.js").OperationRecord[]} 待写入记录
   * @private
   */
  #filterIncomingRecords(records) {
    const log = this.#host.boardCore.operationLog;
    const input = Array.isArray(records) ? records : [];
    const list = [];
    const stagedHistory = this.#host.historyGraph.clone();
    for (const record of input) {
      const errors = validateOperation(record);
      if (errors.length > 0) {
        throw new Error(errors.join("；"));
      }
      const existing = log.get(record.id);
      if (existing !== null) {
        if (!sameOperationRecord(existing, record)) {
          throw new Error(`记录 id 内容冲突：${record.id}`);
        }
        continue;
      }
      stagedHistory.applyRecord(record);
      list.push(record);
    }
    return list;
  }

  /**
   * 判断对象薄引用是否落在当前已 FULL 驻留视口区块内（lazyRemoteBlobs 模式过滤）
   * @param {string} objectId - 对象 id
   * @param {Object} ref - 薄对象引用
   * @returns {boolean} 是否需要立即拉取该对象 blob
   * @private
   */
  #touchesFullViewportChunk(objectId, ref) {
    const boardCore = this.#host.boardCore;
    let covered = null;
    if (boardCore.width > 0 && boardCore.height > 0) {
      try {
        const rect = getSerializedObjectWorldRect(ref);
        if (rect) {
          covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
            rect,
            boardCore.width,
            boardCore.height,
          );
        }
      } catch {
        covered = null;
      }
    }
    if (!covered || covered.size === 0) {
      covered = boardCore.getObjectCoverChunks(objectId);
    }
    return (
      covered !== null &&
      covered !== undefined &&
      [...covered].some((chunkId) => {
        const chunk = boardCore.getChunkById(chunkId);
        return Boolean(chunk?.isLoad && !chunk.isTempLoad);
      })
    );
  }

  /**
   * 零载荷预演远端批次应用后的当前视图活对象终态，仅收集最终真正需要拉取的 blob 哈希
   * @description 跳过历史被覆盖快照、已删除/trash 对象、已撤销缺席对象与其他组记录；
   * 纯常规对象批次走 O(batch) 快路径（避免每条记录全量重算整段日志），仅在批次含
   * undo/redo/restore/branch/merge 等历史结构变更时才回退全量预演。
   * 当 BoardCore.lazyRemoteBlobs 开启时，进一步只拉取覆盖了已 FULL 驻留视口区块的活对象快照。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 待接入远端记录
   * @returns {Set<string>} 需要立刻补齐的 blob 哈希集合
   * @private
   */
  #collectRequiredBatchBlobHashes(records) {
    const boardCore = this.#host.boardCore;
    const currentGroupId = this.#host.historyCursor.groupId;
    const hasHistoryStructuralOp = records.some(
      (record) =>
        record.type === OPERATION_TYPES.UNDO ||
        record.type === OPERATION_TYPES.REDO ||
        record.type === OPERATION_TYPES.RESTORE_VERSION ||
        record.type === OPERATION_TYPES.BRANCH_GROUP ||
        record.type === OPERATION_TYPES.MERGE_VERSION,
    );

    // 快路径：无历史结构变更时仅需扫描当前批次内同组对象的最终引用（O(batch)）
    if (!hasHistoryStructuralOp) {
      const latestRefByObject = new Map();
      const sorted = records.length > 1 ? [...records].sort(compareRecords) : records;
      for (const record of sorted) {
        if (record.groupId !== currentGroupId) continue;
        const objectId = record.payload?.objectId;
        if (typeof objectId !== "string") continue;
        if (record.type === OPERATION_TYPES.ADD_OBJECT) {
          latestRefByObject.set(objectId, record.payload?.ref ?? null);
        } else if (record.type === OPERATION_TYPES.MODIFY_OBJECT) {
          latestRefByObject.set(objectId, record.payload?.afterRef ?? null);
        } else if (record.type === OPERATION_TYPES.DELETE_OBJECT) {
          latestRefByObject.set(objectId, null);
        } else if (
          record.type === OPERATION_TYPES.UNCHOOSE_OBJECT &&
          record.discard === true &&
          record.payload?.restoreRef !== undefined
        ) {
          latestRefByObject.set(objectId, record.payload.restoreRef);
        }
      }
      const hashes = new Set();
      for (const [objectId, ref] of latestRefByObject.entries()) {
        const hash = ref?.hash;
        if (!hash || boardCore.blobStore.has(hash)) continue;
        if (boardCore.lazyRemoteBlobs && !this.#touchesFullViewportChunk(objectId, ref)) {
          continue;
        }
        hashes.add(hash);
      }
      return hashes;
    }

    const log = boardCore.operationLog;
    const incomingById = new Map();
    for (const record of records) incomingById.set(record.id, record);
    const overlayLog = {
      get: (id) => incomingById.get(id) ?? log.get(id),
      has: (id) => incomingById.has(id) || log.has(id),
      toArray: () => [...log.toArray(), ...records],
      onAppend: () => () => {},
      getSupraIdMembers: (supraId) => {
        const base = log.getSupraIdMembers(supraId);
        const extra = records.filter((record) => record.supraId === supraId);
        return extra.length === 0 ? base : [...base, ...extra];
      },
      getSupraClose: (supraId) =>
        records.find(
          (record) =>
            record.type === OPERATION_TYPES.CLOSE_SUPRA &&
            record.payload?.supraId === supraId,
        ) ?? log.getSupraClose(supraId),
      getSupraMembers: (supraOpId) => {
        const base = log.getSupraMembers(supraOpId);
        const extra = records.filter((record) => record.supraOpId === supraOpId);
        return extra.length === 0 ? base : [...base, ...extra];
      },
    };
    const stagedHistory = this.#host.historyGraph.clone();
    for (const record of records) {
      stagedHistory.applyRecord(record);
    }
    const stagedRegistry = new FollowGroupRegistry({
      log: overlayLog,
      historyGraph: stagedHistory,
    });
    const stagedCursor = new HistoryCursor({
      historyGraph: stagedHistory,
      registry: stagedRegistry,
      groupId: currentGroupId,
    });
    const targetOpSet = stagedCursor.getOperationSet();
    if (targetOpSet.rootHash === this.#host.historyCursor.getOperationSet().rootHash) {
      return new Set();
    }
    const projection = new HistoryProjection({
      log: overlayLog,
      width: boardCore.width,
      height: boardCore.height,
    }).project(targetOpSet);
    const snapshot = projection.snapshot();
    const hashes = new Set();
    for (const entry of snapshot.objects ?? []) {
      const hash = entry?.ref?.hash;
      if (!hash || boardCore.blobStore.has(hash)) continue;
      if (boardCore.lazyRemoteBlobs && !this.#touchesFullViewportChunk(entry.id, entry.ref)) {
        continue;
      }
      hashes.add(hash);
    }
    return hashes;
  }

  /**
   * 确保记录点名的区块共驻留并按需补齐终态所需 blob
   * @description 区块级 FullLoad（有驻留缓存时交给缓存），
   * 加载完成后校验重放前置条件，失败时在写日志前抛出。
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   * @private
   */
  async #ensureRecordsCoResident(records) {
    if (records.length === 0) return null;
    const boardCore = this.#host.boardCore;
    const hashes = this.#collectRequiredBatchBlobHashes(records);
    await boardCore.ensureBlobsLoaded(hashes);
    if (boardCore.lazyRemoteBlobs) {
      return null;
    }
    const chunkIds = collectRecordChunkIds(boardCore, records);
    const release = await boardCore.ensureChunksResident(
      [...chunkIds],
      "record-residency",
    );
    try {
      this.#assertRecordsCoResident(records, chunkIds);
    } catch (error) {
      release?.();
      throw error;
    }
    return release;
  }

  /**
   * 校验记录重放的前置驻留条件
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @param {Set<number>} chunkIds - 记录点名的区块 id
   * @returns {void}
   * @throws {Error} 区块未能共驻留，或纯应用批次的 MODIFY 目标不可达时抛出
   * @private
   */
  #assertRecordsCoResident(records, chunkIds) {
    const boardCore = this.#host.boardCore;
    for (const chunkId of chunkIds) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk?.objectManager?.staticGraph) {
        throw new Error(`远端回放前区块 ${chunkId} 未能共驻留`);
      }
    }

    const hasStateTransition = records.some(
      (record) =>
        record.type === OPERATION_TYPES.UNDO ||
        record.type === OPERATION_TYPES.REDO ||
        record.type === OPERATION_TYPES.RESTORE_VERSION,
    );
    if (hasStateTransition) return;

    const addedObjectIds = new Set();
    for (const record of records) {
      const objectId = record?.payload?.objectId;
      if (record.type === OPERATION_TYPES.ADD_OBJECT) {
        if (typeof objectId === "string") addedObjectIds.add(objectId);
        continue;
      }
      if (record.type !== OPERATION_TYPES.MODIFY_OBJECT) continue;
      if (typeof objectId !== "string" || addedObjectIds.has(objectId)) {
        continue;
      }
      // 非当前视图的记录只入共享日志、不物化，目标对象无需驻留
      if (!this.#affectsCurrentView(record)) continue;
      if (!boardCore.getObjectById(objectId) && !boardCore.trash.has(objectId)) {
        // restore 基线或撤销可合法使目标对象缺席；投影会忽略作用于缺席对象的 MODIFY
        if (this.#host.projection.getDerivedObject(objectId).location === "absent") continue;
        throw new Error(
          `远端回放前对象 ${objectId} 既非驻留也不在 trash（区块 ${String(
            record?.payload?.chunkId ?? "?",
          )}）`,
        );
      }
    }
  }

  /**
   * 判断记录是否会物化进当前展示视图
   * @description 只有与当前组相同的记录才物化；其他组记录只入共享日志。
   * @param {import("../hit/operation.js").OperationRecord} record - 操作记录
   * @returns {boolean} 是否影响当前视图
   * @private
   */
  #affectsCurrentView(record) {
    return record.groupId === this.#host.historyCursor.groupId;
  }

  /**
   * 将已校验的记录写入日志并应用效果
   * @param {import("../hit/operation.js").OperationRecord[]} list - 待写入记录
   * @returns {{ applied: number }} 应用条数
   * @private
   */
  #applyIncomingRecords(list) {
    const boardCore = this.#host.boardCore;
    const log = boardCore.operationLog;
    const groups = [];
    const bySupra = new Map();
    for (const record of list) {
      if (record.supraOpId == null) {
        groups.push([record]);
      } else {
        let group = bySupra.get(record.supraOpId);
        if (group === undefined) {
          group = [];
          bySupra.set(record.supraOpId, group);
          groups.push(group);
        }
        group.push(record);
      }
    }
    for (const group of groups) {
      for (const record of group) {
        const errors = log.append(record);
        if (errors.length > 0) {
          throw new Error(errors.join("；"));
        }
        boardCore.hitCommitter.observeRemoteTime(record);
        // 远端 add-object 推进对象 id 计数（单调取大）：
        // 同 source 双写端（GUI 直连 + daemon 托管的 CLI add）各自从计数续号，
        // 不推进则 daemon 侧从 0 分配与 GUI 已创建对象撞号
        if (record.type === "add-object") {
          const objectId = record?.payload?.objectId;
          if (typeof objectId === "string") {
            const slash = objectId.lastIndexOf("/");
            const seq = Number(objectId.slice(slash + 1));
            if (slash > 0 && Number.isInteger(seq)) {
              boardCore.reportObjectIdCounter(objectId.slice(0, slash), seq);
            }
          }
        }
      }
    }
    // 链过渡可能含远程 choose/unchoose 效果：合批冲刷一次变更通知
    this.#host.flushRemoteChoicesNotification();
    const applied = list.length;
    if (applied > 0) {
      // 远程文档变化：UI 工具凭此清理本地失效选中（幽灵选择）
      this.#host.boardCore.activityEventBus.emit("hit-changed", {
        time: Date.now(),
      });
    }
    return { applied };
  }

  /**
   * 同步应用远端记录（调用方负责共驻留预热）
   * @param {import("../hit/operation.js").OperationRecord[]} records - 分子操作记录
   * @returns {{ applied: number }} 应用条数
   * @private
   */
  #applyRemoteOperationsCore(records) {
    return this.#applyIncomingRecords(this.#filterIncomingRecords(records));
  }

}

export { BoardApiRemoteService };
