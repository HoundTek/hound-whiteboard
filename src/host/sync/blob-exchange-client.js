/**
 * @file 同步 Blob 按需交换与补拉客户端
 * @description
 * 封装网络协调器的按需快照批量拉取（request-blobs / respond-blobs）、并发单哈希去重、
 * 超时结算、迟到快照入库自愈以及缺失快照异步补拉，统一承载 CONC-1 在途请求表生命周期。
 * @module host/sync/blob-exchange-client
 * @author Zhou Chenyu
 */

import { computeBlobHash, isValidBlobHash } from "../../kernel/hit/blob-store.js";
import { TRACE_TIERS } from "../debug-trace.js";

/**
 * 默认按需 blob 请求超时毫秒数
 * @type {number}
 */
const DEFAULT_BLOB_REQUEST_TIMEOUT_MS = 5000;

/**
 * 单次 request-blobs 允许的最大哈希数
 * @type {number}
 */
const MAX_BLOB_REQUEST_BATCH = 512;

/**
 * 同步 Blob 交换与补拉管理器
 * @class
 * @description 独占在途 blob 请求表、单哈希去重表与补拉失败缓存，确保关闭时全部排空。
 * @author Zhou Chenyu
 */
class BlobExchangeClient {
  /**
   * 宿主依赖适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 请求超时毫秒数
   * @type {number}
   * @private
   */
  #requestTimeoutMs;

  /**
   * request-blobs 递增序号
   * @type {number}
   * @private
   */
  #requestSeq = 0;

  /**
   * 是否正在执行异步补拉 blob 后的状态自愈（防重入堆积）
   * @type {boolean}
   * @private
   */
  #repairingMissingBlobs = false;

  /**
   * 本轮补拉未命中的哈希集合（避免永久缺失哈希死循环）
   * @type {Set<string>}
   * @private
   */
  #failedBackfillHashes = new Set();

  /**
   * 在途按需 blob 批量请求表（CONC-1：respond-blobs/超时推进，结算清理，close 排空）
   * @type {Map<string, {missing: Set<string>, collected: Map<string, Object>, resolve: Function, timer: ReturnType<typeof setTimeout>|null}>}
   * @private
   */
  #pendingRequests = new Map();

  /**
   * 在途单哈希去重表（并发请求同一哈希复用同一网络批次）
   * @type {Map<string, Promise<Object|undefined>>}
   * @private
   */
  #inFlightPromises = new Map();

  /**
   * 绑定后的 resolver 回调引用（供注册与按引用解绑）
   * @type {(hashes: string[]) => Promise<Map<string, Object>>}
   * @private
   */
  #boundFetchRemoteBlobs;

  /**
   * @param {Object} host - 宿主能力适配器
   * @param {import("../../kernel/board/board-core.js").BoardCore} host.boardCore - 白板核心
   * @param {import("../../kernel/api/board-api.js").BoardApi} host.boardApi - 内核 API
   * @param {string} host.source - 本端来源标识
   * @param {() => boolean} host.isJoined - 是否处于 joined 状态
   * @param {(message: Object) => void} host.send - 发送 WS 消息
   * @param {(event: Object) => void} host.emitTrace - 发射调试轨迹事件
   * @param {number} [host.requestTimeoutMs=DEFAULT_BLOB_REQUEST_TIMEOUT_MS] - 超时毫秒数
   */
  constructor(host) {
    this.#host = host;
    this.#requestTimeoutMs = host.requestTimeoutMs ?? DEFAULT_BLOB_REQUEST_TIMEOUT_MS;
    this.#boundFetchRemoteBlobs = (hashes) => this.fetchRemoteBlobs(hashes);
  }

  /**
   * 将本客户端的远端拉取器安装到 BoardCore
   * @returns {void}
   */
  installResolver() {
    this.#host.boardCore.setBlobResolver?.(this.#boundFetchRemoteBlobs);
  }

  /**
   * 清空失败补拉缓存（例如新 peer 加入后允许重试此前缺失的哈希）
   * @returns {void}
   */
  resetFailedBackfill() {
    this.#failedBackfillHashes.clear();
  }

  /**
   * 写入远端附带的 blob 快照字典到本端 BlobStore
   * @param {Record<string, Object>|undefined} blobs - 哈希到快照映射
   * @returns {void}
   */
  ingestBlobs(blobs) {
    this.#host.boardCore.blobStore?.ingestObjectMap(blobs);
  }

