/**
 * @file 区块驻留与加载生命周期服务
 * @description
 * 封装 BoardCore 的区块加载/卸载、引用计数、按需驻留、区块对象条目落盘同步与驻留不变式校验。
 * @module kernel/board/chunk-residency
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BasicObject } from "../objects/basic-obj.js";
import { deserialize } from "../objects/object-deserializer.js";
import {
  CHUNK_LOAD_EVENTS,
  CHUNK_LOAD_STRATEGIES,
  ChunkLoader,
} from "../chunk/chunk-loader.js";
import { Chunk } from "../chunk/chunk.js";

/**
 * 区块驻留与加载生命周期服务
 * @class
 * @description 由 BoardCore 持有并委托执行区块加载/卸载、引用计数、按需驻留与驱逐不变式校验。
 * @author Zhou Chenyu
 */
class BoardResidencyService {
  /**
   * 所属 BoardCore 实例
   * @type {import("./board-core.js").BoardCore}
   * @private
   */
  #board;

  /**
   * 区块卸载开关（false 时根加载器不卸载区块，对象全量驻留）
   * @type {boolean}
   * @private
   */
  #chunkUnloadEnabled;

  /**
   * 驻留管理器（部分驻留 owner 的区块缓存；未设置时按需用临时 loader）
   * @type {{ensureChunks: Function}|null}
   * @private
   */
  #residencyManager = null;

  /**
   * 驻留驱逐标记：经卸载路径（chunkUnload）离场的对象 id
   * @type {Set<string>}
   * @private
   */
  #evictedObjectIds = new Set();

  /**
   * 宿主回调与日志适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * @param {import("./board-core.js").BoardCore} board - BoardCore 实例
   * @param {Object} host - 宿主能力适配器
   * @param {boolean} [host.chunkUnloadEnabled=true] - 是否允许卸载区块
   * @param {import("../utils/log/logger.js").Logger} host.log - 日志记录器
   * @param {(chunkId: number) => boolean} host.hasCoveredObjectInChunk - 检查是否存在覆盖指定区块的对象索引
   * @param {(objectId: string, json: string) => void} host.setPristineObjectJson - 写入盘上原始 JSON 指纹
   */
  constructor(board, host) {
    this.#board = board;
    this.#host = host;
    this.#chunkUnloadEnabled = host.chunkUnloadEnabled !== false;
  }

  /**
   * 设置驻留管理器
   * @param {{ensureChunks: Function}|null} manager - 区块驻留缓存
   * @returns {void}
   */
  setResidencyManager(manager) {
    this.#residencyManager = manager ?? null;
  }

  /**
   * 读取驻留管理器
   * @returns {{ensureChunks: Function}|null} 区块驻留缓存
   */
  getResidencyManager() {
    return this.#residencyManager;
  }

  /**
   * 解除指定对象的驻留驱逐标记（对象实例回到内存时调用）
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  clearEvictedObjectId(objectId) {
    this.#evictedObjectIds.delete(objectId);
  }

  /**
   * 创建一个绑定到本板的区块加载器
   * @param {number | string} requesterId - 请求方 id
   * @returns {ChunkLoader}
   */
  createChunkLoader(requesterId) {
    const board = this.#board;
    return new ChunkLoader({
      resolveChunkById: (chunkId) => board.rootChunkLoader.getChunkById(chunkId),
      eventBus: board.chunkLoadEventBus,
      requesterId,
    });
  }

  /**
   * FullLoad 指定区块并等待全部加载完成
   * @param {Chunk[]} chunks - 待加载的区块实例
   * @param {number | string} requesterId - loader 请求方 id
   * @returns {Promise<ChunkLoader>} 完成加载的 loader，由调用方负责销毁
   */
  async loadChunksAndWaitComplete(chunks, requesterId) {
    const loader = this.createChunkLoader(requesterId);
    await this.loadChunksIntoLoader(loader, chunks);
    return loader;
  }

