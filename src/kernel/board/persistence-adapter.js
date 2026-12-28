/**
 * @file 持久化适配器契约与默认实现
 * @description BoardCore 与文件系统之间的注入缝：契约 typedef 与内存模式的无操作默认实现；真实实现由 io 包按类 Git 布局注入。
 * @module kernel/board/persistence-adapter
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 持久化适配器
 * @description
 * BoardCore 的区块元数据与内容寻址 blob 读写注入缝。
 * 内存模式使用 createDefaultPersistenceAdapter()（无操作）；
 * 文件模式由 io 包的 createPersistenceAdapter({ driver, rootId }) 实现，
 * 存储布局 chunks/{chunkId}.json、hit/blobs/{aa}/{hash}.json。
 * @typedef {Object} PersistenceAdapter
 * @property {(chunkId: number) => Promise<{ tierGraph: any[], objectCoverIndex: any[], objectTypes: Array<[string, string|null]>, objectHashes: Array<[string, string]> }>} loadChunkMetadata - 加载区块元数据（层叠图、覆盖索引、对象类型与内容哈希映射）
 * @property {(chunkId: number, metadata: { tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>, objectHashes?: Array<[string, string]> }) => Promise<boolean>} saveChunkMetadata - 保存区块元数据
 * @property {(hashes: string[]) => Promise<Map<string, object>>} loadBlobs - 按内容哈希批量加载不可变对象快照
 * @property {(entries: Array<{ hash: string, data: object }>) => Promise<boolean>} saveBlobs - 批量保存不可变对象快照
 */

/**
 * 创建默认的持久化适配器（无操作实现）
 * @returns {PersistenceAdapter} 内存模式适配器
 */
function createDefaultPersistenceAdapter() {
  return {
    /**
     * 加载区块元数据
     * @param {number} _chunkId - 区块 id
     * @returns {Promise<{ tierGraph: any[], objectCoverIndex: any[], objectTypes: Array<[string, string|null]>, objectHashes: Array<[string, string]> }>} 空元数据
     */
    async loadChunkMetadata(_chunkId) {
      return {
        tierGraph: [],
        objectCoverIndex: [],
        objectTypes: [],
        objectHashes: [],
      };
    },

    /**
     * 保存区块元数据
     * @param {number} _chunkId - 区块 id
     * @param {{ tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>, objectHashes?: Array<[string, string]> }} _metadata - 区块元数据
     * @returns {Promise<boolean>} 恒 true
     */
    async saveChunkMetadata(_chunkId, _metadata) {
      return true;
    },

    /**
     * 按内容哈希批量加载对象快照
     * @param {string[]} _hashes - 内容哈希数组
     * @returns {Promise<Map<string, object>>} 空映射
     */
    async loadBlobs(_hashes) {
      return new Map();
    },

    /**
     * 批量保存内容寻址对象快照
     * @param {Array<{ hash: string, data: object }>} _entries - 哈希与快照条目数组
     * @returns {Promise<boolean>} 恒 true
     */
    async saveBlobs(_entries) {
      return true;
    },
  };
}

export { createDefaultPersistenceAdapter };
