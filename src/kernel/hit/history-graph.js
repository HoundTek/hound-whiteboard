/**
 * @file 共享历史 DAG
 * @description 以持久化操作集合保存普通版本与多父合并版本，提供确定性版本查询。
 * @module kernel/hit/history-graph
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { PersistentOperationSet } from "./operation-set.js";
import { createVersionNode } from "./version-node.js";
import { INITIAL_VERSION_ID } from "./operation.js";
import { hashString } from "../utils/hash.js";
import { canonicalJson } from "../utils/canonical-json.js";

/**
 * 共享历史 DAG
 * @description 内置初始版本（{@link INITIAL_VERSION_ID}）作为 DAG 根：它不是日志记录，
 * 操作集合为空，空板的写入 frontier 落在它上面，可从初始状态直接分支。
 * @class
 * @author Zhou Chenyu
 */
class HistoryGraph {
  /**
   * 版本 id 到版本节点的索引
   * @type {Map<string, Object>}
   * @private
   */
  #versions = new Map();

  /**
   * 版本变化订阅者
   * @type {Set<(change: {version: Object, previousVersion: ?Object, record: Object}) => void>}
   * @private
   */
  #listeners = new Set();

  /**
   * 最近应用的版本
   * @type {?Object}
   * @private
   */
  #lastVersion = null;

  /**
   * 全部版本操作集的增量并集缓存
   * @type {PersistentOperationSet}
   * @private
   */
  #mergedOperationSet = new PersistentOperationSet();

