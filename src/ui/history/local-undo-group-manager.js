/**
 * @file 本地撤销分组管理器
 * @description 在前端维护长交互会话的撤销分组边界，使共享 OperationLog 仅承载原子批次 molId 与显式 targetOperationIds。
 * @module ui/history/local-undo-group-manager
 * @author Zhou Chenyu
 */

/**
 * 本地撤销分组管理器
 * @class
 * @description
 * 维护本端进行中与已闭合的撤销分组：
 * - 分组开启期间按单步 molId 撤销（保留选区会话上下文）；
 * - 分组正常闭合后，若最新默认可撤销操作命中闭合分组，则通过显式 targetMolIds 合并为一条 undo 记录整组撤回；
 * - 分组中止（如按 Esc 放弃）时丢弃分组记录，使随后产生的 discard 分子独立可撤。
 * @author Zhou Chenyu
 */
class LocalUndoGroupManager {
  /**
   * 进行中的分组表（groupKey -> molId 集合）
   * @type {Map<string, Set<string>>}
   * @private
   */
  #openGroups = new Map();

  /**
   * 已闭合分组的反向索引（molId -> 冻结的 molId 数组）
   * @type {Map<string, string[]>}
   * @private
   */
  #closedGroupsByMolId = new Map();

  /**
   * 开启一个本地撤销分组（已开启时保持幂等）
   * @param {string} key - 分组会话 key
   * @returns {void}
   */
  beginGroup(key) {
    if (typeof key !== "string" || key === "") return;
    if (!this.#openGroups.has(key)) {
      this.#openGroups.set(key, new Set());
    }
  }

  /**
   * 将一个分子批次 id 登记进开启中的分组
   * @param {string} key - 分组会话 key
   * @param {?string} molId - 分子批次 id
   * @returns {void}
   */
  recordMol(key, molId) {
    if (typeof key !== "string" || key === "") return;
    if (typeof molId !== "string" || molId === "") return;
    const members = this.#openGroups.get(key);
    if (!members) return;
    members.add(molId);
  }

  /**
   * 正常闭合一个本地撤销分组（无成员时直接清理）
   * @param {string} key - 分组会话 key
   * @returns {?string[]} 冻结的成员 molId 列表；空组或未开启时为 null
   */
  endGroup(key) {
    const members = this.#openGroups.get(key);
    if (!members) return null;
    this.#openGroups.delete(key);
    if (members.size === 0) return null;
    const list = Object.freeze([...members]);
    for (const molId of list) {
      this.#closedGroupsByMolId.set(molId, list);
    }
    return list;
  }

  /**
   * 中止一个本地撤销分组（丢弃未闭合记录，不纳入已闭合分组）
   * @param {string} key - 分组会话 key
   * @returns {void}
   */
  abortGroup(key) {
    this.#openGroups.delete(key);
  }

  /**
   * 当前是否存在开启中的本地撤销分组
   * @returns {boolean} 是否存在开启分组
   */
  hasOpenGroup() {
    return this.#openGroups.size > 0;
  }

  /**
   * 查询指定 molId 所属的已闭合分组
   * @param {?string} molId - 分子批次 id
   * @returns {?string[]} 组成员 molId 列表；未命中时为 null
   */
  getClosedGroupForMol(molId) {
    if (typeof molId !== "string" || molId === "") return null;
    return this.#closedGroupsByMolId.get(molId) ?? null;
  }

  /**
   * 经本地分组策略执行撤销
   * @param {Object} boardApi - 板 API（BoardApi 或 BoardApiRpc）
   * @param {string|{targetOperationIds?: string[], targetMolIds?: string[]}} [target] - 显式撤销目标
   * @returns {Promise<Object>} 撤销结果
   */
  async undo(boardApi, target) {
    if (!boardApi) {
      return { undone: false, targetNodeId: null, targetOperationIds: [], forcedEndMolIds: [] };
    }
    if (target !== undefined && target !== null) {
      return Promise.resolve(boardApi.undo(target));
    }
    if (this.hasOpenGroup()) {
      return Promise.resolve(boardApi.undo());
    }
    const latest =
      typeof boardApi.queryLatestUndoableOperation === "function"
        ? await Promise.resolve(boardApi.queryLatestUndoableOperation())
        : null;
    const groupMolIds = this.getClosedGroupForMol(latest?.molId);
    if (groupMolIds && groupMolIds.length > 0) {
      return Promise.resolve(boardApi.undo({ targetMolIds: [...groupMolIds] }));
    }
    return Promise.resolve(boardApi.undo());
  }

  /**
   * 清空全部进行中与已闭合的本地分组
   * @returns {void}
   */
  clear() {
    this.#openGroups.clear();
    this.#closedGroupsByMolId.clear();
  }
}

export { LocalUndoGroupManager };
