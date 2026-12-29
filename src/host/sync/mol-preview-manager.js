/**
 * @file 远端分子预览管理器
 * @description
 * 管理来自远端协作者的实时分子移动预览（mol-begin / mol-amend / mol-end / mol-abort），
 * 负责版本基线兼容性过滤、消息水位去重、结束墓碑防重放以及超时失联清理。
 * @module host/sync/mol-preview-manager
 * @author Zhou Chenyu
 */

import { canApplyPreview } from "../../kernel/hit/preview-version-compat.js";

/**
 * 分子预览失联超时时间（毫秒）
 * @type {number}
 */
const DEFAULT_MOL_PREVIEW_TIMEOUT_MS = 3000;

/**
 * 分子预览状态墓碑上限（防止长期会话无限增长）
 * @type {number}
 */
const MAX_MOL_PREVIEW_STATES = 1000;

/**
 * 构造分子预览复合键（JSON 编码避免分隔符碰撞）
 * @param {string} source - 远端来源标识
 * @param {string} molId - 分子 id
 * @returns {string}
 */
function molPreviewKey(source, molId) {
  return JSON.stringify([source, molId]);
}

/**
 * 远端分子预览管理器
 * @class
 * @description
 * 集中持有分子预览登记表、消息水位/墓碑表与超时定时器表，
 * 通过宿主回调向视口渲染器写入/清除预览位置并触发静态缓存刷新。
 * @author Zhou Chenyu
 */
class MolPreviewManager {
  /**
   * 宿主回调集合
   * @type {{
   *   getBoardApi: () => Object | null,
   *   hasViewports: () => boolean,
   *   setPreviewPosition: (objectId: string, position: { x: number, y: number }) => void,
   *   clearPreviewPosition: (objectId: string) => void,
   *   requestStaticRender: () => void,
   * }}
   */
  #host;

  /**
   * 分子失联超时时长（毫秒）
   * @type {number}
   */
  #timeoutMs;

  /**
   * 分子预览登记表（(source,molId) 复合键 → 预览中的对象 id 集）
   * @type {Map<string, Set<string>>}
   */
  #previews;

  /**
   * 分子预览超时定时器表（(source,molId) 复合键 → 定时器）
   * @type {Map<string, ReturnType<typeof setTimeout>>}
   */
  #timers;

  /**
   * 分子预览消息水位与结束墓碑（按来源与分子复合键隔离）
   * @type {Map<string, { seq: number, closed: boolean }>}
   */
  #states;

  /**
   * @param {{
   *   getBoardApi: () => Object | null,
   *   hasViewports: () => boolean,
   *   setPreviewPosition: (objectId: string, position: { x: number, y: number }) => void,
   *   clearPreviewPosition: (objectId: string) => void,
   *   requestStaticRender: () => void,
   *   timeoutMs?: number,
   * }} host - 宿主适配回调与配置
   */
  constructor(host) {
    this.#host = host;
    this.#timeoutMs =
      typeof host.timeoutMs === "number" && host.timeoutMs > 0
        ? host.timeoutMs
        : DEFAULT_MOL_PREVIEW_TIMEOUT_MS;
    this.#previews = new Map();
    this.#timers = new Map();
    this.#states = new Map();
  }

  /**
   * 过滤与当前展示视图不兼容的远端分子消息
   * @param {Object} data - amend 消息，mol-amend 可包含多个分子
   * @returns {Object | null} 可转发的消息；完全不兼容时为 null
   */
  filterAwareness(data) {
    if (data?.kind === "mol-begin") {
      return this.#canApply(data) ? data : null;
    }
    if (data?.kind === "mol-amend") {
      const mols = (Array.isArray(data.mols) ? data.mols : []).filter((mol) =>
        this.#canApply(mol),
      );
      return mols.length > 0 ? { ...data, mols } : null;
    }
    return data;
  }

