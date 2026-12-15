/**
 * @file Follow group 注册表
 * @description 从历史记录增量派生各组 frontier、汇合写入游标与确定性后继组。
 * @module kernel/hit/follow-group-registry
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { compareRecords, INITIAL_VERSION_ID } from "./operation.js";
import { createJoinCursor } from "./join-cursor.js";

/**
 * Follow group 状态
 * @typedef {Object} FollowGroupState
 * @property {string} groupId - 组 id
 * @property {?string} originGroupId - branch-group 的来源组 id
 * @property {?Object} branchRecord - 建立当前组的 branch-group 记录
 * @property {string[]} headIds - 当前真实版本 frontier
 */

/**
 * 创建组状态
 * @param {string} groupId - 组 id
 * @param {?string} [originGroupId=null] - 来源组 id
 * @param {?Object} [branchRecord=null] - 建立组的记录
 * @param {string[]} [headIds=[]] - 初始 frontier
 * @returns {FollowGroupState} 组状态
 * @private
 */
function createGroupState(groupId, originGroupId = null, branchRecord = null, headIds = []) {
  return { groupId, originGroupId, branchRecord, headIds };
}

/**
 * 比较记录并在完全同序时以 id 决胜
 * @param {Object} left - 左记录
 * @param {Object} right - 右记录
 * @returns {number} 确定性比较结果
 * @private
 */
function compareBranchRecords(left, right) {
  const order = compareRecords(left, right);
  if (order !== 0) return order;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Follow group 注册表
 * @class
 * @author Zhou Chenyu
 */
class FollowGroupRegistry {
  /**
   * 共享历史图
   * @type {import("./history-graph.js").HistoryGraph}
   * @private
   */
  #historyGraph;

  /**
   * 组 id 到内部状态的索引
   * @description main 的初始 frontier 是内置初始版本：空板的第一次写入以初始版本为父，
   * 初始版本在任何真实记录进组后立即退出 frontier。
   * @type {Map<string, FollowGroupState>}
   * @private
   */
  #groups = new Map([["main", createGroupState("main", null, null, [INITIAL_VERSION_ID])]]);

  /**
   * 已应用的记录 id
   * @type {Set<string>}
   * @private
   */
  #appliedIds = new Set();

  /**
   * 构造注册表并按历史图的拓扑版本顺序回放记录
   * @param {{log: import("./operation-log.js").OperationLog, historyGraph: import("./history-graph.js").HistoryGraph}} options - 操作日志与已恢复历史图
   */
  constructor({ log, historyGraph }) {
    this.#historyGraph = historyGraph;
    for (const version of historyGraph.listVersions()) {
      const record = log.get(version.id);
      if (record) this.applyRecord(record);
    }
  }

  /**
   * 增量应用一条历史记录
   * @param {Object} record - 历史记录
   * @returns {void}
   */
  applyRecord(record) {
    if (this.#appliedIds.has(record.id)) return;
    this.#appliedIds.add(record.id);
    const groupId = record.groupId;
    if (typeof groupId !== "string" || groupId.length === 0) {
      throw new Error(`记录 ${record.id} 缺少有效 groupId`);
    }

    if (record.type === "branch-group") {
      const originGroupId = record.originGroupId !== undefined
        ? record.originGroupId
        : record.payload?.originGroupId === undefined
          ? "main"
          : record.payload.originGroupId;
      const previous = this.#groups.get(groupId);
      const state = previous ?? createGroupState(groupId);
      state.originGroupId = originGroupId;
      state.branchRecord = record;
      state.headIds = [record.id];
      this.#groups.set(groupId, state);
      return;
    }

    const state = this.#groups.get(groupId) ?? createGroupState(groupId);
    this.#groups.set(groupId, state);

    const parentIds = new Set(record.parentIds ?? (record.parentId ? [record.parentId] : []));
    // 普通记录与显式 merge 都只被其父版本收束：未被纳入的并发 head 继续保留；
    // 初始版本只占位空组 frontier：真实记录进组即退出，无父记录（历史数据）同样把它顶掉
    state.headIds = [...new Set([
      ...state.headIds.filter((headId) => !parentIds.has(headId) && headId !== INITIAL_VERSION_ID),
      record.id,
    ])].sort();
  }

  /**
   * 读取组状态快照
   * @param {string} groupId - 组 id
   * @returns {FollowGroupState|undefined} 状态快照；未知组为 undefined
   */
  getGroup(groupId) {
    const state = this.#groups.get(groupId);
    if (state === undefined) return undefined;
    return { ...state, headIds: [...state.headIds] };
  }

  /**
   * 读取组的真实版本 frontier
   * @param {string} groupId - 组 id
   * @returns {string[]} 排序后的版本 id；未知组为空数组
   */
  getHeadIds(groupId) {
    return [...(this.#groups.get(groupId)?.headIds ?? [])];
  }

  /**
   * 校验 follow group 存在
   * @param {string} groupId - 组 id
   * @returns {void}
   * @throws {Error} 组不存在时抛出
   */
  assertKnownGroup(groupId) {
    if (!this.#groups.has(groupId)) throw new Error(`未知 follow group：${groupId}`);
  }

  /**
   * 派生组的当前汇合写入游标
   * @param {string} groupId - 组 id
   * @returns {import("./join-cursor.js").JoinCursor} 汇合写入游标
   * @throws {Error} 组不存在时抛出
   */
  getCursor(groupId) {
    this.assertKnownGroup(groupId);
    return createJoinCursor({
      groupId,
      parentIds: this.getHeadIds(groupId),
      historyGraph: this.#historyGraph,
    });
  }

  /**
   * 读取某来源组的当前后继组
   * @param {string} groupId - 来源组 id
   * @returns {?FollowGroupState} compareRecords 全序最大的直接后继；不存在时为 null
   */
  getSuccessor(groupId) {
    let successor;
    for (const state of this.#groups.values()) {
      if (state.originGroupId !== groupId || state.branchRecord === null) continue;
      if (
        successor === undefined ||
        compareBranchRecords(state.branchRecord, successor.branchRecord) > 0
      ) {
        successor = state;
      }
    }
    return successor === undefined ? null : this.getGroup(successor.groupId);
  }

  /**
   * 导出全部组状态
   * @returns {FollowGroupState[]} main 在前、其余按组 id 排序的状态快照
   */
  listGroups() {
    return [...this.#groups.values()]
      .sort((left, right) => {
        if (left.groupId === "main") return -1;
        if (right.groupId === "main") return 1;
        return left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0;
      })
      .map((state) => this.getGroup(state.groupId));
  }
}

export { FollowGroupRegistry };
