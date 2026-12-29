/**
 * @file 命名选择与远端选择注册表
 * @description
 * 提供 choice 命名校验、序列化引用编解码以及远端协作者命名选择的双侧索引注册表。
 * @module kernel/board/choice-registry
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 匿名选择的名字
 * @description 未显式命名 choice 的选择（GUI 手势、CLI 单对象自动链）落入的共享匿名桶；
 * 匿名选择不进日志载荷、不进 choices 查询面。
 * @type {string}
 */
const ANONYMOUS_CHOICE_NAME = "~";

/**
 * choice 名的最大长度
 * @type {number}
 */
const CHOICE_NAME_MAX_LENGTH = 64;

/**
 * 判定 choice 名是否合法
 * @param {*} name - 候选名字
 * @returns {boolean} 是否合法
 *
 * @description
 * choice 名在线路形态 `"{source}/{choice}"` 中充当分段，故禁止含 `/`；
 * `~` 前缀保留给匿名桶。合法名为 1 至 64 个字符的字符串。
 */
function isValidChoiceName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= CHOICE_NAME_MAX_LENGTH &&
    !name.includes("/") &&
    !name.startsWith(ANONYMOUS_CHOICE_NAME)
  );
}

/**
 * 拼接远程 choice 引用的序列化形态
 * @param {string} source - 来源标识
 * @param {string} name - choice 名（匿名为 `~`）
 * @returns {string} 序列化引用，形如 `"{source}/{choice}"`
 */
function serializeChoiceRef(source, name) {
  return `${source}/${name}`;
}

/**
 * 解析远程 choice 引用的序列化形态
 * @param {string} ref - 序列化引用
 * @returns {{ source: string, name: string | undefined }} 解析结果（匿名选择的 name 为 undefined）
 */
function parseChoiceRef(ref) {
  const sep = ref.indexOf("/");
  const name = ref.slice(sep + 1);
  return {
    source: ref.slice(0, sep),
    name: name === ANONYMOUS_CHOICE_NAME ? undefined : name,
  };
}

/**
 * 远端命名选择注册表
 * @class
 * @description
 * 维护 `source → name → Set<objectId>` 与 `objectId → Set<"{source}/{choice}">` 双侧索引，
 * 支持按来源迁移、注销、断线清理以及 awareness 视图查询。
 * @author Zhou Chenyu
 */
class RemoteChoiceRegistry {
  /**
   * 远端选择正向索引（source → name → Set<objectId>）
   * @type {Map<string, Map<string, Set<string>>>}
   * @private
   */
  #bySource = new Map();

  /**
   * 远端选择反向索引（objectId → Set<"{source}/{choice}">）
   * @type {Map<string, Set<string>>}
   * @private
   */
  #byObject = new Map();

