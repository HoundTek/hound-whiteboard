/**
 * @file 内容寻址对象快照仓库
 * @description 提供规范化 SHA-256 内容寻址哈希、轻量对象引用（ObjectBlobRef）、状态叶子哈希与内存 BlobStore。
 * @module kernel/hit/blob-store
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { canonicalJson } from "../utils/canonical-json.js";
import { hashString } from "../utils/hash.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";

/**
 * 轻量对象快照引用
 * @typedef {Object} ObjectBlobRef
 * @property {string} hash - 快照规范化 SHA-256 内容哈希（64 位小写十六进制）
 * @property {?string} type - 对象类型名（如 "StrokeObject"），缺省为 null
 * @property {?{left: number, top: number, width: number, height: number}} bounds - 世界外包矩形（4 个数字）
 */

/** SHA-256 初始哈希常量 @type {Uint32Array} */
const SHA256_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

/** SHA-256 轮常量 @type {Uint32Array} */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** UTF-8 编码器（跨浏览器 Worker 与 Node 共用） @type {TextEncoder} */
const UTF8_ENCODER = new TextEncoder();

/** 合法 64 位小写十六进制哈希正则 @type {RegExp} */
const BLOB_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * 纯 JS 同步 SHA-256（跨浏览器 Worker 与 Node 零依赖）
 * @param {string} input - UTF-8 字符串
 * @returns {string} 64 位小写十六进制哈希
 */
function sha256Hex(input) {
  const bytes = UTF8_ENCODER.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = SHA256_H[0];
  let h1 = SHA256_H[1];
  let h2 = SHA256_H[2];
  let h3 = SHA256_H[3];
  let h4 = SHA256_H[4];
  let h5 = SHA256_H[5];
  let h6 = SHA256_H[6];
  let h7 = SHA256_H[7];
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, "0") +
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0") +
    h5.toString(16).padStart(8, "0") +
    h6.toString(16).padStart(8, "0") +
    h7.toString(16).padStart(8, "0")
  );
}

/**
 * 校验内容寻址哈希格式
 * @param {*} hash - 待校验值
 * @returns {boolean} 是否为合法 64 位小写十六进制哈希
 */
function isValidBlobHash(hash) {
  return typeof hash === "string" && BLOB_HASH_PATTERN.test(hash);
}

/**
 * 计算对象快照的规范化内容寻址哈希（键序无关）
 * @param {Object} snapshot - 可序列化对象快照
 * @returns {string} 64 位小写十六进制 SHA-256 哈希
 */
function computeBlobHash(snapshot) {
  return sha256Hex(canonicalJson(snapshot));
}

/**
 * 归一化世界外包矩形为纯 4 数字结构
 * @param {*} rect - 矩形或 null
 * @returns {?{left: number, top: number, width: number, height: number}}
 */
function normalizeBounds(rect) {
  if (!rect || typeof rect !== "object") return null;
  const left = rect.left;
  const top = rect.top;
  const width = rect.width;
  const height = rect.height;
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return { left, top, width, height };
}

/**
 * 校验轻量对象引用（ObjectBlobRef）
 * @param {*} ref - 待校验引用
 * @returns {boolean} 是否合法
 */
function isValidBlobRef(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return false;
  if (!isValidBlobHash(ref.hash)) return false;
  if (ref.type !== undefined && ref.type !== null && typeof ref.type !== "string") {
    return false;
  }
  if (ref.bounds !== undefined && ref.bounds !== null) {
    if (normalizeBounds(ref.bounds) === null) return false;
  }
  return true;
}

/**
 * 归一化轻量对象引用
 * @param {ObjectBlobRef} ref - 原始引用
 * @returns {ObjectBlobRef} 规范化引用
 */
function normalizeBlobRef(ref) {
  return {
    hash: ref.hash,
    type: typeof ref.type === "string" ? ref.type : null,
    bounds: normalizeBounds(ref.bounds),
  };
}

