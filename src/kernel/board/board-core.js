/**
 * @file 白板核心
 * @description
 * BoardCore 是白板在 Worker 中的纯数据实现，承载对象注册、区块加载、AOM、持久化协调等职责。
 * 不依赖 DevicesDAG、DOM、signalsEventBus。
 * @module kernel/board/board-core
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BasicObject } from "../objects/basic-obj.js";
import { deserialize } from "../objects/object-deserializer.js";
import { EventBus } from "../utils/event-bus.js";
import { IncrementalIdPool } from "../utils/incremental-id-pool.js";
import { Logger } from "../utils/log/logger.js";
import { logBus } from "../utils/log/log-bus.js";
import { ActiveObjectManager } from "./active-object-manager.js";
import { createDefaultAomRenderHooks } from "./aom-render-hooks.js";
import { OperationLog } from "../hit/operation-log.js";
import { HitCommitter } from "../hit/hit-committer.js";
import { HistoryGraph } from "../hit/history-graph.js";
import { INITIAL_VERSION_ID, OPERATION_TYPES } from "../hit/operation.js";
import { restoreHistoryGraph } from "./history-graph-restore.js";
import { BlobStore, computeBlobHash, summarizeSnapshotRef } from "../hit/blob-store.js";
import { ChunkLoader } from "../chunk/chunk-loader.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { DirectedGraph } from "../utils/directed-graph.js";
import { createDefaultPersistenceAdapter } from "./persistence-adapter.js";
import { BoardResidencyService } from "./chunk-residency.js";

/**
 * @typedef {Object} BoardChunkLoadedState
 * @property {Chunk} chunk - 当前区块实例
 * @property {number} tempLoadedCount - 临时加载计数
 * @property {number} fullLoadedCount - 完整加载计数
 * @property {Map<number | string, "temp" | "full">} loaderStrategy - 各 ChunkLoader 当前持有策略
 */

/**
 * @typedef {Object} BoardObjectLoadedState
 * @property {BasicObject} obj - 对象实例
 * @property {number} loadedCount - 当前对象被完整加载持有的总计数
 */

/**
 * @typedef {Object} AomRenderHooks
 * @property {(objectInstances: BasicObject[]) => void} requestActiveRender
 * @property {(chunks: import("../chunk/chunk.js").Chunk[]) => void} requestStaticRender
 * @property {(objectInstances: BasicObject[], fallbackChunks: import("../chunk/chunk.js").Chunk[], previousWorldRects: Map<number, import("../range/index.js").RectangleRange>) => void} requestStaticRenderForObjects
 * @property {(objectInstances: BasicObject[]) => void} flushViewportForObjects
 */

/**
 * @typedef {import("./persistence-adapter.js").PersistenceAdapter} PersistenceAdapter
 */

/**
 * 默认区块边长（世界单位）
 * @description
 * 区块是存储与载入的粒度单位；世界是无限的，白板本身没有尺寸。
 * 取值依据实测：1024 时 10% 缩放的加载窗口约 285 个区块、元数据读取约 17ms；
 * 单区块在常见笔画密度下约 650 个对象，进入新区域载入约 12ms。
 * 更小的块会让深缩放时区块数暴涨，更大的块会让单次载入出现 50ms 以上卡顿。
 * @type {number}
 */
const DEFAULT_CHUNK_SIZE = 1024;

/**
 * 归一化区块边长
 * @param {number} [size] - 原始边长
 * @returns {number} 可用的区块边长
 */
function normalizeChunkSize(size) {
  return Number.isFinite(size) && size > 0 ? size : DEFAULT_CHUNK_SIZE;
}

/**
 * 白板核心类
 * @description
 * BoardCore 是白板在 Worker 中的纯数据/逻辑实现。
 * - 承载对象注册表（objectLoaded）、区块加载状态（chunkLoaded）、IncrementalIdPool、AOM
 * - 通过注入式 persistenceAdapter 完成文件读写（契约与默认实现见 kernel/board/persistence-adapter）
 * - 通过注入式 renderHooks 消除 AOM 对 viewport/renderer 的直接依赖
 * - 不持有 DevicesDAG、signalsEventBus、DOM 引用
 * @class
 * @author Zhou Chenyu
 */
class BoardCore {
  /**
   * 活动对象管理器
   * @type {ActiveObjectManager}
   */
  activeObjectManager;

  /**
   * 当前已知区块的统一加载状态
   * @type {Map<number, BoardChunkLoadedState>}
   */
  chunkLoaded;

  /**
   * 白板级对象实例注册表
   * @type {Map<string, BoardObjectLoadedState>}
   */
  objectLoaded;

  /**
   * 白板的高度
   * @type {number}
   */
  height;

  /**
   * 白板的宽度
   * @type {number}
   */
  width;

  /**
   * 白板的文件根路径
   * @type {string | undefined}
   */
  rootPath;

  /**
   * 区块加载事件总线
   * @type {EventBus}
   */
  chunkLoadEventBus;

  /**
   * 根区块加载器
   * @type {ChunkLoader}
   */
  rootChunkLoader;

  /**
   * AOM 活动事件总线（ephemeral）
   * @description 本地 choose/unchoose/commit 手势事件即时广播通道；不经日志，同步宿主订阅后转发中继。
   * @type {EventBus}
   */
  activityEventBus;

  /**
   * 持久化适配器
   * @description 用于替代直接 import boardFileOperateBridge。
   *   内存模式使用 createDefaultPersistenceAdapter()，文件模式注入 io 包的 createPersistenceAdapter()。
   * @type {PersistenceAdapter}
   */
  persistenceAdapter;