  /**
   * 查询对象是否处于远程活动状态
   * @param {string} objectId - 对象 id
   * @returns {boolean}
   */
  isRemoteActive(objectId) {
    return (this.#byObject.get(objectId)?.size ?? 0) > 0;
  }

  /**
   * 查询远程活动对象的来源（多来源时返回其中之一）
   * @param {string} objectId - 对象 id
   * @returns {string | undefined}
   */
  remoteActiveSource(objectId) {
    const refs = this.#byObject.get(objectId);
    if (refs === undefined || refs.size === 0) return undefined;
    return parseChoiceRef(refs.values().next().value).source;
  }

  /**
   * 查询对象的远程 choice 标签列表
   * @param {string} objectId - 对象 id
   * @returns {{ source: string, name: string | undefined }[]}
   */
  remoteChoicesOf(objectId) {
    const refs = this.#byObject.get(objectId);
    if (refs === undefined) return [];
    return [...refs].map(parseChoiceRef);
  }

  /**
   * 将所有远程选择成员写入目标集合
   * @param {Set<string>} target - 目标 id 集合
   * @returns {void}
   */
  collectMemberIds(target) {
    for (const byName of this.#bySource.values()) {
      for (const members of byName.values()) {
        for (const objectId of members) {
          target.add(objectId);
        }
      }
    }
  }

  /**
   * 列出全部远程命名选择（awareness 查询面）
   * @returns {{ source: string, name: string | undefined, ids: string[] }[]}
   */
  queryAll() {
    const choices = [];
    for (const [source, byName] of this.#bySource) {
      for (const [name, members] of byName) {
        choices.push({
          source,
          name: name === ANONYMOUS_CHOICE_NAME ? undefined : name,
          ids: [...members],
        });
      }
    }
    return choices;
  }

  /**
   * 撤销对象的全部远程活动登记（本地选择优先）
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  revoke(objectId) {
    const refs = this.#byObject.get(objectId);
    if (refs === undefined) return;
    for (const ref of [...refs]) {
      this.#removeRef(objectId, ref);
    }
  }

  /**
   * 登记远程命名选择（同一来源对同一对象只保留一个 choice）
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} source - 来源标识
   * @param {string} [choice] - choice 名（缺省为匿名桶）
   * @param {(id: string) => boolean} [isLocalActive] - 本地活跃判定（本地活跃对象忽略远程登记）
   * @returns {void}
   */
  applyChoose(objectIds, source, choice, isLocalActive) {
    const name = choice ?? ANONYMOUS_CHOICE_NAME;
    for (const id of objectIds) {
      if (typeof id !== "string" || isLocalActive?.(id)) continue;
      const refs = this.#byObject.get(id);
      if (refs !== undefined) {
        for (const ref of [...refs]) {
          if (parseChoiceRef(ref).source === source) {
            this.#removeRef(id, ref);
          }
        }
      }
      this.#addMember(source, name, id);
    }
  }

  /**
   * 注销指定来源对目标对象的远程选择登记
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} source - 来源标识
   * @returns {void}
   */
  applyUnchoose(objectIds, source) {
    for (const id of objectIds) {
      const refs = this.#byObject.get(id);
      if (refs === undefined) continue;
      for (const ref of [...refs]) {
        if (parseChoiceRef(ref).source === source) {
          this.#removeRef(id, ref);
        }
      }
    }
  }

  /**
   * 清理某来源的全部远程活动登记（断线清理）
   * @param {string} source - 来源标识
   * @returns {string[]} 被清理的对象 id 列表
   */
  clearSource(source) {
    const removed = [];
    const choices = this.#bySource.get(source);
    if (choices === undefined) return removed;
    for (const [name, members] of [...choices]) {
      for (const id of [...members]) {
        this.#removeRef(id, serializeChoiceRef(source, name));
        removed.push(id);
      }
    }
    return removed;
  }

  /**
   * 登记一条远程 choice 成员关系（写双侧索引）
   * @param {string} source - 来源标识
   * @param {string} name - choice 名（含匿名桶）
   * @param {string} objectId - 对象 id
   * @private
   */
  #addMember(source, name, objectId) {
    let choices = this.#bySource.get(source);
    if (choices === undefined) {
      choices = new Map();
      this.#bySource.set(source, choices);
    }
    let members = choices.get(name);
    if (members === undefined) {
      members = new Set();
      choices.set(name, members);
    }
    members.add(objectId);
    let refs = this.#byObject.get(objectId);
    if (refs === undefined) {
      refs = new Set();
      this.#byObject.set(objectId, refs);
    }
    refs.add(serializeChoiceRef(source, name));
  }

  /**
   * 移除一条远程 choice 的序列化引用（清双侧索引）
   * @param {string} objectId - 对象 id
   * @param {string} ref - 序列化引用
   * @private
   */
  #removeRef(objectId, ref) {
    const refs = this.#byObject.get(objectId);
    if (refs === undefined || !refs.has(ref)) return;
    refs.delete(ref);
    if (refs.size === 0) {
      this.#byObject.delete(objectId);
    }
    const { source, name } = parseChoiceRef(ref);
    const key = name ?? ANONYMOUS_CHOICE_NAME;
    const members = this.#bySource.get(source)?.get(key);
    if (members !== undefined) {
      members.delete(objectId);
      if (members.size === 0) {
        const choices = this.#bySource.get(source);
        choices.delete(key);
        if (choices.size === 0) {
          this.#bySource.delete(source);
        }
      }
    }
  }
}

export {
  ANONYMOUS_CHOICE_NAME,
  CHOICE_NAME_MAX_LENGTH,
  isValidChoiceName,
  serializeChoiceRef,
  parseChoiceRef,
  RemoteChoiceRegistry,
};
