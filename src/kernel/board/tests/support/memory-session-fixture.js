/**
 * @file 内存会话测试夹具
 * @description 用 Map 提供会话存储与 PersistenceAdapter 的测试替身，使 kernel 持久化测试不依赖 src/io。
 * @module kernel/board/tests/support/memory-session-fixture
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { createSessionStore } from "../../../store/session-store.js";

/**
 * 目录条目
 * @typedef {Object} MemorySessionEntry
 * @property {string} name - 条目名称
 * @property {boolean} isDir - 是否为目录
 * @property {boolean} isFile - 是否为文件
 */

/**
 * 内存会话夹具
 * @typedef {Object} MemorySessionFixture
 * @property {Object} driver - 绑定 root 的会话驱动（直接接收相对路径）
 * @property {ReturnType<typeof createSessionStore>} store - 会话存储
 * @property {import("../../persistence-adapter.js").PersistenceAdapter} adapter - 持久化适配器
 */

/**
 * 创建内存会话测试夹具
 * @returns {MemorySessionFixture} 驱动、会话存储与持久化适配器
 *
 * @description
 * 驱动只实现会话存储实际使用的 read/write/exists/ls/mkdir/mv/rm；
 * adapter 全部委托同一个 store，保证 journaler 写入与 BoardCore 读取共享同一份数据。
 */
function createMemorySessionFixture() {
  /**
   * 文件内容
   * @type {Map<string, string>}
   */
  const files = new Map();

  /**
   * 目录集合（含隐式父目录）
   * @type {Set<string>}
   */
  const dirs = new Set();

  /**
   * 规范化相对路径
   * @param {string} rel - 相对路径
   * @returns {string} 规范化后的路径
   */
  const normalize = (rel) => String(rel)
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");

  /**
   * 确保路径的所有父目录存在
   * @param {string} rel - 相对路径
   * @returns {void}
   */
  const ensureParents = (rel) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  };

  /**
   * 读取文件
   * @param {string} rel - 相对路径
   * @returns {Promise<string|null>} 文件内容；不存在时为 null
   */
  const read = async (rel) => {
    const path = normalize(rel);
    return files.get(path) ?? null;
  };

  /**
   * 写入文件
   * @param {string} rel - 相对路径
   * @param {string} content - 文件内容
   * @returns {Promise<boolean>} 是否成功
   */
  const write = async (rel, content) => {
    const path = normalize(rel);
    ensureParents(path);
    files.set(path, String(content));
    return true;
  };

  /**
   * 判断路径是否存在
   * @param {string} rel - 相对路径
   * @returns {Promise<boolean>} 是否存在
   */
  const exists = async (rel) => {
    const path = normalize(rel);
    return files.has(path) || dirs.has(path);
  };

  /**
   * 列出目录
   * @param {string} rel - 相对路径
   * @returns {Promise<MemorySessionEntry[]>} 直接子条目
   */
  const ls = async (rel) => {
    const path = normalize(rel);
    const prefix = path === "" || path === "." ? "" : `${path}/`;
    const entries = new Map();
    for (const key of files.keys()) {
      if (!key.startsWith(prefix) || key === prefix) continue;
      const rest = key.slice(prefix.length);
      const [name] = rest.split("/");
      if (name) {
        entries.set(name, { name, isDir: rest.includes("/"), isFile: !rest.includes("/") });
      }
    }
    for (const dir of dirs) {
      if (!dir.startsWith(prefix) || dir === prefix || dir === path) continue;
      const rest = dir.slice(prefix.length);
      const [name] = rest.split("/");
      if (name && !entries.has(name)) {
        entries.set(name, { name, isDir: true, isFile: false });
      }
    }
    return [...entries.values()];
  };

  /**
   * 创建目录
   * @param {string} rel - 相对路径
   * @returns {Promise<boolean>} 是否成功
   */
  const mkdir = async (rel) => {
    const path = normalize(rel);
    if (path !== "" && path !== ".") {
      ensureParents(path);
      dirs.add(path);
    }
    return true;
  };

  /**
   * 移动文件
   * @param {string} from - 源路径
   * @param {string} to - 目标路径
   * @returns {Promise<boolean>} 是否成功
   */
  const mv = async (from, to) => {
    const source = normalize(from);
    const target = normalize(to);
    if (!files.has(source)) return false;
    const content = files.get(source);
    files.delete(source);
    ensureParents(target);
    files.set(target, content);
    return true;
  };

  /**
   * 删除文件或目录子树
   * @param {string} rel - 相对路径
   * @returns {Promise<boolean>} 是否删除
   */
  const rm = async (rel) => {
    const path = normalize(rel);
    let removed = false;
    for (const key of [...files.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) {
        files.delete(key);
        removed = true;
      }
    }
    for (const dir of [...dirs]) {
      if (dir === path || dir.startsWith(`${path}/`)) {
        dirs.delete(dir);
        removed = true;
      }
    }
    return removed;
  };

  const driver = { read, write, exists, ls, mkdir, mv, rm };
  const store = createSessionStore(driver);

  /**
   * 适配器：把 PersistenceAdapter 契约委托给同一个会话存储
   * @type {import("../../persistence-adapter.js").PersistenceAdapter}
   */
  const adapter = {
    /**
     * 加载区块元数据
     * @param {number} chunkId - 区块 id
     * @returns {Promise<{tierGraph: any[], objectCoverIndex: any[], objectTypes: Array<[string, string|null]>, objectHashes: Array<[string, string]>}>} 区块元数据
     */
    async loadChunkMetadata(chunkId) {
      const list = await store.readAllChunkMetadata();
      const found = list.find((item) => item.chunkId === chunkId);
      if (found === undefined) {
        return {
          tierGraph: [],
          objectCoverIndex: [],
          objectTypes: [],
          objectHashes: [],
        };
      }
      return {
        tierGraph: found.tierGraph,
        objectCoverIndex: found.objectCoverIndex,
        objectTypes: found.objectTypes,
        objectHashes: found.objectHashes,
      };
    },

    /**
     * 保存区块元数据
     * @param {number} chunkId - 区块 id
     * @param {{tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>, objectHashes?: Array<[string, string]>}} metadata - 区块元数据
     * @returns {Promise<boolean>} 是否成功
     */
    async saveChunkMetadata(chunkId, metadata) {
      return store.writeChunkMetadata(chunkId, metadata);
    },

    /**
     * 按内容哈希批量加载不可变对象快照
     * @param {string[]} hashes - 内容哈希数组
     * @returns {Promise<Map<string, Object>>} 哈希到快照映射
     */
    async loadBlobs(hashes) {
      const result = new Map();
      if (!Array.isArray(hashes) || hashes.length === 0) return result;
      for (const hash of new Set(hashes)) {
        const data = await store.readBlob(hash);
        if (data !== null) result.set(hash, data);
      }
      return result;
    },

    /**
     * 批量保存不可变对象快照
     * @param {Array<{hash: string, data: Object}>} entries - 哈希与快照条目数组
     * @returns {Promise<boolean>} 是否全部成功
     */
    async saveBlobs(entries) {
      if (!Array.isArray(entries)) return false;
      for (const entry of entries) {
        if (!(await store.writeBlob(entry.hash, entry.data))) return false;
      }
      return true;
    },
  };

  return { driver, store, adapter };
}

export { createMemorySessionFixture };