/**
 * 从对象快照提取轻量内容寻址引用（含 4 数字世界外包盒）
 * @param {Object} snapshot - 对象序列化快照
 * @returns {ObjectBlobRef} 轻量引用
 */
function summarizeSnapshotRef(snapshot) {
  let bounds = null;
  try {
    const rect = getSerializedObjectWorldRect(snapshot);
    bounds = normalizeBounds(rect);
  } catch {
    bounds = null;
  }
  return {
    hash: computeBlobHash(snapshot),
    type: typeof snapshot?.type === "string" ? snapshot.type : null,
    bounds,
  };
}

/**
 * 归一化用于状态哈希的层位边数组
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [chunks] - 层位边集合
 * @returns {Array<{chunkId: string, below: string[], above: string[]}>}
 */
function normalizeChunksForStateHash(chunks) {
  return (chunks ?? []).map((entry) => ({
    chunkId: String(entry.chunkId),
    below: [...(entry.below ?? [])],
    above: [...(entry.above ?? [])],
  }));
}

/**
 * 计算对象状态哈希叶子（应然投影与物化摘要单一事实来源）
 * @description
 * 仅依赖内容寻址 payloadHash（与 trash 层位边），使零载荷应然投影与驻留对象物化摘要
 * 产出逐位一致的 HashTrie 叶子哈希。
 * @param {"objects"|"trash"} location - 对象位置
 * @param {string} payloadHash - 对象快照的规范化内容哈希
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [chunks] - trash 时的层位边
 * @returns {string} 叶子哈希
 */
function computeStateLeafHash(location, payloadHash, chunks) {
  const value =
    location === "objects"
      ? { location: "objects", payloadHash }
      : {
          location: "trash",
          payloadHash,
          chunks: normalizeChunksForStateHash(chunks),
        };
  return hashString(canonicalJson(value));
}

/**
 * 内容寻址对象快照仓库
 * @class
 * @description
 * 管理不可变对象快照的内存存储与持久化脏追踪：
 * 相同规范化内容的快照自动去重，写盘遵循不可变只增语义（hit/blobs/{aa}/{hash}.json）。
 * @author Zhou Chenyu
 */
class BlobStore {
  /**
   * 哈希到快照对象的不可变映射
   * @type {Map<string, Object>}
   * @private
   */
  #blobs = new Map();

  /**
   * 尚未落盘的脏哈希集合
   * @type {Set<string>}
   * @private
   */
  #dirty = new Set();

  /**
   * 已缓存的快照总数
   * @type {number}
   */
  get size() {
    return this.#blobs.size;
  }

