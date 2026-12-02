/**
 * @file 持久化操作集合
 * @description 以不可变 treap 保存操作 id，支持结构共享的添加、并集、查找与根哈希。
 * @module kernel/history/operation-set
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { hashString } from "../utils/hash.js";
import { canonicalJson } from "../utils/canonical-json.js";

/** 空操作集合根哈希。 */
const EMPTY_SET_HASH = hashString("operation-set:empty");

/**
 * 创建集合节点
 * @param {string} key - 操作 id
 * @returns {Object} 集合节点
 * @private
 */
function createNode(key) {
  return {
    key,
    priority: hashString(key),
    left: null,
    right: null,
    size: 1,
    hash: "",
  };
}

/**
 * 计算节点聚合值
 * @param {Object} node - 集合节点
 * @returns {Object} 更新后的节点
 * @private
 */
function updateNode(node) {
  const size = (node.left?.size ?? 0) + (node.right?.size ?? 0) + 1;
  return {
    ...node,
    size,
    hash: hashString(canonicalJson([
      node.left?.hash ?? null,
      node.key,
      node.right?.hash ?? null,
      size,
    ])),
  };
}

/**
 * 比较节点堆优先级
 * @param {Object} left - 左节点
 * @param {Object} right - 右节点
 * @returns {boolean} 左节点优先级是否更高
 * @private
 */
function hasHigherPriority(left, right) {
  if (left.priority !== right.priority) return left.priority > right.priority;
  return left.key > right.key;
}

/**
 * 按键查找节点
 * @param {?Object} root - 根节点
 * @param {string} key - 操作 id
 * @returns {?Object} 找到的节点
 * @private
 */
function findNode(root, key) {
  let current = root;
  while (current !== null) {
    if (current.key === key) return current;
    current = key < current.key ? current.left : current.right;
  }
  return null;
}

/**
 * 按 key 拆分集合，排除等于 key 的节点
 * @param {?Object} node - 集合根
 * @param {string} key - 拆分键
 * @returns {Array<?Object>} 小于与大于 key 的子树
 * @private
 */
function splitNode(node, key) {
  if (node === null) return [null, null];
  if (node.key === key) return [node.left, node.right];
  if (key < node.key) {
    const [left, right] = splitNode(node.left, key);
    return [left, updateNode({ ...node, left: right })];
  }
  const [left, right] = splitNode(node.right, key);
  return [updateNode({ ...node, right: left }), right];
}

/**
 * 以结构共享方式合并两个 treap
 * @param {?Object} left - 左根
 * @param {?Object} right - 右根
 * @returns {?Object} 合并根
 * @private
 */
function unionNodes(left, right) {
  if (left === null) return right;
  if (right === null) return left;
  if (left === right) return left;
  if (hasHigherPriority(right, left)) [left, right] = [right, left];
  const [less, greater] = splitNode(right, left.key);
  return updateNode({
    ...left,
    left: unionNodes(left.left, less),
    right: unionNodes(left.right, greater),
  });
}

/**
 * 持久化操作集合
 * @class
 * @author Zhou Chenyu
 */
class PersistentOperationSet {
  /**
   * 根节点
   * @type {?Object}
   * @private
   */
  #root;

  /**
   * 构造操作集合
   * @param {?Object} [root=null] - 内部共享根节点
   */
  constructor(root = null) {
    this.#root = root;
  }

  /**
   * 操作集合根哈希
   * @type {string}
   */
  get rootHash() {
    return this.#root?.hash ?? EMPTY_SET_HASH;
  }

  /**
   * 判断操作是否属于集合
   * @param {string} operationId - 操作 id
   * @returns {boolean} 是否存在
   */
  has(operationId) {
    let current = this.#root;
    while (current !== null) {
      if (operationId === current.key) return true;
      current = operationId < current.key ? current.left : current.right;
    }
    return false;
  }

  /**
   * 添加操作 id 并返回共享旧结构的新集合
   * @param {string} operationId - 操作 id
   * @returns {PersistentOperationSet} 新集合；已存在时返回当前实例
   */
  add(operationId) {
    if (this.has(operationId)) return this;
    const insert = (node) => {
      if (node === null) return updateNode(createNode(operationId));
      if (operationId < node.key) {
        const updated = updateNode({ ...node, left: insert(node.left) });
        if (hasHigherPriority(updated.left, updated)) {
          const promoted = updated.left;
          return updateNode({ ...promoted, right: updateNode({ ...updated, left: promoted.right }) });
        }
        return updated;
      }
      const updated = updateNode({ ...node, right: insert(node.right) });
      if (hasHigherPriority(updated.right, updated)) {
        const promoted = updated.right;
        return updateNode({ ...promoted, left: updateNode({ ...updated, right: promoted.left }) });
      }
      return updated;
    };
    return new PersistentOperationSet(insert(this.#root));
  }

  /**
   * 求两个操作集合的并集
   * @param {PersistentOperationSet} other - 另一操作集合
   * @returns {PersistentOperationSet} 合并后的新集合
   */
  union(other) {
    if (this.#root === other.#root) return this;
    return new PersistentOperationSet(unionNodes(this.#root, other.#root));
  }

  /**
   * 导出当前集合相对另一集合的新增 id
   * @param {PersistentOperationSet} other - 基准集合
   * @returns {string[]} 当前集合独有的操作 id
   */
  difference(other) {
    const output = [];
    const walk = (node) => {
      if (node === null) return;
      const counterpart = findNode(other.#root, node.key);
      if (counterpart?.hash === node.hash) return;
      if (counterpart === null) output.push(node.key);
      walk(node.left);
      walk(node.right);
    };
    walk(this.#root);
    return output.sort();
  }

  /**
   * 按字典序导出操作 id
   * @returns {string[]} 操作 id 数组
   */
  ids() {
    const output = [];
    const walk = (node) => {
      if (node === null) return;
      walk(node.left);
      output.push(node.key);
      walk(node.right);
    };
    walk(this.#root);
    return output;
  }
}

export { PersistentOperationSet };
