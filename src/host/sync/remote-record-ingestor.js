/**
 * @file 远端记录接入器
 * @description 为各同步通道提供共享的记录去重、依赖预检、乱序缓冲与权威日志水位驱动接入。
 * @module host/sync/remote-record-ingestor
 * @author Zhou Chenyu
 */

import {
  OPERATION_TYPES,
  compareRecords,
  makeOperationId,
  parseOperationId,
  validateOperation,
  INITIAL_VERSION_ID,
} from "../../kernel/hit/operation.js";

/**
 * 计算各来源已追加的最大操作序号
 * @param {Object[]} records - 记录数组
 * @returns {Map<string, number>} 来源到最大序号的映射
 */
function maxSeqBySource(records) {
  const map = new Map();
  for (const record of records) {
    const parsed = parseOperationId(record.id);
    if (parsed !== null && parsed.n > (map.get(record.source) ?? 0)) {
      map.set(record.source, parsed.n);
    }
  }
  return map;
}

/**
 * 按超分子分组记录
 * @param {Map<string, Object>} pending - 待接入记录表
 * @returns {Object[][]} 分组结果
 */
function groupPending(pending) {
  const groups = [];
  const bySupra = new Map();
  for (const record of pending.values()) {
    const supraId = record.supraId ?? null;
    if (supraId === null) {
      groups.push([record]);
      continue;
    }
    let group = bySupra.get(supraId);
    if (group === undefined) {
      group = [];
      bySupra.set(supraId, group);
    }
    group.push(record);
  }
  for (const group of bySupra.values()) {
    group.sort((a, b) => {
      if (a.source !== b.source) return a.source < b.source ? -1 : 1;
      return parseOperationId(a.id).n - parseOperationId(b.id).n;
    });
    let run = [group[0]];
    groups.push(run);
    for (let i = 1; i < group.length; i += 1) {
      const prev = parseOperationId(group[i - 1].id).n;
      const curr = parseOperationId(group[i].id).n;
      if (curr !== prev + 1) {
        run = [];
        groups.push(run);
      }
      run.push(group[i]);
    }
  }
  return groups;
}

/**
 * 取记录应用前必须已经进入日志的语义目标
 * @param {Object} record - 操作记录
 * @param {import("../../kernel/hit/operation-log.js").OperationLog} log - 当前操作日志
 * @returns {string[]|null} 目标记录 id 列表；目标超分子尚未闭合时为 null
 */
function semanticDependencies(record, log) {
  switch (record.type) {
    case OPERATION_TYPES.UNDO: {
      const dependencies = [
        ...(record.payload.targetOperationIds ?? []),
        ...(typeof record.payload.targetNodeId === "string" ? [record.payload.targetNodeId] : []),
      ];
      if (typeof record.payload.targetSupraId === "string") {
        const close = log.getSupraClose(record.payload.targetSupraId);
        if (close === null) return null;
        dependencies.push(close.id);
      }
      return dependencies;
    }
    case OPERATION_TYPES.REDO:
      return [record.payload.targetUndoId];
    case OPERATION_TYPES.BRANCH_GROUP:
    case OPERATION_TYPES.RESTORE_VERSION:
      return [record.payload.targetVersionId];
    default:
      return [];
  }
}

/**
 * 创建远端记录接入器
 * @param {Object} options - 接入选项
 * @param {import("../../kernel/board/board-core.js").BoardCore} options.boardCore - 白板核心
 * @param {import("../../kernel/api/board-api.js").BoardApi} options.boardApi - 内核 API
 * @param {(error: Error, record: Object) => void} [options.onReject] - 确定无法接入的记录回调
 * @param {(records: Object[]) => void} [options.onApplied] - 实际写入权威日志的记录回调
 * @returns {{ingest: Function, drain: Function, close: Function, pendingCount: number, rejectedCount: number}} 接入器句柄
 *
 * @description
 * 各通道共享同一权威日志水位；其他通道或本地提交推进日志时会再次整理 pending。
 * 确定非法或应用失败的记录会移出 pending 并上报，依赖已被隔离目标的记录级联隔离，
 * 缺序号或缺依赖的合法记录继续等待。close 后停止后续分组与回调，已在途的应用调用不回滚。
 */
