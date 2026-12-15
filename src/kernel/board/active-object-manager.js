/**
 * @file 全局活动对象管理器
 * @description 管理活动对象的层级、筛选与运行时状态。
 * @module kernel/board/active-object-manager
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { RandomNumberPool } from "../utils/random.js";
import { Queue } from "../utils/queue.js";
import { DirectedGraph } from "../utils/directed-graph.js";
import { Chunk } from "../chunk/chunk.js";
import { ChunkLoader, CHUNK_LOAD_EVENTS } from "../chunk/chunk-loader.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { BasicObject } from "../objects/basic-obj.js";
import {
  intersectsRanges,
  RectangleRange,
  Range,
} from "../range/index.js";
import { createDefaultAomRenderHooks } from "./aom-render-hooks.js";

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
 * @private
 */
function serializeChoiceRef(source, name) {
  return `${source}/${name}`;
}

/**
 * 解析远程 choice 引用的序列化形态
 * @param {string} ref - 序列化引用
 * @returns {{ source: string, name: string|undefined }} 解析结果（匿名选择的 name 为 undefined）
 * @private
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
 * 层类
 * @description
 * 每一层包含一个 `activeObjects` 集合、一个 `inactiveGraph` 子图，
 * 以及一个表示该层当前是否仍为活动层的 `active` 标记。
 * 当 `active === false` 时，`activeObjects` 中的对象按 inactive 语义处理。
 * @class
 * @author Zhou Chenyu
 */
class Layer {
  /**
   * 层 id
   * @type {number}
   */
  id;

  /**
   * 该层上的活动对象 id 集合
   * @description 当 `active === false` 时，该集合中的对象按 inactive 语义处理
   * @type {Set<string>}
   */
  activeObjects;

  /**
   * 该层上的非活动对象子图
   * @type {DirectedGraph<number>}
   */
  inactiveGraph;

  /**
   * 该层当前是否仍是活动层
   * @type {boolean}
   */
  active;

  /**
   * 该层对象是否已写回静态图但仍保留为层序锚点
   * @description 当 inactive 层位于 lower active 层上方时，对象立即写入静态图，
   * 层保留在 layerOrder 中用于后续跨层关系计算，直到不再需要层序锚点后被清理。
   * @type {boolean}
   */
  sealed;

  /**
   * @constructor
   * @param {number} id - 层 id
   */
  constructor(id) {
    this.id = id;
    this.activeObjects = new Set();
    this.inactiveGraph = new DirectedGraph();
    this.active = true;
    this.sealed = false;
  }

  /**
   * 清空该层并重置为默认 active 状态
   */
  clear() {
    this.activeObjects.clear();
    this.inactiveGraph.clear();
    this.active = true;
    this.sealed = false;
    if (this._dormantInstances) {
      this._dormantInstances.clear();
    }
  }
}

/**
 * 全局活动对象管理器
 * @class
 * @author Zhou Chenyu
 */
class ActiveObjectManager {
  /**
   * 层 id 池
   * @type {RandomNumberPool}
   */
  layerPool;

  /**
   * 本地命名选择注册表
   * @description choice 名到成员对象 id 集合的映射；含匿名桶 `~`。
   * 不变量：注册表只覆盖活动对象——成员关系随 `unregisterTrackedActiveObject` 自动解除。
   * @type {Map<string, Set<string>>}
   */
  #localChoices = new Map();

  /**
   * 本地 choice 反向索引（对象 id → 所属本地 choice 名）
   * @description 每个活动对象恰好属于一个本地 choice；匿名选择的名字为 `~`。
   * @type {Map<string, string>}
   */
  #localChoiceIndex = new Map();

  /**
   * 远程命名选择注册表
   * @description 来源标识到（choice 名 → 成员对象 id 集合）的映射；远程 choose 登记，
   * unchoose/commit 与断线清理注销。匿名为 `~` 单桶。
   * @type {Map<string, Map<string, Set<string>>>}
   */
  #remoteChoices = new Map();

  /**
   * 远程 choice 反向索引（对象 id → 序列化 choice 引用集合）
   * @description 引用形如 `"{source}/{choice}"`。不同来源可同时选择同一对象（并发 choose），
   * 各自独立注销；同一来源对同一对象只保留一个 choice（后登记者迁移）。
   * @type {Map<string, Set<string>>}
   */
  #remoteChoiceIndex = new Map();

  /**
   * 对象所在的层
   * @description 对象 id -> 层实例的引用，便于快速查找某对象所在层。
   * @type {Map<string, Layer>}
   */
  onLayer;

  /**
   * 层与层间的顺序
   * @description 层索引 -> 层实例，便于按层次顺序遍历各层。
   * @type {Layer[]}
   */
  layerOrder;

  /**
   * 层在 `layerOrder` 数组中的索引
   * @description 层 id -> 层索引，便于快速查找某层的位置。
   * @type {Map<number, number>}
   */
  layerIndex;

  /**
   * 活动对象 id 到实例的本地缓存
   * @description
   * BoardCore.objectLoaded 是对象实例的唯一权威持有者。
   * activeObjectIndex 是 AOM 的本地快速查找缓存，与 BoardCore 指向同一个实例，
   * 两者之间不会产生分歧。该缓存使渲染和交互过程中频繁的实例查找
   * 可以直接在 AOM 内部完成，无需绕经 BoardCore。
   * @type {Map<string, BasicObject>}
   */
  activeObjectIndex;

  /**
   * 活动对象进入动态图前的世界范围快照
   * @description 用于在提交回静态层时同时失效旧静态像素与新静态像素。
   * @type {Map<string, RectangleRange>}
   */
  baseObjectSnapshotWorldRanges;

  /**
   * 活动对象进入动态图前的覆盖区块快照
   * @description
   * 用于在 apply 时正确识别应从哪些旧区块中移除对象。
   * 和 baseObjectSnapshotWorldRanges 不同，该快照不依赖 ownerChunk 的覆盖索引，
   * 因此多次 apply 间移动对象时仍能定位到正确的旧覆盖区块。
   * @type {Map<string, Set<number>>}
   */
  baseObjectSnapshotCoverChunks;

  /**
   * 所属白板（Core 实例）
   * @type {import("./board-core.js").BoardCore}
   */
  board;

  /**
   * AOM 渲染钩子
   * @description 注入式渲染钩子，替代直接访问 board.viewports / viewport.renderer。
   * @type {import("./aom-render-hooks.js").AomRenderHooks}
   */
  renderHooks;

  /**
   * 清层后待随静态失效提交的退出对象
   * @description 键为对象 id，保证同一对象不会被重复失效。
   * @type {Map<string, BasicObject>}
   * @private
   */
  _pendingExitingObjects = new Map();

  /**
   * 区块加载器 id 池
   * @type {RandomNumberPool}
   */
  chunkLoaderIdPool;

  /**
   * @param {import("./board-core.js").BoardCore} [board] - 所属白板实例
   * @param {{ renderHooks?: import("./aom-render-hooks.js").AomRenderHooks }} [options={}] - 附加选项
   */
  constructor(board, options = {}) {
    this.board = board;
    this.renderHooks = options.renderHooks ?? createDefaultAomRenderHooks();
    this.layerPool = new RandomNumberPool(1, 10000000);
    this.chunkLoaderIdPool = new RandomNumberPool(1, 10000000);
    this.layerOrder = [];
    this.onLayer = new Map();
    this.layerIndex = new Map();
    this.activeObjectIndex = new Map();
    this.baseObjectSnapshotWorldRanges = new Map();
    this.baseObjectSnapshotCoverChunks = new Map();
  }

