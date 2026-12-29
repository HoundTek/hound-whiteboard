/**
 * @file Worker 侧调试辅助
 * @description 处理来自 UI 侧的 debug-request，将 Worker 内部状态输出到控制台。
 * @module host/debug-helper
 * @author Zhou Chenyu
 */

import { Logger } from "../kernel/utils/log/logger.js";
import { logBus } from "../kernel/utils/log/log-bus.js";
import { buildObjectDetails } from "../kernel/api/object-summary.js";
import { compareRecords } from "../kernel/hit/operation.js";
import { formatHistoryDag } from "../kernel/hit/history-dag-text.js";

/** @type {Logger} */
const debugLog = new Logger("DebugHelper", "DEBUG", logBus);

/**
 * 处理调试查询，输出到 Worker 控制台
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore - BoardCore 实例
 * @param {string} query - 调试查询名
 * @param {{ chunkIds?: number[], [key: string]: any }} [params={}] - 查询参数
 * @param {import("../kernel/api/board-api.js").BoardApi} [boardApi] - 当前 BoardApi，hitState 用于读取本地游标投影
 * @returns {void}
 */
function handleDebugQuery(boardCore, query, params = {}, boardApi) {
  // 调试查询为显式触发的一次性诊断快照，不受高频 DEBUG 降采样器丢弃
  debugLog.resetSampler();
  switch (query) {
    case "chunkLoadState":
      return logChunkLoadState(boardCore);
    case "objectLoadState":
      return logObjectLoadState(boardCore);
    case "aomState":
      return logAomState(boardCore);
    case "chunksDetail":
      return logChunksDetail(boardCore, params.chunkIds);
    case "objectsDetail":
      return logObjectsDetail(boardCore, params);
    case "boardState":
      return logBoardState(boardCore);
    case "hitState":
      return logHitState(boardCore, boardApi);
    case "hitGraph":
      return logHitGraph(boardCore, boardApi);
    default:
      debugLog.warn("unknown debug query:", query);
  }
}

/**
 * 判断区块状态类别
 * @param {import("../kernel/chunk/chunk.js").Chunk | undefined} chunk - 区块实例
 * @param {Object} state - chunkLoaded 状态
 * @returns {"FULL" | "TEMP" | "WRITE_BUFFER" | "EMPTY"} 状态类别
 */
function chunkStateKind(chunk, state) {
  const fullLoadedCount = state?.fullLoadedCount ?? 0;
  const tempLoadedCount = state?.tempLoadedCount ?? 0;
  if (fullLoadedCount > 0 || (chunk?.isLoad && !chunk.isTempLoad)) {
    return "FULL";
  }
  if (tempLoadedCount > 0 || (chunk?.isLoad && chunk.isTempLoad)) {
    return "TEMP";
  }
  if (chunk?.objectManager) return "WRITE_BUFFER";
  return "EMPTY";
}

/**
 * 输出所有区块加载状态
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @returns {void}
 */
function logChunkLoadState(boardCore) {
  const loaded = Array.from(boardCore.chunkLoaded.entries()).map(
    ([id, state]) => {
      const chunk = state?.chunk;
      return {
        chunkId: id,
        kind: chunkStateKind(chunk, state),
        tempLoadedCount: state?.tempLoadedCount ?? 0,
        fullLoadedCount: state?.fullLoadedCount ?? 0,
        loaderCount: state?.loaderStrategy?.size ?? 0,
        isLoad: chunk?.isLoad ?? false,
        isTempLoad: chunk?.isTempLoad ?? false,
        hasGraph: Boolean(chunk?.objectManager),
        graphNodes:
          chunk?.objectManager?.staticGraph?.getNodes?.().length ?? 0,
      };
    },
  );
  debugLog.debug("chunkLoadState:", loaded);
}

/**
 * 输出所有对象加载状态
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @returns {void}
 */
function logObjectLoadState(boardCore) {
  const loaded = Array.from(boardCore.objectLoaded.entries()).map(
    ([id, state]) => ({
      objectId: id,
      loadedCount: state?.loadedCount ?? 0,
      isActive:
        boardCore.activeObjectManager?.isActive?.(id) ?? false,
      coveredChunkIds: [...(boardCore.getObjectCoverChunks(id) ?? [])].sort(
        (a, b) => a - b,
      ),
    }),
  );
  debugLog.debug("objectLoadState:", loaded);
}