function createRemoteRecordIngestor(options) {
  const { boardCore, boardApi, onReject, onApplied } = options;
  const log = boardCore.operationLog;

  /**
   * 待接入记录
   * @type {Map<string, Object>}
   */
  const pending = new Map();

  /**
   * 已隔离记录、原因及记录元数据
   * @type {Map<string, {error: Error, record: Object}>}
   */
  const rejected = new Map();

  /**
   * 是否正在排空，阻止 onAppend 重入
   * @type {boolean}
   */
  let draining = false;

  /**
   * 是否已关闭
   * @type {boolean}
   */
  let closed = false;

  /**
   * 隔离一条记录并上报原因
   * @param {Object} record - 记录
   * @param {Error} error - 失败原因
   * @returns {void}
   */
  const reject = (record, error) => {
    pending.delete(record.id);
    if (rejected.has(record.id)) return;
    rejected.set(record.id, { error, record });
    onReject?.(error, record);
  };

  /**
   * 取记录必须等待的显式依赖 id 列表
   * @param {Object} record - 操作记录
   * @returns {string[]} 依赖 id 列表
   */
  const dependencyIdsOf = (record) => {
    const ids = [
      ...(record.parentIds ?? (record.parentId === null ? [] : [record.parentId])),
    ];
    switch (record.type) {
      case OPERATION_TYPES.UNDO:
        if (Array.isArray(record.payload.targetOperationIds)) {
          ids.push(...record.payload.targetOperationIds);
        }
        if (typeof record.payload.targetNodeId === "string") {
          ids.push(record.payload.targetNodeId);
        }
        break;
      case OPERATION_TYPES.REDO:
        if (typeof record.payload.targetUndoId === "string") {
          ids.push(record.payload.targetUndoId);
        }
        break;
      case OPERATION_TYPES.BRANCH_GROUP:
      case OPERATION_TYPES.RESTORE_VERSION:
        if (typeof record.payload.targetVersionId === "string") {
          ids.push(record.payload.targetVersionId);
        }
        break;
      default:
        break;
    }
    return ids;
  };

  /**
   * 查找指定超分子对应的已隔离 close-supra 记录 id
   * @param {string} supraId - 超分子 id
   * @returns {string|null} 已隔离 close-supra 记录的 id；不存在时为 null
   */
  const rejectedCloseSupraId = (supraId) => {
    for (const [id, entry] of rejected) {
      if (
        entry.record.type === OPERATION_TYPES.CLOSE_SUPRA &&
        entry.record.payload.supraId === supraId
      ) {
        return id;
      }
    }
    return null;
  };

  /**
   * 级联隔离仍等待已被拒绝依赖的记录，直到不再产生新的隔离
   * @returns {void}
   */
  const cascadeRejectedDependencies = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const record of [...pending.values()]) {
        let blockedId = null;
        for (const id of dependencyIdsOf(record)) {
          if (id !== INITIAL_VERSION_ID && rejected.has(id)) {
            blockedId = id;
            break;
          }
        }
        if (blockedId === null) {
          const parsed = parseOperationId(record.id);
          if (parsed !== null && parsed.n > 1) {
            const predecessorId = makeOperationId(parsed.source, parsed.n - 1);
            if (rejected.has(predecessorId) && !log.has(predecessorId)) {
              blockedId = predecessorId;
            }
          }
        }
        if (
          blockedId === null &&
          record.type === OPERATION_TYPES.UNDO &&
          typeof record.payload.targetSupraId === "string"
        ) {
          blockedId = rejectedCloseSupraId(record.payload.targetSupraId);
        }
        if (blockedId === null) continue;
        const error = record.type === OPERATION_TYPES.BRANCH_GROUP &&
          blockedId === record.payload.targetVersionId
          ? new Error(`branch-group 的目标版本已被隔离：${blockedId}`)
          : new Error(`依赖目标已被隔离：${blockedId}`);
        reject(record, error);
        changed = true;
      }
    }
  };

  /**
   * 判定分组是否可接入
   * @param {Object[]} group - 记录分组
   * @param {Map<string, number>} nextSeq - 当前日志连续前缀的下一序号
   * @param {{has: Function, get: Function, getSupraClose: Function}} [targetLog=log] - 用于检查依赖的日志视图
   * @returns {boolean} 是否可接入
   */
  const isGroupApplicable = (group, nextSeq, targetLog = log) => {
    const sorted = [...group].sort((a, b) => {
      if (a.source !== b.source) return compareRecords(a, b);
      return parseOperationId(a.id).n - parseOperationId(b.id).n;
    });
    const first = parseOperationId(sorted[0].id);
    if (first === null) return false;
    let expected = nextSeq.get(sorted[0].source) ?? 1;
    for (const record of sorted) {
      const parsed = parseOperationId(record.id);
      if (parsed === null || parsed.source !== record.source || parsed.n !== expected) {
        return false;
      }
      const semantic = semanticDependencies(record, targetLog);
      if (semantic === null) return false;
      const dependencies = [
        ...(record.parentIds ?? (record.parentId === null ? [] : [record.parentId])),
        ...semantic,
      ];
      for (const id of dependencies) {
        // 内置初始版本不进日志，视为恒已满足
        if (id !== INITIAL_VERSION_ID && !targetLog.has(id) && !sorted.some((member) => member.id === id)) {
          return false;
        }
      }
      expected += 1;
    }
    return true;
  };

  /**
   * 收集当前 pending 中按因果拓扑可连续接入的最大有序分组序列
   * @returns {Object[][]} 按接入顺序排列的记录分组
   */
  const collectReadyGroups = () => {
    const nextSeq = new Map(
      [...maxSeqBySource(log.toJSON())].map(([source, n]) => [source, n + 1]),
    );
    const virtualById = new Map();
    const virtualLog = {
      has: (id) => virtualById.has(id) || log.has(id),
      get: (id) => virtualById.get(id) ?? log.get(id),
      getSupraClose: (supraId) => {
        for (const r of virtualById.values()) {
          if (r.type === OPERATION_TYPES.CLOSE_SUPRA && r.payload?.supraId === supraId) {
            return r;
          }
        }
        return log.getSupraClose(supraId);
      },
    };
    const remaining = new Map(pending);
    const readyGroups = [];
    for (;;) {
      const applicable = groupPending(remaining)
        .filter((group) => isGroupApplicable(group, nextSeq, virtualLog))
        .sort((a, b) => compareRecords(a[0], b[0]));
      if (applicable.length === 0) break;
      for (const group of applicable) {
        const sorted = [...group].sort((a, b) => {
          if (a.source !== b.source) return compareRecords(a, b);
          return parseOperationId(a.id).n - parseOperationId(b.id).n;
        });
        readyGroups.push(sorted);
        for (const record of sorted) {
          remaining.delete(record.id);
          virtualById.set(record.id, record);
          const parsed = parseOperationId(record.id);
          if (parsed !== null) {
            nextSeq.set(parsed.source, parsed.n + 1);
          }
        }
      }
    }
    return readyGroups;
  };

  /**
   * 逐组接入（整批失败时回退，确保精确隔离坏记录而不波及同批合法记录）
   * @param {Object[][]} groups - 有序记录分组
   * @returns {Promise<number>} 实际接入条数
   */
  const applyGroupsIndividually = async (groups) => {
    let applied = 0;
    for (const group of groups) {
      if (closed) break;
      const fresh = group.filter((record) => !log.has(record.id));
      for (const record of group) {
        if (log.has(record.id)) pending.delete(record.id);
      }
      if (fresh.length === 0) continue;
      let failure = null;
      try {
        await boardApi.applyRemoteOperations(fresh);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
      if (closed) break;
      const appliedRecords = [];
      for (const record of fresh) {
        if (log.has(record.id)) {
          appliedRecords.push(record);
          pending.delete(record.id);
        } else if (failure !== null) {
          reject(record, failure);
        }
      }
      applied += appliedRecords.length;
      if (appliedRecords.length > 0) {
        try {
          onApplied?.(appliedRecords);
        } catch (error) {
          console.error(
            `[remote-record-ingestor] 接入回调失败：${error?.message ?? error}`,
          );
        }
      }
    }
    return applied;
  };

  /**
   * 排空全部当前可接入分组（优先整批合入以跳过被覆盖历史快照的拉取，失败时回退逐组隔离）
   * @returns {Promise<{applied: number, pending: number, rejected: number}>} 本轮接入统计
   */
  const drain = async () => {
    let applied = 0;
    if (draining || closed) {
      return { applied, pending: pending.size, rejected: rejected.size };
    }
    if (pending.size === 0) {
      return { applied, pending: 0, rejected: rejected.size };
    }
    draining = true;
    try {
      for (;;) {
        if (closed) break;
        cascadeRejectedDependencies();
        if (closed) break;
        const readyGroups = collectReadyGroups();
        if (readyGroups.length === 0) break;
        const batch = [];
        for (const group of readyGroups) {
          for (const record of group) {
            if (log.has(record.id)) {
              pending.delete(record.id);
            } else {
              batch.push(record);
            }
          }
        }
        if (batch.length === 0) continue;
        if (readyGroups.length === 1) {
          applied += await applyGroupsIndividually(readyGroups);
          if (closed) break;
          continue;
        }
        let batchOk = false;
        try {
          await boardApi.applyRemoteOperations(batch);
          batchOk = true;
        } catch {
          batchOk = false;
        }
        if (closed) break;
        if (batchOk) {
          const appliedRecords = [];
          for (const record of batch) {
            if (log.has(record.id)) {
              appliedRecords.push(record);
              pending.delete(record.id);
            }
          }
          applied += appliedRecords.length;
          if (appliedRecords.length > 0) {
            try {
              onApplied?.(appliedRecords);
            } catch (error) {
              console.error(
                `[remote-record-ingestor] 接入回调失败：${error?.message ?? error}`,
              );
            }
          }
        } else {
          // 整批失败时只推进首组并回到外层循环，让 cascadeRejectedDependencies 立即级联隔离依赖项
          applied += await applyGroupsIndividually([readyGroups[0]]);
        }
        if (closed) break;
      }
    } finally {
      draining = false;
    }
    return { applied, pending: pending.size, rejected: rejected.size };
  };

  const unsubscribeAppend = log.onAppend(() => {
    queueMicrotask(() => {
      if (!draining && !closed && pending.size > 0) {
        void drain().catch((error) => {
          console.error(
            `[remote-record-ingestor] 排空失败：${error?.message ?? error}`,
          );
        });
      }
    });
  });

  return {
    /**
     * 接收一批远端记录并立即尝试接入
     * @param {Object[]} records - 记录数组
     * @returns {Promise<{applied: number, pending: number, rejected: number}>} 接入统计
     */
    async ingest(records) {
      if (closed) return { applied: 0, pending: pending.size, rejected: rejected.size };
      for (const record of Array.isArray(records) ? records : []) {
        if (record?.id === undefined || rejected.has(record.id) || log.has(record.id) || pending.has(record.id)) {
          continue;
        }
        const errors = validateOperation(record);
        if (errors.length > 0) {
          reject(record, new Error(errors.join("；")));
          continue;
        }
        pending.set(record.id, record);
      }
      return drain();
    },

    /**
     * 重新整理待接入记录
     * @returns {Promise<{applied: number, pending: number, rejected: number}>} 接入统计
     */
    drain,

    /**
     * 停止日志订阅并清空待接入记录；在途排空不再进入后续分组或触发回调
     * @returns {void}
     */
    close() {
      if (closed) return;
      closed = true;
      unsubscribeAppend();
      pending.clear();
    },

    /**
     * 待接入记录数
     * @type {number}
     */
    get pendingCount() {
      return pending.size;
    },

    /**
     * 已隔离记录数
     * @type {number}
     */
    get rejectedCount() {
      return rejected.size;
    },
  };
}

export { createRemoteRecordIngestor, maxSeqBySource };
