/**
 * @file 对象 patch 语义
 * @description 统一定义对象 patch 的字段集合、处理顺序与纯快照合并规则。
 * @module kernel/objects/object-patch
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { canonicalJson } from "../utils/canonical-json.js";

/**
 * 对象 patch 的顶层字段集合
 * @type {string[]}
 */
const OBJECT_PATCH_FIELDS = ["position", "transform", "property", "data"];

/**
 * 按固定顺序将对象 patch 分发给适配器
 * @param {Record<string, any>} patch - 对象 patch
 * @param {{setPosition?: (position: {x: number, y: number}) => void, setTransform?: (transform: {a: number, b: number, c: number, d: number}) => void, mergeProperty?: (property: Record<string, any>) => void, mergeData?: (data: Record<string, any>) => void, appendList?: (key: string, items: any[]) => void}} handlers - 字段处理器
 * @returns {void}
 */
function applyObjectPatchOperations(patch, handlers) {
  if (patch?.position != null) {
    handlers.setPosition?.(patch.position);
  }
  if (patch?.transform != null) {
    handlers.setTransform?.(patch.transform);
  }
  if (patch?.property != null) {
    handlers.mergeProperty?.(patch.property);
  }
  if (patch?.data != null) {
    handlers.mergeData?.(patch.data);
  }
  if (typeof patch?.append?.key === "string") {
    handlers.appendList?.(patch.append.key, patch.append.items ?? []);
  }
}

/**
 * 将快照补丁合并到纯数据快照
 * @param {Object} snapshot - 原快照
 * @param {Object} patch - 快照补丁
 * @returns {Object} 新快照
 */
function applySnapshotPatch(snapshot, patch) {
  const next = { ...snapshot };
  applyObjectPatchOperations(patch, {
    setPosition(position) {
      next.position = { ...position };
    },
    setTransform(transform) {
      next.transform = { ...transform };
    },
    mergeProperty(property) {
      next.property = { ...snapshot.property, ...property };
    },
    mergeData(data) {
      next.data = { ...snapshot.data, ...data };
    },
    appendList(key, items) {
      next.data = {
        ...next.data,
        [key]: [...(next.data[key] ?? []), ...items],
      };
    },
  });
  return next;
}

/**
 * 比较前后对象快照的变更字段
 * @description 键序无关；任一字段在任一侧缺席时按缺席比较。
 * @param {Object} before - 修改前快照
 * @param {Object} after - 修改后快照
 * @returns {string[]} 发生变化的对象 patch 字段
 */
function diffObjectPatchFields(before, after) {
  return OBJECT_PATCH_FIELDS.filter((key) => {
    const beforeValue = before?.[key];
    const afterValue = after?.[key];
    if (beforeValue === undefined || afterValue === undefined) {
      return beforeValue !== afterValue;
    }
    return canonicalJson(beforeValue) !== canonicalJson(afterValue);
  });
}

export {
  OBJECT_PATCH_FIELDS,
  applyObjectPatchOperations,
  applySnapshotPatch,
  diffObjectPatchFields,
};