  /**
   * 构造共享历史图并登记内置初始版本
   * @description 初始版本的操作集合为空（不含自身 id），不进日志、不参与投影，
   * 只作为 DAG 根、空板写入 frontier 与分支目标存在。
   */
  constructor() {
    this.#versions.set(INITIAL_VERSION_ID, createVersionNode({
      id: INITIAL_VERSION_ID,
      parentIds: [],
      operationSet: new PersistentOperationSet(),
      sourceWatermark: {},
    }));
  }

  /**
   * 添加普通版本
   * @param {{id: string, parentIds: string[], sourceWatermark: Object<string, number>, operationSetRoot?: ?string}} options - 版本属性与可选声明根
   * @returns {Object} 版本节点
   */
  addVersion(options) {
    return this.#createVersion(options);
  }

  /**
   * 添加多父合并版本
   * @param {{id: string, parentIds: string[], sourceWatermark: Object<string, number>, operationSetRoot?: ?string}} options - 版本属性与可选声明根
   * @returns {Object} 版本节点
   */
  mergeVersions(options) {
    return this.#createVersion(options);
  }

  /**
   * 读取版本节点
   * @param {string} versionId - 版本 id
   * @returns {Object|undefined} 版本节点；不存在时为 undefined
   */
  getVersion(versionId) {
    return this.#versions.get(versionId);
  }

  /**
   * 创建用于批量预检的独立历史副本
   * @returns {HistoryGraph} 共享不可变操作集合的副本
   */
  clone() {
    const graph = new HistoryGraph();
    graph.#versions = new Map(this.#versions);
    graph.#mergedOperationSet = this.#mergedOperationSet;
    graph.#lastVersion = this.#lastVersion;
    return graph;
  }

  /**
   * 以另一张已重建图替换内部状态并保留当前对象与监听器
   * @param {HistoryGraph} restored - 按权威日志重建的图
   * @returns {void}
   */
  replaceWith(restored) {
    this.#versions = new Map(restored.#versions);
    this.#lastVersion = restored.#lastVersion;
    this.#mergedOperationSet = restored.#mergedOperationSet;
  }

  /**
   * 应用一条操作记录
   * @param {Object} record - 操作记录
   * @returns {Object} 版本节点
   */
  applyRecord(record) {
    const existing = this.getVersion(record.id);
    if (existing !== undefined) {
      const normalizedParents = [...new Set(
        record.parentIds ?? (record.parentId ? [record.parentId] : []),
      )].sort();
      if (existing.parentIds.join("\u0000") !== normalizedParents.join("\u0000")) {
        throw new Error(`版本 id 的父列表冲突：${record.id}`);
      }
      if (record.operationSetRoot != null && existing.operationSetRoot !== record.operationSetRoot) {
        throw new Error(`版本操作集根不匹配：${record.id}`);
      }
      return existing;
    }
    const previousVersion = this.#lastVersion;
    const options = {
      id: record.id,
      parentIds: record.parentIds ?? (record.parentId ? [record.parentId] : []),
      sourceWatermark: record.sourceWatermark ?? {},
      operationSetRoot: record.operationSetRoot ?? undefined,
    };
    const version = record.type === "merge-version"
      ? this.mergeVersions(options)
      : this.addVersion(options);
    this.#lastVersion = version;
    if (version !== previousVersion) {
      for (const listener of this.#listeners) {
        listener({ version, previousVersion, record });
      }
    }
    return version;
  }

  /**
   * 订阅版本变化
   * @param {(change: {version: Object, previousVersion: ?Object, record: Object}) => void} listener - 变化监听器
   * @returns {() => void} 退订函数
   */
  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * 全部版本元数据的确定性哈希
   * @type {string}
   */
  get historyHash() {
    const entries = this.listVersions().map((version) => [
      version.id,
      version.parentIds,
      version.operationSetRoot,
    ]).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return hashString(canonicalJson(entries));
  }

  /**
   * 导出全部版本
   * @returns {Object[]} 版本节点数组
   */
  listVersions() {
    return [...this.#versions.values()];
  }

  /**
   * 求全部版本操作集的并集，供共享历史诊断与兼容读取使用
   * @returns {PersistentOperationSet} 合并操作集合
   */
  getMergedOperationSet() {
    return this.#mergedOperationSet;
  }

  /**
   * 读取版本对应的持久化操作集合
   * @param {string} versionId - 版本 id
   * @returns {PersistentOperationSet} 操作集合
   */
  getOperationSet(versionId) {
    const version = this.getVersion(versionId);
    if (version === undefined) throw new Error(`历史版本不存在：${versionId}`);
    return version.operationSet;
  }

  /**
   * 计算记录对应的持久化操作集合
   * @param {string} id - 当前记录 id
   * @param {string[]} parentIds - 已归一化的父版本 id
   * @returns {PersistentOperationSet} 操作集合
   * @private
   */
  #operationSetForRecord(id, parentIds) {
    let operationSet = new PersistentOperationSet();
    for (const parentId of parentIds) {
      const parent = this.getVersion(parentId);
      if (parent === undefined) throw new Error(`版本 ${id} 的父版本不存在：${parentId}`);
      operationSet = operationSet.union(parent.operationSet);
    }
    return operationSet.add(id);
  }

  /**
   * 创建并登记版本
   * @param {{id: string, parentIds: string[], sourceWatermark: Object<string, number>, operationSetRoot?: ?string}} options - 版本属性与可选声明根
   * @returns {Object} 版本节点
   * @private
   */
  #createVersion({ id, parentIds, sourceWatermark, operationSetRoot }) {
    const normalizedParents = [...new Set(parentIds)].sort();
    const existing = this.#versions.get(id);
    if (existing !== undefined) {
      if (existing.parentIds.join("\u0000") !== normalizedParents.join("\u0000")) {
        throw new Error(`版本 id 的父列表冲突：${id}`);
      }
      if (operationSetRoot != null && existing.operationSetRoot !== operationSetRoot) {
        throw new Error(`版本操作集根不匹配：${id}`);
      }
      return existing;
    }
    const operationSet = this.#operationSetForRecord(id, normalizedParents);
    const version = createVersionNode({
      id,
      parentIds: normalizedParents,
      operationSet,
      sourceWatermark,
    });
    if (operationSetRoot != null && version.operationSetRoot !== operationSetRoot) {
      throw new Error(`版本操作集根不匹配：${id}`);
    }
    this.#versions.set(id, version);
    this.#mergedOperationSet = this.#mergedOperationSet.add(id);
    this.#lastVersion = version;
    return version;
  }
}

export { HistoryGraph };
