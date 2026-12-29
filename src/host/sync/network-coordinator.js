/**
 * @file 网络协调器
 * @description BoardApi 的同步宿主薄包装：本地操作经中继广播，远程记录经延迟容忍窗接入 applyRemoteOperations。
 * @module host/sync/network-coordinator
 * @author Zhou Chenyu
 */

import { parseOperationId } from "../../kernel/hit/operation.js";
import { computeBlobHash, isValidBlobHash } from "../../kernel/hit/blob-store.js";
import { TRACE_TIERS, summarizeWireMessage } from "../debug-trace.js";
import {
  createRemoteRecordIngestor,
  maxSeqBySource,
} from "./remote-record-ingestor.js";
import {
  trackRemoteSource,
  resetRemoteSource,
  releaseRemoteSource,
  releaseRemoteChannel,
} from "./remote-activity-channels.js";

/**
 * 生成分子消息的内部复合键
 * @param {string} source - 来源标识
 * @param {string} molId - 分子 id
 * @returns {string} 来源与分子无歧义组合的键
 */
function molMessageKey(source, molId) {
  return JSON.stringify([source, molId]);
}

/**
 * INIT trailing 的 relay 接收与处理宽限（毫秒）
 * @type {number}
 */
const REQUEST_INIT_TRAILING_GRACE_MS = 50;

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
 * 创建网络协调器
 * @param {Object} options - 协调器选项
 * @param {import("../../kernel/board/board-core.js").BoardCore} options.boardCore - 白板核心
 * @param {import("../../kernel/api/board-api.js").BoardApi} options.boardApi - 内核 API
 * @param {string} options.url - 中继服务器地址（ws://）
 * @param {string} options.boardId - 板 id（房间）
 * @param {number} [options.windowMs=500] - 延迟容忍窗长（毫秒）
 * @param {number} [options.maxWindows=3] - 连续容忍窗上限（到期后按 lastSeen 请求缺口）
 * @param {number} [options.digestIntervalMs=30000] - 状态摘要周期（毫秒）
 * @param {number} [options.requestInitMinIntervalMs=1000] - request-init 最小发送间隔，与 relay 默认限流一致
 * @param {number} [options.connectTimeoutMs=3000] - 连接超时（毫秒）；地址无响应（无 error 事件的挂起）时按超时拒绝
 * @param {Function} [options.WebSocketImpl] - WebSocket 实现（默认全局实现）
 * @param {Function} [options.onAwareness] - awareness 消息回调（{source, data}；peer-left / peer-reset 时 data 为对应 kind）
 * @param {Function} [options.onRecordsApplied] - 远端记录实际接入权威日志后的回调
 * @param {Function} [options.onHistoryViewChange] - 实际历史视图切换后的回调
 * @param {Function} [options.onDisconnect] - 非主动断开回调（宿主据此自动重连；主动 close 不触发；重连须新建协调器实例）
 * @param {(event: Object) => void} [options.onTrace] - 可选调试轨迹事件回调
 * @returns {Object} 协调器句柄
 *
 * @description
 * 每个协调器实例只服务一次连接会话：断线、连接失败或 close 后再调用 connect 会被拒绝，
 * 宿主重连须重建实例。本地 commit 与 AOM 活动即时广播；远程记录由共享接入器按序号与依赖预检接入，
 * 乱序记录攒批经容忍窗整理；周期摘要驱动日志补洞与本地派生重建。
 * INIT 握手（request-init/respond-init）互换未闭合分子清单，对端缺失的在途分子
 * 经 awareness 重放 mol-begin/mol-amend 段（对账只依据 request-init 上的清单）。
 */
