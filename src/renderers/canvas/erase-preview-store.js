/**
 * @file 橡皮擦除预览状态仓
 * @description
 * 管理视口渲染器中的本机区段级橡皮草稿预览表与远端按来源隔离的对象级橡皮预览表，
 * 每次变更返回受影响的对象 id 集合以驱动渲染器做精确局部失效。
 * @module canvas/erase-preview-store
 * @author Zhou Chenyu
 */

import { resolveSourceColor } from "../../utils/source-color.js";

/**
 * 橡皮擦除预览状态仓
 * @class
 * @description
 * 封装本机与远端两套橡皮预览表的读写与差集计算；本机预览优先于远端预览生效。
 * @author Zhou Chenyu
 */
class ErasePreviewStore {
  /**
   * 本机橡皮草稿预览表（对象 id → 剩余草稿对象列表与标识色）
   * @type {Map<string, { surviving: Array<*>, color: ?string }>}
   * @private
   */
  #local;

  /**
   * 远端橡皮预览表（source → 受影响对象 id 集合与标识色）
   * @type {Map<string, { ids: Set<string>, color: string }>}
   * @private
   */
  #remote;

  constructor() {
    this.#local = new Map();
    this.#remote = new Map();
  }

  /**
   * 取得对象绘制时应使用的橡皮预览态（本机优先）
   * @param {string} objectId - 对象 id
   * @returns {{ surviving: Array<*> | null, color?: ?string } | undefined}
   */
  get(objectId) {
    const local = this.#local.get(objectId);
    if (local) return local;
    for (const entry of this.#remote.values()) {
      if (entry.ids.has(objectId)) {
        return { surviving: null, color: entry.color };
      }
    }
    return undefined;
  }

  /**
   * 更新本机橡皮草稿预览表并返回需要失效的对象 id 集合
   * @param {Map<string, { surviving: Array<*>, color?: ?string }>} [previews] - 最新本机预览表
   * @param {?string} [color=null] - 本端用户标识色
   * @returns {Set<string>} 变更前后所有受影响对象 id
   */
  setLocal(previews = new Map(), color = null) {
    const affectedIds = new Set([
      ...this.#local.keys(),
      ...(previews ? previews.keys() : []),
    ]);
    const next = new Map();
    for (const [id, entry] of previews ?? []) {
      next.set(id, {
        surviving: entry.surviving,
        color: entry.color ?? color ?? null,
      });
    }
    this.#local = next;
    return affectedIds;
  }

  /**
   * 更新指定远端来源的橡皮预览对象集合并返回需要失效的对象 id 集合
   * @param {string} source - 远端来源标识
   * @param {Iterable<string>} [objectIds=[]] - 受影响对象 id 集合
   * @param {?string} [color=null] - 可选覆盖标识色，缺省按 source 稳定取色
   * @returns {Set<string>} 变更前后所有受影响对象 id
   */
  setRemote(source, objectIds = [], color = null) {
    const prev = this.#remote.get(source)?.ids ?? new Set();
    const nextIds = new Set(
      Array.isArray(objectIds) ? objectIds : [...(objectIds ?? [])],
    );
    const affectedIds = new Set([...prev, ...nextIds]);
    if (nextIds.size === 0) {
      this.#remote.delete(source);
    } else {
      this.#remote.set(source, {
        ids: nextIds,
        color: color || resolveSourceColor(source),
      });
    }
    return affectedIds;
  }

  /**
   * 清空全部远端橡皮预览并返回需要失效的对象 id 集合
   * @returns {Set<string>} 被清除的远端预览对象 id 集合
   */
  clearRemote() {
    const affectedIds = new Set();
    if (this.#remote.size === 0) return affectedIds;
    for (const entry of this.#remote.values()) {
      for (const id of entry.ids) affectedIds.add(id);
    }
    this.#remote.clear();
    return affectedIds;
  }
}

export { ErasePreviewStore };