  /**
   * 记录对象进入活动层前的世界范围快照
   * @param {Iterable<BasicObject>} [objects = []] - 待记录对象集合
   * @private
   */
  captureBaseObjectSnapshot(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.requireObjectInstance(entry);
      if (this.baseObjectSnapshotWorldRanges.has(objectInstance.id)) continue;

      const worldRange = this.getObjectWorldRange(objectInstance);
      if (!worldRange) continue;

      this.baseObjectSnapshotWorldRanges.set(
        objectInstance.id,
        RectangleRange.from(worldRange),
      );
    }
  }

  /**
   * 记录对象进入活动层前的覆盖区块快照
   * @param {Iterable<BasicObject>} [objects = []] - 待记录对象集合
   * @private
   */
  captureBaseObjectCoverChunks(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.requireObjectInstance(entry);
      if (this.baseObjectSnapshotCoverChunks.has(objectInstance.id)) continue;

      const coveredChunkIds = this.calculateCoveredChunkIds(objectInstance);
      this.baseObjectSnapshotCoverChunks.set(
        objectInstance.id,
        new Set(coveredChunkIds),
      );
    }
  }

  /**
   * 清理对象的静态层旧范围快照
   * @param {Iterable<BasicObject>} [objects = []] - 待清理对象集合
   * @private
   */
  clearBaseObjectSnapshots(objects = []) {
    for (const entry of objects ?? []) {
      const objectInstance = this.requireObjectInstance(entry);
      this.baseObjectSnapshotWorldRanges.delete(objectInstance.id);
      this.baseObjectSnapshotCoverChunks.delete(objectInstance.id);
    }
  }

  /**
   * 断言输入是有效对象实例
   * @param {*} obj - 候选对象
   * @returns {BasicObject}
   * @private
   */
  requireObjectInstance(obj) {
    if (!(obj instanceof BasicObject)) {
      throw new TypeError(
        "ActiveObjectManager only accepts BasicObject instances.",
      );
    }
    return obj;
  }

  /**
   * 注册活动对象实例
   * @param {BasicObject} obj - 要注册的对象实例
   * @private
   */
  registerActiveObject(obj) {
    this.requireObjectInstance(obj);
    this.activeObjectIndex.set(obj.id, obj);
  }

  /**
   * 请求所有 viewport 刷新活动层
   * @description 通过 `renderHooks` 委托给 UI 侧实际渲染管线。
   * @param {Iterable<BasicObject>} [objects = []] - 受影响对象集合
   * @private
   */
  requestActiveRender(objects = []) {
    const changedObjects = Array.from(objects, (item) =>
      this.requireObjectInstance(item),
    );
    this.renderHooks.requestActiveRender(changedObjects);
  }

  /**
   * 请求所有 viewport 刷新静态层
   * @description 通过 `renderHooks` 委托给 UI 侧实际渲染管线。
   * @private
   */
  requestStaticRender(chunks = []) {
    const normalizedChunks = Array.from(chunks).filter(Boolean);
    this.renderHooks.requestStaticRender(normalizedChunks);
  }

  /**
   * 请求所有 viewport 按对象范围刷新静态层
   * @description 通过 `renderHooks` 委托给 UI 侧实际渲染管线。
   * @param {Iterable<BasicObject>} [objects = []] - 受影响对象集合
   * @param {Iterable<Chunk>} [fallbackChunks = []] - 无法走对象级失效时的回退区块集合
   * @private
   */
  requestStaticRenderForObjects(objects = [], fallbackChunks = []) {
    const normalizedObjects = Array.from(objects, (item) =>
      this.requireObjectInstance(item),
    );

    // 清层时退出 AOM 的对象（含 inactiveGraph 非活动成员）随本次失效一并提交。
    // 它们此后由静态层绘制，漏掉的话只剩与脏区相交的部分能被重画。
    if (this._pendingExitingObjects.size > 0) {
      const seen = new Set(normalizedObjects.map((item) => item.id));
      for (const [objectId, objectInstance] of this._pendingExitingObjects) {
        if (seen.has(objectId)) continue;
        normalizedObjects.push(objectInstance);
      }
      this._pendingExitingObjects.clear();
    }

    const normalizedChunks = Array.from(fallbackChunks).filter(Boolean);
    const previousWorldRects = new Map(this.baseObjectSnapshotWorldRanges);

    this.renderHooks.requestStaticRenderForObjects(
      normalizedObjects,
      normalizedChunks,
      previousWorldRects,
    );
  }

  /**
   * 解析静态层对象级失效集合
   * @param {Iterable<BasicObject>} [objects = []] - 起始对象集合
   * @param {Array<{ coveredChunkIds: Set<number>, relatedObjectIds?: Iterable<number> }>} [contexts = []] - 关联上下文
   * @returns {BasicObject[]}
   * @private
   */
  collectBaseInvalidationObjects(objects = [], contexts = []) {
    const invalidationObjectMap = new Map();

    for (const entry of objects ?? []) {
      const objectInstance = this.requireObjectInstance(entry);
      invalidationObjectMap.set(objectInstance.id, objectInstance);
    }

    for (const context of contexts ?? []) {
      for (const objectId of context?.relatedObjectIds ?? []) {
        if (invalidationObjectMap.has(objectId)) continue;

        const objectInstance = this.findBoardObjectInstance(objectId);
        if (!(objectInstance instanceof BasicObject)) continue;

        invalidationObjectMap.set(objectId, objectInstance);
      }
    }

    return [...invalidationObjectMap.values()];
  }

  /**
   * 从最终静态图中收集某对象的邻接对象 id
   * @param {string} objectId - 对象 id
   * @param {Iterable<number>} [coveredChunkIds = []] - 相关覆盖区块
   * @returns {Set<string>}
   * @private
   */
  collectStaticGraphNeighborIds(objectId, coveredChunkIds = []) {
    const relatedObjectIds = new Set();

    for (const chunkId of coveredChunkIds ?? []) {
      const graph =
        this.board?.getChunkById?.(chunkId)?.objectManager?.staticGraph;
      if (!graph?.hasNode?.(objectId)) continue;

      for (const neighborId of graph.neighborsUnsafe?.(objectId) ?? []) {
        relatedObjectIds.add(neighborId);
      }
      for (const predecessorId of graph.predecessorsUnsafe?.(objectId) ?? []) {
        relatedObjectIds.add(predecessorId);
      }
    }

    relatedObjectIds.delete(objectId);
    return relatedObjectIds;
  }

  /**
   * 从全局活动对象索引中移除对象实例
   * @param {string} objectId - 要移除的对象 id
   * @private
   */
  unregisterTrackedActiveObject(objectId) {
    if (this.activeObjectIndex.has(objectId)) {
      this.activeObjectIndex.delete(objectId);
    }
    this.#releaseLocalChoice(objectId);
  }

  /**
   * 解除对象的本地 choice 成员关系（活动集注销的跟随动作）
   * @param {string} objectId - 对象 id
   * @private
   */
  #releaseLocalChoice(objectId) {
    const name = this.#localChoiceIndex.get(objectId);
    if (name === undefined) return;
    this.#localChoiceIndex.delete(objectId);
    const members = this.#localChoices.get(name);
    if (members === undefined) return;
    members.delete(objectId);
    if (members.size === 0) {
      this.#localChoices.delete(name);
    }
  }

  /**
   * 按当前全局活动对象索引刷新层的活动状态
   * @param {Layer | undefined} layer - 目标层
   * @returns {boolean}
   * @private
   */
  updateLayerActiveState(layer) {
    if (!(layer instanceof Layer)) return false;

    layer.active = Array.from(layer.activeObjects).some((objectId) =>
      this.activeObjectIndex.has(objectId),
    );
    return layer.active;
  }

  /**
   * 从给定层的结构中移除对象
   * @param {Layer | undefined} layer - 目标层
   * @param {string} objectId - 对象 id
   * @private
   */
  removeObjectFromLayerStorage(layer, objectId) {
    if (!(layer instanceof Layer)) return;

    layer.activeObjects.delete(objectId);
    if (layer.inactiveGraph.hasNode(objectId)) {
      layer.inactiveGraph.deleteNodeUnsafe(objectId);
    }
    if (this.onLayer.get(objectId) === layer) {
      this.onLayer.delete(objectId);
    }

    this.updateLayerActiveState(layer);
  }

  /**
   * 从对象所在层的结构中移除对象
   * @param {string} objectId - 对象 id
   * @private
   */
  removeObjectFromLayer(objectId) {
    this.removeObjectFromLayerStorage(this.onLayer.get(objectId), objectId);
  }

  /**
   * 将一组活动对象失活
   * @description
   * 若同层中仍有其它活动对象，则对象会直接离开该层；
   * 若该层所有活动对象都被本次操作失活，则保留其 `activeObjects` 结构，
   * 仅将层标记为 inactive，以便后续按 inactive 语义参与 duplicate 判断与层级恢复。
   * @param {Iterable<BasicObject>} [objects = []] - 待失活对象集合
   * @private
   */
  deactivateObjects(objects = []) {
    /** @type {Map<Layer, Set<number>>} */
    const deactivatingObjectIdsByLayer = new Map();

    for (const entry of objects ?? []) {
      const objectInstance = this.requireObjectInstance(entry);
      if (!this.activeObjectIndex.has(objectInstance.id)) continue;

      const layer = this.onLayer.get(objectInstance.id);
      if (!(layer instanceof Layer)) {
        this.unregisterTrackedActiveObject(objectInstance.id);
        continue;
      }

      if (!deactivatingObjectIdsByLayer.has(layer)) {
        deactivatingObjectIdsByLayer.set(layer, new Set());
      }
      deactivatingObjectIdsByLayer.get(layer).add(objectInstance.id);
    }

    for (const [layer, objectIds] of deactivatingObjectIdsByLayer) {
      const hasRemainingTrackedActiveObjects = Array.from(
        layer.activeObjects,
      ).some(
        (objectId) =>
          !objectIds.has(objectId) && this.activeObjectIndex.has(objectId),
      );

      if (hasRemainingTrackedActiveObjects) {
        for (const objectId of objectIds) {
          this.unregisterTrackedActiveObject(objectId);
          if (this.onLayer.get(objectId) === layer) {
            this.onLayer.delete(objectId);
          }
          layer.activeObjects.delete(objectId);
        }
        layer.active = true;
        continue;
      }

      // 整层失活：保留对象实例以便 tidyup 写入静态图
      if (!layer._dormantInstances) {
        layer._dormantInstances = new Map();
      }
      for (const entry of objects ?? []) {
        const objectInstance = this.requireObjectInstance(entry);
        if (objectIds.has(objectInstance.id)) {
          layer._dormantInstances.set(objectInstance.id, objectInstance);
        }
      }
      for (const objectId of objectIds) {
        this.unregisterTrackedActiveObject(objectId);
      }
      layer.active = false;
    }
  }

  /**
   * 解析对象起始区块
   * @param {BasicObject} obj
   * @returns {Chunk | undefined}
   * @private
   */
  resolveObjectChunk(obj) {
    this.requireObjectInstance(obj);

    if (this.board && this.board.width > 0 && this.board.height > 0) {
      const chunkId = Chunk.worldToChunkId(
        obj.position,
        this.board.width,
        this.board.height,
      );
      if (chunkId != null) return this.board.getChunkById(chunkId);
    }

    return undefined;
  }

  /**
   * 创建与白板区块加载事件总线绑定的区块加载器
   * @description 请在使用完区块加载器后调用 {@link destroyChunkLoader} 方法，以释放资源并回收 id。
   * @returns {ChunkLoader | undefined}
   * @private
   */
  createChunkLoader() {
    if (this.board?.createChunkLoader) {
      return this.board.createChunkLoader(
        `aom-${this.chunkLoaderIdPool.generate()}`,
      );
    }
    return undefined;
  }

  /**
   * 销毁区块加载器
   * @description 请在使用完区块加载器后调用该方法，以释放资源并回收 id。
   * @param {ChunkLoader} loader - 由 {@link createChunkLoader} 创建的区块加载器
   * @private
   */
  destroyChunkLoader(loader) {
    // 无 board（或 board 无 createChunkLoader）时 createChunkLoader 返回 undefined，无需销毁
    if (!loader) return;
    const requestId = loader.requesterId;
    loader.destroy();
    const id = parseInt(requestId.replace(/^aom-/, ""), 10);
    this.chunkLoaderIdPool.remove(id);
  }

  /**
   * 获取对象世界坐标范围
   * @param {BasicObject} obj - 要获取世界坐标范围的对象实例
   * @returns {Range | undefined} 对象的世界坐标范围，若无法获取则返回 undefined
   * @private
   */
  getObjectWorldRange(obj) {
    if (!(obj instanceof BasicObject)) return undefined;
    if (!obj.position || typeof obj.getRange !== "function") return undefined;
    const range = obj.getRange();
    if (!range || typeof range.withPosition !== "function") return undefined;
    return range.withPosition(obj.position);
  }

  /**
   * 在当前白板中查找对象实例
   * @param {string} objectId - 要查找的对象 id
   * @returns {BasicObject | undefined} 查找到的对象实例，若未找到则返回 undefined
   * @private
   */
  findBoardObjectInstance(objectId) {
    const activeObject = this.activeObjectIndex.get(objectId);
    if (activeObject instanceof BasicObject) {
      return activeObject;
    }

    // 在失活层中查找暂存的对象实例
    for (const layer of this.layerOrder) {
      const dormant = layer._dormantInstances?.get(objectId);
      if (dormant instanceof BasicObject) {
        return dormant;
      }
    }

    if (!this.board) return undefined;

    const loadedObject = this.board.getObjectById?.(objectId);
    if (loadedObject instanceof BasicObject) {
      return loadedObject;
    }

    return undefined;
  }

  /**
   * 判断两个对象是否相交
   * @param {BasicObject} left
   * @param {BasicObject} right
   * @returns {boolean}
   * @private
   */
  intersectsObjects(left, right) {
    const leftRange = this.getObjectWorldRange(left);
    const rightRange = this.getObjectWorldRange(right);
    if (!leftRange || !rightRange) return false;
    return intersectsRanges(leftRange, rightRange);
  }

  /**
   * 计算对象覆盖区块集合
   * @param {BasicObject} obj
   * @returns {Set<number>}
   * @private
   */
  calculateCoveredChunkIds(obj) {
    if (!(obj instanceof BasicObject) || !this.board) {
      return new Set();
    }

    const worldRange = this.getObjectWorldRange(obj);
    if (!worldRange || this.board.width <= 0 || this.board.height <= 0) {
      const chunkId = Chunk.worldToChunkId(
        obj.position,
        this.board.width,
        this.board.height,
      );
      return new Set(chunkId != null ? [chunkId] : []);
    }

    const chunkIds = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      worldRange,
      this.board.width,
      this.board.height,
    );

    if (chunkIds.size === 0) {
      const chunkId = Chunk.worldToChunkId(
        obj.position,
        this.board.width,
        this.board.height,
      );
      if (chunkId != null) chunkIds.add(chunkId);
    }
    return chunkIds;
  }

  /**
   * 收集覆盖区块中的静态对象 id
   * @param {Iterable<number>} coveredChunkIds
   * @returns {Set<string>}
   * @private
   */
  collectCoveredStaticObjectIds(coveredChunkIds = []) {
    const objectIds = new Set();
    if (!this.board) {
      return objectIds;
    }

    for (const chunkId of coveredChunkIds) {
      const staticGraph =
        this.board.getChunkById(chunkId)?.objectManager?.staticGraph;
      for (const objectId of staticGraph?.getNodes?.() ?? []) {
        objectIds.add(objectId);
      }
    }

    return objectIds;
  }

  /**
   * 收集某层按 inactive 语义参与计算的对象 id
   * @param {Layer} layer
   * @returns {Set<string>}
   * @private
   */
  collectLayerSemanticInactiveObjectIds(layer) {
    const objectIds = new Set(layer?.inactiveGraph?.getNodes?.() ?? []);

    if (layer?.active === false) {
      for (const objectId of layer.activeObjects ?? []) {
        objectIds.add(objectId);
      }
    }

    return objectIds;
  }

  /**
   * 收集层在静态关系计算中参与排序的全部对象 id
   * @description 与绘制语义不同，静态图关系需要把 active 层的活动对象也纳入层位比较；
   * 尚未进入静态图的活动对象由写入阶段按节点是否存在过滤。
   * @param {Layer} layer - 当前层
   * @returns {Set<string>} 参与层位比较的对象 id
   * @private
   */
  collectLayerRelationObjectIds(layer) {
    const objectIds = this.collectLayerSemanticInactiveObjectIds(layer);
    for (const objectId of layer?.activeObjects ?? []) {
      objectIds.add(objectId);
    }
    return objectIds;
  }

  /**
   * 计算对象在静态图中的上下关系
   * @description
   * 遍历 AOM 所有层，对每层按 inactive 语义参与计算的对象确定 below/above：
   *
   * - 低层 → `below`（在 applied 对象之下）
   * - 同层 → `above`（因为 pickup 只遍历下游，同层非活动一定在 applied 之上）
   * - 高层 → `above`（在 applied 对象之上）
   *
   * 此外，若 `includeUntrackedCoveredObjectsBelow` 为 true，
   * 还会扫描覆盖区块中所有不在 AOM 中的静态对象，与 applied 对象相交的加入 `below`。
   * @param {BasicObject} obj - 要计算的对象实例
   * @param {Set<number>} coveredChunkIds - 该对象的覆盖区块集合
   * @param {Set<string>} applyingObjectIds - 正在被提交的对象 id 集合
   * @param {{includeUntrackedCoveredObjectsBelow?: boolean}} [options]
   * @returns {{below: Set<string>, above: Set<string>}}
   * @private
   */
  calculateStaticRelations(
    obj,
    coveredChunkIds,
    applyingObjectIds,
    options = {},
  ) {
    const relation = {
      below: new Set(),
      above: new Set(),
    };
    const { includeUntrackedCoveredObjectsBelow = false } = options;
    const currentLayer = this.onLayer.get(obj.id);
    const currentLayerIndex = currentLayer
      ? this.layerIndex.get(currentLayer.id)
      : undefined;

    if (currentLayerIndex === undefined) {
      return relation;
    }

    for (let index = 0; index < this.layerOrder.length; index++) {
      const layer = this.layerOrder[index];

      for (const nodeId of this.collectLayerRelationObjectIds(layer)) {
        if (nodeId === obj.id) continue;
        // 同层且在 applyingObjectIds 中的对象，由下方 applyingObjectIds 循环
        // 以同层无边的语义统一处理，避免此处按 inactive 语义添加 above 边形成环路。
        // 跨层对象不受影响，仍按 index 比较确定 below/above。
        if (applyingObjectIds.has(nodeId) && index === currentLayerIndex)
          continue;
        const candidate = this.findBoardObjectInstance(nodeId);
        if (!(candidate instanceof BasicObject)) continue;
        if (!this.intersectsObjects(obj, candidate)) continue;

        if (index < currentLayerIndex) {
          relation.below.add(nodeId);
        } else if (index > currentLayerIndex) {
          relation.above.add(nodeId);
        } else {
          // 同层 inactive：pickup 从活动对象出发只沿下游遍历（逆边缘方向），
          // 因此同层 inactive 对象在原始静态图中一定处于活动对象的下游。
          // inactive layer 中保留下来的 activeObjects 也按同样语义处理。
          relation.above.add(nodeId);
        }
      }
    }

    for (const otherObjectId of applyingObjectIds) {
      if (otherObjectId === obj.id) continue;
      const otherObject = this.activeObjectIndex.get(otherObjectId);
      if (!(otherObject instanceof BasicObject)) continue;
      if (!this.intersectsObjects(obj, otherObject)) continue;

      const otherLayer = this.onLayer.get(otherObjectId);
      if (!otherLayer) continue;
      const otherLayerIndex = this.layerIndex.get(otherLayer.id);
      if (otherLayerIndex === undefined) continue;

      if (otherLayerIndex < currentLayerIndex) {
        relation.below.add(otherObjectId);
      } else if (otherLayerIndex > currentLayerIndex) {
        relation.above.add(otherObjectId);
      }
    }

    if (includeUntrackedCoveredObjectsBelow) {
      for (const nodeId of this.collectCoveredStaticObjectIds(
        coveredChunkIds,
      )) {
        if (nodeId === obj.id) continue;
        if (applyingObjectIds.has(nodeId)) continue;
        if (this.onLayer.has(nodeId)) continue;

        const candidate = this.findBoardObjectInstance(nodeId);
        if (!(candidate instanceof BasicObject)) continue;
        if (!this.intersectsObjects(obj, candidate)) continue;

        relation.below.add(nodeId);
      }
    }

    return relation;
  }

  /**
   * 获取以指定对象集合为起点的子图
   * @description 遍历静态图边和覆盖区块索引，跨区块时 TempLoad 目标区块再继续遍历。
   * @param {Iterable<BasicObject>} startFrom - 作为起点的对象集合
   * @returns {Promise<DirectedGraph<number>>}
   * @private
   */
  async pickup(startFrom) {
    const visit = new Set();
    const graph = new DirectedGraph();

    /**
     * 已加载区块的节点队列
     * @description 元素类型为 `{ nodeId: number, chunk: Chunk }`
     */
    const loadedQueue = new Queue();

    /**
     * 需等待区块加载的节点队列
     * @description 元素类型为 `{ nodeId: number, chunk: Chunk }`
     */
    const pendingQueue = new Queue();

    // 创建一个临时加载器，供本次拾取中所有跨区块加载复用
    const loader = this.createChunkLoader();

    /**
     * 从 chunk 的 staticGraph 中读取 node 的邻接对象，
     * 将未访问的按区块加载状态分入 loadedQueue 或 pendingQueue
     * @param {number} nodeId
     * @param {Chunk} chunk
     * @returns {void}
     */
    const enqueueNeighbors = (nodeId, chunk) => {
      if (!chunk?.objectManager) return;
      const neighbors = chunk.objectManager.staticGraph.neighborsUnsafe(nodeId);
      if (!neighbors) return;
      for (const next of neighbors) {
        if (!visit.has(next)) {
          visit.add(next);
          graph.addNodeUnsafe(next);
          const targetQueue = chunk.isLoad ? loadedQueue : pendingQueue;
          targetQueue.push({ nodeId: next, chunk });
        }
        graph.addEdgeUnsafe(nodeId, next);
      }
    };

    // 初始化队列：将起点对象按加载状态分入
    for (const entry of startFrom) {
      const obj = this.requireObjectInstance(entry);
      const chunk = this.resolveObjectChunk(obj);
      if (!chunk || visit.has(obj.id)) continue;
      visit.add(obj.id);
      graph.addNodeUnsafe(obj.id);
      const targetQueue = chunk.isLoad ? loadedQueue : pendingQueue;
      targetQueue.push({ nodeId: obj.id, chunk });
    }

    // BFS：优先处理已加载区块，攒够未加载的统一批量加载
    while (!loadedQueue.empty() || !pendingQueue.empty()) {
      // loadedQueue 耗尽时，批量加载 pendingQueue 中所有未加载区块
      if (loadedQueue.empty() && !pendingQueue.empty()) {
        const unloadedIds = [
          ...new Set(
            pendingQueue
              .toArray()
              .filter((item) => item.chunk && !item.chunk.isLoad)
              .map((item) => item.chunk.id),
          ),
        ];
        await Promise.all(
          unloadedIds.map(async (chunkId) => {
            const chunk = this.board.getChunkById(chunkId);
            if (!chunk || chunk.isLoad) return;
            loader.trackChunk(chunk);
            // 先注册监听再触发加载（加载可能同步完成，事件先于注册会错过）。
            // 不能用 once：多区块并发加载时首个 LOAD_COMPLETE 会消耗全部 once 监听，
            // 仅匹配者 resolve、其余监听已被移除而永久挂起。
            const promise = new Promise((resolve) => {
              const handler = (payload) => {
                if (payload.chunkId === chunkId) {
                  this.board.chunkLoadEventBus.off(
                    CHUNK_LOAD_EVENTS.LOAD_COMPLETE,
                    handler,
                  );
                  resolve();
                }
              };
              this.board.chunkLoadEventBus.on(
                CHUNK_LOAD_EVENTS.LOAD_COMPLETE,
                handler,
              );
            });
            loader.emitLoadRequest(chunk, { strategy: "temp" });
            await promise;
          }),
        );
        // 全部移入 loadedQueue
        while (!pendingQueue.empty()) loadedQueue.push(pendingQueue.pop());
      }

      const { nodeId, chunk: currentChunk } = loadedQueue.pop();
      if (!currentChunk?.objectManager) continue;

      // 读取当前区块中的邻接对象
      enqueueNeighbors(nodeId, currentChunk);

      // 读取覆盖区块中的邻接对象
      const coveredIds =
        currentChunk.objectManager.getObjectCoverChunks(nodeId);
      for (const coveredId of coveredIds) {
        if (coveredId === currentChunk.id) continue;
        const coveredChunk = this.board.getChunkById(coveredId);
        if (!coveredChunk) continue;
        enqueueNeighbors(nodeId, coveredChunk);
      }
    }

    this.destroyChunkLoader(loader);
    return graph;
  }

  /**
   * 选取静态对象并加入活动对象管理器
   * @description
   * 通过 pickup 提取子图，按层依赖关系为对象分配动态层，
   * 再将新层插入到 layerOrder 中的正确位置。
   * @param {Iterable<BasicObject>} startFrom - 要选择的对象集合
   * @returns {Promise<void>}
   */
  async choose(startFrom) {
    // 提取出这些对象所构成的子图
    // 随后遍历子图，按拓扑序 + 活动对象优先级分配层索引
    let graph = await this.pickup(startFrom);
    const activeEntries = Array.from(startFrom, (item) =>
      this.requireObjectInstance(item),
    );
    let objs = new Set(activeEntries.map((item) => item.id));
    const activeEntryMap = new Map(
      activeEntries.map((item) => [item.id, item]),
    );
    this.captureBaseObjectSnapshot(activeEntries);
    this.captureBaseObjectCoverChunks(activeEntries);

    // 获取对象所在层
    /** @description 对象 id -> 层索引 @type {Map<string, number>} */
    let layerIndex = new Map();
    // BFS logic
    let visit = new Set();
    let queue = new Queue();
    for (const node of graph.getNoIncomingNodes()) {
      visit.add(node);
      queue.push(node);
      layerIndex.set(node, 0);
    }
    // 某点所在的层数指“从入度为 0 的点到该点的所有链中拥有活动点数量的最大值”
    // 这里是层索引，层索引 = 层数 - 1
    while (!queue.empty()) {
      let node = queue.pop();
      let layerNow = layerIndex.get(node);
      for (const next of graph.neighborsUnsafe(node) || []) {
        // 计算 next 的层数
        if (objs.has(next)) {
          // 活动对象所在层数至少比它的前驱层数大 1
          layerIndex.set(
            next,
            Math.max(layerNow + 1, layerIndex.get(next) || -1),
          );
        } else {
          // 非活动对象所在层数至少和它的前驱层数一样
          layerIndex.set(next, Math.max(layerNow, layerIndex.get(next) || -1));
        }
        // BFS logic
        if (!visit.has(next)) {
          visit.add(next);
          queue.push(next);
        }
      }
    }

    // 处理层的上下关系
    let layerCount = Math.max(...layerIndex.values()) + 1;
    /**
     * 新层在哪一层之下
     * @description 新层索引 -> 旧层 id；若为 undefined 表示它在最上面
     * @type {Array<number | undefined>}
     */
    let underWhich = Array.from({ length: layerCount }, () => undefined);
    /** @description 新层索引 -> 新层实例 @type {Array<Layer>} */
    let layers = Array.from(
      { length: layerCount },
      () => new Layer(this.layerPool.generate()),
    );
    /** 记录重复对象 id @type {Set<string>} */
    let duplicates = new Set();
    for (const node of graph.getNodes()) {
      let layerIdx = layerIndex.get(node);
      if (this.activeObjectIndex.has(node)) {
        // 它是以前就有的活动对象
        // 此时该层应在其之下
        if (underWhich[layerIdx]) {
          if (
            this.compareLayerOrderById(
              underWhich[layerIdx],
              this.onLayer.get(node).id,
            ) > 0
          ) {
            // 如果新层本来应在旧层之上，那么调整为新层应在旧层之下
            underWhich[layerIdx] = this.onLayer.get(node).id;
          }
        } else {
          underWhich[layerIdx] = this.onLayer.get(node).id;
        }
        duplicates.add(node);
      } else if (this.onLayer.has(node)) {
        // 它以前就有，但不是活动对象
        // 对该层的上下关系无影响
        duplicates.add(node);
      }
    }

    // 处理在旧层中的重复对象
    for (const node of duplicates.values()) {
      // 如果新层应在旧层的上方，那旧层里的这个对象就应该被删去，该对象不再为重复对象。
      // 对 inactive layer 来说，activeObjects 也要按 inactive 语义处理。
      if (
        this.compareLayerOrderById(
          underWhich[layerIndex.get(node)],
          this.onLayer.get(node).id,
        ) > 0
      ) {
        this.removeObjectFromLayerStorage(this.onLayer.get(node), node);
        duplicates.delete(node);
      }
    }

    // 将对象加入新层，重复对象将不会被加入
    for (const node of graph.getNodes()) {
      let newLayer = layers[layerIndex.get(node) || 0];
      if (objs.has(node)) {
        // 该对象是新活动对象，加入新层中的活动对象集
        // 新活动对象在这个位置绝对不可能是重复对象
        newLayer.activeObjects.add(node);
        this.onLayer.set(node, newLayer);
        this.registerActiveObject(activeEntryMap.get(node));
      } else {
        if (!duplicates.has(node)) {
          // 必须是非重复对象才能加入此处
          if (!newLayer.inactiveGraph.hasNode(node)) {
            newLayer.inactiveGraph.addNodeUnsafe(node);
          }
          for (const next of graph.neighborsUnsafe(node)) {
            if (duplicates.has(next)) continue;
            if (layers[layerIndex.get(next)].id !== newLayer.id) continue;
            // 必须是非重复对象和同层对象才能连边
            if (!newLayer.inactiveGraph.hasNode(next)) {
              newLayer.inactiveGraph.addNodeUnsafe(next);
            }
            newLayer.inactiveGraph.addEdgeUnsafe(node, next);
          }
          this.onLayer.set(node, newLayer);
        }
      }
    }

    // 确保旧层的顺序不变，从上到下遍历 underWhich，把下层“拽”到上层之下
    // 确保 this.compareLayerOrder(underWhich[i], underWhich[i + 1]) <= 0
    for (let i = underWhich.length - 2; i >= 0; i--) {
      if (underWhich[i] && underWhich[i + 1]) {
        if (
          !(this.compareLayerOrderById(underWhich[i], underWhich[i + 1]) <= 0)
        ) {
          // 下层居然在上层的上面，这是绝对不允许的
          underWhich[i] = underWhich[i + 1];
        }
      } else if (underWhich[i]) {
        // 下层未定义，那下层就是在最上面的
        underWhich[i] = underWhich[i + 1];
      }
    }

    // 将层插入到正确的位置（正着插）
    for (let i = 0; i < layers.length; i++) {
      this.insertLayerUnderById(layers[i], underWhich[i]);
    }

    const cacheInvalidationObjectMap = new Map(
      activeEntries.map((objectInstance) => [objectInstance.id, objectInstance]),
    );
    for (const objectId of graph.getNodes()) {
      if (cacheInvalidationObjectMap.has(objectId)) continue;

      const objectInstance = this.findBoardObjectInstance(objectId);
      if (!(objectInstance instanceof BasicObject)) continue;

      cacheInvalidationObjectMap.set(objectId, objectInstance);
    }

    this.requestActiveRender(activeEntries);
    // 对象已从静态图被拾取到 AOM，需要按对象范围重绘静态层，
    // 让 ViewportRenderer 的静态缓存通过 AOM 过滤将它们从缓存层中隐藏，避免整视口重绘。
    // 这里不仅要隐藏显式选中的对象，也要隐藏被 pickup 纳入 AOM 的同层 inactive 对象，
    // 否则这些对象会同时出现在 cache 和 AOM 输出层中，造成重复渲染。
    this.requestStaticRenderForObjects(cacheInvalidationObjectMap.values());
  }

  /**
   * 向活动对象管理器中加入不在白板上的对象
   * @param {Iterable<BasicObject>} objects - 新添加对象集合
   */
  add(objects) {
    const objectEntries = Array.from(objects || [], (item) =>
      this.requireObjectInstance(item),
    );

    const newObjectEntries = objectEntries.filter((item) => {
      return !this.activeObjectIndex.has(item.id);
    });

    if (newObjectEntries.length === 0) {
      return undefined;
    }

    const newLayer = new Layer(this.layerPool.generate());
    for (const objectEntry of newObjectEntries) {
      this.registerActiveObject(objectEntry);
      this.onLayer.set(objectEntry.id, newLayer);
      newLayer.activeObjects.add(objectEntry.id);
    }

    this.insertLayerToTop(newLayer);
    this.requestStaticRenderForObjects(newObjectEntries);
    this.requestActiveRender(newObjectEntries);
    return newLayer;
  }

  /**
   * 批量将多个层的对象全部写入静态图
   * @description
   * 将多个层的 activeObjects 合并在同一三阶段流水线中处理：
   * Phase 1 添加节点、Phase 2 清边、Phase 3 计算关系并写边。
   * 批量处理避免层间 Phase 2 清边互相覆盖。
   * @param {Layer[]} layers - 待提交的层集合（仅处理 activeObjects）
   * @returns {Set<number>} 受影响的区块 id 集合
   * @private
   */
  _writeLayersToBoard(layers) {
    if (!this.board || !Array.isArray(layers) || layers.length === 0) {
      return new Set();
    }

    // 收集所有层的对象——仅收集 activeObjects 中已失活的对象。
    // inactiveGraph 中的对象原本已在静态图中，作为层上下文保留，
    // 不需要通过 _writeLayersToBoard 重新写入。
    const allObjects = [];
    const allObjectIds = new Set();
    for (const layer of layers) {
      const dormantInstances = layer._dormantInstances ?? new Map();
      for (const objectId of layer.activeObjects) {
        if (allObjectIds.has(objectId)) continue;
        const objectInstance =
          dormantInstances.get(objectId) ??
          this.findBoardObjectInstance(objectId);
        if (objectInstance instanceof BasicObject) {
          allObjects.push(objectInstance);
          allObjectIds.add(objectId);
        }
      }
    }
    if (allObjects.length === 0) return new Set();

    return this._writeObjectsToBoard(allObjects, allObjectIds);
  }

  /**
   * 将对象集合写入静态图的覆盖区块
   * @description 供 {@link _writeLayersToBoard} 和 {@link apply} 的活动路径复用。
   * @param {BasicObject[]} objects - 待写入的对象集合
   * @param {Set<string>} allObjectIds - 本次提交涉及的全部对象 id，用于 {@link calculateStaticRelations} 去除同批对象防止形成环路
   * @returns {Set<number>} 受影响的区块 id 集合
   * @private
   */
  _writeObjectsToBoard(objects, allObjectIds) {
    const affectedChunkIds = new Set();
    if (
      !this.board ||
      !Array.isArray(objects) ||
      objects.length === 0 ||
      !(allObjectIds instanceof Set)
    ) {
      return affectedChunkIds;
    }

    // 预先计算每个对象的覆盖区块与所属区块，供三个阶段复用
    const writeContexts = objects.map((obj) => ({
      obj,
      ownerChunk: this.resolveObjectChunk(obj),
      coveredChunkIds: this.calculateCoveredChunkIds(obj),
    }));

    // 确保所有对象在覆盖区块中存在（不设边）
    for (const { obj, ownerChunk, coveredChunkIds } of writeContexts) {
      for (const chunkId of coveredChunkIds) {
        affectedChunkIds.add(chunkId);
      }
      for (const chunkId of coveredChunkIds) {
        const chunk = this.board.getChunkById(chunkId);
        if (!chunk) continue;
        if (chunkId === ownerChunk?.id) {
          chunk.addObject(obj);
          this.board.registerObjectInstance(obj);
        } else {
          chunk.addObject(obj.id);
        }
      }
      this.board.setObjectCoverChunks(obj.id, coveredChunkIds);
    }

    // 清除所有对象在覆盖区块中的旧边
    for (const { obj, coveredChunkIds } of writeContexts) {
      for (const chunkId of coveredChunkIds) {
        const chunk = this.board.getChunkById(chunkId);
        if (!chunk?.objectManager) continue;
        const graph = chunk.objectManager.staticGraph;
        if (graph.hasNode(obj.id)) {
          graph.deleteNodeUnsafe(obj.id);
          graph.addNodeUnsafe(obj.id);
        }
      }
    }

    // 按层间关系计算并写入静态图上下关系
    for (const { obj, ownerChunk, coveredChunkIds } of writeContexts) {
      const { below, above } = this.calculateStaticRelations(
        obj,
        coveredChunkIds,
        allObjectIds,
        { includeUntrackedCoveredObjectsBelow: true },
      );
      for (const chunkId of coveredChunkIds) {
        const chunk = this.board.getChunkById(chunkId);
        if (!chunk) continue;
        chunk.addObject(
          chunkId === ownerChunk?.id ? obj : obj.id,
          [...below],
          [...above],
        );
      }
    }

    return affectedChunkIds;
  }

  /**
   * 清理动态图
   * @description
   * 删除最下面一个 active 层之下的所有 inactive 层，并清理空层。
   * 若当前已不存在 active 层，则删除全部层。
   * 清理 inactive 层时，会先将该层对象写入静态图。
   * @private
   */
  tidyup() {
    // 收集最下面一个 active 层之下的所有 inactive 层，
    // 批量写入静态图后再清理层映射与空层。
    let count = 0;
    const purgingLayers = [];
    for (const layer of this.layerOrder) {
      if (layer.active) break;
      purgingLayers.push(layer);
      count++;
    }
    if (purgingLayers.length > 0) {
      const commitLayers = purgingLayers.filter(
        (layer) => layer._shouldCommitToBoard === true && layer.sealed !== true,
      );
      if (commitLayers.length > 0) {
        this._writeLayersToBoard(commitLayers);
      }
      // 清层前收集所有将退出 AOM 的对象，包括 inactiveGraph 的非活动层成员。
      // 它们此后完全由静态层绘制，必须按完整范围失效静态缓存；
      // 只对活动对象发失效的话，非活动成员就只剩与脏区相交的部分能被重画。
      const exitingObjects = [];
      const seenExitingIds = new Set();
      for (const layer of purgingLayers) {
        const objectIds = [
          ...layer.activeObjects,
          ...layer.inactiveGraph.getNodes(),
        ];
        for (const objectId of objectIds) {
          if (seenExitingIds.has(objectId)) continue;
          seenExitingIds.add(objectId);
          const objectInstance =
            layer._dormantInstances?.get(objectId) ??
            this.findBoardObjectInstance(objectId);
          if (objectInstance instanceof BasicObject) {
            exitingObjects.push(objectInstance);
          }
        }
      }

      for (const layer of purgingLayers) {
        this.purgeLayerMappings(layer);
        layer.clear();
      }
      // 退出对象并入下一次静态失效统一提交，不单独触发刷新，
      // 避免 apply/discard 的失效次数与快照语义发生变化
      for (const objectInstance of exitingObjects) {
        this._pendingExitingObjects.set(objectInstance.id, objectInstance);
      }
    }
    this.layerOrder.splice(0, count);

    // 清理 layerIndex 以便后续 rebuild 从干净的起点开始
    this.layerIndex.clear();

    // 删除空层
    for (let i = 0; i < this.layerOrder.length; i++) {
      if (
        this.layerOrder[i].activeObjects.size === 0 &&
        this.layerOrder[i].inactiveGraph.getNodes().length === 0
      ) {
        this.purgeLayerMappings(this.layerOrder[i]);
        this.layerOrder[i].clear();
        this.layerOrder.splice(i, 1);
        i--;
      }
    }

    // 更新 layerIndex
    this.layerOrder.forEach((layer, index) => {
      this.layerIndex.set(layer.id, index);
    });
  }

  /**
   * 应用活动对象并取消选择
   * @description
   * 将活动对象按当前动态层关系提交回白板区块静态结构，
   * 清理旧覆盖区块中的残留边，重新计算静态图上下关系，
   * 最后触发 base 层和 live 层渲染。
   * 操作前 FullLoad 所有相关区块，使 calculateStaticRelations 能正确读取已有对象。
   * @param {Iterable<BasicObject>} objects
   * @returns {Promise<void>}
   */
  async apply(objects) {
    const normalizedObjects = Array.from(objects, (item) =>
      this.requireObjectInstance(item),
    );

    const canCommitToBoard = Boolean(this.board);
    const commitObjects = [...normalizedObjects];
    const activeBasicObjects = [...normalizedObjects];
    const affectedChunkIds = new Set();

    // 预加载所有相关区块（FullLoad），确保 calculateStaticRelations 能读取已有对象实例
    if (canCommitToBoard && activeBasicObjects.length > 0) {
      const boardRootPath = this.board.resolvePersistenceRootPath?.();
      const preloadChunkIds = new Set();
      for (const obj of activeBasicObjects) {
        const worldRange = this.getObjectWorldRange(obj);
        if (worldRange && this.board.width > 0 && this.board.height > 0) {
          const coveredIds =
            ChunkObjectManager.calculateCoveredChunkIdsForRange(
              worldRange,
              this.board.width,
              this.board.height,
            );
          for (const id of coveredIds) preloadChunkIds.add(id);
        } else {
          const chunkId = Chunk.worldToChunkId(
            obj.position,
            this.board.width,
            this.board.height,
          );
          if (chunkId != null) preloadChunkIds.add(chunkId);
        }
      }
      if (boardRootPath && preloadChunkIds.size > 0) {
        if (this.board.getResidencyManager?.()) {
          // owner 驻留缓存已接管区块生命周期：交给缓存持有，避免临时 loader
          // 延时销毁在落盘前把对象随区块卸载，导致对象文件与区块静态图缺项
          await this.board.ensureChunksResident(
            [...preloadChunkIds],
            `aom-${this.chunkLoaderIdPool.generate()}`,
          );
        } else {
          const chunksToLoad = [];
          for (const chunkId of preloadChunkIds) {
            const chunk = this.board.getChunkById(chunkId);
            if (!chunk || (chunk.isLoad && !chunk.isTempLoad)) continue;
            chunksToLoad.push(chunk);
          }
          if (chunksToLoad.length > 0) {
            const loader = await this.board.loadChunksAndWaitComplete(
              chunksToLoad,
              `aom-${this.chunkLoaderIdPool.generate()}`,
            );
            // 延时销毁：保留已预加载区块，短时间内后续 apply 可复用缓存
            loader.destroy(300);
          }
        }
      }
    }

    // 将对象对应层失活——先于静态图写入执行，
    // 确保层变为 inactive 后该层 active set 中的对象不再进入静态图。
    // 在失活前为当前涉及的各层标记 _shouldCommitToBoard，
    // 使 tidyup 清理时能区分 apply（需写入静态图）与 discard（不写入）。
    for (const objectInstance of commitObjects) {
      const layer = this.onLayer.get(objectInstance.id);
      if (layer instanceof Layer) {
        layer._shouldCommitToBoard = true;
      }
    }
    this.deactivateObjects(commitObjects);
    this.tidyup();

    // 计算出所有受影响的区块 id，以便后续请求静态层渲染时使用
    if (canCommitToBoard && activeBasicObjects.length > 0) {
      const applyingObjectIds = new Set(
        activeBasicObjects.map((item) => item.id),
      );
      const applyContexts = activeBasicObjects
        .map((obj) => {
          const ownerChunk = this.resolveObjectChunk(obj);
          if (!ownerChunk) return undefined;
          const wasOnBoard =
            this.board?.getObjectById?.(obj.id) instanceof BasicObject;
          const previousCoveredChunkIds =
            this.baseObjectSnapshotCoverChunks.get(obj.id) ??
            ownerChunk.objectManager?.getObjectCoverChunks?.(obj.id) ??
            new Set([ownerChunk.id]);
          for (const chunkId of previousCoveredChunkIds) {
            affectedChunkIds.add(chunkId);
          }
          const coveredChunkIds = this.calculateCoveredChunkIds(obj);
          for (const chunkId of coveredChunkIds) {
            affectedChunkIds.add(chunkId);
          }
          // 在清理旧区块前收集旧邻接对象，避免清理后丢失
          const previousNeighborIds = this.collectStaticGraphNeighborIds(
            obj.id,
            previousCoveredChunkIds,
          );
          return {
            obj,
            ownerChunk,
            wasOnBoard,
            previousCoveredChunkIds,
            coveredChunkIds,
            previousNeighborIds,
          };
        })
        .filter(Boolean);

      // 从不再覆盖的旧区块中移除对象——对所有待提交对象执行，
      // 无论其所在层是否即将变为 inactive。此步骤只清理静态图中的节点，
      // 不调用 chunk.removeObject 以避免副作用清除 board 级覆盖索引。
      for (const {
        obj,
        previousCoveredChunkIds,
        coveredChunkIds,
      } of applyContexts) {
        for (const staleChunkId of previousCoveredChunkIds) {
          if (coveredChunkIds.has(staleChunkId)) continue;
          const staleChunk = this.board.getChunkById(staleChunkId);
          if (!staleChunk?.objectManager) continue;
          const staleGraph = staleChunk.objectManager.staticGraph;
          if (staleGraph.hasNode(obj.id)) {
            staleGraph.deleteNodeUnsafe(obj.id);
          }
        }
      }

      // 对所在层仍存在且本批已标记提交的对象执行静态图写入：包括仍为 active
      // 的层，以及下方仍有 active 层而暂留在 layerOrder 中的 inactive 层。
      // 后者的层映射保留在 onLayer 中作为层序锚点，静态渲染侧按 aom.has 过滤，
      // 实际绘制仍由 AOM inactive 层按层序完成，不会重复渲染。
      // 若对象已不在任何层中（已被 tidyup 清理），说明已通过 _writeLayersToBoard
      // 写入静态图，应跳过避免 Phase 2 清边覆盖已写入的关系。
      const writableLayerContexts = applyContexts.filter((ctx) => {
        const layer = this.onLayer.get(ctx.obj.id);
        if (!layer) return false;
        return layer.active || layer._shouldCommitToBoard === true;
      });

      // 对仍在层内且本批已提交的对象，通过 _writeObjectsToBoard 写入静态图
      if (writableLayerContexts.length > 0) {
        this._writeObjectsToBoard(
          writableLayerContexts.map((ctx) => ctx.obj),
          applyingObjectIds,
        );
        for (const ctx of writableLayerContexts) {
          const layer = this.onLayer.get(ctx.obj.id);
          if (
            layer instanceof Layer &&
            layer.active === false &&
            layer._shouldCommitToBoard === true
          ) {
            layer.sealed = true;
          }
        }
      }

      // 请求静态层失效时，除了直接受影响的对象外，还应包括它们在静态图中的邻接对象
      activeBasicObjects.splice(
        0,
        activeBasicObjects.length,
        ...this.collectBaseInvalidationObjects(
          activeBasicObjects,
          applyContexts.map(
            ({ obj, coveredChunkIds, previousNeighborIds }) => ({
              coveredChunkIds,
              relatedObjectIds: new Set([
                ...(previousNeighborIds ?? []),
                ...(this.collectStaticGraphNeighborIds(
                  obj.id,
                  coveredChunkIds,
                ) ?? []),
              ]),
            }),
          ),
        ),
      );
    }

    // 请求静态缓存层刷新
    this.requestStaticRenderForObjects(
      activeBasicObjects,
      [...affectedChunkIds]
        .map((chunkId) => this.board?.getChunkById?.(chunkId))
        .filter(Boolean),
    );
    this.requestActiveRender(normalizedObjects);
    this.clearBaseObjectSnapshots(normalizedObjects);
  }

  /**
   * 取消活动对象而不提交回白板
   * @description
   * 将对象从全局活动对象索引中移除，不修改区块静态结构。
   * 若对象所在层因此失去全部活动对象，则该层会被标记为 inactive，
   * 并继续保留在动态图中，直到后续 `tidyup()` 将其清理。
   * @param {Iterable<BasicObject>} objects
   */
  discard(objects) {
    const normalizedObjects = Array.from(objects, (item) =>
      this.requireObjectInstance(item),
    );

    this.deactivateObjects(normalizedObjects);
    this.tidyup();
    this.requestStaticRenderForObjects(normalizedObjects);
    this.requestActiveRender(normalizedObjects);
    this.clearBaseObjectSnapshots(normalizedObjects);
  }

  /**
   * 判断指定的对象是否当前在 AOM 中（不论活跃与否）
   * @param {string} objectId - 指定的对象 id
   * @returns {boolean}
   */
  has(objectId) {
    return this.onLayer.has(objectId);
  }

  /**
   * 判断指定的对象是否为活动对象
   * @description
   * 活动对象 = 被选中（或新建未提交）、正在被操作的对象。
   * 与 has() 不同，本方法不包括被 pickup 纳入的非活动层成员，
   * 也不包括整层失活后仍保留结构的 dormant 对象——它们都已从 activeObjectIndex 注销。
   * 需要排除或特判活动对象时一律使用本方法，不要直接读 activeObjectIndex。
   * @param {string} objectId - 指定的对象 id
   * @returns {boolean}
   */
  isActive(objectId) {
    return this.activeObjectIndex.has(objectId);
  }

  /**
   * 查询对象是否被远程选择（远程活动）
   * @param {string} objectId - 对象 id
   * @returns {boolean} 是否远程活动
   */
  isRemoteActive(objectId) {
    return (this.#remoteChoiceIndex.get(objectId)?.size ?? 0) > 0;
  }

  /**
   * 查询远程活动对象的来源
   * @param {string} objectId - 对象 id
   * @returns {string|undefined} 来源标识（多来源时返回其中之一）
   */
  remoteActiveSource(objectId) {
    const refs = this.#remoteChoiceIndex.get(objectId);
    if (refs === undefined || refs.size === 0) return undefined;
    return parseChoiceRef(refs.values().next().value).source;
  }

  /**
   * 查询对象的远程 choice 标签列表
   * @param {string} objectId - 对象 id
   * @returns {{ source: string, name: string|undefined }[]} choice 引用列表（匿名为 name undefined）
   */
  remoteChoicesOf(objectId) {
    const refs = this.#remoteChoiceIndex.get(objectId);
    if (refs === undefined) return [];
    return [...refs].map(parseChoiceRef);
  }

  /**
   * 将对象指派进本地命名选择
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} name - choice 名；`~` 为匿名桶
   * @returns {void}
   *
   * @description
   * 仅指派当前在活动集中的对象。同一对象只属一个本地 choice：已在其它命名选择中的对象迁入新 choice，
   * 腾空的 choice 随之删除。匿名指派不覆盖命名 choice（GUI 手势的匿名选择不抢走 CLI 的命名 choice），
   * 显式命名指派始终覆盖。
   */
  assignLocalChoice(objectIds, name) {
    for (const objectId of objectIds ?? []) {
      if (!this.activeObjectIndex.has(objectId)) continue;
      const current = this.#localChoiceIndex.get(objectId);
      if (current === name) continue;
      if (name === ANONYMOUS_CHOICE_NAME && current !== undefined) continue;
      if (current !== undefined) {
        this.#releaseLocalChoice(objectId);
      }
      let members = this.#localChoices.get(name);
      if (members === undefined) {
        members = new Set();
        this.#localChoices.set(name, members);
      }
      members.add(objectId);
      this.#localChoiceIndex.set(objectId, name);
    }
  }

  /**
   * 查询对象所属的本地命名选择
   * @param {string} objectId - 对象 id
   * @returns {string|undefined} choice 名（匿名选择或不属于任何 choice 时为 undefined）
   */
  choiceOf(objectId) {
    const name = this.#localChoiceIndex.get(objectId);
    return name === ANONYMOUS_CHOICE_NAME ? undefined : name;
  }

  /**
   * 列出本地命名选择
   * @returns {{ name: string, ids: string[] }[]} 命名选择列表（不含匿名桶）
   */
  queryLocalChoices() {
    const choices = [];
    for (const [name, members] of this.#localChoices) {
      if (name === ANONYMOUS_CHOICE_NAME) continue;
      choices.push({ name, ids: [...members] });
    }
    return choices;
  }

  /**
   * 列出本端全部活动持有（含匿名桶；重连后向对端重广播互斥状态用）
   * @returns {{ name: string|undefined, ids: string[] }[]} 活动持有列表（匿名为 name undefined）
   */
  queryLocalActivity() {
    const activity = [];
    for (const [name, members] of this.#localChoices) {
      activity.push({
        name: name === ANONYMOUS_CHOICE_NAME ? undefined : name,
        ids: [...members],
      });
    }
    return activity;
  }

  /**
   * 列出 AOM 当前纳入的全部对象 id
   * @description 包含活动对象、被 pickup 纳入的非活动层成员与远程选择成员；
   * 这些对象在部分驻留下必须保持驻留，供区块缓存做驱逐保护。
   * @returns {string[]} 对象 id 列表
   */
  queryMemberIds() {
    const ids = new Set(this.onLayer.keys());
    for (const byName of this.#remoteChoices.values()) {
      for (const members of byName.values()) {
        for (const objectId of members) {
          ids.add(objectId);
        }
      }
    }
    return [...ids];
  }

  /**
   * 列出全部远程命名选择（awareness 查询面）
   * @returns {{ source: string, name: string|undefined, ids: string[] }[]} 远程选择列表（按来源与 choice 名展开；匿名为 name undefined）
   */
  queryRemoteChoices() {
    const choices = [];
    for (const [source, byName] of this.#remoteChoices) {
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
   * 撤销对象的远程活动登记（本地选择优先）
   * @param {string} objectId - 对象 id
   * @returns {void}
   *
   * @description
   * 并发 choose 冲突时本地 choose 效果在链上后到者胜出：本地进入动态图即撤销该对象的
   * 全部远程 choice 登记，两端按同一链序收敛到同一登记状态。
   */
  revokeRemoteActive(objectId) {
    const refs = this.#remoteChoiceIndex.get(objectId);
    if (refs === undefined) return;
    for (const ref of [...refs]) {
      this.#removeRemoteChoiceRef(objectId, ref);
    }
  }

  /**
   * 登记远程命名选择
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} source - 来源标识
   * @param {string} [choice] - 来源的 choice 名（缺省为匿名桶）
   * @returns {void}
   *
   * @description
   * 本地活跃中的对象忽略远程登记（并发 choose 冲突：本地进入动态图的效果会撤销远程登记）。
   * 同一来源对同一对象只保留一个 choice：重复登记即迁移到新 choice。
   */
  applyRemoteChoose(objectIds, source, choice) {
    const name = choice ?? ANONYMOUS_CHOICE_NAME;
    for (const id of objectIds) {
      if (typeof id !== "string" || this.isActive(id)) continue;
      const refs = this.#remoteChoiceIndex.get(id);
      if (refs !== undefined) {
        for (const ref of [...refs]) {
          if (parseChoiceRef(ref).source === source) {
            this.#removeRemoteChoiceRef(id, ref);
          }
        }
      }
      this.#addRemoteChoiceMember(source, name, id);
    }
  }

  /**
   * 注销远程命名选择
   * @param {Iterable<string>} objectIds - 对象 id 集合
   * @param {string} source - 来源标识
   * @returns {void}
   *
   * @description
   * 远程 unchoose/commit 与断线清理共用本路径。同一来源对同一对象只保留一个 choice，
   * 故按（来源，对象）注销即完备，无需指定 choice。
   */
  applyRemoteUnchoose(objectIds, source) {
    for (const id of objectIds) {
      const refs = this.#remoteChoiceIndex.get(id);
      if (refs === undefined) continue;
      for (const ref of [...refs]) {
        if (parseChoiceRef(ref).source === source) {
          this.#removeRemoteChoiceRef(id, ref);
        }
      }
    }
  }

  /**
   * 清理某来源的全部远程活动登记（断线清理）
   * @param {string} source - 来源标识
   * @returns {string[]} 被清理的对象 id 列表
   */
  clearRemoteActive(source) {
    const removed = [];
    const choices = this.#remoteChoices.get(source);
    if (choices === undefined) return removed;
    for (const [name, members] of [...choices]) {
      for (const id of [...members]) {
        this.#removeRemoteChoiceRef(id, serializeChoiceRef(source, name));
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
  #addRemoteChoiceMember(source, name, objectId) {
    let choices = this.#remoteChoices.get(source);
    if (choices === undefined) {
      choices = new Map();
      this.#remoteChoices.set(source, choices);
    }
    let members = choices.get(name);
    if (members === undefined) {
      members = new Set();
      choices.set(name, members);
    }
    members.add(objectId);
    let refs = this.#remoteChoiceIndex.get(objectId);
    if (refs === undefined) {
      refs = new Set();
      this.#remoteChoiceIndex.set(objectId, refs);
    }
    refs.add(serializeChoiceRef(source, name));
  }

  /**
   * 移除一条远程 choice 的序列化引用（清双侧索引）
   * @param {string} objectId - 对象 id
   * @param {string} ref - 序列化引用
   * @private
   */
  #removeRemoteChoiceRef(objectId, ref) {
    const refs = this.#remoteChoiceIndex.get(objectId);
    if (refs === undefined || !refs.has(ref)) return;
    refs.delete(ref);
    if (refs.size === 0) {
      this.#remoteChoiceIndex.delete(objectId);
    }
    const { source, name } = parseChoiceRef(ref);
    const members = this.#remoteChoices.get(source)?.get(name ?? ANONYMOUS_CHOICE_NAME);
    if (members !== undefined) {
      members.delete(objectId);
      if (members.size === 0) {
        const choices = this.#remoteChoices.get(source);
        choices.delete(name ?? ANONYMOUS_CHOICE_NAME);
        if (choices.size === 0) {
          this.#remoteChoices.delete(source);
        }
      }
    }
  }

  /**
   * 清理给定层的 `onLayer` 映射和 `layerPool`
   * @param {Layer} layer - 要清理的层
   * @private
   */
  purgeLayerMappings(layer) {
    for (const objectId of layer.activeObjects) {
      this.onLayer.delete(objectId);
    }
    for (const objectId of layer.inactiveGraph.getNodes()) {
      this.onLayer.delete(objectId);
    }
    this.layerPool.remove(layer.id);
  }

  /**
   * 将某层插入到另一层（用 id 表示）之下
   * @description 欲插入的那一层的实例应该不存在于 `layerOrder` 中。
   * @param {Layer} layerNow - 要插入的层
   * @param {number | undefined} [layerAboveId = undefined] - 要插入到何层之下，若未指定则移至顶层，是层 id
   * @private
   */
  insertLayerUnderById(layerNow, layerAboveId) {
    let indexAbove = layerAboveId
      ? this.layerIndex.get(layerAboveId)
      : this.layerOrder.length;
    this.layerOrder.splice(indexAbove, 0, layerNow);
    // 更新 layerIndex
    for (let i = indexAbove; i < this.layerOrder.length; i++) {
      this.layerIndex.set(this.layerOrder[i].id, i);
    }
  }

  /**
   * 将某层插入至顶层
   * @param {Layer} layerNow - 要插入的层
   * @description 欲插入的那一层的实例应该不存在于 `layerOrder` 中。
   * @private
   */
  insertLayerToTop(layerNow) {
    this.insertLayerUnderById(layerNow, undefined);
  }

  /**
   * 比较两层的层次顺序（用 id 表示）
   * @param {number | undefined} layer1 - 层 1 的 id
   * @param {number | undefined} layer2 - 层 2 的 id
   * @returns {number} 若层 1 在层 2 之上则返回正数，若层 1 在层 2 之下则返回负数，若二者相等则返回 0
   * @private
   */
  compareLayerOrderById(layer1, layer2) {
    if (layer1 === layer2) return 0;
    if (layer1 === undefined) return 1;
    if (layer2 === undefined) return -1;
    return this.layerIndex.get(layer1) - this.layerIndex.get(layer2);
  }

}

export {
  ActiveObjectManager,
  Layer,
  ANONYMOUS_CHOICE_NAME,
  isValidChoiceName,
};
