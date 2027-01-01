/**
 * @file Board API 静态图与 AOM 底层效果原语服务
 * @description
 * 封装对象增删改恢复、区块覆盖同步、层位边应用与缝合、Z 序关系维护及 AOM 进出效果原语。
 * @module kernel/api/board-api-effects
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../objects/object-deserializer.js";
import { OPERATION_TYPES } from "../hit/operation.js";
import {
  resolveOperationActivation,
  resolveUndoRegistry,
  getUndoTargetOperationIds,
} from "../hit/operation-activation.js";
import {
  applyRecordedLayerEdges,
  stitchUnrecordedEdges,
} from "../board/layer-edges.js";
import { intersectsRanges, RectangleRange } from "../range/index.js";
import { Chunk } from "../chunk/chunk.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";
import { ANONYMOUS_CHOICE_NAME } from "../board/active-object-manager.js";

/**
 * 判断对象是否已进入区块静态图
 * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
 * @param {string} objectId - 对象 id
 * @returns {boolean}
 */
function hasStaticBoardObject(boardCore, objectId) {
  for (const { chunk } of boardCore.chunkLoaded.values()) {
    if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
      return true;
    }
  }
  return false;
}

/**
 * 深拷贝可 JSON 序列化的快照
 * @param {*} value - 快照值
 * @returns {*} 独立快照
 */
function cloneSnapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 计算对象当前的世界坐标包围矩形
 * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
 * @returns {RectangleRange | null} 世界包围矩形
 */
function getObjectWorldRect(obj) {
  if (!obj?.position) return null;
  const range = obj.getRange();
  if (!range) return null;
  return RectangleRange.from(range.withPosition(obj.position));
}

/**
 * BoardApi 静态图与 AOM 底层效果原语服务
 * @class
 * @description 由 BoardApi 及其子服务共享调用的底层对象与层序变更原语。
 * @author Zhou Chenyu
 */
