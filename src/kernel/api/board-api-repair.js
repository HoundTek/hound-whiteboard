/**
 * @file Board API 投影自愈与对账服务
 * @description
 * 封装 BoardApi 的历史重建、状态对账与延迟区块修补逻辑（repairHistoryFromLog / repairStateFromLog），
 * 维护未驻留区块的对象与层级待修补表，并在区块加载后自动触发补修。
 * @module kernel/api/board-api-repair
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { normalizeLayerEdgeChunks } from "../hit/operation.js";
import { HistoryGraph } from "../hit/history-graph.js";
import { restoreHistoryGraph } from "../board/board-core.js";
import { computeBlobHash, summarizeSnapshotRef } from "../hit/blob-store.js";
import { canonicalJson } from "../utils/canonical-json.js";
import { getSerializedObjectWorldRect } from "../objects/object-geometry.js";
import { addLayerEdgeIfAcyclic, hashLayerGraph } from "../board/layer-edges.js";
import { DirectedGraph } from "../utils/directed-graph.js";
import { ChunkObjectManager } from "../chunk/chunk-object-manager.js";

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
 * 归一化对象投影供恢复快照证明比较
 * @param {{location: "objects"|"trash"|"absent", ref?: Object, data?: Object, chunks?: Array}} projection - 对象投影
 * @returns {Object} 可序列化投影
 */
function normalizeProjectionForComparison(projection) {
  const payloadHash =
    projection.ref?.hash ??
    (projection.data !== undefined ? computeBlobHash(projection.data) : undefined);
  return {
    location: projection.location,
    ...(payloadHash === undefined ? {} : { payloadHash }),
    ...(projection.location === "trash"
      ? { chunks: normalizeLayerEdgeChunks(projection.chunks) ?? [] }
      : {}),
  };
}

/**
 * 读取单个对象在静态图中的层序签名
 * @param {Array<[number, Object]>} graphs - 区块图条目
 * @param {string} objectId - 对象 id
 * @returns {Array} 排序后的层序签名
 */
function layerSignatureOf(graphs, objectId) {
  const entries = [];
  for (const [chunkId, graph] of graphs) {
    if (!graph?.hasNode(objectId)) continue;
    entries.push([
      chunkId,
      [...graph.predecessors(objectId)].sort(),
      [...graph.neighbors(objectId)].sort(),
    ]);
  }
  return entries.sort(([left], [right]) => left - right);
}

/**
 * BoardApi 投影自愈与对账服务
 * @class
 * @description 由 BoardApi 持有并委托执行，集中管理延迟修补表与对账流程。
 * @author Zhou Chenyu
 */