  /**
   * 让指定 loader 以 FULL 策略持有区块并等待加载完成
   * @param {ChunkLoader} loader - 已创建的 loader
   * @param {Chunk[]} chunks - 待加载的区块实例
   * @returns {Promise<void>}
   */
  async loadChunksIntoLoader(loader, chunks) {
    const board = this.#board;
    await Promise.all(
      chunks.map((chunk) => {
        loader.trackChunk(chunk);
        const promise = new Promise((resolve) => {
          const handler = (payload) => {
            if (payload.chunkId === chunk.id) {
              board.chunkLoadEventBus.off(
                CHUNK_LOAD_EVENTS.LOAD_COMPLETE,
                handler,
              );
              resolve();
            }
          };
          board.chunkLoadEventBus.on(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, handler);
        });
        loader.emitLoadRequest(chunk, {
          strategy: CHUNK_LOAD_STRATEGIES.FULL,
        });
        return promise;
      }),
    );
  }

  /**
   * 获取某区块当前总持有数
   * @param {number} chunkId - 区块 id
   * @returns {number}
   */
  getChunkLoadCount(chunkId) {
    const chunkState = this.#board.chunkLoaded.get(chunkId);
    if (!chunkState) return 0;
    return chunkState.tempLoadedCount + chunkState.fullLoadedCount;
  }

  /**
   * 获取 AOM 成员覆盖的区块集合（活动对象、非活动层成员与远程活动对象均固定不驱逐）
   * @returns {Set<number>} 固定区块 id 集合
   */
  getPinnedChunkIds() {
    const board = this.#board;
    const pinned = new Set();
    const aom = board.activeObjectManager;
    const objectIds =
      typeof aom?.queryMemberIds === "function" ? aom.queryMemberIds() : [];
    for (const objectId of objectIds) {
      const covered = board.getObjectCoverChunks(objectId);
      for (const chunkId of covered ?? []) {
        pinned.add(chunkId);
      }
    }
    return pinned;
  }

  /**
   * 确保对象实例已驻留
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} [reason="residency"] - 加载原因
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   * @throws {Error} 已知对象在加载后仍未驻留时抛出
   */
  async ensureObjectsResident(objectIds, reason = "residency") {
    const board = this.#board;
    const ids = [
      ...new Set(
        (Array.isArray(objectIds) ? objectIds : []).filter(
          (objectId) => typeof objectId === "string" && objectId !== "",
        ),
      ),
    ];
    if (ids.length === 0) return null;

    const chunkIds = new Set();
    for (const objectId of ids) {
      const covered = board.getObjectCoverChunks(objectId);
      if (covered !== undefined && covered.size > 0) {
        for (const chunkId of covered) chunkIds.add(chunkId);
        continue;
      }
      for (const { chunk } of board.chunkLoaded.values()) {
        if (chunk?.objectManager?.staticGraph?.hasNode?.(objectId)) {
          chunkIds.add(chunk.id);
        }
      }
    }

    const release = await this.ensureChunksResident([...chunkIds], reason);
    let missing = ids.filter(
      (objectId) =>
        board.isObjectKnown(objectId) &&
        !board.objectLoaded.has(objectId) &&
        !board.trash.has(objectId),
    );
    if (missing.length > 0) {
      await this.#reconcileMissingObjectEntries(missing);
      missing = ids.filter(
        (objectId) =>
          board.isObjectKnown(objectId) &&
          !board.objectLoaded.has(objectId) &&
          !board.trash.has(objectId),
      );
    }
    if (missing.length > 0) {
      release?.();
      throw new Error(`对象驻留失败：${missing.join(", ")}`);
    }
    return release;
  }

