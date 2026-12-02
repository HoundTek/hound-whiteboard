/**
 * @file 本地历史游标
 * @description 跟踪当前 follow group 的真实 frontier，并分离权威写入集合与只读预览视图。
 * @module kernel/history/history-cursor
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
   * 是否跟随组 frontier 与 successor
   * @type {boolean}
   * @private
   */
  #following = true;

  /**
   * 本端记录来源
   * @type {?string}
   * @private
   */
  #source;

  /**
   * 当前 follow group id
   * @type {?string}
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
   * @param {{historyGraph: import("./history-graph.js").HistoryGraph, registry: import("./follow-group-registry.js").FollowGroupRegistry, source?: ?string, groupId?: string}} options - 历史图、组注册表、本端来源与初始组
   */
  constructor({ historyGraph, registry, source = null, groupId = "main" }) {
    this.#historyGraph = historyGraph;
    this.#registry = registry;
    this.#source = source;
    this.follow(groupId);
  }

  /**
   * 是否跟随组 frontier 与 successor
   * @type {boolean}
   */
  get following() {
    return this.#following;
  }

  /**
   * 当前 follow group id
   * @type {?string}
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
    let selectedGroupId = groupId;
    const visited = new Set([selectedGroupId]);
    while (true) {
      const successor = this.#registry.getSuccessor(selectedGroupId);
      if (successor === null || visited.has(successor.groupId)) break;
      selectedGroupId = successor.groupId;
      visited.add(selectedGroupId);
    }
    this.#following = true;
    this.#previewing = false;
    this.#selectGroup(selectedGroupId);
  }

  /**
   * 暂停跟随，保留当前视图与写入 frontier 并进入未分组状态
   * @returns {void}
   */
  unfollow() {
    if (this.#previewing) this.returnToCurrent();
    this.#following = false;
    this.#groupId = null;
  }

  /**
   * 精确跟随指定组，不跳过该组自身到既有 successor
   * @param {string} groupId - 目标组 id
   * @returns {void}
   */
  refollow(groupId) {
    this.#following = true;
    this.#previewing = false;
    this.#selectGroup(groupId);
  }

  /**
   * 在注册表更新后推进当前组或切到本组的新 successor
   * @param {Object} record - 已加入历史图与注册表的记录
   * @param {{local?: boolean}} [options={}] - 是否为本端写入；缺省按本端 source 判定
   * @returns {void}
   */
  advanceLocal(record, { local = this.#source !== null && record.source === this.#source } = {}) {
    if (!this.#following) {
      if (!local) return;
      this.#groupId = null;
      this.#writeParentIds = [record.id];
      this.#operationSet = this.#historyGraph.getOperationSet(record.id);
      if (!this.#previewing) {
        this.#viewCursor = createJoinCursor({
          groupId: null,
          parentIds: [record.id],
          historyGraph: this.#historyGraph,
        });
      }
      return;
    }
    if (record.groupId === null) return;
    const recordGroupId = record.groupId ?? "main";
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
      this.#selectGroup(recordGroupId);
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
    if (this.#following) {
      const viewParentIds = [...this.#viewCursor.parentIds];
      this.#selectGroup(this.#groupId);
      if (this.#previewing) {
        this.#viewCursor = createJoinCursor({
          groupId: this.#groupId,
          parentIds: viewParentIds,
          historyGraph: this.#historyGraph,
        });
      }
      return;
    }
    const writeCursor = createJoinCursor({
      groupId: null,
      parentIds: this.#writeParentIds,
      historyGraph: this.#historyGraph,
    });
    this.#writeParentIds = [...writeCursor.parentIds];
    this.#operationSet = writeCursor.operationSet;
    this.#viewCursor = createJoinCursor({
      groupId: null,
      parentIds: this.#viewCursor.parentIds,
      historyGraph: this.#historyGraph,
    });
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