/**
 * 输出 AOM 各层详情
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @returns {void}
 */
function logAomState(boardCore) {
  const aom = boardCore.activeObjectManager;
  if (!aom) {
    debugLog.warn("aomState: no AOM");
    return;
  }

  const compareIds = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const layers = aom.layerOrder.map((layer) => ({
    layerId: layer.id,
    active: layer.active,
    activeObjects: [...layer.activeObjects].sort(compareIds),
    inactiveGraph: layer.inactiveGraph.toArray(),
  }));

  const allActiveIds = Array.from(aom.activeObjectIndex.keys()).sort(compareIds);

  debugLog.debug("aomState:", {
    layers,
    allActiveIds,
  });
}

/**
 * 输出区块静态图详情
 * @description 若 chunkIds 为空或未提供，则输出所有已加载区块的详情。
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @param {number[]} [chunkIds] - 区块 id 列表
 * @returns {void}
 */
function logChunksDetail(boardCore, chunkIds) {
  let ids;
  if (chunkIds == null || (Array.isArray(chunkIds) && chunkIds.length === 0)) {
    ids = Array.from(boardCore.chunkLoaded.keys()).sort((a, b) => a - b);
  } else {
    ids = (Array.isArray(chunkIds) ? chunkIds : [chunkIds]).filter(
      (id) => id != null,
    );
  }

  const details = ids.map((chunkId) => {
    const chunk = boardCore.getChunkById(Number(chunkId));
    if (!chunk) {
      return { chunkId, error: "not found" };
    }

    const staticGraph = chunk.objectManager?.staticGraph;
    return {
      chunkId: chunk.id,
      x: chunk.x,
      y: chunk.y,
      isLoad: chunk.isLoad,
      isTempLoad: chunk.isTempLoad,
      staticGraph: staticGraph?.toArray?.() ?? [],
    };
  });

  debugLog.debug("chunksDetail:", details);
}

/**
 * 输出对象详情
 * @description 按 objectIds 或 chunkIds 查询；都不传则输出所有已加载对象。
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @param {{ objectIds?: number[], chunkIds?: number[] }} params - 查询参数
 * @returns {void}
 */
function logObjectsDetail(boardCore, params = {}) {
  const { objectIds, chunkIds } = params;

  let ids;
  if (Array.isArray(objectIds) && objectIds.length > 0) {
    ids = objectIds;
  } else if (Array.isArray(chunkIds) && chunkIds.length > 0) {
    const seen = new Set();
    for (const chunkId of chunkIds) {
      const chunk = boardCore.getChunkById(Number(chunkId));
      if (!chunk?.objectManager?.staticGraph) continue;
      for (const nodeId of chunk.objectManager.staticGraph.getNodes()) {
        seen.add(nodeId);
      }
    }
    ids = [...seen];
  } else {
    ids = Array.from(boardCore.objectLoaded.keys());
  }

  const details = ids.map((objectId) => {
    const obj = boardCore.getObjectById(objectId);
    if (!obj) return { objectId, error: "not found" };
    // 与 BoardApi.queryObjectDetails 共用同一构建器，避免调试输出与接口字段漂移
    return buildObjectDetails(boardCore, obj);
  });

  debugLog.debug("objectsDetail:", details);
}

/**
 * 输出 Worker 侧 BoardCore 摘要
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore
 * @returns {void}
 */
function logBoardState(boardCore) {
  const aom = boardCore.activeObjectManager;
  debugLog.debug("boardState:", {
    width: boardCore.width,
    height: boardCore.height,
    rootPath: boardCore.rootPath,
    chunkIds: [...boardCore.chunkLoaded.keys()].sort((a, b) => a - b),
    objectIds: [...boardCore.objectLoaded.keys()].sort((a, b) => a - b),
    knownObjectCount: boardCore.getKnownObjectIds?.().size ?? 0,
    activeObjectCount: aom?.activeObjectIndex?.size ?? 0,
  });
}

/** hitState 转储序号（防 DevTools 相邻重复消息合并） @type {number} */
let hitDumpSeq = 0;