function createNetworkCoordinator(options) {
  const {
    boardCore,
    boardApi,
    url,
    boardId,
    windowMs = 500,
    maxWindows = 3,
    digestIntervalMs = 30000,
    requestInitMinIntervalMs = 1000,
    connectTimeoutMs = 3000,
    blobRequestTimeoutMs = DEFAULT_BLOB_REQUEST_TIMEOUT_MS,
    WebSocketImpl = globalThis.WebSocket,
    onAwareness,
    onRecordsApplied,
    onHistoryViewChange,
    onDisconnect,
    onTrace,
  } = options;
  const source = boardCore.hitCommitter.source;
  const log = boardCore.operationLog;

  /**
   * 发射一条结构化调试轨迹事件（未注入 onTrace 时零开销跳过）
   * @param {Object} event - 事件字段
   * @returns {void}
   */
  const emitTrace = (event) => {
    if (typeof onTrace !== "function") return;
    try {
      onTrace(event);
    } catch {
      // 调试追踪回调失败不得影响同步路径
    }
  };
  /**
   * 本协调器独立的远程活动通道标识
   * @type {Object}
   */
  const activityChannel = {};
  /**
   * 本通道已消费的远端分子预览水位
   * @type {Map<string, {source: string, molId: string, seq: number, closed: boolean, groupId: string, baseParentIds: string[]}>}
   */
  const remoteMolStates = new Map();

  /**
   * 关闭一个远端分子水位并保留既有基线
   * @param {string} source - 分子来源
   * @param {string} molId - 分子 id
   * @param {Object} [baseline={}] - 可选的结束消息基线
   * @returns {void}
   */
  const closeRemoteMol = (source, molId, baseline = {}) => {
    const key = molMessageKey(source, molId);
    const previous = remoteMolStates.get(key);
    remoteMolStates.set(key, {
      source,
      molId,
      seq: Infinity,
      closed: true,
      groupId: typeof baseline.groupId === "string"
        ? baseline.groupId
        : previous?.groupId ?? "main",
      baseParentIds: Array.isArray(baseline.baseParentIds)
        ? [...baseline.baseParentIds]
        : [...(previous?.baseParentIds ?? [])],
    });
    if (remoteMolStates.size > 1000) {
      remoteMolStates.delete(remoteMolStates.keys().next().value);
    }
  };

  /** @type {ReturnType<typeof createRemoteRecordIngestor>|null} */
  let ingestor = null;
  /** @type {WebSocket|null} */
  let ws = null;
  /** @type {"closed"|"connecting"|"joined"} */
  let state = "closed";
  /** @type {boolean} 实例是否已使用或关闭（单次实例不可重连） */
  let instanceUsed = false;
  /** @type {{resolve: Function, reject: Function, settled: boolean, timer: ReturnType<typeof setTimeout>|null}|null} */
  let pendingConnect = null;
  /** @type {Promise<void>|null} */
  let closePromise = null;
  /** @type {number} 已连续经过的容忍窗数 */
  let windowsElapsed = 0;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let windowTimer = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let digestTimer = null;
  /** @type {ReturnType<typeof setTimeout>|null} request-init trailing 定时器 */
  let requestInitTimer = null;
  /** @type {number} 最近一次实际发送 request-init 的时间 */
  let lastRequestInitAt = -Infinity;
  /** @type {boolean} 是否存在待发送的合并请求 */
  let requestInitQueued = false;
  /** @type {Object<string, number>|undefined} 待发送请求的合并水位；undefined 表示全量 */
  let queuedRequestInitLastSeen;
  /** @type {Function|null} */
  let unsubscribeAppend = null;
  /** @type {Function|null} */
  let unsubscribeActivity = null;
  /** @type {Function|null} */
  let unsubscribeHistoryView = null;
  /** @type {Object[]} 待发送记录缓冲（微任务合批） */
  const outbox = [];
  /** @type {boolean} 发送微任务是否已排队 */
  let sendScheduled = false;
  /** @type {boolean} 是否为调用方主动关闭（主动关闭不触发 onDisconnect） */
  let closedByUser = false;
  /** @type {number} request-blobs 递增序号 */
  let blobRequestSeq = 0;
  /** @type {boolean} 是否正在执行异步补拉 blob 后的状态自愈（防重入堆积） */
  let repairingMissingBlobs = false;
  /** @type {Set<string>} 本轮补拉未命中的哈希集合（避免永久缺失哈希死循环） */
  const failedBackfillHashes = new Set();
  /**
   * 在途按需 blob 批量请求表（CONC-1：respond-blobs/超时推进，结算清理，cleanup 排空）
   * @type {Map<string, {missing: Set<string>, collected: Map<string, Object>, resolve: Function, timer: ReturnType<typeof setTimeout>|null}>}
   */
  const pendingBlobRequests = new Map();
  /**
   * 在途单哈希去重表（并发请求同一哈希复用同一网络批次）
   * @type {Map<string, Promise<Object|undefined>>}
   */
  const inFlightBlobPromises = new Map();

  /**
   * 结算一条在途 blob 请求并清理定时器
   * @param {string} requestId - 请求 id
   * @returns {void}
   */
  const settleBlobRequest = (requestId) => {
    const entry = pendingBlobRequests.get(requestId);
    if (!entry) return;
    pendingBlobRequests.delete(requestId);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.resolve(entry.collected);
  };

  /**
   * 删除指定来源的远端分子预览状态
   * @param {string} source - 远端来源标识
   * @returns {void}
   */
  const clearRemoteMolsForSource = (source) => {
    for (const [key, molState] of remoteMolStates) {
      if (molState.source === source) {
        remoteMolStates.delete(key);
      }
    }
  };

  /**
   * 清理全部订阅、定时器与会话内缓冲（断线与主动关闭共用）
   * @returns {void}
   */
  const cleanup = () => {
    if (digestTimer !== null) {
      clearInterval(digestTimer);
      digestTimer = null;
    }
    if (windowTimer !== null) {
      clearTimeout(windowTimer);
      windowTimer = null;
    }
    if (requestInitTimer !== null) {
      clearTimeout(requestInitTimer);
      requestInitTimer = null;
    }
    requestInitQueued = false;
    queuedRequestInitLastSeen = undefined;
    lastRequestInitAt = -Infinity;
    windowsElapsed = 0;
    outbox.length = 0;
    remoteMolStates.clear();
    for (const requestId of [...pendingBlobRequests.keys()]) {
      settleBlobRequest(requestId);
    }
    inFlightBlobPromises.clear();
    failedBackfillHashes.clear();
    if (boardCore.getBlobResolver?.() === fetchRemoteBlobs) {
      boardCore.setBlobResolver(null);
    }
    unsubscribeAppend?.();
    unsubscribeAppend = null;
    unsubscribeActivity?.();
    unsubscribeActivity = null;
    unsubscribeHistoryView?.();
    unsubscribeHistoryView = null;
    const currentIngestor = ingestor;
    ingestor = null;
    currentIngestor?.close();
  };

  /**
   * 结算进行中的 connect Promise
   * @param {"resolve"|"reject"} outcome - 结算方式
   * @param {Error} [error] - reject 时的错误
   * @returns {void}
   */
  const settlePendingConnect = (outcome, error) => {
    const pending = pendingConnect;
    if (pending === null || pending.settled) return;
    pending.settled = true;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pendingConnect = null;
    if (outcome === "resolve") {
      pending.resolve();
    } else {
      pending.reject(error);
    }
  };

  /**
   * 连接阶段失败：清理会话资源、关闭套接字并拒绝 connect Promise
   * @param {Error} error - 失败原因
   * @returns {void}
   */
  const failConnect = (error) => {
    emitTrace({
      tier: TRACE_TIERS.SUMMARY,
      cat: "sync",
      kind: "sync-connect-failed",
      level: "WARN",
      data: { url, boardId, message: error?.message ?? String(error) },
    });
    const socket = ws;
    ws = null;
    state = "closed";
    cleanup();
    if (socket !== null) {
      try {
        socket.close();
      } catch {
        // 关闭失败不影响连接失败清理
      }
    }
    settlePendingConnect("reject", error);
  };

  /**
   * 处理套接字断开：清理本地状态、清理远程选择登记、通知宿主（非主动关闭时）
   * @param {WebSocket} socket - 触发断开事件的套接字
   * @returns {void}
   */
  const onSocketClosed = (socket) => {
    if (socket !== ws) return;
    const wasJoined = state === "joined";
    const wasConnecting = state === "connecting";
    state = "closed";
    ws = null;
    cleanup();
    if (wasJoined) {
      releaseRemoteChannel(boardCore, boardApi, activityChannel);
    }
    if (wasConnecting) {
      settlePendingConnect("reject", new Error(`中继连接已关闭：${url}`));
    }
    if (wasJoined && !closedByUser) {
      emitTrace({
        tier: TRACE_TIERS.SUMMARY,
        cat: "sync",
        kind: "sync-disconnect",
        level: "WARN",
        data: { url, boardId },
      });
      onDisconnect?.();
    }
  };

  /**
   * 微任务合批发送本地记录
   * @returns {void}
   *
   * @description
   * 同一同步行程连续产生的记录（如超分子成员随闭合连续物化）合批同批到达；
   * 成员本就独立有效，合批只为同批美观。
   */
  /**
   * 校验并写入远端附带的 blob 快照字典到本端 BlobStore
   * @param {Record<string, Object>|undefined} blobs - 哈希到快照映射
   * @returns {void}
   */
  const ingestBlobs = (blobs) => {
    boardCore.blobStore?.ingestObjectMap(blobs);
  };

  /**
   * 按内容哈希向房间按需批量拉取缺失快照（并发按哈希去重、超时安全收尾）
   * @param {string[]} hashes - 待拉取的 64 位十六进制哈希数组
   * @returns {Promise<Map<string, Object>>} 命中的哈希到快照映射
   */
  const fetchRemoteBlobs = async (hashes) => {
    const result = new Map();
    if (state !== "joined" || !Array.isArray(hashes) || hashes.length === 0) {
      return result;
    }
    const valid = [...new Set(hashes.filter((hash) => isValidBlobHash(hash)))];
    if (valid.length === 0) return result;

    const waitPromises = [];
    const toRequest = [];
    for (const hash of valid) {
      const cached = boardCore.blobStore?.get(hash);
      if (cached !== undefined) {
        result.set(hash, cached);
        continue;
      }
      const existing = inFlightBlobPromises.get(hash);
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
      const requestId = `${source}:blob-${++blobRequestSeq}`;
      const batchPromise = new Promise((resolve) => {
        const entry = {
          missing: new Set(chunk),
          collected: new Map(),
          resolve,
          timer: null,
        };
        if (blobRequestTimeoutMs > 0) {
          entry.timer = setTimeout(
            () => settleBlobRequest(requestId),
            blobRequestTimeoutMs,
          );
        }
        pendingBlobRequests.set(requestId, entry);
        send({ type: "request-blobs", requestId, hashes: chunk });
      });

      for (const hash of chunk) {
        const perHashPromise = batchPromise
          .then((collected) => collected.get(hash))
          .finally(() => {
            if (inFlightBlobPromises.get(hash) === perHashPromise) {
              inFlightBlobPromises.delete(hash);
            }
          });
        inFlightBlobPromises.set(hash, perHashPromise);
        waitPromises.push(
          perHashPromise.then((data) => {
            if (data !== undefined) result.set(hash, data);
          }),
        );
      }
    }

    await Promise.all(waitPromises);
    return result;
  };

  /**
   * 响应远端按需快照请求（仅查本地内存与本地盘，不触发远端递归）
   * @param {{source: string, requestId: string, hashes: string[]}} message - 请求消息
   * @returns {Promise<void>}
   */
  const handleRequestBlobs = async (message) => {
    if (
      state !== "joined" ||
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
    if (typeof boardCore.ensureBlobsLoaded === "function") {
      await boardCore.ensureBlobsLoaded(hashes, { remote: false });
    }
    if (state !== "joined") return;
    const blobs = boardCore.blobStore?.exportObjectMap(hashes);
    if (!blobs) return;
    send({
      type: "respond-blobs",
      to: message.source,
      requestId: message.requestId,
      blobs,
    });
  };

  /**
   * 处理远端返回的快照字典并推进在途请求
   * @description 无论原请求是否已超时，所有通过 SHA-256 校验的快照都无条件写入本地 BlobStore；
   * 若为超时后迟到的快照且有新入库项，立即触发局部物化对账补齐先前跳过/挂起的对象。
   * @param {{requestId?: string, blobs?: Record<string, Object>}} message - 响应消息
   * @returns {void}
   */
  const handleRespondBlobs = (message) => {
    if (
      typeof message.requestId !== "string" ||
      !message.blobs ||
      typeof message.blobs !== "object" ||
      Array.isArray(message.blobs)
    ) {
      return;
    }
    const pending = pendingBlobRequests.get(message.requestId);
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
      failedBackfillHashes.clear();
    }
    if (pending) {
      if (pending.missing.size === 0) {
        settleBlobRequest(message.requestId);
      }
      return;
    }
    if (newlyStoredLate > 0 && boardApi.queryOpenMols().length === 0) {
      const result = boardApi.repairStateFromLog();
      if (result.repaired) {
        emitTrace({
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
  };

  const scheduleSend = () => {
    if (sendScheduled) return;
    sendScheduled = true;
    queueMicrotask(() => {
      sendScheduled = false;
      if (outbox.length === 0) return;
      const records = outbox.splice(0);
      send({
        type: "records",
        records,
      });
    });
  };
  /**
   * 发送消息到中继
   * @param {Object} message - 消息体
   * @returns {void}
   */
  const send = (message) => {
    if (ws !== null && ws.readyState === ws.OPEN) {
      if (typeof onTrace === "function") {
        const { tier, summary } = summarizeWireMessage(message);
        emitTrace({
          tier,
          cat: "wire",
          kind: "wire-out",
          level: "INFO",
          data: summary,
        });
      }
      ws.send(JSON.stringify(message));
    }
  };

  /**
   * 发送 awareness 消息（volatile：可丢、不进日志不参与收敛）
   * @param {Object} data - awareness 负载（如 {kind:"cursor", point}、mol-begin/mol-amend 重放）
   * @returns {void}
   */
  const sendAwareness = (data) => {
    send({ type: "awareness", data });
  };

  /**
   * 容忍窗到期的处理：再整理一轮，连续超窗则请求全量
   * @returns {Promise<void>}
   */
  const onWindowElapsed = async () => {
    windowTimer = null;
    const currentIngestor = ingestor;
    if (currentIngestor === null) return;
    try {
      await currentIngestor.drain();
    } catch (error) {
      console.error(
        `[sync] 容忍窗排空失败：${error?.message ?? error}`,
      );
      return;
    }
    if (ingestor !== currentIngestor) return;
    if (currentIngestor.pendingCount === 0) {
      windowsElapsed = 0;
      return;
    }
    windowsElapsed += 1;
    if (windowsElapsed >= maxWindows) {
      windowsElapsed = 0;
      sendRequestInit(localLastSeen());
    }
    scheduleWindow();
  };

  /**
   * 启动容忍窗计时（缓冲非空且未计时才会启动）
   * @returns {void}
   */
  const scheduleWindow = () => {
    if (ingestor === null || ingestor.pendingCount === 0 || windowTimer !== null) return;
    windowTimer = setTimeout(onWindowElapsed, windowMs);
  };

  /**
   * 接入远程记录并维护容忍窗
   * @param {Object[]} records - 远程记录
   * @returns {Promise<void>}
   */
  const ingestRecords = async (records) => {
    const currentIngestor = ingestor;
    if (currentIngestor === null) return;
    for (const record of Array.isArray(records) ? records : []) {
      trackRemoteSource(boardCore, activityChannel, record?.source);
    }
    try {
      await currentIngestor.ingest(records);
    } catch (error) {
      console.error(
        `[sync] 接入远端记录失败：${error?.message ?? error}`,
      );
      return;
    }
    if (ingestor !== currentIngestor) return;
    scheduleWindow();
    if (currentIngestor.pendingCount === 0) {
      windowsElapsed = 0;
      if (windowTimer !== null) {
        clearTimeout(windowTimer);
        windowTimer = null;
      }
    }
  };

  /**
   * 计算本端状态摘要
   * @returns {{logSize: number, logHash: string, historyHash: string, objects: number, stateHash: string, derivedStateHash: string, layerHash: string, derivedLayerHash: string, fullResidency: boolean, openMols: number, groupId: string, viewOperationSetRoot: string}} 摘要
   */
  const localDigest = () => {
    const view = boardApi.queryViewDigest();
    return {
      logSize: log.size,
      logHash: boardApi.queryLogHash(),
      historyHash: boardApi.queryHistoryHash(),
      objects: boardCore.getAllObjects().length,
      stateHash: boardApi.queryStateHash(),
      derivedStateHash: boardApi.queryDerivedStateHash(),
      layerHash: boardApi.queryLayerHash(),
      derivedLayerHash: boardApi.queryDerivedLayerHash(),
      fullResidency: boardCore.isFullResidency(),
      openMols: boardApi.queryOpenMols().length,
      groupId: view.groupId,
      viewOperationSetRoot: view.viewOperationSetRoot,
    };
  };

  /**
   * 调度一次异步缺失快照补拉并在补齐后执行局部物化自愈
   * @param {string} reason - 追踪原因标识
   * @param {Object} [extraTraceData={}] - 额外追踪字段
   * @returns {void}
   */
  const scheduleMissingBlobBackfill = (reason, extraTraceData = {}) => {
    if (
      state !== "joined" ||
      repairingMissingBlobs ||
      typeof boardApi.collectMissingDerivedBlobHashes !== "function" ||
      typeof boardCore.ensureBlobsLoaded !== "function"
    ) {
      return;
    }
    const candidates = boardApi.collectMissingDerivedBlobHashes();
    const toFetch = candidates.filter((hash) => !failedBackfillHashes.has(hash));
    if (toFetch.length === 0) return;
    repairingMissingBlobs = true;
    void boardCore
      .ensureBlobsLoaded(toFetch)
      .then(() => {
        for (const hash of toFetch) {
          if (!boardCore.blobStore?.has(hash)) {
            failedBackfillHashes.add(hash);
          }
        }
        if (state !== "joined" || boardApi.queryOpenMols().length > 0) return;
        const result = boardApi.repairStateFromLog();
        if (result.repaired) {
          emitTrace({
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
        repairingMissingBlobs = false;
        if (state !== "joined" || boardApi.queryOpenMols().length > 0) return;
        const nextMissing = boardApi
          .collectMissingDerivedBlobHashes()
          .filter((hash) => !failedBackfillHashes.has(hash));
        if (nextMissing.length > 0) {
          scheduleMissingBlobBackfill(reason, extraTraceData);
        }
      });
  };

  /**
   * 处理远程摘要：先补共享日志与 DAG，再按当前组和视图根门禁派生及物化修复
   * @param {Object} digest - 远程摘要
   * @returns {void}
   */
  const handleDigest = (digest) => {
    if (!digest || typeof digest.logSize !== "number") return;
    let local = localDigest();
    if (digest.logSize > local.logSize) {
      sendRequestInit(localLastSeen());
      return;
    }
    if (typeof digest.logHash === "string" && digest.logHash !== local.logHash) {
      sendRequestInit(localLastSeen());
      return;
    }
    if (
      typeof digest.historyHash === "string" &&
      digest.logSize === local.logSize &&
      digest.historyHash !== local.historyHash
    ) {
      const result = boardApi.repairHistoryFromLog();
      if (result.repaired) {
        emitTrace({
          tier: TRACE_TIERS.SUMMARY,
          cat: "sync",
          kind: "sync-repair-history",
          level: "WARN",
          data: { remoteHistoryHash: digest.historyHash, localHistoryHash: local.historyHash },
        });
        console.warn("[sync] 检测到历史 DAG 分歧，已从检查点恢复");
      }
      return;
    }
    if (digest.openMols !== 0 || boardApi.queryOpenMols().length > 0) return;
    if (
      typeof digest.viewOperationSetRoot !== "string" ||
      digest.groupId !== local.groupId
    ) {
      return;
    }
    if (digest.viewOperationSetRoot !== local.viewOperationSetRoot) {
      boardApi.rebuildHistoryCursorFromLog();
      local = localDigest();
      if (
        digest.groupId !== local.groupId ||
        digest.viewOperationSetRoot !== local.viewOperationSetRoot
      ) {
        return;
      }
    }
    const hasDerivedState = typeof digest.derivedStateHash === "string";
    const hasDerivedLayer = typeof digest.derivedLayerHash === "string";
    const derivedMismatch =
      (hasDerivedState && digest.derivedStateHash !== local.derivedStateHash) ||
      (hasDerivedLayer && digest.derivedLayerHash !== local.derivedLayerHash);
    if (derivedMismatch) {
      boardApi.rebuildDerivedProjection();
      local = localDigest();
      if (
        (hasDerivedState && digest.derivedStateHash !== local.derivedStateHash) ||
        (hasDerivedLayer && digest.derivedLayerHash !== local.derivedLayerHash)
      ) {
        emitTrace({
          tier: TRACE_TIERS.SUMMARY,
          cat: "sync",
          kind: "sync-derived-mismatch",
          level: "WARN",
          data: {
            remoteState: digest.derivedStateHash,
            localState: local.derivedStateHash,
            remoteLayer: digest.derivedLayerHash,
            localLayer: local.derivedLayerHash,
          },
        });
        console.warn("[sync] 应然投影重建后仍有分歧，跳过本轮物化修复");
        return;
      }
    }
    const stateMismatch =
      hasDerivedState &&
      typeof digest.stateHash === "string" &&
      (digest.stateHash !== local.stateHash || local.stateHash !== local.derivedStateHash);
    const layerMismatch =
      hasDerivedLayer &&
      typeof digest.layerHash === "string" &&
      (digest.layerHash !== local.layerHash || local.layerHash !== local.derivedLayerHash);
    if (!stateMismatch && !layerMismatch) return;
    const missingBlobHashes =
      stateMismatch && typeof boardApi.collectMissingDerivedBlobHashes === "function"
        ? boardApi.collectMissingDerivedBlobHashes()
        : [];
    if (
      missingBlobHashes.length > 0 &&
      typeof boardCore.ensureBlobsLoaded === "function"
    ) {
      scheduleMissingBlobBackfill("digest-blob-backfill", {
        stateMismatch,
        layerMismatch,
      });
      return;
    }
    const result = boardApi.repairStateFromLog();
    if (result.repaired) {
      emitTrace({
        tier: TRACE_TIERS.SUMMARY,
        cat: "sync",
        kind: "sync-repair-state",
        level: "WARN",
        data: {
          fixedIds: result.fixedIds,
          stateMismatch,
          layerMismatch,
        },
      });
      console.warn(`[sync] 检测到物化分歧，已局部自愈（${result.fixedIds.join(", ")}）`);
    }
  };

  /**
   * 本端各来源的最大操作序号（lastSeen 摘要）
   * @returns {Object<string, number>} 来源到最大序号的映射
   */
  const localLastSeen = () => Object.fromEntries(maxSeqBySource(log.toJSON()));

  /**
   * 记录远端分子消息的实际消费水位
   * @param {string} source - 消息来源
   * @param {Object} data - awareness 负载
   * @returns {void}
   */
  const trackRemoteMols = (source, data) => {
    if (data?.kind === "mol-begin" && typeof data.molId === "string") {
      if (typeof data.groupId !== "string" || data.groupId.length === 0) return;
      const key = molMessageKey(source, data.molId);
      if (!remoteMolStates.has(key)) {
        remoteMolStates.set(key, {
          source,
          molId: data.molId,
          seq: 0,
          closed: false,
          groupId: data.groupId,
          baseParentIds: Array.isArray(data.baseParentIds) ? [...data.baseParentIds] : [],
        });
      }
      return;
    }
    if (data?.kind === "mol-amend" && Array.isArray(data.mols)) {
      for (const mol of data.mols) {
        if (typeof mol?.molId !== "string") continue;
        const state = remoteMolStates.get(molMessageKey(source, mol.molId));
        if (!state || state.closed || typeof mol.seq !== "number") continue;
        state.seq = Math.max(state.seq, mol.seq);
      }
      return;
    }
    if (
      (data?.kind === "mol-end" || data?.kind === "mol-abort") &&
      typeof data.molId === "string"
    ) {
      closeRemoteMol(source, data.molId, data);
    }
  };

  /**
   * 合并本地创建分子与已消费的远端预览水位
   * @returns {Object[]} INIT 对账清单
   */
  const openMolsWithPreviews = () => {
    const open = new Map(boardApi.queryOpenMols().map((mol) => [
      molMessageKey(mol.source, mol.molId),
      mol,
    ]));
    for (const state of remoteMolStates.values()) {
      const key = molMessageKey(state.source, state.molId);
      if (!state.closed && !open.has(key)) {
        open.set(key, {
          molId: state.molId,
          source: state.source,
          groupId: state.groupId,
          baseParentIds: [...state.baseParentIds],
          seq: state.seq,
        });
      }
    }
    return [...open.values()];
  };

  /**
   * 合并两次 INIT 水位，任一全量请求优先，其余按来源取较早水位
   * @param {Object<string, number>|undefined} left - 已排队水位
   * @param {Object<string, number>|undefined} right - 新请求水位
   * @returns {Object<string, number>|undefined} 合并后的请求水位
   */
  const mergeRequestInitLastSeen = (left, right) => {
    if (left === undefined || right === undefined) return undefined;
    const merged = new Map(Object.entries(left));
    for (const [source, seq] of Object.entries(right)) {
      merged.set(source, merged.has(source) ? Math.min(merged.get(source), seq) : seq);
    }
    return Object.fromEntries(merged);
  };

  /**
   * 立即发送 request-init 并记录本端发送时间
   * @param {Object<string, number>|undefined} lastSeen - 增量水位；undefined 表示全量
   * @returns {void}
   */
  const sendRequestInitNow = (lastSeen) => {
    lastRequestInitAt = Date.now();
    send({
      type: "request-init",
      ...(lastSeen === undefined ? {} : { lastSeen }),
      openMols: openMolsWithPreviews(),
    });
  };

  /**
   * 发送窗口后的合并 INIT 请求
   * @returns {void}
   */
  const flushRequestInit = () => {
    requestInitTimer = null;
    if (!requestInitQueued) return;
    const lastSeen = queuedRequestInitLastSeen;
    requestInitQueued = false;
    queuedRequestInitLastSeen = undefined;
    if (state === "joined") sendRequestInitNow(lastSeen);
  };

  /**
   * 按 relay 限流合并发送 request-init，窗口内请求保留 trailing 重发
   * @param {Object<string, number>} [lastSeen] - 本端各来源最大序号（缺省为全量请求）
   * @returns {void}
   */
  const sendRequestInit = (lastSeen) => {
    if (state !== "joined") return;
    const elapsed = Date.now() - lastRequestInitAt;
    if (requestInitTimer === null && elapsed >= requestInitMinIntervalMs) {
      sendRequestInitNow(lastSeen);
      return;
    }
    queuedRequestInitLastSeen = requestInitQueued
      ? mergeRequestInitLastSeen(queuedRequestInitLastSeen, lastSeen)
      : lastSeen;
    requestInitQueued = true;
    if (requestInitTimer === null) {
      const remaining = Math.max(0, requestInitMinIntervalMs - elapsed);
      requestInitTimer = setTimeout(
        flushRequestInit,
        remaining + REQUEST_INIT_TRAILING_GRACE_MS,
      );
    }
  };

  /**
   * 历史视图切换后失效旧预览并重新对账在途分子
   * @returns {void}
   */
  const resetHistoryView = () => {
    remoteMolStates.clear();
    onHistoryViewChange?.();
    if (state === "joined") sendRequestInit(localLastSeen());
  };

  /**
   * 按对端未闭合分子清单对账：经 awareness 重放对端缺失的在途分子 begin/amend 段
   * @param {Object[]} [peerMols] - 对端未闭合分子清单（queryOpenMols 形态）
   * @param {string} peerSource - 请求方来源，供旧清单缺省 source 时回退
   * @returns {void}
   *
   * @description
   * 对端清单无此 molId：重发 mol-begin（entries 取 queryMolAmendSince 的返回，含 create 快照）
   * 与全部 amend 段；对端 seq 落后：只补 seq 之后的 amend 段（对端已持 begin，不重发）。
   * 重放经 sendAwareness（与 forwarder 同一发送面），对端走正常 mol-begin/mol-amend 路径消费。
   */
  const reconcileOpenMols = (peerMols, peerSource) => {
    if (!Array.isArray(peerMols)) return;
    const peerSeqByMol = new Map();
    for (const item of peerMols) {
      if (typeof item?.molId === "string" && typeof item?.seq === "number") {
        const itemSource = item.source !== undefined ? item.source : peerSource;
        peerSeqByMol.set(molMessageKey(itemSource, item.molId), item.seq);
      }
    }
    for (const local of boardApi.queryOpenMols()) {
      const peerSeq = peerSeqByMol.get(molMessageKey(local.source, local.molId));
      const payload = boardApi.queryMolAmendSince(local.molId, peerSeq ?? 0);
      if (payload === null) continue;
      if (peerSeq === undefined) {
        sendAwareness({
          kind: "mol-begin",
          molId: payload.molId,
          source: payload.source,
          groupId: payload.groupId,
          baseParentIds: [...payload.baseParentIds],
          entries: payload.entries,
        });
      }
      if (payload.amends.length > 0) {
        sendAwareness({
          kind: "mol-amend",
          mols: payload.amends.map((frame) => ({
            molId: payload.molId,
            source: payload.source,
            groupId: payload.groupId,
            baseParentIds: [...payload.baseParentIds],
            seq: frame.seq,
            entries: frame.entries,
          })),
        });
      }
    }
  };

  /**
   * 按请求方的 lastSeen 过滤缺口记录（无 lastSeen 为全量，向后兼容 INIT）
   * @param {Object<string, number>} [lastSeen] - 请求方各来源最大序号
   * @returns {Object[]} 缺口记录
   */
  const filterGapRecords = (lastSeen) => {
    const all = log.toJSON();
    if (!lastSeen || typeof lastSeen !== "object") return all;
    return all.filter((record) => {
      const parsed = parseOperationId(record.id);
      if (parsed === null) return false;
      return parsed.n > (lastSeen[record.source] ?? 0);
    });
  };

  /**
   * 重广播本端当前活动持有（重连后互斥状态重建）
   * @returns {void}
   *
   * @description
   * 断线时本端持有在对端被 peer-left 清理，重连后按 hold 逐条重发 choose 活动；
   * 对端按来源迁移语义登记，不产生重复持有。
   */
  const rebroadcastLocalActivity = () => {
    for (const hold of boardCore.activeObjectManager.queryLocalActivity()) {
      send({
        type: "aom",
        event: {
          kind: "choose",
          ids: [...hold.ids],
          source,
          time: Date.now(),
          ...(hold.name !== undefined ? { choice: hold.name } : {}),
        },
      });
    }
  };

  /**
   * 处理中继消息
   * @param {Object} message - 已解析消息
   * @returns {void}
   */
  const handleMessage = (message) => {
    if (state === "closed") return;
    switch (message.type) {
      case "joined": {
        if (state !== "connecting") return;
        state = "joined";
        boardCore.setBlobResolver?.(fetchRemoteBlobs);
        const hubLastSeen = message.hub?.lastSeen;
        const localSeen = localLastSeen();
        // 类 git push：将本地有而 Sync Hub 尚缺的离线记录推给中心裸仓
        if (hubLastSeen && typeof hubLastSeen === "object") {
          const toPush = filterGapRecords(hubLastSeen);
          if (toPush.length > 0) {
            send({ type: "records", records: toPush });
          }
        }
        // 类 git pull：Hub 水位领先本端，或房间已有其他在线成员时拉取缺口与在途分子
        const hubAhead =
          hubLastSeen &&
          typeof hubLastSeen === "object" &&
          Object.entries(hubLastSeen).some(
            ([src, seq]) => typeof seq === "number" && seq > (localSeen[src] ?? 0),
          );
        const hasPeers = Array.isArray(message.peers) && message.peers.length > 0;
        if (hubAhead || hasPeers) {
          sendRequestInit(localSeen);
        }
        if (hasPeers) {
          rebroadcastLocalActivity();
        }
        if (digestTimer !== null) clearInterval(digestTimer);
        digestTimer = setInterval(() => {
          send({ type: "digest", digest: localDigest() });
        }, digestIntervalMs);
        return;
      }
      case "peer-joined":
        // 同 source 新会话不得继承旧连接残留的活动锁与预览状态
        failedBackfillHashes.clear();
        clearRemoteMolsForSource(message.source);
        resetRemoteSource(boardCore, boardApi, message.source);
        onAwareness?.({ source: message.source, data: { kind: "peer-reset" } });
        sendRequestInit(localLastSeen());
        rebroadcastLocalActivity();
        return;
      case "peer-left":
        clearRemoteMolsForSource(message.source);
        releaseRemoteSource(boardCore, boardApi, activityChannel, message.source);
        onAwareness?.({ source: message.source, data: { kind: "peer-left" } });
        return;
      case "records":
        ingestBlobs(message.blobs);
        void ingestRecords(message.records);
        return;
      case "aom":
        trackRemoteSource(boardCore, activityChannel, message.source);
        boardApi.applyRemoteActivity(message.event, message.source);
        return;
      case "awareness":
        // volatile 通道：转发给宿主，不进日志不参与收敛
        trackRemoteMols(message.source, message.data);
        onAwareness?.({ source: message.source, data: message.data });
        return;
      case "request-init": {
        // 对账先于缺口响应：增量请求无缺口时的降噪早退不能跳过 amend 重放。
        // 只在 request-init 上对账：握手双方都会发 request-init（joined/peer-joined），
        // 单向覆盖已完备；respond-init 的 openMols 仅供协议完备，不再对账（避免同一清单触发重复重放）。
        reconcileOpenMols(message.openMols, message.source);
        // Sync Hub 已单跳回答薄日志缺口时，各在线端不再重复发送 respond-init（消除 N 倍广播放大）
        if (message.recordsHandledByHub === true) return;
        const records = filterGapRecords(message.lastSeen);
        // 增量请求无缺口时不回应（降噪）；全量请求（无 lastSeen）总是回应
        if (message.lastSeen && records.length === 0) return;
        send({
          type: "respond-init",
          to: message.source,
          records,
          openMols: openMolsWithPreviews(),
        });
        return;
      }
      case "respond-init":
        ingestBlobs(message.blobs);
        void ingestRecords(message.records);
        return;
      case "request-blobs":
        void handleRequestBlobs(message);
        return;
      case "respond-blobs":
        handleRespondBlobs(message);
        return;
      case "digest":
        handleDigest(message.digest);
        return;
      default:
        return;
    }
  };

  return {
    /**
     * 当前状态
     * @type {"closed"|"connecting"|"joined"}
     */
    get state() {
      return state;
    },

    /**
     * 待接入缓冲中的记录数（测试观测用）
     * @type {number}
     */
    get pendingCount() {
      return ingestor?.pendingCount ?? 0;
    },

    /**
     * 连接并加入房间；joined 后兑现
     * @returns {Promise<void>}
     *
     * @description
     * 一个协调器实例只允许一次连接会话；断线、连接失败或 close 后再调用会拒绝，
     * 需要重新连接时由宿主创建新实例。连接失败会自动清理订阅、定时器与 ingestor。
     */
    connect() {
      if (state !== "closed") {
        return Promise.reject(new Error("协调器已连接"));
      }
      if (instanceUsed) {
        return Promise.reject(new Error("协调器实例不可重连，请创建新实例"));
      }
      instanceUsed = true;
      state = "connecting";
      unsubscribeAppend = log.onAppend((record) => {
        if (state === "joined" && !boardCore.lazyRemoteBlobs) {
          queueMicrotask(() => {
            if (state !== "joined" || boardCore.lazyRemoteBlobs) return;
            scheduleMissingBlobBackfill("log-append-blob-backfill");
          });
        }
        // 只广播本端产生的记录；远程应用的记录不回环
        if (record.source !== source) return;
        outbox.push(record);
        scheduleSend();
      });
      unsubscribeActivity = boardCore.activityEventBus.on("activity", (event) => {
        send({ type: "aom", event });
      });
      unsubscribeHistoryView = boardCore.activityEventBus.on(
        "history-view-changed",
        resetHistoryView,
      );
      ingestor = createRemoteRecordIngestor({
        boardCore,
        boardApi,
        onReject: (error, record) => {
          emitTrace({
            tier: TRACE_TIERS.SUMMARY,
            cat: "sync",
            kind: "sync-record-rejected",
            level: "WARN",
            data: { recordId: record?.id ?? null, message: error?.message ?? String(error) },
          });
          console.warn(`[sync] 隔离无法接入的记录 ${record.id}：${error.message}`);
        },
        onApplied: (records) => {
          for (const record of records) {
            if (typeof record.molId === "string") closeRemoteMol(record.source, record.molId);
          }
          onRecordsApplied?.(records);
        },
      });

      return new Promise((resolve, reject) => {
        const pending = { resolve, reject, settled: false, timer: null };
        pendingConnect = pending;
        let socket;
        try {
          socket = new WebSocketImpl(url);
        } catch (error) {
          failConnect(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        ws = socket;
        pending.timer = setTimeout(() => {
          if (socket !== ws) return;
          // 对端无响应（如死地址无 RST 的挂起）：清理会话并按超时拒绝
          failConnect(new Error(`中继连接超时：${url}`));
        }, connectTimeoutMs);
        socket.addEventListener("open", () => {
          if (socket !== ws) return;
          send({ type: "join", boardId, source });
        });
        socket.addEventListener("message", (event) => {
          if (socket !== ws || state === "closed") return;
          let message;
          try {
            message = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (message === null || typeof message !== "object" || Array.isArray(message)) {
            return;
          }
          if (typeof onTrace === "function") {
            const { tier, summary } = summarizeWireMessage(message);
            emitTrace({
              tier,
              cat: "wire",
              kind: "wire-in",
              level: "INFO",
              data: summary,
            });
          }
          handleMessage(message);
          if (message.type === "joined") {
            settlePendingConnect("resolve");
          }
        });
        socket.addEventListener("error", () => {
          if (socket !== ws) return;
          if (state === "connecting") {
            failConnect(new Error(`中继连接失败：${url}`));
          }
        });
        socket.addEventListener("close", () => {
          onSocketClosed(socket);
        });
      });
    },

    /**
     * 发送 awareness 消息（volatile：可丢、不进日志不参与收敛）
     * @param {Object} data - awareness 负载（如 {kind:"cursor", point}）
     * @returns {void}
     */
    sendAwareness(data) {
      sendAwareness(data);
    },

    /**
     * 显式转发一批操作记录到房间（协作桥接：本端经其它通道接入的远端记录原样广播）
     * @param {Object[]} records - 操作记录数组
     * @returns {void}
     */
    sendRecords(records) {
      if (!Array.isArray(records) || records.length === 0) return;
      send({
        type: "records",
        records,
      });
    },

    /**
     * 断开连接并停止全部定时器与订阅；实例随后退役，不可再次 connect
     * @returns {Promise<void>} 关闭完成
     */
    close() {
      if (closePromise !== null) return closePromise;
      closePromise = (async () => {
        instanceUsed = true;
        closedByUser = true;
        releaseRemoteChannel(boardCore, boardApi, activityChannel);
        const socket = ws;
        ws = null;
        state = "closed";
        cleanup();
        settlePendingConnect("reject", new Error("协调器已关闭"));
        // readyState 3 = CLOSED；实例常量（socket.CLOSED）在 undici 上不存在，用数值
        if (socket !== null && socket.readyState !== 3) {
          await new Promise((resolve) => {
            // undici 在连接失败的套接字上不发 close 事件：以短超时兜底
            const timer = setTimeout(resolve, 100);
            socket.addEventListener(
              "close",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
            try {
              socket.close();
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });
        }
      })();
      return closePromise;
    },
  };
}

export { createNetworkCoordinator };
