/**
 * @file 本地历史游标
 * @description 跟踪当前 follow group 的真实 frontier，并分离权威写入集合与只读预览视图。
 * @module kernel/hit/history-cursor
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { createJoinCursor } from "./join-cursor.js";

/**
 * 本地历史游标
 * @class
 * @author Zhou Chenyu
 */
class HistoryCursor {
  /**
   * 共享历史图
   * @type {import("./history-graph.js").HistoryGraph}
   * @private
   */
  #historyGraph;

  /**
   * Follow group 注册表
   * @type {import("./follow-group-registry.js").FollowGroupRegistry}
   * @private
   */
  #registry;

  /**
   * 当前 follow group id
   * @type {string}
   * @private
   */
  #groupId = "main";

  /**
   * 当前展示视图的汇合游标
   * @type {import("./join-cursor.js").JoinCursor}
   * @private
   */
  #viewCursor;

  /**
   * 后续写入使用的真实父版本 frontier
   * @type {string[]}
   * @private
   */
  #writeParentIds = [];

  /**
   * 当前写入位置的操作集合
   * @type {import("./operation-set.js").PersistentOperationSet}
   * @private
   */
  #operationSet;

  /**
   * 是否处于独立只读预览
   * @type {boolean}
   * @private
   */
  #previewing = false;

  /**
   * 构造历史游标并跟随指定组及其后继组
   * @param {{historyGraph: import("./history-graph.js").HistoryGraph, registry: import("./follow-group-registry.js").FollowGroupRegistry, groupId?: string}} options - 历史图、组注册表与初始组
   */
  constructor({ historyGraph, registry, groupId = "main" }) {
    this.#historyGraph = historyGraph;
    this.#registry = registry;
    this.follow(groupId);
  }

  /**
   * 当前 follow group id
   * @type {string}
   */
  get groupId() {
    return this.#groupId;
  }

  /**
   * 是否处于独立只读预览
   * @type {boolean}
   */
  get previewing() {
    return this.#previewing;
  }

  /**
   * 读取当前展示视图的汇合游标
   * @returns {import("./join-cursor.js").JoinCursor} 展示游标
   */
  getViewCursor() {
    return this.#viewCursor;
  }

  /**
   * 读取后续写入的真实父版本 frontier
   * @returns {string[]} 排序后的父版本 id 副本
   */
  getWriteParentIds() {
    return [...this.#writeParentIds];
  }

  /**
   * 读取当前写入位置的操作集合
   * @returns {import("./operation-set.js").PersistentOperationSet} 当前权威操作集合
   */
  getOperationSet() {
    return this.#operationSet;
  }

  /**
   * 跟随指定组及其确定性 successor 链
   * @param {string} groupId - 起始组 id
   * @returns {void}
   */
  follow(groupId) {
    this.#previewing = false;
    this.#selectGroup(this.#resolveSuccessorTail(groupId));
  }

  /**
   * 精确跟随指定组，不跳过该组自身到既有 successor
   * @param {string} groupId - 目标组 id
   * @returns {void}
   */
  refollow(groupId) {
    this.#previewing = false;
    this.#selectGroup(groupId);
  }

  /**
   * 在注册表更新后推进当前组或切到本组的新 successor
   * @param {Object} record - 已加入历史图与注册表的记录
   * @returns {void}
   */
  advanceLocal(record) {
    const recordGroupId = record.groupId;
    if (typeof recordGroupId !== "string" || recordGroupId.length === 0) return;
    if (recordGroupId === this.#groupId) {
      this.#selectGroup(recordGroupId);
      return;
    }
    if (record.type !== "branch-group") return;
    const originGroupId = record.originGroupId !== undefined
      ? record.originGroupId
      : record.payload?.originGroupId === undefined
        ? "main"
        : record.payload.originGroupId;
    if (originGroupId === null) return;
    const currentGroup = this.#registry.getGroup(this.#groupId);
    if (originGroupId !== this.#groupId && currentGroup?.originGroupId !== originGroupId) return;
    const successor = this.#registry.getSuccessor(originGroupId);
    if (successor?.groupId === recordGroupId && recordGroupId !== this.#groupId) {
      this.#selectGroup(this.#resolveSuccessorTail(originGroupId));
    }
  }

  /**
   * 进入独立只读预览，不改变当前组或写入 frontier
   * @param {string} versionId - 目标版本 id
   * @returns {void}
   */
  preview(versionId) {
    this.#viewCursor = createJoinCursor({
      groupId: this.#groupId,
      parentIds: [versionId],
      historyGraph: this.#historyGraph,
    });
    this.#previewing = true;
  }

  /**
   * 退出独立只读预览并恢复当前写入视图
   * @returns {void}
   */
  returnToCurrent() {
    this.#viewCursor = createJoinCursor({
      groupId: this.#groupId,
      parentIds: this.#writeParentIds,
      historyGraph: this.#historyGraph,
    });
    this.#previewing = false;
  }

  /**
   * 按重算后的注册表重建当前写入与展示游标
   * @param {import("./follow-group-registry.js").FollowGroupRegistry} registry - 由本端日志重算的注册表
   * @returns {void}
   */
  rebuild(registry) {
    this.#registry = registry;
    const viewParentIds = [...this.#viewCursor.parentIds];
    this.#selectGroup(this.#groupId);
    if (this.#previewing) {
      this.#viewCursor = createJoinCursor({
        groupId: this.#groupId,
        parentIds: viewParentIds,
        historyGraph: this.#historyGraph,
      });
    }
  }

  /**
   * 沿直接 successor 链解析最终组
   * @param {string} groupId - 起始组 id
   * @returns {string} 链尾组 id；遇到环路时停在已访问组
   * @private
   */
  #resolveSuccessorTail(groupId) {
    let selectedGroupId = groupId;
    const visited = new Set([selectedGroupId]);
    while (true) {
      const successor = this.#registry.getSuccessor(selectedGroupId);
      if (successor === null || visited.has(successor.groupId)) break;
      selectedGroupId = successor.groupId;
      visited.add(selectedGroupId);
    }
    return selectedGroupId;
  }

  /**
   * 采用注册表中的组 frontier 更新当前写入状态
   * @param {string} groupId - 目标组 id
   * @returns {void}
   * @private
   */
  #selectGroup(groupId) {
    const cursor = this.#registry.getCursor(groupId);
    this.#groupId = groupId;
    this.#writeParentIds = [...cursor.parentIds];
    this.#operationSet = cursor.operationSet;
    if (!this.#previewing) this.#viewCursor = cursor;
  }
}

export { HistoryCursor };