  /**
   * 结算一条在途 blob 请求并清理定时器
   * @param {string} requestId - 请求 id
   * @returns {void}
   * @private
   */
  #settleRequest(requestId) {
    const entry = this.#pendingRequests.get(requestId);
    if (!entry) return;
    this.#pendingRequests.delete(requestId);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.resolve(entry.collected);
  }

  /**
   * 按内容哈希向房间按需批量拉取缺失快照（并发按哈希去重、超时安全收尾）
   * @param {string[]} hashes - 待拉取的 64 位十六进制哈希数组
   * @returns {Promise<Map<string, Object>>} 命中的哈希到快照映射
   */
  async fetchRemoteBlobs(hashes) {
    const result = new Map();
    if (!this.#host.isJoined() || !Array.isArray(hashes) || hashes.length === 0) {
      return result;
    }
    const valid = [...new Set(hashes.filter((hash) => isValidBlobHash(hash)))];
    if (valid.length === 0) return result;

    const boardCore = this.#host.boardCore;
    const waitPromises = [];
    const toRequest = [];
    for (const hash of valid) {
      const cached = boardCore.blobStore?.get(hash);
      if (cached !== undefined) {
        result.set(hash, cached);
        continue;
      }
      const existing = this.#inFlightPromises.get(hash);
      if (existing) {
        waitPromises.push(
          existing.then((data) => {
            if (data !== undefined) result.set(hash, data);
          }),
        );
      } else {
        toRequest.push(hash);
      }
    }

    for (let offset = 0; offset < toRequest.length; offset += MAX_BLOB_REQUEST_BATCH) {
      const chunk = toRequest.slice(offset, offset + MAX_BLOB_REQUEST_BATCH);
      const requestId = `${this.#host.source}:blob-${++this.#requestSeq}`;
      const batchPromise = new Promise((resolve) => {
        const entry = {
          missing: new Set(chunk),
          collected: new Map(),
          resolve,
          timer: null,
        };
        if (this.#requestTimeoutMs > 0) {
          entry.timer = setTimeout(
            () => this.#settleRequest(requestId),
            this.#requestTimeoutMs,
          );
        }
        this.#pendingRequests.set(requestId, entry);
        this.#host.send({ type: "request-blobs", requestId, hashes: chunk });
      });

      for (const hash of chunk) {
        const perHashPromise = batchPromise
          .then((collected) => collected.get(hash))
          .finally(() => {
            if (this.#inFlightPromises.get(hash) === perHashPromise) {
              this.#inFlightPromises.delete(hash);
            }
          });
        this.#inFlightPromises.set(hash, perHashPromise);
        waitPromises.push(
          perHashPromise.then((data) => {
            if (data !== undefined) result.set(hash, data);
          }),
        );
      }
    }

    await Promise.all(waitPromises);
    return result;
  }

  /**
   * 响应远端按需快照请求（仅查本地内存与本地盘，不触发远端递归）
   * @param {{source: string, requestId: string, hashes: string[]}} message - 请求消息
   * @returns {Promise<void>}
   */
  async handleRequestBlobs(message) {
    if (
      !this.#host.isJoined() ||
      typeof message.source !== "string" ||
      typeof message.requestId !== "string" ||
      !Array.isArray(message.hashes)
    ) {
      return;
    }
    const hashes = message.hashes
      .filter((hash) => isValidBlobHash(hash))
      .slice(0, MAX_BLOB_REQUEST_BATCH);
    if (hashes.length === 0) return;
    const boardCore = this.#host.boardCore;
    if (typeof boardCore.ensureBlobsLoaded === "function") {
      await boardCore.ensureBlobsLoaded(hashes, { remote: false });
    }
    if (!this.#host.isJoined()) return;
    const blobs = boardCore.blobStore?.exportObjectMap(hashes);
    if (!blobs) return;
    this.#host.send({
      type: "respond-blobs",
      to: message.source,
      requestId: message.requestId,
      blobs,
    });
  }

  /**
   * 处理远端返回的快照字典并推进在途请求
   * @param {{requestId?: string, blobs?: Record<string, Object>}} message - 响应消息
   * @returns {void}
   */
  handleRespondBlobs(message) {
    if (
      typeof message.requestId !== "string" ||
      !message.blobs ||
      typeof message.blobs !== "object" ||
      Array.isArray(message.blobs)
    ) {
      return;
    }
    const boardCore = this.#host.boardCore;
    const boardApi = this.#host.boardApi;
    const pending = this.#pendingRequests.get(message.requestId);
    let newlyStoredLate = 0;
    let newlyStoredCount = 0;
    for (const [hash, data] of Object.entries(message.blobs)) {
      if (!isValidBlobHash(hash)) continue;
      if (data === null || typeof data !== "object" || Array.isArray(data)) continue;
      try {
        if (computeBlobHash(data) !== hash) continue;
      } catch {
        continue;
      }
      const existed = boardCore.blobStore?.has(hash) === true;
      boardCore.blobStore?.put(data);
      if (!existed) {
        newlyStoredCount += 1;
      }
      if (pending) {
        if (pending.missing.has(hash)) {
          pending.collected.set(hash, data);
          pending.missing.delete(hash);
        }
      } else if (!existed) {
        newlyStoredLate += 1;
      }
    }
    if (newlyStoredCount > 0) {
      this.#failedBackfillHashes.clear();
    }
    if (pending) {
      if (pending.missing.size === 0) {
        this.#settleRequest(message.requestId);
      }
      return;
    }
    if (newlyStoredLate > 0 && boardApi.queryOpenMols().length === 0) {
      const result = boardApi.repairStateFromLog();
      if (result.repaired) {
        this.#host.emitTrace({
          tier: TRACE_TIERS.SUMMARY,
          cat: "sync",
          kind: "sync-repair-state",
          level: "WARN",
          data: {
            reason: "late-respond-blobs",
            lateBlobCount: newlyStoredLate,
            fixedIds: result.fixedIds,
          },
        });
        console.warn(
          `[sync] 收到迟到快照后已自动补齐物化状态（${result.fixedIds.join(", ")}）`,
        );
      }
    }
  }

  /**
   * 调度一次异步缺失快照补拉并在补齐后执行局部物化自愈
   * @param {string} reason - 追踪原因标识
   * @param {Object} [extraTraceData={}] - 额外追踪字段
   * @returns {void}
   */
  scheduleMissingBlobBackfill(reason, extraTraceData = {}) {
    const boardCore = this.#host.boardCore;
    const boardApi = this.#host.boardApi;
    if (
      !this.#host.isJoined() ||
      this.#repairingMissingBlobs ||
      typeof boardApi.collectMissingDerivedBlobHashes !== "function" ||
      typeof boardCore.ensureBlobsLoaded !== "function"
    ) {
      return;
    }
    const candidates = boardApi.collectMissingDerivedBlobHashes();
    const toFetch = candidates.filter((hash) => !this.#failedBackfillHashes.has(hash));
    if (toFetch.length === 0) return;
    this.#repairingMissingBlobs = true;
    void boardCore
      .ensureBlobsLoaded(toFetch)
      .then(() => {
        for (const hash of toFetch) {
          if (!boardCore.blobStore?.has(hash)) {
            this.#failedBackfillHashes.add(hash);
          }
        }
        if (!this.#host.isJoined() || boardApi.queryOpenMols().length > 0) return;
        const result = boardApi.repairStateFromLog();
        if (result.repaired) {
          this.#host.emitTrace({
            tier: TRACE_TIERS.SUMMARY,
            cat: "sync",
            kind: "sync-repair-state",
            level: "WARN",
            data: {
              reason,
              fetchedBlobs: toFetch.length,
              fixedIds: result.fixedIds,
              ...extraTraceData,
            },
          });
          console.warn(
            `[sync] 补拉缺失快照后已完成物化自愈（${result.fixedIds.join(", ")}）`,
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        this.#repairingMissingBlobs = false;
        if (!this.#host.isJoined() || boardApi.queryOpenMols().length > 0) return;
        const nextMissing = boardApi
          .collectMissingDerivedBlobHashes()
          .filter((hash) => !this.#failedBackfillHashes.has(hash));
        if (nextMissing.length > 0) {
          this.scheduleMissingBlobBackfill(reason, extraTraceData);
        }
      });
  }

  /**
   * 排空全部在途 blob 请求、清理缓存并解绑 BoardCore resolver
   * @returns {void}
   */
  close() {
    for (const requestId of [...this.#pendingRequests.keys()]) {
      this.#settleRequest(requestId);
    }
    this.#inFlightPromises.clear();
    this.#failedBackfillHashes.clear();
    if (this.#host.boardCore.getBlobResolver?.() === this.#boundFetchRemoteBlobs) {
      this.#host.boardCore.setBlobResolver(null);
    }
  }
}

export {
  DEFAULT_BLOB_REQUEST_TIMEOUT_MS,
  MAX_BLOB_REQUEST_BATCH,
  BlobExchangeClient,
};