  /**
   * 按区块静态图补齐缺失的对象条目
   * @param {string[]} objectIds - 缺失对象 id
   * @returns {Promise<void>}
   * @private
   */
  async #reconcileMissingObjectEntries(objectIds) {
    const board = this.#board;
    for (const objectId of objectIds) {
      const chunkIds = new Set(board.getObjectCoverChunks(objectId) ?? []);
      for (const { chunk } of board.chunkLoaded.values()) {
        if (chunk?.objectManager?.staticGraph?.hasNode?.(objectId)) {
          chunkIds.add(chunk.id);
        }
      }
      if (chunkIds.size > 0) {
        await this.#ensureObjectInstanceLoaded(objectId, chunkIds);
      }
    }
  }

  /**
   * 确保区块完整驻留
   * @param {Iterable<number>} chunkIds - 区块 id 集合
   * @param {string} [reason="residency"] - 加载原因
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   */
  async ensureChunksResident(chunkIds, reason = "residency") {
    const board = this.#board;
    const ids = [
      ...new Set(
        (Array.isArray(chunkIds) ? chunkIds : []).filter(Number.isInteger),
      ),
    ];
    if (ids.length === 0) return null;
    if (this.#residencyManager !== null) {
      await this.#residencyManager.ensureChunks(ids);
      this.#assertChunksFull(ids);
      return null;
    }
    if (this.#chunkUnloadEnabled === false) return null;

    const chunks = ids
      .map((chunkId) => board.getChunkById(chunkId))
      .filter(Boolean);
    const toLoad = chunks.filter(
      (chunk) => !(chunk.isLoad && !chunk.isTempLoad),
    );
    if (toLoad.length === 0) {
      this.#assertChunksFull(ids);
      return null;
    }

    const loader = await this.loadChunksAndWaitComplete(
      toLoad,
      `${reason}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      this.#assertChunksFull(ids);
    } catch (error) {
      loader.destroy(0);
      throw error;
    }
    return () => loader.destroy(300);
  }

  /**
   * 断言区块已完整驻留
   * @param {number[]} chunkIds - 区块 id 集合
   * @returns {void}
   * @throws {Error} 任一区块未完整加载时抛出
   * @private
   */
  #assertChunksFull(chunkIds) {
    const board = this.#board;
    const missing = chunkIds.filter((chunkId) => {
      const chunk = board.getChunkById(chunkId);
      return !chunk || !chunk.isLoad || chunk.isTempLoad;
    });
    if (missing.length > 0) {
      throw new Error(`区块驻留失败：${missing.join(", ")}`);
    }
  }

  /**
   * 确保区块元数据已加载（TEMP 加载，不持有 FULL 引用）
   * @param {Iterable<number>} chunkIds - 区块 id 集合
   * @returns {Promise<void>}
   */
  async ensureChunkMetadata(chunkIds) {
    const board = this.#board;
    const ids = [
      ...new Set(
        (Array.isArray(chunkIds) ? chunkIds : []).filter(Number.isInteger),
      ),
    ];
    for (const chunkId of ids) {
      const chunk = board.getChunkById(chunkId);
      if (chunk && !chunk.isLoad) {
        await chunk.loadTemp();
      }
    }
  }

  /**
   * 读取对象覆盖区块集合，缺失时回退到指定区块
   * @param {string} objectId - 对象 id
   * @param {number} fallbackChunkId - 回退区块 id
   * @returns {Set<number>} 覆盖区块集合
   * @private
   */
  #getEffectiveCoverChunkIds(objectId, fallbackChunkId) {
    const coveredChunkIds = this.#board.getObjectCoverChunks(objectId);
    return coveredChunkIds && coveredChunkIds.size > 0
      ? coveredChunkIds
      : new Set([fallbackChunkId]);
  }

  /**
   * 按区块加载对象实例到白板级对象表
   * @param {Chunk | number} chunkOrId - 区块实例或区块 id
   * @param {string} [boardRootPath] - 白板根路径
   * @returns {Promise<Map<number, BasicObject>>}
   */
  async loadChunkObjectEntries(chunkOrId, boardRootPath = this.#board.rootPath) {
    const board = this.#board;
    const chunk =
      typeof chunkOrId === "number" ? board.getChunkById(chunkOrId) : chunkOrId;
    const loadedObjects = new Map();
    const effectiveBoardRootPath =
      board.resolvePersistenceRootPath(boardRootPath);

    if (!chunk) return loadedObjects;
    if (!effectiveBoardRootPath && typeof board.getBlobResolver() !== "function") {
      return loadedObjects;
    }

    const objectIds = new Set(
      chunk.objectManager?.staticGraph?.getNodes?.() ?? [],
    );
    for (const objectId of board.getKnownObjectIds()) {
      if (board.getObjectCoverChunks(objectId)?.has(chunk.id)) {
        objectIds.add(objectId);
      }
    }

    const objectDataList = [];
    const unresolvedIds = [];
    const missingHashes = new Set();
    const pendingByHash = [];
    for (const objectId of objectIds) {
      const hash = board.getObjectBlobHash(objectId);
      if (hash) {
        const cached = board.blobStore.get(hash);
        if (cached) {
          objectDataList.push(cached);
        } else {
          missingHashes.add(hash);
          pendingByHash.push({ objectId, hash });
        }
      } else {
        unresolvedIds.push(objectId);
      }
    }
    const chunkKey = String(chunk.id);
    for (const [, entry] of board.trash) {
      const hash = entry?.ref?.hash;
      if (!hash || board.blobStore.has(hash)) continue;
      const touchesChunk = (entry.chunks ?? []).some(
        (c) => String(c.chunkId) === chunkKey,
      );
      if (touchesChunk) {
        missingHashes.add(hash);
      }
    }

    if (missingHashes.size > 0) {
      await board.ensureBlobsLoaded(missingHashes);
      for (const { hash } of pendingByHash) {
        const data = board.blobStore.get(hash);
        if (data) objectDataList.push(data);
      }
    }

    if (
      unresolvedIds.length > 0 &&
      typeof board.persistenceAdapter?.loadObjects === "function"
    ) {
      const legacyList = await board.persistenceAdapter.loadObjects(unresolvedIds);
      for (const data of legacyList ?? []) {
        if (data) objectDataList.push(data);
      }
    }

    for (const objectData of objectDataList) {
      let obj = null;
      try {
        obj = deserialize(objectData);
      } catch (error) {
        console.warn(
          `[board-core] 跳过不可反序列化的区块对象（${String(objectData?.id)}）：${error?.message ?? error}`,
        );
        continue;
      }
      const coveredChunkIds = this.#getEffectiveCoverChunkIds(obj.id, chunk.id);
      this.#host.setPristineObjectJson(obj.id, JSON.stringify(objectData));
      board.registerObjectInstance(obj, { coveredChunkIds });
      loadedObjects.set(obj.id, obj);
    }

    return loadedObjects;
  }

  /**
   * 保存指定区块归属的对象（写入内容寻址 BlobStore 与持久化适配器）
   * @param {Chunk | number} chunkOrId - 区块实例或区块 id
   * @param {string} [boardRootPath] - 白板根路径
   * @returns {Promise<void>}
   */
  async saveChunkObjectEntries(chunkOrId, boardRootPath = this.#board.rootPath) {
    const board = this.#board;
    const chunk =
      typeof chunkOrId === "number" ? board.getChunkById(chunkOrId) : chunkOrId;
    const effectiveBoardRootPath =
      board.resolvePersistenceRootPath(boardRootPath);
    if (!chunk || !effectiveBoardRootPath) return;

    const objectIds = [...(chunk.objectManager?.staticGraph.getNodes() ?? [])];
    const serializedObjects = objectIds
      .map((id) => board.getObjectById(id))
      .filter(Boolean)
      .map((obj) => obj.serialize());

    if (serializedObjects.length === 0) return;

    const entries = serializedObjects.map((data) => {
      const ref = board.blobStore.put(data);
      board.setObjectBlobHash(data.id, ref.hash);
      return { hash: ref.hash, data };
    });

    if (typeof board.persistenceAdapter?.saveBlobs === "function") {
      await board.persistenceAdapter.saveBlobs(entries);
    } else if (typeof board.persistenceAdapter?.saveObjects === "function") {
      await board.persistenceAdapter.saveObjects(serializedObjects);
    }
  }

  /**
   * 判断对象是否因覆盖区块均未 FULL 持有而合法未驻留
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否合法未驻留
   */
  isObjectLegallyUnloaded(objectId) {
    const board = this.#board;
    if (this.isObjectEvicted(objectId)) return true;
    if (!board.isObjectKnown(objectId)) return false;
    const coveredChunkIds = board.getObjectCoverChunks(objectId);
    if (coveredChunkIds && coveredChunkIds.size > 0) {
      for (const chunkId of coveredChunkIds) {
        const chunk = board.getChunkById(chunkId);
        if (chunk?.isLoad && !chunk.isTempLoad) return false;
      }
      return true;
    }
    let foundOnlyTemp = false;
    for (const { chunk } of board.chunkLoaded.values()) {
      if (!chunk?.objectManager?.staticGraph?.hasNode(objectId)) continue;
      if (chunk.isLoad && !chunk.isTempLoad) return false;
      foundOnlyTemp = true;
    }
    return foundOnlyTemp;
  }

  /**
   * 对象是否处于驻留驱逐状态（经卸载路径合法离场）
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否被驱逐
   */
  isObjectEvicted(objectId) {
    return this.#evictedObjectIds.has(objectId);
  }

  /**
   * 是否全量驻留（全部已知对象都在内存）
   * @returns {boolean} 是否全量驻留
   */
  isFullResidency() {
    if (this.#evictedObjectIds.size > 0) return false;
    return this.#board.objectLoaded.size >= this.#board.getKnownObjectIds().size;
  }

  /**
   * 断言对象驻留不变式
   * @returns {void}
   * @throws {Error} 不变式被违反时抛出
   */
  assertResidencyInvariant() {
    const board = this.#board;
    for (const [chunkId, chunkState] of board.chunkLoaded) {
      if ((chunkState.fullLoadedCount ?? 0) <= 0) continue;

      const chunk = chunkState.chunk;
      if (!chunk?.isLoad || chunk.isTempLoad) {
        throw new Error(
          `驻留不变式违反：区块 ${chunkId} 被 FULL 持有但未完整加载`,
        );
      }

      const graph = chunk.objectManager?.staticGraph;
      if (!graph) {
        throw new Error(`驻留不变式违反：区块 ${chunkId} 缺少静态图`);
      }

      for (const objectId of graph.getNodes()) {
        if (!board.objectLoaded.has(objectId)) {
          throw new Error(
            `驻留不变式违反：区块 ${chunkId} 的静态图节点 ${objectId} 未驻留`,
          );
        }
        const coveredChunkIds = board.getObjectCoverChunks(objectId);
        if (!coveredChunkIds?.has(chunkId)) {
          throw new Error(
            `驻留不变式违反：对象 ${objectId} 的覆盖索引缺少区块 ${chunkId}`,
          );
        }
      }
    }
  }

  /**
   * 根据区块当前加载状态同步其对象 loadedCount，并清理失活对象
   * @param {Chunk | number} chunkOrId - 区块实例或区块 id
   * @returns {Promise<void>}
   */
  async syncChunkObjectEntries(chunkOrId) {
    const board = this.#board;
    const chunk =
      typeof chunkOrId === "number" ? board.getChunkById(chunkOrId) : chunkOrId;
    if (!chunk?.objectManager?.staticGraph) return;

    for (const objectId of chunk.objectManager.staticGraph.getNodes()) {
      await this.#syncObjectEntryForChunk(chunk, objectId);
    }
  }

  /**
   * 卸载指定区块相关的对象实例
   * @param {Chunk | number} chunkOrId - 区块实例或区块 id
   * @returns {void}
   */
  unloadChunkObjectEntries(chunkOrId) {
    const board = this.#board;
    const chunk =
      typeof chunkOrId === "number" ? board.getChunkById(chunkOrId) : chunkOrId;
    if (!chunk?.objectManager?.staticGraph) return;

    for (const objectId of chunk.objectManager.staticGraph.getNodes()) {
      const entry = board.objectLoaded.get(objectId);
      if (!entry) continue;

      const effectiveChunkIds = this.#getEffectiveCoverChunkIds(
        objectId,
        chunk.id,
      );
      entry.loadedCount = this.countFullLoadReferences(effectiveChunkIds);

      if (
        this.#chunkUnloadEnabled !== false &&
        entry.loadedCount <= 0 &&
        !board.activeObjectManager?.has?.(objectId) &&
        !board.activeObjectManager?.isRemoteActive?.(objectId)
      ) {
        board.objectLoaded.delete(objectId);
        this.#evictedObjectIds.add(objectId);
      }
    }
  }

  /**
   * 绑定区块加载相关事件
   * @returns {void}
   */
  bindChunkLoadEvents() {
    const board = this.#board;
    board.chunkLoadEventBus.on(
      CHUNK_LOAD_EVENTS.REQUEST_LOAD,
      ({ requesterId, chunk, strategy, alreadyBuffered }) => {
        this.#loadChunk(chunk, strategy, alreadyBuffered, requesterId).catch(
          (error) => {
            this.#host.log.error("Failed to load chunk:", error);
          },
        );
      },
    );

    board.chunkLoadEventBus.on(
      CHUNK_LOAD_EVENTS.REQUEST_UNLOAD,
      ({ requesterId, chunk }) => {
        this.#unloadChunk(chunk, requesterId).catch((error) => {
          this.#host.log.error("Failed to unload chunk:", error);
        });
      },
    );
  }

  /**
   * 获取或创建区块加载状态
   * @param {number} chunkId - 区块 id
   * @returns {import("./board-core.js").BoardChunkLoadedState}
   */
  getOrCreateChunkLoadedState(chunkId) {
    const board = this.#board;
    if (!board.chunkLoaded.has(chunkId)) {
      const chunk =
        board.rootChunkLoader?.chunksLoaded.get(chunkId) ??
        Chunk.fromId(chunkId);
      chunk.board = board;
      board.chunkLoaded.set(chunkId, {
        chunk,
        tempLoadedCount: 0,
        fullLoadedCount: 0,
        loaderStrategy: new Map(),
      });
    }

    return board.chunkLoaded.get(chunkId);
  }

  /**
   * 卸载区块（根加载器强制卸载入口）
   * @param {Chunk} chunk - 要卸载的区块
   * @returns {boolean}
   */
  unloadRootChunk(chunk) {
    const board = this.#board;
    if (!chunk) return false;
    if (!board.isPersistent()) return false;

    const chunkState = board.chunkLoaded.get(chunk.id);
    const fullLoadedCount = chunkState?.fullLoadedCount ?? 0;
    const tempLoadedCount = chunkState?.tempLoadedCount ?? 0;
    if (fullLoadedCount > 0 || tempLoadedCount > 0) {
      return false;
    }

    if (this.#chunkUnloadEnabled === false) {
      return false;
    }

    if (chunk.isLoad) {
      const unloaded = chunk.isTempLoad ? chunk.unloadTemp() : chunk.unload();
      if (unloaded === false) return false;
      this.unloadChunkObjectEntries(chunk);
    }

    board.chunkLoaded.delete(chunk.id);
    return true;
  }

  /**
   * 计算指定覆盖区块集合的完整加载引用数
   * @param {Iterable<number>} chunkIds - 覆盖区块集合
   * @returns {number}
   */
  countFullLoadReferences(chunkIds) {
    const board = this.#board;
    let loadedCount = 0;

    for (const chunkId of chunkIds) {
      const chunkState = board.chunkLoaded.get(chunkId);
      loadedCount += chunkState?.fullLoadedCount ?? 0;
    }

    return loadedCount;
  }

  /**
   * 加载区块
   * @param {Chunk} chunk - 要加载的区块
   * @param {"temp" | "full"} strategy - 加载策略
   * @param {boolean} alreadyBuffered - 是否已经在缓冲区中
   * @param {number | string} requesterId - 请求方 id
   * @returns {Promise<boolean>}
   * @private
   */
  async #loadChunk(chunk, strategy, alreadyBuffered, requesterId) {
    const board = this.#board;
    if (!chunk || requesterId === undefined) return false;

    const { previousStrategy, effectiveStrategy } =
      this.#registerChunkLoadRequest(chunk.id, requesterId, strategy);

    if (effectiveStrategy === CHUNK_LOAD_STRATEGIES.FULL) {
      const changed = await chunk.loadFull();
      let hasChunkObjects =
        (chunk.objectManager?.staticGraph.getNodes().length ?? 0) > 0;
      if (!hasChunkObjects) {
        hasChunkObjects = this.#host.hasCoveredObjectInChunk(chunk.id);
      }
      if (!hasChunkObjects) {
        const chunkKey = String(chunk.id);
        for (const [, entry] of board.trash) {
          if ((entry.chunks ?? []).some((c) => String(c.chunkId) === chunkKey)) {
            hasChunkObjects = true;
            break;
          }
        }
      }
      if (
        previousStrategy !== CHUNK_LOAD_STRATEGIES.FULL &&
        hasChunkObjects
      ) {
        await this.loadChunkObjectEntries(chunk);
        await this.syncChunkObjectEntries(chunk);
      }
      board.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
        chunkId: chunk.id,
      });
      return changed;
    }

    if (chunk.isLoad && !chunk.isTempLoad) {
      board.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
        chunkId: chunk.id,
      });
      return false;
    }

    const changed = await chunk.loadTemp();
    board.chunkLoadEventBus.emit(CHUNK_LOAD_EVENTS.LOAD_COMPLETE, {
      chunkId: chunk.id,
    });
    return changed;
  }

  /**
   * 卸载区块
   * @param {Chunk} chunk - 要卸载的区块
   * @param {number | string} requesterId - 请求方 id
   * @returns {Promise<boolean>}
   * @private
   */
  async #unloadChunk(chunk, requesterId) {
    const board = this.#board;
    if (!chunk || requesterId === undefined) return false;

    if (!board.isPersistent()) {
      return false;
    }

    const removedStrategy = this.#unregisterChunkLoadRequest(
      chunk.id,
      requesterId,
    );
    if (!removedStrategy) return false;

    const shouldSyncChunkObjects =
      (chunk.objectManager?.staticGraph.getNodes().length ?? 0) > 0;

    if (
      removedStrategy === CHUNK_LOAD_STRATEGIES.FULL &&
      shouldSyncChunkObjects
    ) {
      await this.syncChunkObjectEntries(chunk);
    }

    const chunkState = board.chunkLoaded.get(chunk.id);
    const fullLoadedCount = chunkState?.fullLoadedCount ?? 0;
    const tempLoadedCount = chunkState?.tempLoadedCount ?? 0;

    if (fullLoadedCount > 0) {
      return false;
    }

    if (this.#chunkUnloadEnabled === false) {
      return false;
    }

    if (tempLoadedCount > 0) {
      if (!chunk.isLoad) return false;
      return chunk.isTempLoad ? false : chunk.downgradeToTemp();
    }

    if (!chunk.isLoad) {
      this.#releaseChunkLoadedState(chunk);
      return false;
    }
    const unloaded = chunk.isTempLoad ? chunk.unloadTemp() : chunk.unload();
    this.unloadChunkObjectEntries(chunk);
    if (unloaded) {
      this.#releaseChunkLoadedState(chunk);
    }
    return unloaded;
  }

  /**
   * 回收完全卸载后的区块状态槽
   * @param {Chunk} chunk - 区块
   * @returns {boolean} 是否移除了状态槽
   * @private
   */
  #releaseChunkLoadedState(chunk) {
    const board = this.#board;
    const chunkState = board.chunkLoaded.get(chunk.id);
    if (!chunkState) return false;
    if (chunk.isLoad) return false;
    if (chunk.objectManager) return false;
    if ((chunkState.fullLoadedCount ?? 0) > 0) return false;
    if ((chunkState.tempLoadedCount ?? 0) > 0) return false;
    if ((chunkState.loaderStrategy?.size ?? 0) > 0) return false;

    board.chunkLoaded.delete(chunk.id);
    return true;
  }

  /**
   * 记录某个区块加载器对某区块的加载持有关系
   * @param {number} chunkId - 区块 id
   * @param {number | string} requesterId - 请求方 id
   * @param {"temp" | "full"} strategy - 加载策略
   * @returns {{ previousStrategy: "temp" | "full" | undefined, effectiveStrategy: "temp" | "full" }}
   * @private
   */
  #registerChunkLoadRequest(chunkId, requesterId, strategy) {
    const chunkState = this.getOrCreateChunkLoadedState(chunkId);
    const previousStrategy = chunkState.loaderStrategy.get(requesterId);
    const effectiveStrategy =
      previousStrategy === CHUNK_LOAD_STRATEGIES.FULL
        ? CHUNK_LOAD_STRATEGIES.FULL
        : strategy;

    if (previousStrategy === effectiveStrategy) {
      return { previousStrategy, effectiveStrategy };
    }

    if (previousStrategy === CHUNK_LOAD_STRATEGIES.TEMP) {
      chunkState.tempLoadedCount = Math.max(0, chunkState.tempLoadedCount - 1);
    } else if (previousStrategy === CHUNK_LOAD_STRATEGIES.FULL) {
      chunkState.fullLoadedCount = Math.max(0, chunkState.fullLoadedCount - 1);
    }

    chunkState.loaderStrategy.set(requesterId, effectiveStrategy);
    if (effectiveStrategy === CHUNK_LOAD_STRATEGIES.FULL) {
      chunkState.fullLoadedCount += 1;
    } else {
      chunkState.tempLoadedCount += 1;
    }

    return { previousStrategy, effectiveStrategy };
  }

  /**
   * 取消某个区域加载器对某区块的加载持有关系
   * @param {number} chunkId - 区块 id
   * @param {number | string} requesterId - 请求方 id
   * @returns {"temp" | "full" | undefined}
   * @private
   */
  #unregisterChunkLoadRequest(chunkId, requesterId) {
    const chunkState = this.#board.chunkLoaded.get(chunkId);
    if (!chunkState) return undefined;

    const previousStrategy = chunkState.loaderStrategy.get(requesterId);
    if (!previousStrategy) return undefined;

    chunkState.loaderStrategy.delete(requesterId);

    if (previousStrategy === CHUNK_LOAD_STRATEGIES.FULL) {
      chunkState.fullLoadedCount = Math.max(0, chunkState.fullLoadedCount - 1);
    } else {
      chunkState.tempLoadedCount = Math.max(0, chunkState.tempLoadedCount - 1);
    }

    return previousStrategy;
  }

  /**
   * 确保对象实例已加载到白板级注册表
   * @param {string} objectId - 对象 id
   * @param {Iterable<number>} candidateChunkIds - 候选区块 id
   * @returns {Promise<BasicObject | undefined>}
   * @private
   */
  async #ensureObjectInstanceLoaded(objectId, candidateChunkIds) {
    const board = this.#board;
    const existingObject = board.getObjectById(objectId);
    if (existingObject instanceof BasicObject) {
      return existingObject;
    }

    for (const chunkId of candidateChunkIds) {
      await this.loadChunkObjectEntries(chunkId);
      const hydratedObject = board.getObjectById(objectId);
      if (hydratedObject instanceof BasicObject) {
        return hydratedObject;
      }
    }

    return undefined;
  }

  /**
   * 同步区块内单个对象的 loadedCount 与实例状态
   * @param {Chunk} chunk - 区块实例
   * @param {string} objectId - 对象 id
   * @returns {Promise<void>}
   * @private
   */
  async #syncObjectEntryForChunk(chunk, objectId) {
    const board = this.#board;
    const effectiveChunkIds = this.#getEffectiveCoverChunkIds(
      objectId,
      chunk.id,
    );
    const loadedCount = this.countFullLoadReferences(effectiveChunkIds);

    if (loadedCount > 0) {
      await this.#ensureObjectInstanceLoaded(objectId, effectiveChunkIds);
    }

    const entry = board.objectLoaded.get(objectId);
    if (!entry) return;

    entry.loadedCount = loadedCount;

    if (
      this.#chunkUnloadEnabled !== false &&
      entry.loadedCount <= 0 &&
      !board.activeObjectManager?.has?.(objectId) &&
      !board.activeObjectManager?.isRemoteActive?.(objectId)
    ) {
      board.objectLoaded.delete(objectId);
      this.#evictedObjectIds.add(objectId);
    }
  }
}

export { BoardResidencyService };
