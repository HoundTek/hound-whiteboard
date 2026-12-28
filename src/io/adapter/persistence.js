/**
 * @file 持久化适配器
 * @description 实现 kernel 的 PersistenceAdapter 契约（区块元数据 / 内容寻址 blob 批量读写），底层经 IoDriver 执行。
 * @module io/adapter/persistence
 * @author Zhou Chenyu
 */

import { joinRel } from "../core/dsl.js";
import { bindRoot } from "../driver/io-driver.js";

/** 合法 64 位小写十六进制哈希正则 @type {RegExp} */
const BLOB_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * 创建持久化适配器
 * @param {Object} params - 参数
 * @param {import("../driver/io-driver.js").IoDriver} params.driver - IoDriver 实现
 * @param {string} params.rootId - 白板根目录 id
 * @returns {Object} PersistenceAdapter 契约实现
 *
 * @description
 * 类 Git 存储布局：
 * - 区块元数据：{root}/chunks/{chunkId}.json，内容 { tierGraph, objectCoverIndex, objectTypes, objectHashes }
 * - 内容寻址对象快照：{root}/hit/blobs/{hash前2位}/{hash}.json，不可变只增
 */
export const createPersistenceAdapter = ({ driver, rootId }) => {
  /** @type {Object} 绑定 rootId 的驱动窄接口 */
  const d = bindRoot(driver, rootId);

  /**
   * 拼接区块元数据相对路径
   * @param {number} chunkId - 区块 id
   * @returns {string|null} 相对路径或 null
   */
  const chunkMetaRel = (chunkId) => {
    if (!Number.isInteger(chunkId)) return null;
    return joinRel("chunks", { __type: "File", name: String(chunkId), ext: "json" });
  };

  /**
   * 拼接内容寻址 blob 相对路径
   * @param {string} hash - 64 位小写十六进制哈希
   * @returns {string} 相对路径
   * @throws {TypeError} hash 格式非法时抛出
   */
  const blobRel = (hash) => {
    if (typeof hash !== "string" || !BLOB_HASH_PATTERN.test(hash)) {
      throw new TypeError(`非法 blob 哈希：${String(hash)}`);
    }
    return `hit/blobs/${hash.slice(0, 2)}/${hash}.json`;
  };

  return {
    /**
     * 加载区块元数据
     * @param {number} chunkId - 区块 id
     * @returns {Promise<{tierGraph: any[], objectCoverIndex: any[], objectTypes: Array<[string, string|null]>, objectHashes: Array<[string, string]>}>} 区块元数据
     */
    async loadChunkMetadata(chunkId) {
      const rel = chunkMetaRel(chunkId);
      if (rel === null) {
        return { tierGraph: [], objectCoverIndex: [], objectTypes: [], objectHashes: [] };
      }

      const content = await d.read(rel);
      if (content === null) {
        return { tierGraph: [], objectCoverIndex: [], objectTypes: [], objectHashes: [] };
      }

      try {
        const data = JSON.parse(content);
        return {
          tierGraph: Array.isArray(data?.tierGraph) ? data.tierGraph : [],
          objectCoverIndex: Array.isArray(data?.objectCoverIndex)
            ? data.objectCoverIndex
            : [],
          objectTypes: Array.isArray(data?.objectTypes) ? data.objectTypes : [],
          objectHashes: Array.isArray(data?.objectHashes) ? data.objectHashes : [],
        };
      } catch {
        return { tierGraph: [], objectCoverIndex: [], objectTypes: [], objectHashes: [] };
      }
    },

    /**
     * 保存区块元数据
     * @param {number} chunkId - 区块 id
     * @param {{tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>, objectHashes?: Array<[string, string]>}} metadata - 区块元数据
     * @returns {Promise<boolean>} 是否成功
     */
    async saveChunkMetadata(chunkId, metadata) {
      const rel = chunkMetaRel(chunkId);
      if (rel === null || !metadata || !Array.isArray(metadata.tierGraph)) {
        return false;
      }

      const content = JSON.stringify({
        tierGraph: metadata.tierGraph,
        objectCoverIndex: Array.isArray(metadata.objectCoverIndex)
          ? metadata.objectCoverIndex
          : [],
        objectTypes: Array.isArray(metadata.objectTypes)
          ? metadata.objectTypes
          : [],
        objectHashes: Array.isArray(metadata.objectHashes)
          ? metadata.objectHashes
          : [],
      });

      return d.write(rel, content);
    },

    /**
     * 按内容哈希批量加载不可变对象快照
     * @param {string[]} hashes - 内容哈希数组
     * @returns {Promise<Map<string, object>>} 哈希到快照映射（跳过缺失或损坏条目）
     */
    async loadBlobs(hashes) {
      const result = new Map();
      if (!Array.isArray(hashes) || hashes.length === 0) return result;

      const unique = [...new Set(hashes)];
      await Promise.all(
        unique.map(async (hash) => {
          const rel = blobRel(hash);
          const content = await d.read(rel);
          if (content === null) return;
          try {
            const parsed = JSON.parse(content);
            if (parsed && typeof parsed === "object") {
              result.set(hash, parsed);
            }
          } catch {
            // 损坏 blob 跳过
          }
        }),
      );

      return result;
    },

    /**
     * 批量保存内容寻址不可变对象快照（已存在时幂等跳过）
     * @param {Array<{ hash: string, data: object }>} entries - 哈希与快照条目数组
     * @returns {Promise<boolean>} 是否全部成功
     */
    async saveBlobs(entries) {
      if (!Array.isArray(entries)) return false;

      const results = await Promise.all(
        entries.map(async (entry) => {
          const rel = blobRel(entry?.hash);
          if (await d.exists(rel)) return true;
          return d.write(rel, JSON.stringify(entry.data));
        }),
      );

      return results.every(Boolean);
    },
  };
};