class BoardApiRepairService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 待补修的对象对账表（目标区块尚未加载的对象 id → 期望对象态）
   * @type {Map<string, Object>}
   * @private
   */
  #pendingObjectRepairs = new Map();

  /**
   * 待补修的层级对账表（目标区块尚未加载的 chunkId → 期望层级图）
   * @type {Map<number, DirectedGraph>}
   * @private
   */
  #pendingLayerRepairs = new Map();

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 区块加载完成后补修该区块上的待修补对象与层级
   * @param {number} chunkId - 已加载的区块 id
   * @returns {void}
   */
  repairPendingForChunk(chunkId) {
    this.repairPendingObjectsForChunk(chunkId);
    this.repairPendingLayerForChunk(chunkId);
  }

  /**
   * 找出本地活动中尚未提交、不能被日志派生态覆盖的对象
   * @returns {Set<string>} 受保护对象 id 集合
   * @private
   */
  #uncommittedLocalObjectIds() {
    const protectedIds = new Set(this.#host.pendingObjectCreations);
    for (const hold of this.#host.boardCore.activeObjectManager.queryLocalActivity()) {
      for (const objectId of hold.ids) {
        if (this.#host.materializedMarks.has(objectId)) continue;
        const obj = this.#host.boardCore.getObjectById(objectId);
        if (!obj) continue;
        const before = this.#host.chooseSnapshots.get(objectId);
        if (
          !hasStaticBoardObject(this.#host.boardCore, objectId) ||
          before === undefined ||
          canonicalJson(before) !== canonicalJson(obj.serialize())
        ) {
          protectedIds.add(objectId);
        }
      }
    }
    return protectedIds;
  }

  /**
   * 从权威日志重建共享 DAG，再按当前展示 JoinCursor 恢复投影并局部调和物化状态
   * @description 独立预览目标不再属于权威 DAG 时退出预览并返回 current。
   * @returns {{repaired: boolean, fixedIds: string[]}} 修复结果
   */
  repairHistoryFromLog() {
    if (
      this.#host.queryOpenMols().length > 0 ||
      this.#uncommittedLocalObjectIds().size > 0
    ) {
      return { repaired: false, fixedIds: [] };
    }
    const restored = new HistoryGraph();
    restoreHistoryGraph(this.#host.boardCore.operationLog, restored);
    this.#host.historyGraph.replaceWith(restored);
    const viewCursor = this.#host.historyCursor.getViewCursor();
    if (
      this.#host.historyCursor.previewing &&
      viewCursor.parentIds.some((id) => this.#host.historyGraph.getVersion(id) === undefined)
    ) {
      this.#host.clearPreviewBoardCore();
      this.#host.historyCursor.returnToCurrent();
    }
    this.#host.rebuildHistoryCursorFromLog();
    return this.reconcileStateFromProjection();
  }

  /**
   * 从当前展示 JoinCursor 的检查点恢复应然投影
   * @returns {void}
   * @private
   */
  restoreViewHistoryProjectionFromLog() {
    const viewCursor = this.#host.historyCursor.getViewCursor();
    const operationSet = viewCursor.operationSet;
    let checkpoint = this.#host.historyCheckpoints.get(viewCursor.key);
    if (checkpoint === undefined || checkpoint.operationSetRoot !== viewCursor.operationSetRoot) {
      checkpoint = this.#host.historyCheckpoints.put(
        viewCursor.key,
        this.#host.historyProjection.project(operationSet),
        operationSet,
      );
    }
    const projection = this.#host.historyProjection.repairFrom(checkpoint, []);
    this.#host.projection.restoreDerived(projection.snapshot(), operationSet);
    this.#host.flushRemoteChoicesNotification();
  }

  /**
   * 收集当前应然投影与物化状态存在分歧、且本地 BlobStore 尚缺载荷的活对象哈希
   * @description 供同步层在触发 repairStateFromLog 前按需向 Hub/对端补拉缺失快照，
   * 避免同步自愈因缺 blob 陷入永久挂起。
   * @returns {string[]} 缺失的 64 位十六进制 blob 哈希（去重）
   */
  collectMissingDerivedBlobHashes() {
    const boardCore = this.#host.boardCore;
    const candidateIds = new Set([
      ...this.#host.projection.diffStateKeys(),
      ...this.#pendingObjectRepairs.keys(),
    ]);
    const missing = new Set();
    for (const id of candidateIds) {
      const expected = this.#host.projection.getDerivedObject(id);
      if (expected?.location !== "objects") continue;
      const hash = expected.ref?.hash;
      if (typeof hash !== "string" || hash.length === 0) continue;
      if (boardCore.blobStore.has(hash)) continue;
      missing.add(hash);
    }
    return [...missing];
  }

  /**
   * 从应然投影修复物化状态（效果层分歧自愈）
   * @description 比较应然与物化哈希索引，只调和分歧对象；不创建 scratch 核心或重放全日志。
   * 独立历史预览先按展示 JoinCursor 恢复应然投影。未提交本地修改逐项保护，合法未驻留对象延期到对应区块 FULL 加载后修复。
   * @param {{startup?: boolean}} [options={}] - 修复选项；startup 启用恢复快照的 committed 证明
   * @returns {{ repaired: boolean, fixedIds: string[] }} 修复结果；repaired=false 表示被门拒绝或无分歧
   */
  repairStateFromLog({ startup = false } = {}) {
    if (this.#host.historyCursor.previewing) return this.repairHistoryFromLog();
    return this.reconcileStateFromProjection({ startup });
  }

  /**
   * 找出无法由全量 committed projection 证明的恢复快照对象
   * @returns {Set<string>} 需要保留的未证明对象 id
   * @private
   */
  #unprovenRestoredObjectIds() {
    const boardCore = this.#host.boardCore;
    const committed = this.#host.historyProjection.project(
      this.#host.historyGraph.getMergedOperationSet(),
    );
    const committedGraphs = committed.getGraphEntries();
    const restoredGraphs = [...boardCore.chunkLoaded.values()]
      .map(({ chunk }) => [chunk.id, chunk.objectManager?.staticGraph]);
    const ids = new Set([...boardCore.objectLoaded.keys(), ...boardCore.trash.keys()]);
    for (const [, graph] of restoredGraphs) {
      for (const id of graph?.getNodes() ?? []) ids.add(id);
    }
    const unproven = new Set();
    for (const id of ids) {
      const live = boardCore.getObjectById(id);
      const trash = boardCore.trash.get(id);
      if (live || trash) {
        const restored = live
          ? { location: "objects", data: live.serialize() }
          : {
              location: "trash",
              ref: trash.ref,
              ...(trash.data === undefined ? {} : { data: trash.data }),
              chunks: trash.chunks ?? [],
            };
        if (canonicalJson(normalizeProjectionForComparison(restored)) !==
          canonicalJson(normalizeProjectionForComparison(committed.getObject(id)))) {
          unproven.add(id);
          continue;
        }
      }
      if (canonicalJson(layerSignatureOf(restoredGraphs, id)) !==
        canonicalJson(layerSignatureOf(committedGraphs, id))) {
        unproven.add(id);
      }
    }
    return unproven;
  }

  /**
   * 调和当前应然投影与物化状态
   * @param {{allowOpenMols?: boolean, startup?: boolean}} [options={}] - 调和选项；startup 保护无法证明的恢复快照
   * @returns {{ repaired: boolean, fixedIds: string[] }} 修复结果
   * @private
   */
  reconcileStateFromProjection({ allowOpenMols = false, startup = false } = {}) {
    const boardCore = this.#host.boardCore;
    if (!allowOpenMols && this.#host.queryOpenMols().length > 0) {
      return { repaired: false, fixedIds: [] };
    }
    const affectedChunks = new Set();
    const fixedIds = new Set();
    const protectedIds = this.#uncommittedLocalObjectIds();
    if (startup) {
      for (const id of this.#unprovenRestoredObjectIds()) protectedIds.add(id);
    }
    const objectIds = this.#host.projection.diffStateKeys();
    for (const id of objectIds) {
      if (protectedIds.has(id)) {
        this.#pendingObjectRepairs.delete(id);
        continue;
      }
      const changed = this.#reconcileObjectFromProjection(
        id,
        this.#host.projection.getDerivedObject(id),
        affectedChunks,
      );
      if (changed) fixedIds.add(id);
    }
    this.#host.refreshMaterializedProjection({
      objectIds: objectIds.filter((id) => !protectedIds.has(id)),
    });
    const chunkIds = this.#host.projection.diffLayerKeys();
    for (const chunkId of chunkIds) {
      const changed = this.#reconcileLayerFromProjection(
        chunkId,
        this.#host.projection.getDerivedGraph(chunkId),
        affectedChunks,
        true,
        protectedIds,
        startup,
      );
      if (changed) fixedIds.add(`chunk:${chunkId}`);
    }
    this.#host.refreshMaterializedProjection({ chunkIds });
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
    const repaired = fixedIds.size > 0;
    if (repaired) {
      boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
    }
    return { repaired, fixedIds: [...fixedIds] };
  }

  /**
   * 按应然投影调和单个区块静态图
   * @param {number} chunkId - 区块 id
   * @param {DirectedGraph|undefined} expectedGraph - 应然静态图
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合
   * @param {boolean} [deferUnloaded=true] - 是否允许延期未加载区块
   * @param {Set<string>} [protectedIds] - 尚未提交、需要保留的本地对象 id
   * @param {boolean} [preserveProtectedMembership=false] - 是否保留未证明对象的恢复图成员关系
   * @returns {boolean} 是否实际重写静态图
   * @private
   */
  #reconcileLayerFromProjection(chunkId, expectedGraph, affectedChunks, deferUnloaded = true, protectedIds = new Set(), preserveProtectedMembership = false) {
    const boardCore = this.#host.boardCore;
    const chunk = boardCore.getChunkById(chunkId);
    const manager = chunk?.objectManager;
    if (!manager?.staticGraph) {
      const preserveChunk = preserveProtectedMembership && [...protectedIds].some((id) =>
        expectedGraph?.hasNode(id) ||
        boardCore.getObjectCoverChunks(id)?.has(chunkId) ||
        boardCore.trash.get(id)?.chunks?.some((entry) => entry.chunkId === chunkId)
      );
      if (deferUnloaded && expectedGraph && !preserveChunk) {
        this.#pendingLayerRepairs.set(chunkId, expectedGraph);
      }
      return false;
    }
    this.#pendingLayerRepairs.delete(chunkId);
    const graph = manager.staticGraph;
    // derived 投影包含已提交的活动对象节点与层位边：按应然图修复可恢复撤销后
    // 丢失的静态边，同时保持 AOM 活动层状态不变。未入日志的本地创建由
    // protectedIds 保护，不会被层序修复提前写回静态图。
    const nextGraph = expectedGraph
      ? DirectedGraph.parse(expectedGraph.toArray())
      : new DirectedGraph();
    for (const objectId of protectedIds) {
      if (!graph.hasNode(objectId)) {
        if (nextGraph.hasNode(objectId)) {
          nextGraph.deleteNodeUnsafe(objectId);
        }
        continue;
      }
      if (!preserveProtectedMembership && this.#host.projection.getDerivedObject(objectId).location !== "absent") {
        continue;
      }
      if (!nextGraph.hasNode(objectId)) nextGraph.addNodeUnsafe(objectId);
      for (const below of graph.predecessors(objectId)) {
        if (nextGraph.hasNode(below)) addLayerEdgeIfAcyclic(nextGraph, below, objectId);
      }
      for (const above of graph.neighbors(objectId)) {
        if (nextGraph.hasNode(above)) addLayerEdgeIfAcyclic(nextGraph, objectId, above);
      }
    }
    const currentHash = graph.getNodes().length > 0 ? hashLayerGraph(graph) : undefined;
    const expectedHash = nextGraph.getNodes().length > 0 ? hashLayerGraph(nextGraph) : undefined;
    if (currentHash === expectedHash) return false;
    for (const objectId of graph.getNodes()) {
      if (nextGraph.hasNode(objectId)) continue;
      const covered = boardCore.getObjectCoverChunks(objectId);
      covered?.delete(chunkId);
      if (covered?.size === 0) boardCore.unsetObjectCoverChunks(objectId);
    }
    manager.staticGraph = nextGraph;
    manager.syncCoverIndexFromGraph();
    affectedChunks.add(chunk);
    return true;
  }

  /**
   * 在区块元数据加载后应用延期层序修复
   * @param {number} chunkId - 区块 id
   * @returns {void}
   * @private
   */
  repairPendingLayerForChunk(chunkId) {
    if (!this.#pendingLayerRepairs.has(chunkId)) return;
    const affectedChunks = new Set();
    const changed = this.#reconcileLayerFromProjection(
      chunkId,
      this.#pendingLayerRepairs.get(chunkId),
      affectedChunks,
      false,
      this.#uncommittedLocalObjectIds(),
    );
    if (!changed) return;
    this.#host.refreshMaterializedProjection({ chunkIds: [chunkId] });
    this.#host.boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    this.#host.boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
  }

  /**
   * 按薄引用从 BoardCore.blobStore 解析完整对象快照
   * @param {import("../hit/blob-store.js").ObjectBlobRef} [ref] - 轻量对象引用
   * @returns {Object|undefined}
   * @private
   */
  #resolveBlob(ref) {
    if (!ref || typeof ref.hash !== "string") return undefined;
    return this.#host.boardCore.blobStore.get(ref.hash);
  }

  /**
   * 按应然投影调和单个对象
   * @param {string} id - 对象 id
   * @param {{location: "objects"|"trash"|"absent", ref?: import("../hit/blob-store.js").ObjectBlobRef, data?: Object, chunks?: Array}} expected - 应然投影
   * @param {Set<import("../chunk/chunk.js").Chunk>} affectedChunks - 受影响区块集合
   * @param {boolean} [deferNonresident=true] - 是否允许延期未驻留对象
   * @returns {boolean} 是否实际修改了活体或 trash
   * @private
   */
  #reconcileObjectFromProjection(id, expected, affectedChunks, deferNonresident = true) {
    const boardCore = this.#host.boardCore;
    const live = boardCore.getObjectById(id);
    const expectedRef =
      expected.ref ??
      (expected.data ? summarizeSnapshotRef(expected.data) : undefined);
    const expectedData =
      expected.data ?? (expectedRef ? this.#host.resolveBlob(expectedRef) : undefined);
    if (deferNonresident && expected.location === "objects" && !live) {
      let deferMissing = boardCore.isObjectLegallyUnloaded(id);
      if (boardCore.trash.has(id) && !boardCore.memoryMode()) {
        const covered = new Set(boardCore.getObjectCoverChunks(id) ?? []);
        if (covered.size === 0) {
          const rect = getSerializedObjectWorldRect(expectedRef ?? expectedData);
          if (rect) {
            for (const chunkId of ChunkObjectManager.calculateCoveredChunkIdsForRange(
              rect,
              boardCore.width,
              boardCore.height,
            )) {
              covered.add(chunkId);
            }
          }
        }
        deferMissing = covered.size > 0 && [...covered].every((chunkId) => {
          const chunk = boardCore.getChunkById(chunkId);
          return !chunk?.isLoad || chunk.isTempLoad;
        });
      }
      if (deferMissing) {
        if (expectedRef) boardCore.setObjectBlobHash(id, expectedRef.hash);
        this.#pendingObjectRepairs.set(id, expected);
        return false;
      }
    }
    this.#pendingObjectRepairs.delete(id);
    let changed = false;
    if (expected.location === "objects") {
      if (expectedRef) boardCore.setObjectBlobHash(id, expectedRef.hash);
      if (live && expectedRef && computeBlobHash(live.serialize()) === expectedRef.hash) {
        if (boardCore.trash.delete(id)) changed = true;
        return changed;
      }
      if (!expectedData) {
        // 载荷尚未到达本端 BlobStore 时保持待补齐状态，不误删已有对象
        this.#pendingObjectRepairs.set(id, expected);
        return false;
      }
      if (live) {
        const previousCoverChunks = new Set(boardCore.getObjectCoverChunks(id) ?? []);
        this.#host.collectObjectChunks(live, affectedChunks);
        live.property = { ...expectedData.property };
        live.data = {};
        this.#host.applyObjectPatch(live, expectedData);
        this.#host.collectObjectChunks(live, affectedChunks);
        this.#host.syncObjectChunkMembership(live, affectedChunks, previousCoverChunks);
        if (
          boardCore.activeObjectManager.isActive(id) &&
          this.#host.chooseSnapshots.has(id) &&
          !this.#host.materializedMarks.has(id)
        ) {
          this.#host.chooseSnapshots.set(id, cloneSnapshot(expectedData));
        }
        this.#host.markRemoteChoicesDirtyIfRemoteActive(id);
      } else {
        const added = this.#host.addObjectEffect(
          { objectId: id, data: expectedData, ref: expectedRef },
          affectedChunks,
        );
        if (!added) return false;
      }
      boardCore.trash.delete(id);
      return true;
    }
    if (expected.location === "trash") {
      if (live) {
        this.#host.removeObjectEffect(id, affectedChunks);
        changed = true;
      }
      boardCore.deleteObjectBlobHash(id);
      const current = boardCore.trash.get(id);
      const normalizedChunks = normalizeLayerEdgeChunks(expected.chunks) ?? [];
      const currentHash = current?.ref?.hash ?? (current?.data ? computeBlobHash(current.data) : null);
      if (
        current &&
        expectedRef &&
        currentHash === expectedRef.hash &&
        canonicalJson(normalizeLayerEdgeChunks(current.chunks) ?? []) ===
          canonicalJson(normalizedChunks)
      ) {
        return changed;
      }
      boardCore.trash.set(id, {
        ref: expectedRef,
        ...(expectedData ? { data: expectedData } : {}),
        chunks: normalizedChunks,
      });
      return true;
    }
    if (live) {
      this.#host.removeObjectEffect(id, affectedChunks);
      changed = true;
    }
    boardCore.deleteObjectBlobHash(id);
    if (boardCore.trash.delete(id)) changed = true;
    return changed;
  }

  /**
   * 在区块 FULL 加载后应用延期对象修复
   * @param {number} chunkId - 区块 id
   * @returns {void}
   * @private
   */
  repairPendingObjectsForChunk(chunkId) {
    if (this.#pendingObjectRepairs.size === 0) return;
    const boardCore = this.#host.boardCore;
    const chunk = boardCore.chunkLoaded.get(chunkId)?.chunk;
    if (!chunk?.isLoad || chunk.isTempLoad) return;
    const affectedChunks = new Set();
    const repairedIds = [];
    for (const [id, expected] of this.#pendingObjectRepairs) {
      const covered = new Set(boardCore.getObjectCoverChunks(id) ?? []);
      if (!covered.has(chunkId) && expected.location === "objects") {
        const rect = getSerializedObjectWorldRect(expected.ref ?? expected.data);
        if (rect) {
          for (const coveredId of ChunkObjectManager.calculateCoveredChunkIdsForRange(
            rect,
            boardCore.width,
            boardCore.height,
          )) {
            covered.add(coveredId);
          }
        }
      }
      if (!covered.has(chunkId)) continue;
      if (this.#reconcileObjectFromProjection(id, expected, affectedChunks, false)) {
        repairedIds.push(id);
      } else {
        this.#pendingObjectRepairs.delete(id);
      }
    }
    if (repairedIds.length > 0) {
      this.#host.refreshMaterializedProjection({ objectIds: repairedIds });
      boardCore.activityEventBus.emit("hit-changed", { time: Date.now() });
    }
    if (affectedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
  }

}

export { BoardApiRepairService };
