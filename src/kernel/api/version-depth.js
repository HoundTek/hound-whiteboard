/**
 * @file 历史版本深度计算
 * @description 以迭代后序遍历计算版本在父链上的深度，避免深链历史递归爆栈。
 * @module kernel/api/version-depth
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 计算每个历史版本的深度
 * @param {Map<string, {id: string, parentIds: string[]}>} versionById - 版本 id 到版本节点的映射
 * @returns {Map<string, number>} 版本 id 到深度的映射（无父版本或父版本缺失时为 1）
 *
 * @description
 * 深度 = 父链上最长的版本数。迭代实现且按版本记忆化，时间复杂度 O(V+E)；
 * 父版本缺失按深度 1 处理，与既有递归口径一致。成环时把环上先遇到的节点按深度 1 截断。
 */
function computeVersionDepths(versionById) {
  const depths = new Map();

  /**
   * 迭代计算单个版本的深度
   * @param {string} startId - 起始版本 id
   * @returns {void}
   */
  const resolveDepth = (startId) => {
    if (depths.has(startId)) return;
    /** @type {Array<{ id: string, expanded: boolean }>} */
    const stack = [{ id: startId, expanded: false }];
    const inProgress = new Set();

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const version = versionById.get(frame.id);
      if (depths.has(frame.id)) {
        stack.pop();
        inProgress.delete(frame.id);
        continue;
      }
      if (!version) {
        stack.pop();
        inProgress.delete(frame.id);
        continue;
      }
      if (version.parentIds.length === 0) {
        depths.set(frame.id, 1);
        stack.pop();
        inProgress.delete(frame.id);
        continue;
      }

      if (!frame.expanded) {
        frame.expanded = true;
        inProgress.add(frame.id);
        for (const parentId of version.parentIds) {
          if (depths.has(parentId)) continue;
          if (inProgress.has(parentId)) {
            depths.set(parentId, 1);
            continue;
          }
          stack.push({ id: parentId, expanded: false });
        }
        continue;
      }

      let parentDepth = 0;
      for (const parentId of version.parentIds) {
        parentDepth = Math.max(parentDepth, depths.get(parentId) ?? 1);
      }
      depths.set(frame.id, parentDepth + 1);
      stack.pop();
      inProgress.delete(frame.id);
    }
  };

  for (const versionId of versionById.keys()) {
    resolveDepth(versionId);
  }
  return depths;
}

export { computeVersionDepths };
