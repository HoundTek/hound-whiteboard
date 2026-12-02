/**
 * @file 持久化键值映射
 * @description 以不可变 treap 保存键值，写入只复制搜索路径并共享其余结构。
 * @module kernel/utils/persistent-map
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { hashString } from "./hash.js";

/**
 * 创建映射节点
 * @param {string} key - 键
 * @param {*} value - 值
 * @returns {Object} 节点
 * @private
 */
function createNode(key, value) {
  return {
    key,
    value,
    priority: hashString(key),
    left: null,
    right: null,
    size: 1,
  };
}

/**
 * 更新节点聚合信息
 * @param {Object} node - 原节点
 * @returns {Object} 新节点
 * @private
 */
function updateNode(node) {
  return {
    ...node,
    size: (node.left?.size ?? 0) + (node.right?.size ?? 0) + 1,
  };
}

/**
 * 比较节点堆优先级
 * @param {Object} left - 左节点
 * @param {Object} right - 右节点
 * @returns {boolean} 左节点是否优先
 * @private
 */
function hasHigherPriority(left, right) {
  if (left.priority !== right.priority) return left.priority > right.priority;
  return left.key > right.key;
}

/**
 * 合并两棵不含重复键的子树
 * @param {?Object} left - 左子树
 * @param {?Object} right - 右子树
 * @returns {?Object} 合并根
 * @private
 */
function mergeNodes(left, right) {
  if (left === null) return right;
  if (right === null) return left;
  if (hasHigherPriority(left, right)) {
    return updateNode({ ...left, right: mergeNodes(left.right, right) });
  }
  return updateNode({ ...right, left: mergeNodes(left, right.left) });
}

/**
 * 持久化键值映射
 * @class
 * @description API 与 Map 的常用读取接口一致；set/delete 返回共享旧结构的新实例。
 */
class PersistentMap {
  /**
   * 根节点
   * @type {?Object}
   * @private
   */
  #root;

  /**
   * @param {?Object} [root=null] - 内部共享根节点
   */
  constructor(root = null) {
    this.#root = root;
  }

  /**
   * 键数量
   * @type {number}
   */
  get size() {
    return this.#root?.size ?? 0;
  }

  /**
   * 读取键值
   * @param {string} key - 键
   * @returns {*} 值；不存在时为 undefined
   */
  get(key) {
    let current = this.#root;
    while (current !== null) {
      if (key === current.key) return current.value;
      current = key < current.key ? current.left : current.right;
    }
    return undefined;
  }

  /**
   * 判断键是否存在
   * @param {string} key - 键
   * @returns {boolean} 是否存在
   */
  has(key) {
    return this.get(key) !== undefined;
  }

  /**
   * 写入键值并返回新映射
   * @param {string} key - 键
   * @param {*} value - 值
   * @returns {PersistentMap} 新映射；同值写入时返回当前实例
   */
  set(key, value) {
    if (this.get(key) === value) return this;
    const insert = (node) => {
      if (node === null) return createNode(key, value);
      if (key === node.key) return { ...node, value };
      if (key < node.key) {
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
    return new PersistentMap(insert(this.#root));
  }

  /**
   * 删除键并返回新映射
   * @param {string} key - 键
   * @returns {PersistentMap} 新映射；键不存在时返回当前实例
   */
  delete(key) {
    if (!this.has(key)) return this;
    const remove = (node) => {
      if (key < node.key) return updateNode({ ...node, left: remove(node.left) });
      if (key > node.key) return updateNode({ ...node, right: remove(node.right) });
      return mergeNodes(node.left, node.right);
    };
    return new PersistentMap(remove(this.#root));
  }

  /**
   * 按键排序遍历键
   * @returns {IterableIterator<string>} 键迭代器
   */
  *keys() {
    yield* this.#entries(node => node.key);
  }

  /**
   * 按键排序遍历值
   * @returns {IterableIterator<*>} 值迭代器
   */
  *values() {
    yield* this.#entries(node => node.value);
  }

  /**
   * 按键排序遍历键值对
   * @returns {IterableIterator<[string, *]>} 键值对迭代器
   */
  *entries() {
    yield* this.#entries(node => [node.key, node.value]);
  }

  /**
   * 中序遍历节点并映射输出
   * @param {(node: Object) => *} select - 输出映射
   * @returns {IterableIterator<*>} 输出迭代器
   * @private
   */
  *#entries(select) {
    const stack = [];
    let current = this.#root;
    while (current !== null || stack.length > 0) {
      while (current !== null) {
        stack.push(current);
        current = current.left;
      }
      current = stack.pop();
      yield select(current);
      current = current.right;
    }
  }
}

export { PersistentMap };