  /**
   * 处理远端分子预览消息（mol-begin / mol-amend / mol-end / mol-abort）
   * @description
   * 预览只存在于渲染器视图，对象数据在正式记录到达时归位；
   * 每个活跃分子挂超时兜底，消息中断时自动清理不残留。
   * @param {string} source - 远端来源标识
   * @param {Object} data - 分子消息载荷
   * @returns {void}
   */
  applyMessage(source, data) {
    if (!this.#host.hasViewports()) return;
    let changed = false;

    switch (data?.kind) {
      case "mol-begin": {
        if (typeof data.molId !== "string" || !Array.isArray(data.entries)) {
          return;
        }
        const key = molPreviewKey(source, data.molId);
        if (this.#states.has(key) || !this.#canApply(data)) return;
        this.#states.set(key, { seq: 0, closed: false });
        const ids = this.#ensurePreviewIds(key);
        for (const entry of data.entries) {
          if (typeof entry?.objectId !== "string") continue;
          const position = entry.before?.position ?? entry.create?.position;
          if (
            typeof position?.x !== "number" ||
            typeof position?.y !== "number"
          ) {
            continue;
          }
          this.#host.setPreviewPosition(entry.objectId, position);
          ids.add(entry.objectId);
          changed = true;
        }
        this.#resetTimer(key);
        break;
      }
      case "mol-amend": {
        if (!Array.isArray(data.mols)) return;
        for (const mol of data.mols) {
          if (typeof mol?.molId !== "string" || !Array.isArray(mol.entries)) {
            continue;
          }
          const key = molPreviewKey(source, mol.molId);
          const state = this.#states.get(key);
          if (!state || state.closed || !this.#canApply(mol)) continue;
          if (typeof mol.seq === "number") {
            if (mol.seq <= state.seq) continue;
            state.seq = mol.seq;
          }
          const ids = this.#ensurePreviewIds(key);
          for (const entry of mol.entries) {
            if (typeof entry?.objectId !== "string") continue;
            const position = entry.patch?.position;
            if (
              typeof position?.x !== "number" ||
              typeof position?.y !== "number"
            ) {
              continue;
            }
            this.#host.setPreviewPosition(entry.objectId, position);
            ids.add(entry.objectId);
            changed = true;
          }
          this.#resetTimer(key);
        }
        break;
      }
      case "mol-end": {
        if (typeof data.molId !== "string") return;
        // 提交结束：仅冻结定格并拒绝迟到 amend，保留预览到正式记录落地（applyFormalRecords）再原子交接，避免闪回原位
        const key = molPreviewKey(source, data.molId);
        this.#states.set(key, { seq: Infinity, closed: true });
        if (this.#states.size > MAX_MOL_PREVIEW_STATES) {
          this.#states.delete(this.#states.keys().next().value);
        }
        if (this.#previews.has(key)) {
          this.#resetTimer(key);
        }
        break;
      }
      case "mol-abort": {
        if (typeof data.molId !== "string") return;
        changed = this.#closePreview(source, data.molId);
        break;
      }
      default:
        return;
    }

    if (changed) {
      this.#host.requestStaticRender();
    }
  }

  /**
   * 按已接入的正式记录归位对应分子预览
   * @param {Object[]} records - 实际写入权威日志的远端记录
   * @returns {void}
   */
  applyFormalRecords(records) {
    let changed = false;
    for (const record of records) {
      if (typeof record?.molId !== "string" || typeof record.source !== "string") {
        continue;
      }
      changed = this.#closePreview(record.source, record.molId) || changed;
    }
    if (changed) {
      this.#host.requestStaticRender();
    }
  }

  /**
   * 清空全部分子预览登记、状态墓碑与超时定时器（断线 / 视图重建 / 销毁时调用）
   * @returns {void}
   */
  clearAll() {
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    this.#previews.clear();
    this.#states.clear();
  }

  /**
   * 清除指定来源的分子预览、状态与超时定时器
   * @param {string} source - 远端来源标识
   * @returns {boolean} 是否有预览或状态被清除
   */
  clearForSource(source) {
    if (typeof source !== "string") return false;
    const prefix = `[${JSON.stringify(source)},`;
    let changed = false;
    for (const key of [...this.#states.keys()]) {
      if (key.startsWith(prefix)) {
        this.#states.delete(key);
        changed = true;
      }
    }
    for (const key of [...this.#previews.keys()]) {
      if (key.startsWith(prefix) && this.#dropPreview(key)) {
        changed = true;
      }
    }
    for (const key of [...this.#timers.keys()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(this.#timers.get(key));
        this.#timers.delete(key);
      }
    }
    return changed;
  }

  /**
   * 关闭指定来源的分子预览并记录结束墓碑
   * @param {string} source - 分子来源
   * @param {string} molId - 分子 id
   * @returns {boolean} 是否清除了渲染预览
   * @private
   */
  #closePreview(source, molId) {
    const key = molPreviewKey(source, molId);
    this.#states.set(key, { seq: Infinity, closed: true });
    if (this.#states.size > MAX_MOL_PREVIEW_STATES) {
      this.#states.delete(this.#states.keys().next().value);
    }
    return this.#dropPreview(key);
  }

  /**
   * 判断分子预览的冻结基线是否兼容当前展示视图
   * @param {Object} message - 带 groupId 与 baseParentIds 的分子消息
   * @returns {boolean} 是否允许叠加
   * @private
   */
  #canApply(message) {
    const boardApi = this.#host.getBoardApi();
    const viewDigest = boardApi?.queryViewDigest();
    if (!boardApi || !viewDigest) return false;
    const viewOperationSet = {
      has: (operationId) => boardApi.hasOperationInView(operationId),
    };
    return canApplyPreview(
      viewOperationSet,
      viewDigest.groupId,
      message.groupId,
      message.baseParentIds,
    );
  }

  /**
   * 取分子的预览对象 id 集（无则创建）
   * @param {string} key - 来源与分子的复合键
   * @returns {Set<string>} 预览对象 id 集
   * @private
   */
  #ensurePreviewIds(key) {
    let ids = this.#previews.get(key);
    if (ids === undefined) {
      ids = new Set();
      this.#previews.set(key, ids);
    }
    return ids;
  }

  /**
   * 重置分子预览的超时定时器（到期按分子失联清预览）
   * @param {string} key - 来源与分子的复合键
   * @returns {void}
   * @private
   */
  #resetTimer(key) {
    const existing = this.#timers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    this.#timers.set(
      key,
      setTimeout(() => {
        this.#timers.delete(key);
        if (this.#dropPreview(key)) {
          this.#host.requestStaticRender();
        }
      }, this.#timeoutMs),
    );
  }

  /**
   * 清除分子的全部渲染预览（mol-end / mol-abort / 超时）
   * @param {string} key - 来源与分子的复合键
   * @returns {boolean} 是否有预览被清除
   * @private
   */
  #dropPreview(key) {
    const timer = this.#timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(key);
    }
    const ids = this.#previews.get(key);
    if (ids === undefined) return false;
    this.#previews.delete(key);
    for (const objectId of ids) {
      this.#host.clearPreviewPosition(objectId);
    }
    return true;
  }
}

export { MolPreviewManager, molPreviewKey, DEFAULT_MOL_PREVIEW_TIMEOUT_MS };