  /**
   * 内容寻址对象快照仓库
   * @type {BlobStore}
   */
  blobStore;

  /**
   * 活对象当前指向的内容寻址哈希（objectId -> blobHash）
   * @type {Map<string, string>}
   * @private
   */
  #objectBlobHashes = new Map();

  /**
   * AOM 渲染钩子
   * @description 注入式渲染钩子，替代 AOM 对 viewport.renderer 的直接访问。
   * @type {AomRenderHooks}
   */
  aomRenderHooks;

  /**
   * 操作日志（hit 数据池）
   * @type {OperationLog}
   */
  operationLog;

  /**
   * 共享历史 DAG
   * @type {HistoryGraph}
   */
  historyGraph;

  /**
   * hit 提交器（分子操作的 commit 边界单点）
   * @type {HitCommitter}
   */
  hitCommitter;

  /**
   * 已删除对象的回收站（板根 trash/ 的内存态）
   * @description
   * 对象 id -> { data（删除时刻的全量序列化）, chunks（各区块层位边集） }；
   * 撤销删除时恢复对象与层位的依据，落盘随持久化落地。
   * @type {Map<string, Object>}
   */
  trash = new Map();

  /**
   * Core 侧对象 id 分配器表
   * @description 键为来源标识，值为该来源的 Core id 分配器；首次使用时 lazy 创建。
   * @type {Map<string, IncrementalIdPool>}
   */
  #idAllocatorTable = new Map();

  /**
   * UI 侧对象 id 池计数表
   * @description 键为来源标识，值为该来源已分配的最大计数；随板元数据持久化，重开续种。
   * @type {Map<string, number>}
   */
  #objectIdCounters = new Map();

  /**
   * 区块驻留与加载生命周期服务
   * @type {BoardResidencyService}
   * @private
   */
  #residencyService;

  /**
   * 对象类型索引（对象 id → 类型名）
   * @description 部分驻留时无需对象实例即可回答对象清单；由类型索引加载器或实例注册填充。
   * @type {Map<string, string|null>}
   * @private
   */
  #objectTypes = new Map();

  /**
   * 对象类型索引加载器（部分驻留时扫描 objects/，只返回 id/type）
   * @type {(() => Promise<Array<{id: string, type: string|null}>>)|null}
   * @private
   */
  #objectIndexLoader = null;

  /**
   * 类型索引是否已完整加载
   * @type {boolean}
   * @private
   */
  #objectIndexLoaded = false;

  /**
   * 类型索引加载中的承诺（并发去重）
   * @type {Promise<void>|null}
   * @private
   */
  #objectIndexPromise = null;

  /**
   * 对象从盘加载时的原始 JSON 指纹（对象 id → JSON）
   * @description 供 journaler 在首次 flush 时区分「未修改的盘上对象」与「待写对象」。
   * @type {Map<string, string>}
   * @private
   */
  #pristineObjectJson = new Map();

  /**
   * 远端按需 blob 解析器（L3：本地内存与磁盘均未命中时调用）
   * @type {((hashes: string[]) => Promise<Map<string, Object>|Record<string, Object>|Iterable<[string, Object]>|null|undefined>)|null}
   * @private
   */
  #blobResolver = null;

  /**
   * 远端薄记录懒物化开关（true 时仅拉取已 FULL 驻留视口区块内的 blob，视口外留待 TEMP → FULL 补拉）
   * @type {boolean}
   * @private
   */
  #lazyRemoteBlobs = false;

  /**
   * 日志 Logger
   * @type {Logger}
   */
  #log;

  /**
   * 物理时间来源（透传给按 source 懒创建的 HitCommitter）
   * @type {(() => number) | undefined}
   */
  #now;

  /**
   * 按 source 缓存的 HitCommitter（共享日志与历史版本上下文）
   * @type {Map<string, HitCommitter>}
   */
  #committerTable = new Map();

  /**
   * 版本上下文提供器
   * @type {?Function}
   * @private
   */
  #versionContextProvider = null;

