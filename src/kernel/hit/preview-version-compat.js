/**
 * @file 预览版本兼容判断
 * @description 根据当前视图操作集判断 amend 预览是否可叠加、远端光标是否同组，以及视图是否应跟随新版本。
 * @module kernel/hit/preview-version-compat
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { INITIAL_VERSION_ID } from "./operation.js";

/**
 * 判断预览是否可叠加到当前视图
 * @param {{has: (operationId: string) => boolean}|undefined} viewOperationSet - 当前视图操作集或成员判断适配器
 * @param {string} groupId - 当前视图组 id
 * @param {string} baseGroupId - 预览 begin 时冻结的组 id
 * @param {string[]} baseParentIds - 预览 begin 时冻结的真实父版本 id；空数组表示根预览
 * @returns {boolean} 是否兼容
 *
 * @description
 * 内置初始版本不进任何操作集，但各端视图天然包含其空操作集，视为恒兼容。
 */
function canApplyPreview(viewOperationSet, groupId, baseGroupId, baseParentIds) {
  if (
    typeof groupId !== "string" ||
    typeof baseGroupId !== "string" ||
    groupId !== baseGroupId ||
    !Array.isArray(baseParentIds)
  ) {
    return false;
  }
  if (baseParentIds.length === 0) return true;
  return baseParentIds.every(
    (parentId) =>
      parentId === INITIAL_VERSION_ID || viewOperationSet?.has(parentId) === true,
  );
}

/**
 * 判断远端光标是否属于当前协作组
 * @param {string} viewGroupId - 当前协作组 id
 * @param {string} [cursorGroupId="main"] - 光标所属组 id
 * @returns {boolean} 是否显示远端光标
 */
function canShowCursor(viewGroupId, cursorGroupId) {
  const sourceGroupId = cursorGroupId === undefined ? "main" : cursorGroupId;
  return typeof sourceGroupId === "string" && sourceGroupId === viewGroupId;
}

/**
 * 判断当前视图是否应跟随到子版本
 * @param {?string} viewVersionId - 当前视图版本 id
 * @param {string[]} parentIds - 新版本的父版本 id 列表
 * @returns {boolean} 是否跟随
 */
function shouldAdvanceView(viewVersionId, parentIds) {
  return parentIds.includes(viewVersionId);
}

export { canApplyPreview, canShowCursor, shouldAdvanceView };
