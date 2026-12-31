/**
 * @file 网络协调器
 * @description
 * BoardApi 的同步宿主效应解释器外壳：持有 WebSocket、定时器与 BoardApi 句柄，
 * 将协议状态转移委托给 sync-protocol 纯内核，将快照按需交换委托给 BlobExchangeClient。
 * @module host/sync/network-coordinator
 * @author Zhou Chenyu
 */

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
import {
  createSyncProtocolState,
  toPublicCoordinatorState,
  transitionConnect,
  transitionJoined,
  transitionRetire,
  filterGapRecords,
  planRequestInit,
  flushQueuedRequestInit,
  stepWindowElapsed,
  resetWindowElapsed,
  decideDigestLogStep,
  decideDigestViewStep,
  hasDerivedProjectionMismatch,
  decideDigestMaterializationStep,
  isHubAheadOfLocal,
  closeRemoteMolState,
  clearRemoteMolStatesForSource,
  applyRemoteMolAwareness,
  buildOpenMolsWithPreviews,
  planOpenMolReconciliation,
} from "./sync-protocol.js";
import {
  DEFAULT_BLOB_REQUEST_TIMEOUT_MS,
  BlobExchangeClient,
} from "./blob-exchange-client.js";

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
 * @param {number} [options.connectTimeoutMs=3000] - 连接超时（毫秒）；地址无响应时按超时拒绝
 * @param {number} [options.blobRequestTimeoutMs=5000] - 按需 blob 请求超时（毫秒）
 * @param {Function} [options.WebSocketImpl] - WebSocket 实现（默认全局实现）
 * @param {Function} [options.onAwareness] - awareness 消息回调（{source, data}；peer-left / peer-reset 时 data 为对应 kind）
 * @param {Function} [options.onRecordsApplied] - 远端记录实际接入权威日志后的回调
 * @param {Function} [options.onHistoryViewChange] - 实际历史视图切换后的回调
 * @param {Function} [options.onDisconnect] - 非主动断开回调（宿主据此自动重连；主动 close 不触发；重连须新建协调器实例）
 * @param {(event: Object) => void} [options.onTrace] - 可选调试轨迹事件回调
 * @returns {Object} 协调器句柄
 *
 * @description
 * 每个协调器实例只服务一次连接会话：断线、连接失败或 close 后进入永久 retired 态，
 * 宿主重连须重建实例。所有协议决策由 sync-protocol 纯函数产出，本模块作为唯一持有
 * WebSocket / 定时器 / BoardApi 句柄的效应解释器顺序执行。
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

  /** @type {Object} 本协调器独立的远程活动通道标识 */
  const activityChannel = {};
  /** @type {Map<string, Object>} 本通道已消费的远端分子预览水位 */
  const remoteMolStates = new Map();
  /** @type {Object} 纯协议状态（phase: "idle"|"connecting"|"joined"|"retired"） */
  let protocolState = createSyncProtocolState();
  /** @type {ReturnType<typeof createRemoteRecordIngestor>|null} */
  let ingestor = null;
  /** @type {WebSocket|null} */
  let ws = null;
  /** @type {{resolve: Function, reject: Function, settled: boolean, timer: ReturnType<typeof setTimeout>|null}|null} */
  let pendingConnect = null;
  /** @type {Promise<void>|null} */
  let closePromise = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let windowTimer = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let digestTimer = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let requestInitTimer = null;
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
   * @param {Object} data - awareness 负载
   * @returns {void}
   */
  const sendAwareness = (data) => {
    send({ type: "awareness", data });
  };

  /** @type {BlobExchangeClient} 按需快照交换与缺失快照补拉子管理器 */
  const blobClient = new BlobExchangeClient({
    boardCore,
    boardApi,
    source,
    isJoined: () => protocolState.phase === "joined",
    send,
    emitTrace,
    requestTimeoutMs: blobRequestTimeoutMs,
  });

  /**
   * 本端各来源的最大操作序号（lastSeen 摘要）
   * @returns {Object<string, number>} 来源到最大序号的映射
   */
  const localLastSeen = () => Object.fromEntries(maxSeqBySource(log.toJSON()));

  /**
   * 计算本端状态摘要
   * @returns {Object} 状态摘要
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
   * 解释执行纯协议内核产出的 request-init 效应清单
   * @param {Object[]} effects - 效应列表
   * @returns {void}
   */
  const executeRequestInitEffects = (effects) => {
    for (const effect of effects) {
      if (effect.type === "SEND_REQUEST_INIT") {
        send({
          type: "request-init",
          ...(effect.lastSeen === undefined ? {} : { lastSeen: effect.lastSeen }),
          openMols: buildOpenMolsWithPreviews(boardApi.queryOpenMols(), remoteMolStates),
        });
      } else if (effect.type === "SCHEDULE_REQUEST_INIT_TIMER") {
        requestInitTimer = setTimeout(() => {
          requestInitTimer = null;
          const flushed = flushQueuedRequestInit(protocolState, Date.now());
          protocolState = flushed.state;
          executeRequestInitEffects(flushed.effects);
        }, effect.delayMs);
      }
    }
  };

  /**
   * 按 relay 限流合并发送 request-init，窗口内请求保留 trailing 重发
   * @param {Object<string, number>} [lastSeen] - 本端各来源最大序号（缺省为全量请求）
   * @returns {void}
   */
  const sendRequestInit = (lastSeen) => {
    const next = planRequestInit(protocolState, {
      lastSeen,
      now: Date.now(),
      minIntervalMs: requestInitMinIntervalMs,
      hasPendingTimer: requestInitTimer !== null,
    });
    protocolState = next.state;
    executeRequestInitEffects(next.effects);
  };

  /**
   * 清理全部订阅、定时器与会话内缓冲（断线、连接失败与主动关闭共用）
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
    outbox.length = 0;
    remoteMolStates.clear();
    blobClient.close();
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
   * 连接阶段失败：退役会话、清理资源、关闭套接字并拒绝 connect Promise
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
    const retired = transitionRetire(protocolState, "connect-failed");
    protocolState = retired.state;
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
   * 处理套接字断开：退役会话、清理本地状态与远程选择登记，非主动关闭时通知宿主
   * @param {WebSocket} socket - 触发断开事件的套接字
   * @returns {void}
   */
  const onSocketClosed = (socket) => {
    if (socket !== ws) return;
    const retired = transitionRetire(protocolState, "disconnected");
    protocolState = retired.state;
    ws = null;
    cleanup();
    if (retired.wasJoined) {
      releaseRemoteChannel(boardCore, boardApi, activityChannel);
    }
    if (retired.wasConnecting) {
      settlePendingConnect("reject", new Error(`中继连接已关闭：${url}`));
    }
    if (retired.shouldNotifyDisconnect) {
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
   */
  const scheduleSend = () => {
    if (sendScheduled) return;
    sendScheduled = true;
    queueMicrotask(() => {
      sendScheduled = false;
      if (outbox.length === 0) return;
      const records = outbox.splice(0);
      send({ type: "records", records });
    });
  };

  /**
   * 容忍窗到期的处理：再整理一轮，连续超窗则请求增量 INIT
   * @returns {Promise<void>}
   */
  const onWindowElapsed = async () => {
    windowTimer = null;
    const currentIngestor = ingestor;
    if (currentIngestor === null) return;
    try {
      await currentIngestor.drain();
    } catch (error) {
      console.error(`[sync] 容忍窗排空失败：${error?.message ?? error}`);
      return;
    }
    if (ingestor !== currentIngestor) return;
    const step = stepWindowElapsed(protocolState, {
      pendingCount: currentIngestor.pendingCount,
      maxWindows,
    });
    protocolState = step.state;
    if (step.shouldRequestInit) {
      sendRequestInit(localLastSeen());
    }
    if (step.shouldReschedule) {
      scheduleWindow();
    }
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
      console.error(`[sync] 接入远端记录失败：${error?.message ?? error}`);
      return;
    }
    if (ingestor !== currentIngestor) return;
    scheduleWindow();
    if (currentIngestor.pendingCount === 0) {
      protocolState = resetWindowElapsed(protocolState);
      if (windowTimer !== null) {
        clearTimeout(windowTimer);
        windowTimer = null;
      }
    }
  };

  /**
   * 处理远程摘要：由 sync-protocol 纯决策函数分阶段裁决并执行对应修复效应
   * @param {Object} digest - 远程摘要
   * @returns {void}
   */
  const handleDigest = (digest) => {
    let local = localDigest();
    const logStep = decideDigestLogStep(digest, local);
    if (logStep === "noop") return;
    if (logStep === "request-init") {
      sendRequestInit(localLastSeen());
      return;
    }
    if (logStep === "repair-history") {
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

    const viewStep = decideDigestViewStep(digest, local, boardApi.queryOpenMols().length);
    if (viewStep === "noop") return;
    if (viewStep === "rebuild-cursor") {
      boardApi.rebuildHistoryCursorFromLog();
      local = localDigest();
      if (decideDigestViewStep(digest, local, 0) !== "proceed-derived") {
        return;
      }
    }

    if (hasDerivedProjectionMismatch(digest, local)) {
      boardApi.rebuildDerivedProjection();
      local = localDigest();
      if (hasDerivedProjectionMismatch(digest, local)) {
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

    const previewStep = decideDigestMaterializationStep(digest, local, {
      hasMissingBlobs: false,
    });
    if (previewStep.action === "noop") return;
    const hasMissingBlobs =
      previewStep.stateMismatch &&
      typeof boardApi.collectMissingDerivedBlobHashes === "function" &&
      typeof boardCore.ensureBlobsLoaded === "function" &&
      boardApi.collectMissingDerivedBlobHashes().length > 0;
    const matStep = decideDigestMaterializationStep(digest, local, { hasMissingBlobs });
    if (matStep.action === "backfill-blobs") {
      blobClient.scheduleMissingBlobBackfill("digest-blob-backfill", {
        stateMismatch: matStep.stateMismatch,
        layerMismatch: matStep.layerMismatch,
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
          stateMismatch: matStep.stateMismatch,
          layerMismatch: matStep.layerMismatch,
        },
      });
      console.warn(`[sync] 检测到物化分歧，已局部自愈（${result.fixedIds.join(", ")}）`);
    }
  };

  /**
   * 历史视图切换后失效旧预览并重新对账在途分子
   * @returns {void}
   */
  const resetHistoryView = () => {
    remoteMolStates.clear();
    onHistoryViewChange?.();
    if (protocolState.phase === "joined") sendRequestInit(localLastSeen());
  };

  /**
   * 重广播本端当前活动持有（重连后互斥状态重建）
   * @returns {void}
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
    if (protocolState.phase === "idle" || protocolState.phase === "retired") return;
    switch (message.type) {
      case "joined": {
        const joined = transitionJoined(protocolState);
        if (!joined.accepted) return;
        protocolState = joined.state;
        blobClient.installResolver();
        const hubLastSeen = message.hub?.lastSeen;
        const localSeen = localLastSeen();
        if (hubLastSeen && typeof hubLastSeen === "object") {
          const toPush = filterGapRecords(log.toJSON(), hubLastSeen);
          if (toPush.length > 0) {
            send({ type: "records", records: toPush });
          }
        }
        const hasPeers = Array.isArray(message.peers) && message.peers.length > 0;
        if (isHubAheadOfLocal(hubLastSeen, localSeen) || hasPeers) {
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
        blobClient.resetFailedBackfill();
        clearRemoteMolStatesForSource(remoteMolStates, message.source);
        resetRemoteSource(boardCore, boardApi, message.source);
        onAwareness?.({ source: message.source, data: { kind: "peer-reset" } });
        sendRequestInit(localLastSeen());
        rebroadcastLocalActivity();
        return;
      case "peer-left":
        clearRemoteMolStatesForSource(remoteMolStates, message.source);
        releaseRemoteSource(boardCore, boardApi, activityChannel, message.source);
        onAwareness?.({ source: message.source, data: { kind: "peer-left" } });
        return;
      case "records":
        blobClient.ingestBlobs(message.blobs);
        void ingestRecords(message.records);
        return;
      case "aom":
        trackRemoteSource(boardCore, activityChannel, message.source);
        boardApi.applyRemoteActivity(message.event, message.source);
        return;
      case "awareness":
        applyRemoteMolAwareness(remoteMolStates, message.source, message.data);
        onAwareness?.({ source: message.source, data: message.data });
        return;
      case "request-init": {
        const replays = planOpenMolReconciliation(
          message.openMols,
          message.source,
          boardApi.queryOpenMols(),
          (molId, sinceSeq) => boardApi.queryMolAmendSince(molId, sinceSeq),
        );
        for (const payload of replays) {
          sendAwareness(payload);
        }
        if (message.recordsHandledByHub === true) return;
        const records = filterGapRecords(log.toJSON(), message.lastSeen);
        if (message.lastSeen && records.length === 0) return;
        send({
          type: "respond-init",
          to: message.source,
          records,
          openMols: buildOpenMolsWithPreviews(boardApi.queryOpenMols(), remoteMolStates),
        });
        return;
      }
      case "respond-init":
        blobClient.ingestBlobs(message.blobs);
        void ingestRecords(message.records);
        return;
      case "request-blobs":
        void blobClient.handleRequestBlobs(message);
        return;
      case "respond-blobs":
        blobClient.handleRespondBlobs(message);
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
     * 当前状态（对外保持 closed / connecting / joined 契约）
     * @type {"closed"|"connecting"|"joined"}
     */
    get state() {
      return toPublicCoordinatorState(protocolState.phase);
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
     */
    connect() {
      const next = transitionConnect(protocolState);
      if (!next.ok) {
        return Promise.reject(new Error(next.error));
      }
      protocolState = next.state;
      unsubscribeAppend = log.onAppend((record) => {
        if (protocolState.phase === "joined" && !boardCore.lazyRemoteBlobs) {
          queueMicrotask(() => {
            if (protocolState.phase !== "joined" || boardCore.lazyRemoteBlobs) return;
            blobClient.scheduleMissingBlobBackfill("log-append-blob-backfill");
          });
        }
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
            if (typeof record.molId === "string") {
              closeRemoteMolState(remoteMolStates, record.source, record.molId);
            }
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
          failConnect(new Error(`中继连接超时：${url}`));
        }, connectTimeoutMs);
        socket.addEventListener("open", () => {
          if (socket !== ws) return;
          send({ type: "join", boardId, source });
        });
        socket.addEventListener("message", (event) => {
          if (socket !== ws || protocolState.phase === "retired") return;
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
          if (protocolState.phase === "connecting") {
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
     * @param {Object} data - awareness 负载
     * @returns {void}
     */
    sendAwareness(data) {
      sendAwareness(data);
    },

    /**
     * 显式转发一批操作记录到房间
     * @param {Object[]} records - 操作记录数组
     * @returns {void}
     */
    sendRecords(records) {
      if (!Array.isArray(records) || records.length === 0) return;
      send({ type: "records", records });
    },

    /**
     * 断开连接并停止全部定时器与订阅；实例随后退役，不可再次 connect
     * @returns {Promise<void>} 关闭完成
     */
    close() {
      if (closePromise !== null) return closePromise;
      closePromise = (async () => {
        releaseRemoteChannel(boardCore, boardApi, activityChannel);
        const socket = ws;
        ws = null;
        const retired = transitionRetire(protocolState, "user-closed");
        protocolState = retired.state;
        cleanup();
        settlePendingConnect("reject", new Error("协调器已关闭"));
        if (socket !== null && socket.readyState !== 3) {
          await new Promise((resolve) => {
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
