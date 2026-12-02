/**
 * @file 历史版本节点
 * @description 定义由持久化操作集合与父版本列表构成的不可变版本节点。
 * @module kernel/history/version-node
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 创建不可变版本节点
 * @param {{id: string, parentIds: string[], operationSet: import("./operation-set.js").PersistentOperationSet, sourceWatermark: Object<string, number>}} options - 节点属性
 * @returns {{id: string, parentIds: string[], operationSet: import("./operation-set.js").PersistentOperationSet, operationSetRoot: string, sourceWatermark: Object<string, number>}} 版本节点
 */
function createVersionNode({ id, parentIds, operationSet, sourceWatermark }) {
  return Object.freeze({
    id,
    parentIds: Object.freeze([...parentIds].sort()),
    operationSet,
    operationSetRoot: operationSet.rootHash,
    sourceWatermark: Object.freeze({ ...sourceWatermark }),
  });
}

export { createVersionNode };