  /**
   * 存入快照并返回轻量内容寻址引用
   * @param {Object} snapshot - 可序列化对象快照
   * @returns {ObjectBlobRef} 轻量引用
   */
  put(snapshot) {
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new TypeError("BlobStore.put 仅接受对象快照");
    }
    const ref = summarizeSnapshotRef(snapshot);
    if (!this.#blobs.has(ref.hash)) {
      this.#blobs.set(ref.hash, structuredClone(snapshot));
      this.#dirty.add(ref.hash);
    }
    return ref;
  }

  /**
   * 按预期哈希校验并存入快照（供网络接收与边界输入使用）
   * @param {string} expectedHash - 预期内容哈希
   * @param {Object} snapshot - 对象快照
   * @returns {boolean} 是否为新增条目
   * @throws {Error} 哈希格式非法或与内容不匹配时抛出
   */
  putWithHash(expectedHash, snapshot) {
    if (!isValidBlobHash(expectedHash)) {
      throw new Error(`非法 blob 哈希：${String(expectedHash)}`);
    }
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new TypeError("BlobStore.putWithHash 仅接受对象快照");
    }
    const actualHash = computeBlobHash(snapshot);
    if (actualHash !== expectedHash) {
      throw new Error(
        `blob 内容哈希不匹配：预期 ${expectedHash}，实际 ${actualHash}`,
      );
    }
    if (this.#blobs.has(expectedHash)) return false;
    this.#blobs.set(expectedHash, structuredClone(snapshot));
    this.#dirty.add(expectedHash);
    return true;
  }

  /**
   * 批量载入已持久化的快照（不计入待落盘脏集）
   * @param {Iterable<[string, Object]>} entries - [hash, snapshot] 条目集合
   * @returns {number} 实际载入条数
   */
  loadPersistedEntries(entries) {
    let loaded = 0;
    for (const [hash, snapshot] of entries ?? []) {
      if (!isValidBlobHash(hash)) continue;
      if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
        continue;
      }
      if (computeBlobHash(snapshot) !== hash) continue;
      if (!this.#blobs.has(hash)) {
        this.#blobs.set(hash, snapshot);
        loaded += 1;
      }
      this.#dirty.delete(hash);
    }
    return loaded;
  }

  /**
   * 检查指定哈希是否存在
   * @param {string} hash - 内容哈希
   * @returns {boolean}
   */
  has(hash) {
    return this.#blobs.has(hash);
  }

  /**
   * 读取指定哈希的快照
   * @param {string} hash - 内容哈希
   * @returns {Object|undefined}
   */
  get(hash) {
    return this.#blobs.get(hash);
  }

  /**
   * 批量读取多个哈希的快照
   * @param {Iterable<string>} hashes - 哈希集合
   * @returns {Map<string, Object>} 命中的哈希到快照映射
   */
  getMany(hashes) {
    const result = new Map();
    for (const hash of hashes ?? []) {
      const data = this.#blobs.get(hash);
      if (data !== undefined) result.set(hash, data);
    }
    return result;
  }

  /**
   * 导出全部 [hash, snapshot] 条目
   * @returns {Array<[string, Object]>}
   */
  entries() {
    return [...this.#blobs.entries()];
  }

  /**
   * 导出尚未持久化的脏条目
   * @returns {Array<{hash: string, data: Object}>}
   */
  dirtyEntries() {
    const list = [];
    for (const hash of this.#dirty) {
      const data = this.#blobs.get(hash);
      if (data !== undefined) list.push({ hash, data });
    }
    return list;
  }

  /**
   * 标记指定哈希已完成持久化
   * @param {Iterable<string>} hashes - 已落盘哈希集合
   * @returns {void}
   */
  markPersisted(hashes) {
    for (const hash of hashes ?? []) {
      this.#dirty.delete(hash);
    }
  }

  /**
   * 导出指定哈希集合为可传输字典（缺失项忽略；空集返回 undefined）
   * @param {Iterable<string>} hashes - 哈希集合
   * @returns {Record<string, Object>|undefined} 哈希到快照的纯对象字典
   */
  exportObjectMap(hashes) {
    const out = {};
    let count = 0;
    for (const hash of hashes ?? []) {
      if (out[hash] !== undefined) continue;
      const data = this.#blobs.get(hash);
      if (data !== undefined) {
        out[hash] = data;
        count += 1;
      }
    }
    return count > 0 ? out : undefined;
  }

  /**
   * 从可传输字典校验并写入本端仓库（哈希不匹配条目按 DATA-1 静默忽略）
   * @param {Record<string, Object>|Map<string, Object>|Iterable<[string, Object]>|undefined} blobs - 快照集合
   * @returns {number} 新增写入条数
   */
  ingestObjectMap(blobs) {
    if (!blobs || typeof blobs !== "object") return 0;
    const entries =
      blobs instanceof Map
        ? blobs.entries()
        : typeof blobs[Symbol.iterator] === "function"
          ? blobs
          : Object.entries(blobs);
    let inserted = 0;
    for (const [hash, data] of entries) {
      if (this.#blobs.has(hash)) continue;
      try {
        if (this.putWithHash(hash, data)) inserted += 1;
      } catch {
        // 哈希非法或不匹配的条目静默丢弃
      }
    }
    return inserted;
  }
}

export {
  BlobStore,
  sha256Hex,
  isValidBlobHash,
  isValidBlobRef,
  normalizeBlobRef,
  computeBlobHash,
  summarizeSnapshotRef,
  computeStateLeafHash,
};