class BoardApiEffectsService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 捕获对象的层级关系快照
   * @description 覆盖各区块静态状态图的出边集与入边集，以及 AOM 层归属（层静态图或层动态集合）。
   * @param {string} objectId - 对象 id
   * @returns {Object} 层级关系快照
   * @private
   */
  captureZRelations(objectId) {
    const boardCore = this.#host.boardCore;
    const chunks = [];
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph?.hasNode(objectId)) continue;
      chunks.push({
        chunk,
        graph,
        out: new Set(graph.neighbors(objectId)),
        in: new Set(graph.predecessors(objectId)),
      });
    }
    let layerMembership = null;
    const layer = boardCore.activeObjectManager.onLayer.get(objectId);
    if (layer?.activeObjects.has(objectId)) {
      layerMembership = { layer, kind: "active" };
    } else if (layer?.inactiveGraph.hasNode(objectId)) {
      layerMembership = {
        layer,
        kind: "inactive",
        out: new Set(layer.inactiveGraph.neighbors(objectId)),
        in: new Set(layer.inactiveGraph.predecessors(objectId)),
      };
    }
    return { chunks, layerMembership };
  }

  /**
   * 擦除分裂后重建层级关系
   * @description 按橡皮文档「分裂段的层级关系重建」执行：静态状态图对快照邻居集增量 re-hit-test
   * （分裂段继承有效边、原对象删失交边），层归属由 #inheritLayerMembership 继承。
   * @param {string} originId - 被擦除对象 id（首段回写后与原对象同一 id）
   * @param {string[]} splitIds - 分裂段 id 列表
   * @param {Object} zSnapshot - #captureZRelations 的层级关系快照
   * @returns {Set<Object>} 发生边变更的区块集合
   * @private
   */
  rebuildZRelationsAfterSplit(originId, splitIds, zSnapshot) {
    const boardCore = this.#host.boardCore;
    const correctedChunks = new Set();
    // 世界包围矩形
    const rectOf = (id) => getObjectWorldRect(boardCore.getObjectById(id));
    const originCoveredChunks = boardCore.getObjectCoverChunks(originId) ?? new Set();
    for (const { chunk, graph, out, in: incoming } of zSnapshot.chunks) {
      let dirty = false;
      // 回缩后不再覆盖该区块的原对象退出静态图，避免残留幽灵节点被写入层位边记录
      if (!originCoveredChunks.has(chunk.id) && graph.hasNode(originId)) {
        graph.deleteNode(originId);
        dirty = true;
      }
      // 分裂段直接经 chunk.addObject 原地入图（不经 AOM apply 置顶），此处直接按相交继承原边方向
      for (const splitId of splitIds) {
        const splitCovered = boardCore.getObjectCoverChunks(splitId);
        if (splitCovered?.has(chunk.id) && !graph.hasNode(splitId)) {
          const splitObj = boardCore.getObjectById(splitId);
          if (splitObj) {
            chunk.addObject(splitObj);
            dirty = true;
          }
        }
      }
      for (const neighborId of new Set([...out, ...incoming])) {
        if (!graph.hasNode(neighborId)) continue;
        const neighborRect = rectOf(neighborId);
        if (!neighborRect) continue;
        // 原对象（首段回写）失交删边
        if (graph.hasNode(originId)) {
          const originRect = rectOf(originId);
          if (originRect && !intersectsRanges(originRect, neighborRect)) {
            if (graph.hasEdge(originId, neighborId)) {
              graph.deleteEdge(originId, neighborId);
              dirty = true;
            }
            if (graph.hasEdge(neighborId, originId)) {
              graph.deleteEdge(neighborId, originId);
              dirty = true;
            }
          }
        }
        // 分裂段按相交继承原边方向
        for (const splitId of splitIds) {
          if (!graph.hasNode(splitId)) continue;
          const splitRect = rectOf(splitId);
          if (!splitRect || !intersectsRanges(splitRect, neighborRect)) continue;
          if (out.has(neighborId) && !graph.hasEdge(splitId, neighborId)) {
            graph.addEdge(splitId, neighborId);
            dirty = true;
          }
          if (incoming.has(neighborId) && !graph.hasEdge(neighborId, splitId)) {
            graph.addEdge(neighborId, splitId);
            dirty = true;
          }
        }
      }
      if (dirty) {
        correctedChunks.add(chunk);
      }
    }
    this.#inheritLayerMembership(splitIds, zSnapshot.layerMembership);
    return correctedChunks;
  }

  /**
   * 分裂段继承原对象的层归属
   * @description 层静态图整体复制出边与入边（层位继承），层动态集合直接加入；
   * 分裂段先离开出生时注册的顶层。
   * @param {string[]} splitIds - 分裂段 id 列表
   * @param {?Object} layerMembership - #captureZRelations 捕获的层归属
   * @returns {void}
   * @private
   */
  #inheritLayerMembership(splitIds, layerMembership) {
    if (!layerMembership || splitIds.length === 0) return;
    const aom = this.#host.boardCore.activeObjectManager;
    const { layer, kind } = layerMembership;
    for (const splitId of splitIds) {
      aom.removeObjectFromLayer(splitId);
      if (kind === "inactive") {
        aom.unregisterTrackedActiveObject(splitId);
        const graph = layer.inactiveGraph;
        if (!graph.hasNode(splitId)) {
          graph.addNode(splitId);
        }
        for (const neighborId of layerMembership.out) {
          if (graph.hasNode(neighborId) && !graph.hasEdge(splitId, neighborId)) {
            graph.addEdge(splitId, neighborId);
          }
        }
        for (const neighborId of layerMembership.in) {
          if (graph.hasNode(neighborId) && !graph.hasEdge(neighborId, splitId)) {
            graph.addEdge(neighborId, splitId);
          }
        }
      } else {
        layer.activeObjects.add(splitId);
      }
      aom.onLayer.set(splitId, layer);
    }
    aom.requestActiveRender(
      splitIds.map((id) => this.#host.boardCore.getObjectById(id)).filter(Boolean),
    );
  }


  /**
   * 按对象当前几何同步覆盖区块索引
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
   * @returns {void}
   * @private
   */
  syncObjectCoverChunks(obj) {
    let rect;
    try {
      rect = getObjectWorldRect(obj);
    } catch {
      // 初始空点列等未就绪几何暂不建立覆盖索引
      this.#host.boardCore.unsetObjectCoverChunks(obj.id);
      return;
    }
    if (!rect) {
      this.#host.boardCore.unsetObjectCoverChunks(obj.id);
      return;
    }
    this.#host.boardCore.setObjectCoverChunks(
      obj.id,
      ChunkObjectManager.calculateCoveredChunkIdsForRange(
        rect,
        this.#host.boardCore.width,
        this.#host.boardCore.height,
      ),
    );
  }

  /**
   * 收集对象覆盖的已加载区块（渲染失效用）
   * @param {import("../objects/basic-obj.js").BasicObject} object - 对象实例
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  collectObjectChunks(object, affectedChunks) {
    const boardCore = this.#host.boardCore;
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    const rect = getObjectWorldRect(object);
    if (!rect) return;
    const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    for (const chunkId of covered) {
      const chunk = boardCore.getChunkById(chunkId);
      if (chunk) {
        affectedChunks.add(chunk);
      }
    }
  }

  /**
   * 同步对象的区块归属（远端修改/逆放跨区块移动时调用）
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例（补丁已应用）
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {Set<number>} [previousCoverChunks] - 补丁前的覆盖区块集合（缺省读当前覆盖索引）
   * @returns {void}
   * @private
   *
   * @description
   * 按对象当前几何重算覆盖区块，与覆盖索引（权威副本）比较后迁移静态图节点：
   * 退出不再覆盖的区块、加入新覆盖的区块（below 取相交节点，与增加对象效果同款）。
   * AOM 成员的归属由 AOM 自己管理，不在此同步。
   */
  syncObjectChunkMembership(obj, affectedChunks, previousCoverChunks = null) {
    const boardCore = this.#host.boardCore;
    if (boardCore.width <= 0 || boardCore.height <= 0) return;
    if (boardCore.activeObjectManager.has(obj.id)) return;
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    const next = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    if (next.size === 0) return;
    const prev = new Set(
      previousCoverChunks ?? boardCore.getObjectCoverChunks(obj.id) ?? [],
    );
    for (const [loadedChunkId, { chunk }] of boardCore.chunkLoaded.entries()) {
      if (chunk?.objectManager?.staticGraph?.hasNode(obj.id)) {
        prev.add(loadedChunkId);
      }
    }
    for (const chunkId of prev) {
      if (next.has(chunkId)) continue;
      const chunk = boardCore.getChunkById(chunkId);
      if (chunk?.objectManager?.staticGraph?.hasNode(obj.id)) {
        chunk.removeObject(obj.id);
        affectedChunks.add(chunk);
      }
    }
    const hasLoadedCrossChunkPath = (from, to) => {
      if (from === to) return true;
      const stack = [from];
      const visited = new Set([from]);
      while (stack.length > 0) {
        const current = stack.pop();
        for (const { chunk } of boardCore.chunkLoaded.values()) {
          const g = chunk?.objectManager?.staticGraph;
          if (!g?.hasNode(current)) continue;
          for (const nb of g.neighborsUnsafe(current) ?? []) {
            if (nb === to) return true;
            if (!visited.has(nb)) {
              visited.add(nb);
              stack.push(nb);
            }
          }
        }
      }
      return false;
    };
    for (const chunkId of next) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk) continue;
      const graph = chunk.objectManager?.staticGraph;
      if (graph?.hasNode(obj.id)) continue;
      const intersecting = graph
        ? graph.getNodes().filter((nodeId) => {
            const nodeRect = getObjectWorldRect(boardCore.getObjectById(nodeId));
            return nodeRect && intersectsRanges(rect, nodeRect);
          })
        : [];
      const below = [];
      const above = [];
      for (const nodeId of intersecting) {
        if (hasLoadedCrossChunkPath(obj.id, nodeId)) {
          above.push(nodeId);
        } else {
          below.push(nodeId);
        }
      }
      chunk.addObject(obj, below, above);
      boardCore.registerObjectInstance(obj);
      affectedChunks.add(chunk);
    }
    // chunk.removeObject 会顺带清掉覆盖索引条目，统一在最后重写
    boardCore.setObjectCoverChunks(obj.id, next);
  }

  /**
   * 增加对象效果：重建实例并写入覆盖区块
   * @description 层位边以记录为准（发送端提交时刻的实际写边，含橡皮分裂的层位继承）；
   * 旧记录未携带时回退几何派生——按后到者居上写入相交区块。
   * @param {Object} payload - 增加对象分子载荷
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {boolean} 是否成功确保对象在板
   * @private
   */
  addObjectEffect(payload, affectedChunks) {
    const boardCore = this.#host.boardCore;
    if (boardCore.getObjectById(payload.objectId)) return true;
    const snapshot = this.#host.resolveBlob(payload.ref);
    if (!snapshot) return false;
    let obj;
    try {
      obj = deserialize(snapshot);
    } catch (error) {
      // 毒记录降级：记录已入日志即视为接入完成，不可反序列化的载荷跳过效果并告警留痕；
      // 不抛出——协调器捕获重试会对已入日志的记录再 append，造成「id 序号不连续」死循环
      console.warn(
        `[board-api] 跳过不可反序列化的增加对象载荷（${String(payload.objectId)}）：${error?.message ?? error}`,
      );
      return false;
    }
    const ref = payload.ref ?? boardCore.blobStore.put(snapshot);
    boardCore.setObjectBlobHash(obj.id, ref.hash);
    boardCore.registerObjectInstance(obj);
    // 不变量：对象在垍即无 trash 条目（重放/重插入自愈僵尸条目）
    boardCore.trash.delete(payload.objectId);
    if (boardCore.width <= 0 || boardCore.height <= 0) return true;
    this.collectObjectChunks(obj, affectedChunks);
    const rect = getObjectWorldRect(obj);
    if (!rect) return true;
    const covered = ChunkObjectManager.calculateCoveredChunkIdsForRange(
      rect,
      boardCore.width,
      boardCore.height,
    );
    boardCore.setObjectCoverChunks(obj.id, covered);
    if (payload.chunks !== undefined) {
      // 节点先按覆盖区块就位（不设边），层位边以记录为准
      for (const chunkId of covered) {
        const chunk = boardCore.getChunkById(chunkId);
        if (!chunk) continue;
        chunk.addObject(obj);
      }
      this.#applyRecordedLayerEdges(payload.objectId, payload.chunks, affectedChunks);
      // 缝合：此刻在册但记录时刻不在静态图的相交对象（trash 中或会话中），新对象居上
      this.#stitchUnrecordedIntersections(obj, payload.chunks, affectedChunks, "above");
      return true;
    }
    for (const chunkId of covered) {
      const chunk = boardCore.getChunkById(chunkId);
      if (!chunk) continue;
      const graph = chunk.objectManager?.staticGraph;
      const below = graph
        ? graph.getNodes().filter((nodeId) => {
          const nodeRect = getObjectWorldRect(boardCore.getObjectById(nodeId));
          return nodeRect && intersectsRanges(rect, nodeRect);
        })
        : [];
      chunk.addObject(obj, below, []);
    }
    return true;
  }

  /**
   * 静默移除对象（不产生记录）
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  removeObjectEffect(objectId, affectedChunks) {
    const boardCore = this.#host.boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (obj) {
      this.collectObjectChunks(obj, affectedChunks);
    }
    this.#host.chooseSnapshots.delete(objectId);
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
        chunk.removeObject(objectId);
      }
    }
    const aom = boardCore.activeObjectManager;
    if (aom.onLayer.get(objectId)) {
      aom.removeObjectFromLayer(objectId);
      aom.unregisterTrackedActiveObject(objectId);
    }
    if (aom.isRemoteActive(objectId)) {
      aom.revokeRemoteActive(objectId);
      this.#host.markRemoteChoicesDirty(objectId);
    }
    boardCore.objectLoaded.delete(objectId);
    this.#host.pendingObjectCreations.delete(objectId);
    boardCore.unsetObjectCoverChunks(objectId);
    boardCore.markObjectRemoved(objectId);
  }

  /**
   * 将修改快照滚入 trash 条目
   * @param {string} objectId - 对象 id
   * @param {Object} [snapshot] - 全量快照（after 或 before）
   * @returns {boolean} 是否写入了 trash 快照
   * @private
   *
   * @description
   * 对象在 trash 中时修改效果不落活对象而落 trash 快照：乱序下先删后改的场景恢复时与链上重放一致。
   */
  #patchTrashSnapshot(objectId, snapshot) {
    const entry = this.#host.boardCore.trash.get(objectId);
    if (!entry || snapshot === undefined || snapshot === null) return false;
    entry.data = JSON.parse(JSON.stringify(snapshot));
    return true;
  }

  /**
   * 删除对象效果：以记录载荷重建 trash 条目并移除对象
   * @param {Object} payload - 删除载荷（chunkId/objectId/data/chunks）
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   *
   * @description
   * trash 条目以记录携带的作者端快照与层位边为准，各端重建结果一致；本地路径已建条目时跳过。
   */
  deleteObjectEffect(payload, affectedChunks) {
    const boardCore = this.#host.boardCore;
    if (!boardCore.trash.has(payload.objectId)) {
      const data = this.#host.resolveBlob(payload.ref);
      const ref = payload.ref;
      boardCore.trash.set(payload.objectId, {
        ref,
        ...(data ? { data } : {}),
        // 层位边统一为数组形态（与本地删除路径的 trash 条目一致，状态校验和跨端可比）
        chunks: (payload.chunks ?? []).map((entry) => ({
          chunkId: entry.chunkId,
          below: [...(entry.below ?? [])],
          above: [...(entry.above ?? [])],
        })),
      });
    }
    boardCore.deleteObjectBlobHash(payload.objectId);
    this.removeObjectEffect(payload.objectId, affectedChunks);
  }

  /**
   * 应用记录携带的层位边（after 语义）
   * @description 清主体在各记录区块的旧边，按记录写回（过滤已不存在的节点）——
   * 重放/远端/重做的层位效果以记录为准，不经本地几何重算：复制的是效果而非重执行。
   * 写边时同步对象覆盖索引；记录区块未加载时告警并跳过（加载后由后续对账收敛）。
   * @param {string} objectId - 对象 id
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #applyRecordedLayerEdges(objectId, chunksEntries, affectedChunks) {
    const boardCore = this.#host.boardCore;
    const touchedChunkIds = new Set();
    for (const entry of chunksEntries ?? []) {
      const chunkId = Number(entry.chunkId);
      const chunk = boardCore.getChunkById(chunkId);
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph) {
        console.warn(
          `[board-api] 层位边目标区块未加载，已跳过：对象 ${objectId}，区块 ${String(entry.chunkId)}`,
        );
        continue;
      }
      applyRecordedLayerEdges(graph, objectId, entry);
      touchedChunkIds.add(chunk.id);
      affectedChunks?.add(chunk);
    }
    if (touchedChunkIds.size > 0) {
      const coveredChunkIds = boardCore.getObjectCoverChunks(objectId);
      const nextChunkIds = new Set(coveredChunkIds ?? []);
      for (const chunkId of touchedChunkIds) {
        nextChunkIds.add(chunkId);
      }
      boardCore.setObjectCoverChunks(objectId, nextChunkIds);
    }
  }

  /**
   * 缝合记录之外的相交对象（后到者居上）
   * @description 记录时刻不在静态图中的对象（trash 中或会话中）不可能出现在记录的层位边里；
   * 它们与主体的相对方位按「后到者居上」补齐：较晚物化的一方居上。
   * AOM 成员的层位边由其自身会话的记录管理，不参与缝合。
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 主体对象实例
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 记录携带的层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @param {"above"|"below"} position - 主体相对缝合对象的方位：正放新增为 above（新对象居上），历史恢复为 below
   * @returns {void}
   * @private
   */
  #stitchUnrecordedIntersections(obj, chunksEntries, affectedChunks, position) {
    const boardCore = this.#host.boardCore;
    const rect = getObjectWorldRect(obj);
    if (!rect) return;
    const aom = boardCore.activeObjectManager;
    for (const entry of chunksEntries ?? []) {
      const chunk = boardCore.getChunkById(Number(entry.chunkId));
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph) {
        console.warn(
          `[board-api] 缝合目标区块未加载，已跳过：对象 ${obj.id}，区块 ${String(entry.chunkId)}`,
        );
        continue;
      }
      if (!graph.hasNode(obj.id)) continue;
      const candidates = [];
      for (const nodeId of graph.getNodes()) {
        if (nodeId === obj.id || aom.has(nodeId)) continue;
        const nodeObj = boardCore.getObjectById(nodeId);
        if (!nodeObj) {
          console.warn(
            `[board-api] 缝合时相交对象不可用，已跳过：主体 ${obj.id}，对象 ${nodeId}`,
          );
          continue;
        }
        const nodeRect = getObjectWorldRect(nodeObj);
        if (!nodeRect || !intersectsRanges(rect, nodeRect)) continue;
        candidates.push(nodeId);
      }
      if (stitchUnrecordedEdges(graph, obj.id, entry, candidates, position).size > 0) {
        affectedChunks?.add(chunk);
      }
    }
  }

  /**
   * 恢复历史层位边并缝合（before 语义）
   * @description 写回记录边后，对不在记录中的当前相交对象补「主体居下」边——
   * 这些对象在该历史时刻之后物化，按后到者居上缝合。
   * @param {string} objectId - 对象 id
   * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} chunksEntries - 层位边集合
   * @param {Set<import("../chunk/chunk.js").Chunk>} [affectedChunks] - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  #restoreRecordedLayerEdges(objectId, chunksEntries, affectedChunks) {
    const boardCore = this.#host.boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (!obj) return;
    this.#applyRecordedLayerEdges(objectId, chunksEntries, affectedChunks);
    this.#stitchUnrecordedIntersections(obj, chunksEntries, affectedChunks, "below");
  }

  /**
   * 从回收站恢复被删除的对象及其层位边
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @returns {void}
   * @private
   */
  restoreDeletedObjectEffect(objectId, affectedChunks) {
    const boardCore = this.#host.boardCore;
    const entry = boardCore.trash.get(objectId);
    if (!entry || boardCore.getObjectById(objectId)) return;
    const data = entry.data ?? this.#host.resolveBlob(entry.ref);
    if (!data) return;
    let obj;
    try {
      obj = deserialize(data);
    } catch (error) {
      // 与 #addObjectEffect 同款降级：毒快照跳过效果并告警，不阻断日志回放
      console.warn(
        `[board-api] 跳过不可反序列化的回收站快照（${objectId}）：${error?.message ?? error}`,
      );
      return;
    }
    const ref = entry.ref ?? boardCore.blobStore.put(data);
    boardCore.setObjectBlobHash(obj.id, ref.hash);
    boardCore.registerObjectInstance(obj);
    this.collectObjectChunks(obj, affectedChunks);
    // 恢复删除时刻的层位边；删除窗口期创建（或当时仍在会话中）的相交对象按后到者居上缝合
    this.#restoreRecordedLayerEdges(objectId, entry.chunks, affectedChunks);
    boardCore.trash.delete(objectId);
  }

  /**
   * 进入动态图效果：对象成为活动对象
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {string} [source] - 记录来源；与本端不同则登记远程活动而非本地活动
   * @param {string} [choice] - 记录携带的命名选择名；缺省为匿名选择
   * @returns {void}
   * @private
   */
  enterAomEffect(objectId, affectedChunks, source, choice) {
    const boardCore = this.#host.boardCore;
    const obj = boardCore.getObjectById(objectId);
    const aom = boardCore.activeObjectManager;
    // 远程 choose：登记远程活动（锁定 + 可见），不进本地活动集
    if (source !== undefined && source !== boardCore.hitCommitter.source) {
      aom.applyRemoteChoose([objectId], source, choice);
      this.#host.markRemoteChoicesDirty(objectId);
      if (obj) this.collectObjectChunks(obj, affectedChunks);
      return;
    }
    if (!obj || aom.isActive(objectId)) return;
    this.collectObjectChunks(obj, affectedChunks);
    // 回放再激活（撤销 unchoose / 重做 choose）补捕选择前快照：快照在 commit/discard
    // 时已删除，缺失会让后续 commitObjects 抛错；须在 add 前判断（add 后对象离开静态图）。
    // 仅缺失时补捕：重做 choose 时原快照仍有效（首次选择时刻的状态），不得覆盖
    if (
      hasStaticBoardObject(boardCore, objectId) &&
      !this.#host.chooseSnapshots.has(objectId)
    ) {
      this.#host.chooseSnapshots.set(objectId, cloneSnapshot(obj.serialize()));
    }
    // 本地选择优先：撤销该对象的远程活动登记（并发 choose 冲突按链序收敛）
    aom.revokeRemoteActive(objectId);
    aom.add(new Set([obj]));
    // 回放恢复本地命名选择标签（匿名选择不记 choice，落匿名桶）
    aom.assignLocalChoice([objectId], choice ?? ANONYMOUS_CHOICE_NAME);
  }

  /**
   * 离开动态图效果：对象退出活动状态
   * @param {string} objectId - 对象 id
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合（输出参数）
   * @param {string} [source] - 记录来源；与本端不同则注销远程活动登记
   * @returns {void}
   * @private
   */
  leaveAomEffect(objectId, affectedChunks, source) {
    const boardCore = this.#host.boardCore;
    const obj = boardCore.getObjectById(objectId);
    const aom = boardCore.activeObjectManager;
    // 远程 unchoose：注销远程活动登记（按来源与对象完备，无需指定 choice）
    if (source !== undefined && source !== boardCore.hitCommitter.source) {
      aom.applyRemoteUnchoose([objectId], source);
      this.#host.markRemoteChoicesDirty(objectId);
      if (obj) this.collectObjectChunks(obj, affectedChunks);
      return;
    }
    if (!obj || !aom.has(objectId)) return;
    this.collectObjectChunks(obj, affectedChunks);
    aom.discard(new Set([obj]));
  }

  /**
   * 增量应用 choose/unchoose 及其生效 Undo/Redo 的活动效果
   * @param {Object} record - 操作记录
   * @returns {void}
   */
  applyActivityRecord(record) {
    const boardCore = this.#host.boardCore;
    const affectedChunks = new Set();
    const apply = (type, objectId, source, choice) => {
      if (type === OPERATION_TYPES.CHOOSE_OBJECT) {
        this.enterAomEffect(objectId, affectedChunks, source, choice);
      } else {
        this.leaveAomEffect(objectId, affectedChunks, source);
      }
    };
    if (
      (record.type === OPERATION_TYPES.CHOOSE_OBJECT || record.type === OPERATION_TYPES.UNCHOOSE_OBJECT) &&
      record.source !== boardCore.hitCommitter.source
    ) {
      apply(record.type, record.payload.objectId, record.source, record.payload.choice);
    } else if (record.type === OPERATION_TYPES.UNDO || record.type === OPERATION_TYPES.REDO) {
      const operationSet = this.#host.currentHistoryOperationSet();
      const active = resolveOperationActivation(operationSet, boardCore.operationLog);
      const registry = resolveUndoRegistry(operationSet, boardCore.operationLog);
      const undo = record.type === OPERATION_TYPES.UNDO
        ? record
        : boardCore.operationLog.get(record.payload.targetUndoId);
      if (!undo) return;
      const effective = record.type === OPERATION_TYPES.UNDO
        ? registry.get(record.id)?.effective === true
        : active.get(record.id) === true;
      if (!effective) return;
      const targetIds = getUndoTargetOperationIds(undo, boardCore.operationLog);
      for (const targetId of record.type === OPERATION_TYPES.UNDO ? targetIds.reverse() : targetIds) {
        const target = boardCore.operationLog.get(targetId);
        if (!target) continue;
        if (
          target.type !== OPERATION_TYPES.CHOOSE_OBJECT &&
          target.type !== OPERATION_TYPES.UNCHOOSE_OBJECT
        ) {
          continue;
        }
        const type = record.type === OPERATION_TYPES.UNDO
          ? target.type === OPERATION_TYPES.CHOOSE_OBJECT
            ? OPERATION_TYPES.UNCHOOSE_OBJECT
            : OPERATION_TYPES.CHOOSE_OBJECT
          : target.type;
        apply(type, target.payload.objectId, target.source, target.payload.choice);
        // 撤销 discard 型 unchoose 时，实例将由投影调和恢复为修改后状态，
        // 标记已物化水位以保留选择前快照 P0，并避免后续直接 commitObjects 重复产 modify
        if (
          record.type === OPERATION_TYPES.UNDO &&
          target.type === OPERATION_TYPES.UNCHOOSE_OBJECT &&
          target.discard === true &&
          target.source === boardCore.hitCommitter.source
        ) {
          this.#host.materializedMarks?.add(target.payload.objectId);
        }
      }
    }
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
  }

  /**
   * 解析对象所在区块 id
   * @description 先扫描已加载区块的静态状态图，未命中时按对象位置与画布尺寸推算；区块 id 统一规范为字符串。
   * @param {string} objectId - 对象 id
   * @returns {string} 区块 id；无法解析时为空串
   */
  resolveObjectChunkId(objectId) {
    const boardCore = this.#host.boardCore;
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
        return String(chunk.id);
      }
    }
    const obj = boardCore.getObjectById(objectId);
    if (obj?.position && boardCore.width > 0 && boardCore.height > 0) {
      const chunkId = Chunk.worldToChunkId(obj.position, boardCore.width, boardCore.height);
      return chunkId == null ? "" : String(chunkId);
    }
    return "";
  }

  /**
   * 捕获对象在各已加载区块静态图中的层位边
   * @description below = 主体之下的对象（前驱），above = 主体之上的对象（后继）；id 按字典序排序，保证跨端序列化确定。
   * 主体节点不在任何静态图（如创建手势物化时对象仍在 AOM）时返回 undefined——
   * 区别于「在图但无边」的空数组形态：undefined 表示无权威层位可采，消费端回退几何居上。
   * @param {string} objectId - 对象 id
   * @returns {?Array<{chunkId: string, below: string[], above: string[]}>} 层位边集合
   */
  captureLayerEdges(objectId) {
    const chunks = [];
    for (const { chunk } of this.#host.boardCore.chunkLoaded.values()) {
      const graph = chunk?.objectManager?.staticGraph;
      if (!graph?.hasNode(objectId)) continue;
      chunks.push({
        chunkId: String(chunk.id),
        below: [...graph.predecessors(objectId)].sort(),
        above: [...graph.neighbors(objectId)].sort(),
      });
    }
    return chunks.length > 0 ? chunks : undefined;
  }

}

export { BoardApiEffectsService };