/**
 * 输出 hit 全景：共享历史 DAG、操作日志（by id）、对象状态（by id）、操作数据（id → data）
 * @description 四部分合并为单条原子输出，避免多条独立输出在控制台被分流或合并。
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore - 白板核心
 * @param {import("../kernel/api/board-api.js").BoardApi} [boardApi] - 当前 BoardApi
 * @returns {void}
 */
function logHitState(boardCore, boardApi) {
  const history = boardCore.historyGraph;
  const log = boardCore.operationLog;
  if (!history || !log || !boardApi) {
    debugLog.warn("hitState: no history graph, operation log or board api");
    return;
  }

  const historyView = boardApi.queryHistory();
  const nodesById = new Map(historyView.nodes.map((node) => [node.id, node]));
  const historyLines = history.listVersions()
    .sort((left, right) => compareRecords(log.get(left.id), log.get(right.id)))
    .map((version) => {
      const node = nodesById.get(version.id);
      const inView = node?.inView === true;
      const participates = node?.active === true;
      const group = node?.groupId ?? "main";
      const groupMark = group === historyView.groupId ? "" : ` [组: ${group}]`;
      const parents = version.parentIds.length > 0 ? ` <- ${version.parentIds.join(", ")}` : "";
      return `${participates ? "*" : inView ? "o" : "-"} ${version.id}${groupMark}${parents}`;
    });

  // 操作日志（by id）
  const logById = {};
  for (const record of log.toArray()) {
    logById[record.id] = {
      type: record.type,
      source: record.source,
      time: record.time,
      parentId: record.parentId,
      supraOpId: record.supraOpId,
      payload: record.payload,
    };
  }

  // 对象状态（by id）
  const aom = boardCore.activeObjectManager;
  const stateById = {};
  for (const [id] of boardCore.objectLoaded) {
    const obj = boardCore.getObjectById(id);
    stateById[id] = {
      type: obj?.constructor?.name,
      isActive: aom?.isActive?.(id) ?? false,
      inTrash: boardCore.trash?.has?.(id) ?? false,
    };
  }

  // 操作数据（id → data）
  const dataById = {};
  for (const record of log.toArray()) {
    const ref =
      record.payload?.ref ??
      record.payload?.afterRef ??
      record.payload?.beforeRef ??
      record.payload?.restoreRef ??
      null;
    dataById[record.id] =
      ref?.hash ? (boardCore.blobStore?.get(ref.hash) ?? ref) : null;
  }

  hitDumpSeq += 1;
  debugLog.debug(
    `hitState #${hitDumpSeq}: 共享历史 DAG（* 参与当前投影）\n${historyLines.join("\n")}\n`,
    {
      "日志 (by id)": logById,
      "对象状态 (by id)": stateById,
      "操作数据 (id → data)": dataById,
    },
  );
}

/**
 * 以类 lazygit 字符图输出共享历史 DAG（最新版本在顶部）
 * @description 渲染复用 kernel 的 formatHistoryDag，与 CLI graph 命令同一图形语义。
 * @param {import("../kernel/board/board-core.js").BoardCore} boardCore - 白板核心
 * @param {import("../kernel/api/board-api.js").BoardApi} [boardApi] - 当前 BoardApi
 * @returns {void}
 */
function logHitGraph(boardCore, boardApi) {
  if (!boardCore.historyGraph || !boardApi) {
    debugLog.warn("hitGraph: no history graph or board api");
    return;
  }

  const history = boardApi.queryHistory();
  hitDumpSeq += 1;
  const view = history.viewCursor?.key ?? "无";
  const write = history.writeParentIds?.length > 0
    ? history.writeParentIds.join(", ")
    : "无";
  const header = `hitGraph #${hitDumpSeq}: 共享历史 DAG 图（○ 普通版本，◎ 合并版本，已撤销操作标 [已撤销]）\n分组：${history.groupId}；JoinCursor：${view}；writeParentIds：${write}\n`;
  const graph = formatHistoryDag(history.nodes, { groups: boardApi.queryGroups() });
  const redo = history.redoStack.length > 0
    ? `\n重做栈：${history.redoStack.map((entry) => entry.targetId).join(", ")}`
    : "";
  debugLog.debug(`${header}${graph === "" ? "（空图）" : graph}${redo}\n`);
}

export { handleDebugQuery };