  /**
   * @param {{
   *   width?: number,
   *   height?: number,
   *   rootPath?: string,
   *   persistenceAdapter?: PersistenceAdapter,
   *   aomRenderHooks?: AomRenderHooks,
   *   source?: string,
   *   hitRecords?: Object[],
   *   lastTime?: number,
   *   now?: () => number,
   *   coreIdCounters?: Object<string, number>,
   *   objectIdCounters?: Object<string, number>,
   * }} [options={}] - 白板核心初始化选项
   *
   * @description
   * `width` / `height` 是区块边长（决定盘上区块划分），不是板尺寸。
   */
  constructor(options = {}) {
    this.#log = new Logger("BoardCore", "INFO", logBus);
    this.#now = options.now;
    this.width = normalizeChunkSize(options.width);
    this.height = normalizeChunkSize(options.height);
    this.rootPath = options.rootPath;
    this.chunkLoaded = new Map();
    this.objectLoaded = new Map();
    this.chunkLoadEventBus = new EventBus();
    this.activityEventBus = new EventBus();
    this.#residencyService = new BoardResidencyService(this, {
      chunkUnloadEnabled: options.chunkUnload !== false,
      log: this.#log,
      hasCoveredObjectInChunk: (chunkId) => {
        for (const covered of this.#objectCoverChunks.values()) {
          if (covered?.has(chunkId)) return true;
        }
        return false;
      },
      setPristineObjectJson: (objectId, json) => {
        this.#pristineObjectJson.set(objectId, json);
      },
    });
    this.rootChunkLoader = new ChunkLoader({
      resolveChunkById: (chunkId) =>
        this.#residencyService.getOrCreateChunkLoadedState(chunkId).chunk,
      unloadChunk: (chunk) => this.#residencyService.unloadRootChunk(chunk),
      eventBus: this.chunkLoadEventBus,
      requesterId: "board-core-root",
    });

    this.persistenceAdapter =
      options.persistenceAdapter ?? createDefaultPersistenceAdapter();
    this.aomRenderHooks =
      options.aomRenderHooks ?? createDefaultAomRenderHooks();
    this.#lazyRemoteBlobs = Boolean(options.lazyRemoteBlobs);
    this.#blobResolver =
      typeof options.blobResolver === "function" ? options.blobResolver : null;
    this.activeObjectManager = new ActiveObjectManager(this, {
      renderHooks: this.aomRenderHooks,
    });

    this.blobStore = options.blobStore ?? new BlobStore();
    if (options.blobs) {
      this.blobStore.loadPersistedEntries(options.blobs);
    }
    this.operationLog = options.hitRecords
      ? OperationLog.fromJSON(options.hitRecords)
      : new OperationLog();
    this.historyGraph = new HistoryGraph();
    restoreHistoryGraph(this.operationLog, this.historyGraph);
    this.hitCommitter = new HitCommitter({
      source: options.source ?? "core",
      log: this.operationLog,
      blobStore: this.blobStore,
      now: options.now,
      lastTime: options.lastTime,
    });
    this.hitCommitter.setVersionContextProvider(this.#versionContextProvider);
    for (const [source, counter] of Object.entries(
      options.coreIdCounters ?? {},
    )) {
      this.#idAllocatorTable.set(
        source,
        new IncrementalIdPool(source ? `${source}/core` : "core", counter),
      );
    }
    for (const [source, counter] of Object.entries(
      options.objectIdCounters ?? {},
    )) {
      if (Number.isInteger(counter)) {
        this.#objectIdCounters.set(source, counter);
      }
    }
    // 计数器必须覆盖日志里已存在的对象 id：元数据可能落后于实际对象
    //（上报丢失、崩溃前未落盘），否则重开后 UI 会分配出重复 id
    for (const record of this.operationLog.toArray()) {
      if (record.type !== OPERATION_TYPES.ADD_OBJECT) continue;
      this.#observeObjectIdSequence(record.payload?.objectId);
    }

    this.#residencyService.bindChunkLoadEvents();
  }

  /**
   * 是否使用内存模式
   * @returns {boolean}
   */
  memoryMode() {
    return !isValidBoardRootPath(this.rootPath);
  }

  /**
   * 申请 Core 侧对象 id
   * @description
   * 供 Core 内部创建对象（如数据擦除分裂）时使用。
   * 每个来源标识对应独立的分配器，首次使用时 lazy 创建，
   * 生成的 id 形如 `"{source}/core/{n}"`（空来源为 `"core/{n}"`）。
   * @param {string} [source=""] - 来源标识
   * @returns {string} 携带来源命名空间的字符串 id
   */
  allocateObjectId(source = "") {
    let allocator = this.#idAllocatorTable.get(source);
    if (!allocator) {
      allocator = new IncrementalIdPool(source ? `${source}/core` : "core");
      this.#idAllocatorTable.set(source, allocator);
    }
    return allocator.allocate();
  }

  /**
   * 当前白板核心是否启用文件系统持久化
   * @returns {boolean}
   */
  isPersistent() {
    return !this.memoryMode();
  }

  /**
   * 解析当前白板核心可用的持久化根路径
   * @param {string} [boardRootPath=this.rootPath] - 候选根路径
   * @returns {string | undefined}
   */
  resolvePersistenceRootPath(boardRootPath = this.rootPath) {
    if (!this.isPersistent()) return undefined;
    return isValidBoardRootPath(boardRootPath) ? boardRootPath : undefined;
  }

  /**
   * 创建绑定到当前 BoardCore 的 ChunkLoader
   * @param {number | string} requesterId - 请求方 id
   * @returns {ChunkLoader}
   */
  createChunkLoader(requesterId) {
    return this.#residencyService.createChunkLoader(requesterId);
  }

  /**
   * FullLoad 指定区块并等待全部加载完成
   * @param {import("../chunk/chunk.js").Chunk[]} chunks - 待加载的区块实例
   * @param {number | string} requesterId - loader 请求方 id
   * @returns {Promise<ChunkLoader>} 完成加载的 loader，由调用方负责销毁
   */
  async loadChunksAndWaitComplete(chunks, requesterId) {
    return this.#residencyService.loadChunksAndWaitComplete(chunks, requesterId);
  }

  /**
   * 让指定 loader 以 FULL 策略持有区块并等待加载完成
   * @param {ChunkLoader} loader - 已创建的 loader（会被 track 传入区块）
   * @param {import("../chunk/chunk.js").Chunk[]} chunks - 待加载的区块实例
   * @returns {Promise<void>}
   */
  async loadChunksIntoLoader(loader, chunks) {
    return this.#residencyService.loadChunksIntoLoader(loader, chunks);
  }

  /**
   * 获取根区块加载器
   * @returns {ChunkLoader}
   */
  getChunkLoader() {
    return this.rootChunkLoader;
  }

  /**
   * 按 id 获取区块实例
   * @param {number} chunkId - 区块 id
   * @returns {Chunk | undefined}
   */
  getChunkById(chunkId) {
    return this.rootChunkLoader.getChunkById(chunkId);
  }

  /**
   * 按坐标获取区块实例
   * @param {number} x - 区块二维坐标 x
   * @param {number} y - 区块二维坐标 y
   * @returns {Chunk | undefined}
   */
  getChunkByCoordinate(x, y) {
    return this.rootChunkLoader.getChunkByCoordinate(x, y);
  }

  /**
   * 获取某区块当前总持有数
   * @param {number} chunkId - 区块 id
   * @returns {number}
   */
  getChunkLoadCount(chunkId) {
    return this.#residencyService.getChunkLoadCount(chunkId);
  }

  /**
   * 获取对象加载状态条目
   * @param {string} objectId - 对象 id
   * @returns {BoardObjectLoadedState | undefined}
   */
  getObjectEntry(objectId) {
    return this.objectLoaded.get(objectId);
  }

  /**
   * 读取对象从盘加载时的原始 JSON 指纹
   * @param {string} objectId - 对象 id
   * @returns {string|undefined} 原始 JSON；对象不是经区块加载路径从盘读入时为 undefined
   */
  getPristineObjectJson(objectId) {
    return this.#pristineObjectJson.get(objectId);
  }

  /**
   * 获取对象实例
   * @param {string} objectId - 对象 id
   * @returns {BasicObject | undefined}
   */
  getObjectById(objectId) {
    return this.objectLoaded.get(objectId)?.obj;
  }

  /**
   * 获取全部活动对象实例
   * @returns {BasicObject[]} 活动对象数组（不含 trash 中的已删对象）
   */
  getAllObjects() {
    return [...this.objectLoaded.values()].map((entry) => entry.obj);
  }

  /**
   * 获取板内已知对象 id 集合
   * @description 覆盖索引、驻留对象与已载区块静态图节点的并集，不随对象驱逐而缩小。
   * @returns {Set<string>} 已知对象 id 集合
   */
  getKnownObjectIds() {
    const ids = new Set(this.#objectCoverChunks.keys());

    for (const objectId of this.objectLoaded.keys()) {
      ids.add(objectId);
    }

    for (const { chunk } of this.chunkLoaded.values()) {
      const graph = chunk?.objectManager?.staticGraph;
      for (const objectId of graph?.getNodes?.() ?? []) {
        ids.add(objectId);
      }
    }

    return ids;
  }

  /**
   * 设置对象类型索引加载器
   * @param {(() => Promise<Array<{id: string, type: string|null}>>)|null} loader - 扫描 objects/ 的加载器
   * @returns {void}
   */
  setObjectIndexLoader(loader) {
    this.#objectIndexLoader = typeof loader === "function" ? loader : null;
    this.#objectIndexLoaded = false;
    this.#objectIndexPromise = null;
  }

  /**
   * 合并区块元数据携带的对象类型
   * @param {Iterable<[string, string|null]>} [entries=[]] - `[objectId, type]` 列表
   * @returns {void}
   *
   * @description
   * 只补缺失项，不覆盖实例注册或类型索引已有结果；
   * 旧板区块元数据缺失该字段时传入空数组，后续由 `ensureObjectTypeIndex` 回退扫描。
   */
  ingestObjectTypes(entries = []) {
    for (const entry of entries ?? []) {
      if (!Array.isArray(entry)) continue;
      const [objectId, type] = entry;
      if (typeof objectId !== "string" || objectId === "") continue;
      if (this.#objectTypes.has(objectId)) continue;
      this.#objectTypes.set(objectId, typeof type === "string" ? type : null);
    }
  }

  /**
   * 确保对象类型索引可用
   * @returns {Promise<void>}
   *
   * @description
   * 区块元数据已覆盖全部已知对象类型时直接完成（新板开板零扫描）；
   * 仍有缺失（旧板或异常区块）时回退到加载器分批扫描 objects/，只保留 id/type。
   * 全量驻留时直接从实例补齐；加载失败只告警，下一次调用可重试。
   */
  async ensureObjectTypeIndex() {
    if (this.#objectIndexLoaded) return;
    if (this.isFullResidency()) {
      for (const [objectId, entry] of this.objectLoaded) {
        if (!this.#objectTypes.has(objectId)) {
          this.#objectTypes.set(
            objectId,
            entry.obj?.type ?? entry.obj?.constructor?.name ?? null,
          );
        }
      }
      this.#objectIndexLoaded = true;
      return;
    }
    const hasMissingType = [...this.getKnownObjectIds()].some(
      (objectId) => !this.#objectTypes.has(objectId),
    );
    if (!hasMissingType) {
      this.#objectIndexLoaded = true;
      return;
    }
    if (this.#objectIndexPromise !== null) {
      return this.#objectIndexPromise;
    }
    if (this.#objectIndexLoader === null) return;

    this.#objectIndexPromise = (async () => {
      try {
        const entries = await this.#objectIndexLoader();
        for (const entry of entries ?? []) {
          if (
            entry &&
            typeof entry.id === "string" &&
            !this.#objectTypes.has(entry.id)
          ) {
            this.#objectTypes.set(
              entry.id,
              typeof entry.type === "string" ? entry.type : null,
            );
          }
        }
        this.#objectIndexLoaded = true;
      } catch (error) {
        this.#log.warn(`对象类型索引加载失败：${error?.message ?? error}`);
      } finally {
        this.#objectIndexPromise = null;
      }
    })();
    return this.#objectIndexPromise;
  }

  /**
   * 读取对象类型
   * @param {string} objectId - 对象 id
   * @returns {string|null} 类型名；未知时为 null
   */
  getObjectType(objectId) {
    if (this.#objectTypes.has(objectId)) {
      return this.#objectTypes.get(objectId);
    }
    const obj = this.getObjectById(objectId);
    return obj ? (obj.type ?? obj.constructor?.name ?? null) : null;
  }

  /**
   * 列出已知对象的 id 与类型
   * @description 驻留对象在前（保持既有顺序），其余已知对象按覆盖索引顺序补齐。
   * @returns {Array<{id: string, type: string|null}>} 对象清单
   */
  getKnownObjectEntries() {
    const entries = [];
    const seen = new Set();
    for (const [objectId, entry] of this.objectLoaded) {
      seen.add(objectId);
      entries.push({
        id: objectId,
        type:
          this.#objectTypes.get(objectId) ??
          entry.obj?.type ??
          entry.obj?.constructor?.name ??
          null,
      });
    }
    for (const objectId of this.getKnownObjectIds()) {
      if (seen.has(objectId)) continue;
      entries.push({ id: objectId, type: this.getObjectType(objectId) });
    }
    return entries;
  }

  /**
   * 判断对象是否仍在板上（不要求驻留）
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否为已知对象
   */
  isObjectKnown(objectId) {
    if (
      typeof objectId !== "string" ||
      objectId === "" ||
      this.trash.has(objectId)
    ) {
      return false;
    }
    if (this.#objectCoverChunks.has(objectId)) return true;
    if (this.objectLoaded.has(objectId)) return true;
    for (const { chunk } of this.chunkLoaded.values()) {
      if (chunk?.objectManager?.staticGraph?.hasNode?.(objectId)) return true;
    }
    return false;
  }

  /**
   * 设置驻留管理器
   * @param {{ensureChunks: Function}|null} manager - 区块驻留缓存
   * @returns {void}
   */
  setResidencyManager(manager) {
    this.#residencyService.setResidencyManager(manager);
  }

  /**
   * 读取驻留管理器
   * @returns {{ensureChunks: Function}|null} 区块驻留缓存
   */
  getResidencyManager() {
    return this.#residencyService.getResidencyManager();
  }

  /**
   * 获取 AOM 成员覆盖的区块集合
   * @description 活动对象、被 pickup 的非活动层成员与远程活动对象都不得被驱逐。
   * @returns {Set<number>} 固定区块 id 集合
   */
  getPinnedChunkIds() {
    return this.#residencyService.getPinnedChunkIds();
  }

  /**
   * 确保对象实例已驻留
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} [reason="residency"] - 加载原因（临时 loader 的请求方标识前缀）
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   * @throws {Error} 已知对象在加载后仍未驻留时抛出
   */
  async ensureObjectsResident(objectIds, reason = "residency") {
    return this.#residencyService.ensureObjectsResident(objectIds, reason);
  }

  /**
   * 确保区块完整驻留
   * @param {Iterable<number>} chunkIds - 区块 id 集合
   * @param {string} [reason="residency"] - 加载原因（临时 loader 的请求方标识前缀）
   * @returns {Promise<(() => void)|null>} 临时 loader 的释放函数；缓存或无需加载时为 null
   */
  async ensureChunksResident(chunkIds, reason = "residency") {
    return this.#residencyService.ensureChunksResident(chunkIds, reason);
  }

  /**
   * 确保区块元数据已加载
   * @param {Iterable<number>} chunkIds - 区块 id 集合
   * @returns {Promise<void>}
   */
  async ensureChunkMetadata(chunkIds) {
    return this.#residencyService.ensureChunkMetadata(chunkIds);
  }

  /**
   * 本端来源标识（操作记录 source 与对象 id 前缀；写端身份）
   * @type {string}
   */
  get source() {
    return this.hitCommitter.source;
  }

  /**
   * 获取指定 source 的 HitCommitter
   * @param {string} source - 来源标识
   * @returns {HitCommitter} 共享日志与历史版本上下文的提交器
   */
  getCommitterForSource(source) {
    if (source === this.hitCommitter.source) return this.hitCommitter;
    let committer = this.#committerTable.get(source);
    if (!committer) {
      committer = new HitCommitter({
        source,
        log: this.operationLog,
        blobStore: this.blobStore,
        now: this.#now,
        lastTime: this.operationLog.getLastTime(source),
      });
      committer.setVersionContextProvider(this.#versionContextProvider);
      this.#committerTable.set(source, committer);
    }
    return committer;
  }

  /**
   * 设置全部提交器的版本上下文提供器
   * @param {?Function} provider - 版本上下文提供器
   * @returns {void}
   */
  setVersionContextProvider(provider) {
    this.#versionContextProvider = provider;
    this.hitCommitter.setVersionContextProvider(provider);
    for (const committer of this.#committerTable.values()) {
      committer.setVersionContextProvider(provider);
    }
  }

  /**
   * 以指定 source 执行一段板操作
   * @param {string} source - 来源标识
   * @param {() => * | Promise<*>} fn - 板操作
   * @returns {Promise<*>} 操作结果
   *
   * @description
   * 临时切换 `hitCommitter`，让对象 id 前缀、记录 source 与 undo/redo 默认目标都按调用方身份计算；
   * 调用方必须保证操作串行，避免切换期间混入其它 source 的操作。
   */
  async runAsSource(source, fn) {
    if (
      typeof source !== "string" ||
      source === "" ||
      source === this.hitCommitter.source
    ) {
      return fn();
    }
    const previousCommitter = this.hitCommitter;
    this.hitCommitter = this.getCommitterForSource(source);
    try {
      return await fn();
    } finally {
      this.hitCommitter = previousCommitter;
    }
  }

  /**
   * 恢复会话状态（对象、trash 与区块层叠图）
   * @param {Object} session - 会话数据
   * @param {Array<{chunkId: number, tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>}>} [session.chunkMetadataList] - 区块元数据列表
   * @param {Object[]} [session.objects] - 活动对象序列化数据数组
   * @param {Array<{data: Object, chunks: Array}>} [session.trash] - trash 条目数组
   * @param {{ chunksTemp?: boolean }} [options={}] - 恢复选项
   * @param {boolean} [options.chunksTemp=false] - 区块只恢复元数据（TEMP），对象实例留待 FULL 加载
   * @returns {void}
   *
   * @description
   * 打开既有板时调用：层叠图先回填、覆盖索引按静态图重建（决定对象注册时的加载计数），
   * 随后注册活动对象实例，最后恢复 trash 条目（含层位边，供跨会话撤销删除使用）。
   * `chunksTemp` 供部分驻留 owner 使用：区块保留静态图，但对象实例不随开板载入。
   */
  /**
   * 设置对象当前指向的内容寻址哈希
   * @param {string} objectId - 对象 id
   * @param {string} hash - 内容哈希
   * @returns {void}
   */
  setObjectBlobHash(objectId, hash) {
    if (typeof objectId === "string" && typeof hash === "string" && hash.length > 0) {
      this.#objectBlobHashes.set(objectId, hash);
    }
  }

  /**
   * 查询对象当前指向的内容寻址哈希
   * @param {string} objectId - 对象 id
   * @returns {string|undefined}
   */
  getObjectBlobHash(objectId) {
    return this.#objectBlobHashes.get(objectId);
  }

  /**
   * 移除对象的内容寻址哈希映射
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  deleteObjectBlobHash(objectId) {
    this.#objectBlobHashes.delete(objectId);
  }

  /**
   * 批量写入区块元数据中携带的 [objectId, blobHash] 映射
   * @param {Iterable<[string, string]>} [entries] - 映射条目
   * @returns {void}
   */
  ingestObjectBlobHashes(entries) {
    for (const [objectId, hash] of entries ?? []) {
      if (typeof objectId === "string" && typeof hash === "string" && hash.length > 0) {
        this.#objectBlobHashes.set(objectId, hash);
      }
    }
  }

  /**
   * 注册或清除远端按需 blob 解析器（L3）
   * @param {((hashes: string[]) => Promise<Map<string, Object>|Record<string, Object>|Iterable<[string, Object]>|null|undefined>)|null} resolver - 解析器函数或 null
   * @returns {void}
   */
  setBlobResolver(resolver) {
    if (resolver !== null && typeof resolver !== "function") {
      throw new TypeError("blobResolver 必须是函数或 null");
    }
    this.#blobResolver = resolver;
  }

  /**
   * 读取当前远端按需 blob 解析器
   * @returns {Function|null}
   */
  getBlobResolver() {
    return this.#blobResolver;
  }

  /**
   * 是否开启远端薄记录懒物化（仅对已 FULL 区块拉取 blob）
   * @type {boolean}
   */
  get lazyRemoteBlobs() {
    return this.#lazyRemoteBlobs;
  }

  /**
   * 设置远端薄记录懒物化开关
   * @param {boolean} enabled - 是否开启
   * @returns {void}
   */
  setLazyRemoteBlobs(enabled) {
    this.#lazyRemoteBlobs = Boolean(enabled);
  }

  /**
   * 按需三级补齐缺失的不可变 blob 快照到内存 BlobStore（L1 内存 → L2 本地盘 → L3 远端解析器）
   * @param {Iterable<string>} hashes - 待确保在内存中的内容哈希集合
   * @param {{ remote?: boolean }} [options={}] - 解析选项；remote=false 时仅查本地内存与本地盘（供回答远端 request-blobs 防回环）
   * @returns {Promise<void>}
   */
  async ensureBlobsLoaded(hashes, { remote = true } = {}) {
    const missing = [];
    const seen = new Set();
    for (const hash of hashes ?? []) {
      if (typeof hash !== "string" || hash.length === 0) continue;
      if (seen.has(hash) || this.blobStore.has(hash)) continue;
      seen.add(hash);
      missing.push(hash);
    }
    if (missing.length === 0) return;

    // L2：本地持久化仓库（hit/blobs/）
    if (typeof this.persistenceAdapter?.loadBlobs === "function") {
      const loaded = await this.persistenceAdapter.loadBlobs(missing);
      if (loaded && typeof loaded.entries === "function") {
        this.blobStore.loadPersistedEntries(loaded.entries());
      }
    }

    if (!remote || typeof this.#blobResolver !== "function") return;

    // L3：远端按需解析器（校验哈希并标脏，后续由 Journaler 沉淀到本地 hit/blobs/）
    const stillMissing = missing.filter((hash) => !this.blobStore.has(hash));
    if (stillMissing.length === 0) return;
    const remoteLoaded = await this.#blobResolver(stillMissing);
    if (remoteLoaded) {
      this.blobStore.ingestObjectMap(remoteLoaded);
    }
  }

  restoreSession(
    { chunkMetadataList = [], objects = [], trash = [], blobs = [] } = {},
    { chunksTemp = false } = {},
  ) {
    this.blobStore.loadPersistedEntries(blobs);
    for (const {
      chunkId,
      tierGraph,
      objectCoverIndex,
      objectTypes,
      objectHashes,
    } of chunkMetadataList) {
      this.ingestObjectTypes(objectTypes);
      this.ingestObjectBlobHashes(objectHashes);
      const chunk = this.getChunkById(chunkId);
      if (!chunk) continue;
      if (!chunk.objectManager) {
        chunk.objectManager = new ChunkObjectManager(chunk.id, this);
      }
      chunk.objectManager.staticGraph = DirectedGraph.parse(tierGraph);
      chunk.objectManager.loadObjectCoverChunksFromData(objectCoverIndex);
      chunk.objectManager.syncCoverIndexFromGraph();
      // 层叠图已回填、覆盖索引已按静态图重建；部分驻留时对象实例留待 FULL 加载
      chunk.isLoad = true;
      chunk.isTempLoad = chunksTemp;
    }
    for (const entry of objects) {
      let data = entry;
      if (entry && typeof entry === "object" && entry.ref !== undefined && entry.type === undefined) {
        this.setObjectBlobHash(entry.id, entry.ref.hash);
        data = this.blobStore.get(entry.ref.hash);
        if (!data) continue;
      } else if (data && typeof data === "object" && typeof data.id === "string") {
        const hash = computeBlobHash(data);
        this.blobStore.loadPersistedEntries([[hash, data]]);
        this.setObjectBlobHash(data.id, hash);
      }
      let obj = null;
      try {
        obj = deserialize(data);
      } catch (error) {
        // 坏对象文件降级：跳过并告警，不阻断会话恢复
        console.warn(
          `[board-core] 跳过不可反序列化的持久化对象（${String(data?.id)}）：${error?.message ?? error}`,
        );
      }
      if (obj) {
        this.registerObjectInstance(obj);
      }
    }
    for (const entry of trash) {
      const id = entry?.id ?? entry?.data?.id;
      if (typeof id !== "string") continue;
      const data = entry.data ?? (entry.ref ? this.blobStore.get(entry.ref.hash) : undefined);
      const ref = entry.ref ?? (data ? summarizeSnapshotRef(data) : undefined);
      if (!ref) continue;
      if (data) {
        this.blobStore.loadPersistedEntries([[ref.hash, data]]);
      }
      this.trash.set(id, {
        ref,
        ...(data ? { data } : {}),
        chunks: entry.chunks ?? [],
      });
    }
  }

  /**
   * 收集随板元数据持久化的会话状态
   * @returns {{boardConfig: {width: number, height: number}, coreIdCounters: Object<string, number>, objectIdCounters: Object<string, number>}} 会话计数器与板配置
   */
  collectSessionMeta() {
    const coreIdCounters = {};
    for (const [source, allocator] of this.#idAllocatorTable) {
      coreIdCounters[source] = allocator.counter;
    }
    return {
      // 区块边长决定盘上区块划分，重开必须与原值一致
      boardConfig: { width: this.width, height: this.height },
      coreIdCounters,
      objectIdCounters: Object.fromEntries(this.#objectIdCounters),
    };
  }

  /**
   * 上报 UI 侧对象 id 池计数
   * @param {string} source - 来源标识
   * @param {number} counter - 已分配的最大计数
   * @returns {boolean} 是否接受（单调取大，回拨拒绝）
   */
  reportObjectIdCounter(source, counter) {
    if (
      typeof source !== "string" ||
      !Number.isInteger(counter) ||
      counter < 0
    ) {
      return false;
    }
    const current = this.#objectIdCounters.get(source) ?? 0;
    if (counter < current) return false;
    this.#objectIdCounters.set(source, counter);
    return true;
  }

  /**
   * 读取 UI 侧对象 id 池计数表
   * @returns {Object<string, number>} 各来源已分配的最大计数
   */
  getObjectIdCounters() {
    return Object.fromEntries(this.#objectIdCounters);
  }

  /**
   * 从对象 id 提取来源前缀与序号并单调推进计数
   * @description id 形态为 `{source}/{n}` 或 `{source}/core/{n}`，取最后一个斜杠前作为前缀。
   * 供日志恢复、对象注册等路径兜底：计数不得低于板上已有对象的序号；
   * `{source}/core/{n}` 同步推进 Core 分裂 id 分配器，避免重开后分配出重复 id。
   * @param {*} objectId - 对象 id
   * @returns {void}
   * @private
   */
  #observeObjectIdSequence(objectId) {
    if (typeof objectId !== "string") return;
    const slash = objectId.lastIndexOf("/");
    if (slash <= 0) return;
    const seq = Number(objectId.slice(slash + 1));
    if (!Number.isInteger(seq) || seq <= 0) return;
    this.reportObjectIdCounter(objectId.slice(0, slash), seq);
    this.#observeCoreIdSequence(objectId, seq);
  }

  /**
   * 从分裂对象 id 推进 Core 侧对象 id 分配器
   * @param {string} objectId - 对象 id
   * @param {number} seq - 已占用的最大序号
   * @returns {void}
   * @private
   */
  #observeCoreIdSequence(objectId, seq) {
    let source;
    if (objectId.startsWith("core/")) {
      source = "";
    } else {
      const marker = "/core/";
      const index = objectId.lastIndexOf(marker);
      if (index <= 0) return;
      source = objectId.slice(0, index);
    }
    let allocator = this.#idAllocatorTable.get(source);
    if (allocator === undefined) {
      allocator = new IncrementalIdPool(source ? `${source}/core` : "core");
      this.#idAllocatorTable.set(source, allocator);
    }
    allocator.ensureAbove(seq);
  }

  /**
   * 获取对象当前完整加载计数
   * @param {string} objectId - 对象 id
   * @returns {number}
   */
  getObjectLoadCount(objectId) {
    return this.objectLoaded.get(objectId)?.loadedCount ?? 0;
  }

  /**
   * 注册对象实例到白板级对象表
   * @param {BasicObject} obj - 对象实例
   * @param {{ coveredChunkIds?: Iterable<number> }} [options={}] - 额外选项
   * @returns {BasicObject}
   */
  registerObjectInstance(obj, options = {}) {
    if (!(obj instanceof BasicObject)) {
      throw new TypeError("Invalid object instance.");
    }

    const coveredChunkIds = new Set(options.coveredChunkIds ?? []);
    const loadedCount =
      coveredChunkIds.size > 0
        ? this.#residencyService.countFullLoadReferences(coveredChunkIds)
        : this.getObjectLoadCount(obj.id);

    this.objectLoaded.set(obj.id, {
      obj,
      loadedCount,
    });
    this.#objectTypes.set(obj.id, obj.type ?? obj.constructor?.name ?? null);
    // 实例回到内存：解除驻留驱逐标记
    this.#residencyService.clearEvictedObjectId(obj.id);
    // 实例 id 也推进计数：createObject 的分配先于计数上报，上报丢失时以此兜底
    this.#observeObjectIdSequence(obj.id);

    return obj;
  }

  /**
   * 对象覆盖区块索引（对象 id → 覆盖的区块 id 集合）
   * 全 BoardCore 唯一的权威副本，不再按 ChunkObjectManager 重复存储
   * @type {Map<string, Set<number>>}
   * @private
   */
  #objectCoverChunks = new Map();

  /**
   * 写入对象覆盖区块索引
   * @param {string} objectId - 对象 id
   * @param {Iterable<number>} chunkIds - 覆盖的区块 id 集合
   * @returns {void}
   */
  setObjectCoverChunks(objectId, chunkIds) {
    this.#objectCoverChunks.set(objectId, new Set(chunkIds));
  }

  /**
   * 读取对象覆盖区块集合
   * @param {string} objectId - 对象 id
   * @returns {Set<number>|undefined}
   */
  getObjectCoverChunks(objectId) {
    return this.#objectCoverChunks.get(objectId);
  }

  /**
   * 删除对象覆盖区块索引
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  unsetObjectCoverChunks(objectId) {
    this.#objectCoverChunks.delete(objectId);
  }

  /**
   * 按区块加载对象实例到白板级对象表
   * @param {import("../chunk/chunk.js").Chunk | number} chunkOrId - 区块实例或区块 id
   * @param {string} [boardRootPath=this.rootPath] - 白板根路径
   * @returns {Promise<Map<number, BasicObject>>}
   */
  async loadChunkObjectEntries(chunkOrId, boardRootPath = this.rootPath) {
    return this.#residencyService.loadChunkObjectEntries(chunkOrId, boardRootPath);
  }

  /**
   * 保存指定区块归属的对象（写入内容寻址 BlobStore 与持久化适配器）
   * @param {import("../chunk/chunk.js").Chunk | number} chunkOrId - 区块实例或区块 id
   * @param {string} [boardRootPath=this.rootPath] - 白板根路径
   * @returns {Promise<void>}
   */
  async saveChunkObjectEntries(chunkOrId, boardRootPath = this.rootPath) {
    return this.#residencyService.saveChunkObjectEntries(chunkOrId, boardRootPath);
  }

  /**
   * 待删除对象 id 队列
   * @description 对象真正离开白板（不进入 trash）时登记，由 journaler 落盘后清理。
   * @type {Set<string>}
   * @private
   */
  #removedObjectIds = new Set();

  /**
   * 登记对象已从白板真正移除
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  markObjectRemoved(objectId) {
    if (typeof objectId === "string" && objectId !== "") {
      this.#removedObjectIds.add(objectId);
    }
  }

  /**
   * 读取待删除对象 id
   * @returns {string[]} 对象 id 列表
   */
  getRemovedObjectIds() {
    return [...this.#removedObjectIds];
  }

  /**
   * 清理已处理的对象 id
   * @param {Iterable<string>} objectIds - 已处理的对象 id
   * @returns {void}
   */
  clearRemovedObjectIds(objectIds) {
    for (const objectId of objectIds) {
      this.#removedObjectIds.delete(objectId);
    }
  }

  /**
   * 判断对象是否因覆盖区块均未 FULL 持有而合法未驻留
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否合法未驻留
   */
  isObjectLegallyUnloaded(objectId) {
    return this.#residencyService.isObjectLegallyUnloaded(objectId);
  }

  /**
   * 对象是否处于驻留驱逐状态（经卸载路径合法离场）
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否被驱逐
   */
  isObjectEvicted(objectId) {
    return this.#residencyService.isObjectEvicted(objectId);
  }

  /**
   * 是否全量驻留（全部已知对象都在内存）
   * @returns {boolean} 是否全量驻留
   */
  isFullResidency() {
    return this.#residencyService.isFullResidency();
  }

  /**
   * 断言对象驻留不变式
   * @returns {void}
   * @throws {Error} 不变式被违反时抛出
   */
  assertResidencyInvariant() {
    return this.#residencyService.assertResidencyInvariant();
  }

  /**
   * 根据区块当前加载状态同步其对象 loadedCount，并清理失活对象
   * @param {import("../chunk/chunk.js").Chunk | number} chunkOrId - 区块实例或区块 id
   * @returns {Promise<void>}
   */
  async syncChunkObjectEntries(chunkOrId) {
    return this.#residencyService.syncChunkObjectEntries(chunkOrId);
  }

  /**
   * 卸载指定区块相关的对象实例
   * @param {import("../chunk/chunk.js").Chunk | number} chunkOrId - 区块实例或区块 id
   * @returns {void}
   */
  unloadChunkObjectEntries(chunkOrId) {
    return this.#residencyService.unloadChunkObjectEntries(chunkOrId);
  }
}

/**
 * 判断根路径字符串是否有效
 * @param {string} boardRootPath - 候选路径
 * @returns {boolean}
 */
function isValidBoardRootPath(boardRootPath) {
  return typeof boardRootPath === "string" && boardRootPath.trim() !== "";
}

export { BoardCore, DEFAULT_CHUNK_SIZE, restoreHistoryGraph };
