/**
 * @file 同步协议纯状态机与决策内核
 * @description
 * 封装网络协调器的纯协议逻辑：4 态会话生命周期、request-init 节流合并、
 * digest 分歧决策、容忍窗计数转移以及远端分子水位与 INIT 对账规划。
 * 本模块不持有任何 WebSocket、定时器或 BoardCore 可变引用。
 * @module host/sync/sync-protocol
 * @author Zhou Chenyu
 */

import { parseOperationId } from "../../kernel/hit/operation.js";

/**
 * INIT trailing 的 relay 接收与处理宽限（毫秒）
 * @type {number}
 */
const REQUEST_INIT_TRAILING_GRACE_MS = 50;

/**
 * 远端分子预览水位表容量上限
 * @type {number}
 */
const MAX_REMOTE_MOL_STATES = 1000;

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
 * 创建初始同步协议状态
 * @returns {Object} 协议状态（phase 为 "idle"）
 */
function createSyncProtocolState() {
  return {
    phase: "idle",
    retireReason: null,
    windowsElapsed: 0,
    requestInit: {
      lastSentAt: -Infinity,
      queued: false,
      queuedLastSeen: undefined,
    },
  };
}

/**
 * 将内部 4 态投影为对外兼容的 3 态字符串
 * @param {"idle"|"connecting"|"joined"|"retired"} phase - 内部状态阶段
 * @returns {"closed"|"connecting"|"joined"} 对外状态
 */
function toPublicCoordinatorState(phase) {
  if (phase === "connecting" || phase === "joined") return phase;
  return "closed";
}

/**
 * 尝试从 idle 转移到 connecting
 * @param {Object} state - 当前协议状态
 * @returns {{ ok: true, state: Object } | { ok: false, error: string }} 转移结果
 */
function transitionConnect(state) {
  if (state.phase === "connecting" || state.phase === "joined") {
    return { ok: false, error: "协调器已连接" };
  }
  if (state.phase === "retired") {
    return { ok: false, error: "协调器实例不可重连，请创建新实例" };
  }
  return {
    ok: true,
    state: {
      ...state,
      phase: "connecting",
    },
  };
}

/**
 * 尝试从 connecting 转移到 joined
 * @param {Object} state - 当前协议状态
 * @returns {{ accepted: boolean, state: Object }} 转移结果
 */
function transitionJoined(state) {
  if (state.phase !== "connecting") {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      phase: "joined",
    },
  };
}

/**
 * 转移到永久退役态 retired 并计算对应副作用意图
 * @param {Object} state - 当前协议状态
 * @param {"user-closed"|"connect-failed"|"disconnected"} reason - 退役原因
 * @returns {{ state: Object, wasJoined: boolean, wasConnecting: boolean, shouldNotifyDisconnect: boolean }} 转移结果
 */
function transitionRetire(state, reason) {
  const wasJoined = state.phase === "joined";
  const wasConnecting = state.phase === "connecting";
  const nextState = {
    phase: "retired",
    retireReason: state.retireReason ?? reason,
    windowsElapsed: 0,
    requestInit: {
      lastSentAt: -Infinity,
      queued: false,
      queuedLastSeen: undefined,
    },
  };
  return {
    state: nextState,
    wasJoined,
    wasConnecting,
    shouldNotifyDisconnect: wasJoined && reason === "disconnected",
  };
}

/**
 * 合并两次 INIT 水位，任一全量请求优先，其余按来源取较早水位
 * @param {Object<string, number>|undefined} left - 已排队水位
 * @param {Object<string, number>|undefined} right - 新请求水位
 * @returns {Object<string, number>|undefined} 合并后的请求水位
 */
function mergeRequestInitLastSeen(left, right) {
  if (left === undefined || right === undefined) return undefined;
  const merged = new Map(Object.entries(left));
  for (const [src, seq] of Object.entries(right)) {
    merged.set(src, merged.has(src) ? Math.min(merged.get(src), seq) : seq);
  }
  return Object.fromEntries(merged);
}

/**
 * 按请求方的 lastSeen 过滤缺口记录（无 lastSeen 为全量，向后兼容 INIT）
 * @param {Object[]} allRecords - 本端全量操作记录
 * @param {Object<string, number>} [lastSeen] - 请求方各来源最大序号
 * @returns {Object[]} 缺口记录
 */
function filterGapRecords(allRecords, lastSeen) {
  if (!lastSeen || typeof lastSeen !== "object") return allRecords;
  return allRecords.filter((record) => {
    const parsed = parseOperationId(record.id);
    if (parsed === null) return false;
    return parsed.n > (lastSeen[record.source] ?? 0);
  });
}

/**
 * 规划一次 request-init 发送（按最小间隔限流，窗口内合并并保留 trailing 定时器）
 * @param {Object} state - 当前协议状态
 * @param {Object} params - 规划参数
 * @param {Object<string, number>|undefined} params.lastSeen - 请求水位；undefined 表示全量
 * @param {number} params.now - 当前时间戳（毫秒）
 * @param {number} params.minIntervalMs - 最小发送间隔（毫秒）
 * @param {boolean} params.hasPendingTimer - 宿主当前是否已有活跃 trailing 定时器
 * @param {number} [params.graceMs=REQUEST_INIT_TRAILING_GRACE_MS] - trailing 宽限（毫秒）
 * @returns {{ state: Object, effects: Object[] }} 下一状态与效应清单
 */
function planRequestInit(
  state,
  {
    lastSeen,
    now,
    minIntervalMs,
    hasPendingTimer,
    graceMs = REQUEST_INIT_TRAILING_GRACE_MS,
  },
) {
  if (state.phase !== "joined") {
    return { state, effects: [] };
  }
  const req = state.requestInit;
  const elapsed = now - req.lastSentAt;
  if (!hasPendingTimer && elapsed >= minIntervalMs) {
    return {
      state: {
        ...state,
        requestInit: {
          ...req,
          lastSentAt: now,
        },
      },
      effects: [{ type: "SEND_REQUEST_INIT", lastSeen }],
    };
  }
  const queuedLastSeen = req.queued
    ? mergeRequestInitLastSeen(req.queuedLastSeen, lastSeen)
    : lastSeen;
  const nextState = {
    ...state,
    requestInit: {
      ...req,
      queued: true,
      queuedLastSeen,
    },
  };
  if (hasPendingTimer) {
    return { state: nextState, effects: [] };
  }
  const remaining = Math.max(0, minIntervalMs - elapsed);
  return {
    state: nextState,
    effects: [{ type: "SCHEDULE_REQUEST_INIT_TIMER", delayMs: remaining + graceMs }],
  };
}

/**
 * 冲刷窗口到期后排队的合并 request-init 请求
 * @param {Object} state - 当前协议状态
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {{ state: Object, effects: Object[] }} 下一状态与效应清单
 */
function flushQueuedRequestInit(state, now) {
  const req = state.requestInit;
  if (!req.queued) {
    return { state, effects: [] };
  }
  const lastSeen = req.queuedLastSeen;
  if (state.phase !== "joined") {
    return {
      state: {
        ...state,
        requestInit: {
          ...req,
          queued: false,
          queuedLastSeen: undefined,
        },
      },
      effects: [],
    };
  }
  return {
    state: {
      ...state,
      requestInit: {
        lastSentAt: now,
        queued: false,
        queuedLastSeen: undefined,
      },
    },
    effects: [{ type: "SEND_REQUEST_INIT", lastSeen }],
  };
}

/**
 * 推进延迟容忍窗计数：连续超窗时触发增量 INIT 请求并归零计数
 * @param {Object} state - 当前协议状态
 * @param {{ pendingCount: number, maxWindows: number }} params - 窗口状态参数
 * @returns {{ state: Object, shouldRequestInit: boolean, shouldReschedule: boolean }} 转移结果
 */
function stepWindowElapsed(state, { pendingCount, maxWindows }) {
  if (pendingCount === 0) {
    return {
      state: { ...state, windowsElapsed: 0 },
      shouldRequestInit: false,
      shouldReschedule: false,
    };
  }
  const nextCount = state.windowsElapsed + 1;
  if (nextCount >= maxWindows) {
    return {
      state: { ...state, windowsElapsed: 0 },
      shouldRequestInit: true,
      shouldReschedule: true,
    };
  }
  return {
    state: { ...state, windowsElapsed: nextCount },
    shouldRequestInit: false,
    shouldReschedule: true,
  };
}

/**
 * 重置容忍窗计数（待接入缓冲排空时调用）
 * @param {Object} state - 当前协议状态
 * @returns {Object} 更新后的协议状态
 */
function resetWindowElapsed(state) {
  if (state.windowsElapsed === 0) return state;
  return { ...state, windowsElapsed: 0 };
}

/**
 * Digest 阶段一决策：判断日志缺口与历史 DAG 分歧
 * @param {Object} remoteDigest - 远端摘要
 * @param {Object} localDigest - 本端摘要
 * @returns {"noop"|"request-init"|"repair-history"|"proceed-view"} 决策结果
 */
function decideDigestLogStep(remoteDigest, localDigest) {
  if (!remoteDigest || typeof remoteDigest.logSize !== "number") {
    return "noop";
  }
  if (remoteDigest.logSize > localDigest.logSize) {
    return "request-init";
  }
  if (
    typeof remoteDigest.logHash === "string" &&
    remoteDigest.logHash !== localDigest.logHash
  ) {
    return "request-init";
  }
  if (
    typeof remoteDigest.historyHash === "string" &&
    remoteDigest.logSize === localDigest.logSize &&
    remoteDigest.historyHash !== localDigest.historyHash
  ) {
    return "repair-history";
  }
  return "proceed-view";
}

/**
 * Digest 阶段二决策：按 openMols、groupId 与 viewOperationSetRoot 门禁
 * @param {Object} remoteDigest - 远端摘要
 * @param {Object} localDigest - 本端摘要
 * @param {number} localOpenMolCount - 本端在途分子数
 * @returns {"noop"|"rebuild-cursor"|"proceed-derived"} 决策结果
 */
function decideDigestViewStep(remoteDigest, localDigest, localOpenMolCount) {
  if (remoteDigest.openMols !== 0 || localOpenMolCount > 0) {
    return "noop";
  }
  if (
    typeof remoteDigest.viewOperationSetRoot !== "string" ||
    remoteDigest.groupId !== localDigest.groupId
  ) {
    return "noop";
  }
  if (remoteDigest.viewOperationSetRoot !== localDigest.viewOperationSetRoot) {
    return "rebuild-cursor";
  }
  return "proceed-derived";
}

/**
 * 判断远端与本端应然投影是否存在分歧
 * @param {Object} remoteDigest - 远端摘要
 * @param {Object} localDigest - 本端摘要
 * @returns {boolean} 是否存在应然分歧
 */
function hasDerivedProjectionMismatch(remoteDigest, localDigest) {
  const hasDerivedState = typeof remoteDigest.derivedStateHash === "string";
  const hasDerivedLayer = typeof remoteDigest.derivedLayerHash === "string";
  return (
    (hasDerivedState && remoteDigest.derivedStateHash !== localDigest.derivedStateHash) ||
    (hasDerivedLayer && remoteDigest.derivedLayerHash !== localDigest.derivedLayerHash)
  );
}

/**
 * Digest 阶段三决策：判定物化状态与层序分歧及修复动作
 * @param {Object} remoteDigest - 远端摘要
 * @param {Object} localDigest - 本端摘要
 * @param {{ hasMissingBlobs: boolean }} options - 缺失快照信息
 * @returns {{ action: "noop"|"backfill-blobs"|"repair-state", stateMismatch: boolean, layerMismatch: boolean }} 决策结果
 */
function decideDigestMaterializationStep(remoteDigest, localDigest, { hasMissingBlobs }) {
  const hasDerivedState = typeof remoteDigest.derivedStateHash === "string";
  const hasDerivedLayer = typeof remoteDigest.derivedLayerHash === "string";
  const stateMismatch =
    hasDerivedState &&
    typeof remoteDigest.stateHash === "string" &&
    (remoteDigest.stateHash !== localDigest.stateHash ||
      localDigest.stateHash !== localDigest.derivedStateHash);
  const layerMismatch =
    hasDerivedLayer &&
    typeof remoteDigest.layerHash === "string" &&
    (remoteDigest.layerHash !== localDigest.layerHash ||
      localDigest.layerHash !== localDigest.derivedLayerHash);
  if (!stateMismatch && !layerMismatch) {
    return { action: "noop", stateMismatch: false, layerMismatch: false };
  }
  if (stateMismatch && hasMissingBlobs) {
    return { action: "backfill-blobs", stateMismatch, layerMismatch };
  }
  return { action: "repair-state", stateMismatch, layerMismatch };
}

/**
 * 判断 Sync Hub 水位是否领先本端
 * @param {Object<string, number>|undefined} hubLastSeen - Hub 各来源最大序号
 * @param {Object<string, number>} localLastSeen - 本端各来源最大序号
 * @returns {boolean} Hub 是否领先
 */
function isHubAheadOfLocal(hubLastSeen, localLastSeen) {
  if (!hubLastSeen || typeof hubLastSeen !== "object") return false;
  return Object.entries(hubLastSeen).some(
    ([src, seq]) => typeof seq === "number" && seq > (localLastSeen[src] ?? 0),
  );
}

/**
 * 关闭一个远端分子水位并保留既有基线
 * @param {Map<string, Object>} remoteMolStates - 远端分子水位表
 * @param {string} source - 分子来源
 * @param {string} molId - 分子 id
 * @param {Object} [baseline={}] - 可选的结束消息基线
 * @returns {void}
 */
function closeRemoteMolState(remoteMolStates, source, molId, baseline = {}) {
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
  if (remoteMolStates.size > MAX_REMOTE_MOL_STATES) {
    remoteMolStates.delete(remoteMolStates.keys().next().value);
  }
}

/**
 * 删除指定来源的全部远端分子预览水位
 * @param {Map<string, Object>} remoteMolStates - 远端分子水位表
 * @param {string} source - 远端来源标识
 * @returns {void}
 */
function clearRemoteMolStatesForSource(remoteMolStates, source) {
  for (const [key, molState] of remoteMolStates) {
    if (molState.source === source) {
      remoteMolStates.delete(key);
    }
  }
}

/**
 * 根据远端 awareness 负载更新远端分子消费水位
 * @param {Map<string, Object>} remoteMolStates - 远端分子水位表
 * @param {string} source - 消息来源
 * @param {Object} data - awareness 负载
 * @returns {void}
 */
function applyRemoteMolAwareness(remoteMolStates, source, data) {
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
      const molState = remoteMolStates.get(molMessageKey(source, mol.molId));
      if (!molState || molState.closed || typeof mol.seq !== "number") continue;
      molState.seq = Math.max(molState.seq, mol.seq);
    }
    return;
  }
  if (
    (data?.kind === "mol-end" || data?.kind === "mol-abort") &&
    typeof data.molId === "string"
  ) {
    closeRemoteMolState(remoteMolStates, source, data.molId, data);
  }
}

/**
 * 合并本地创建分子与已消费的远端预览水位为 INIT 对账清单
 * @param {Object[]} localOpenMols - 本端在途分子列表
 * @param {Map<string, Object>} remoteMolStates - 远端分子水位表
 * @returns {Object[]} INIT 对账清单
 */
function buildOpenMolsWithPreviews(localOpenMols, remoteMolStates) {
  const open = new Map(
    localOpenMols.map((mol) => [molMessageKey(mol.source, mol.molId), mol]),
  );
  for (const molState of remoteMolStates.values()) {
    const key = molMessageKey(molState.source, molState.molId);
    if (!molState.closed && !open.has(key)) {
      open.set(key, {
        molId: molState.molId,
        source: molState.source,
        groupId: molState.groupId,
        baseParentIds: [...molState.baseParentIds],
        seq: molState.seq,
      });
    }
  }
  return [...open.values()];
}

/**
 * 规划对端缺失的在途分子 awareness 重放消息清单
 * @param {Object[]} peerMols - 对端未闭合分子清单
 * @param {string} peerSource - 请求方来源（旧清单缺省 source 时回退）
 * @param {Object[]} localOpenMols - 本端在途分子列表
 * @param {(molId: string, sinceSeq: number) => Object|null} queryMolAmendSince - 查询分子增量历史函数
 * @returns {Object[]} 待发送的 awareness 负载列表
 */
function planOpenMolReconciliation(
  peerMols,
  peerSource,
  localOpenMols,
  queryMolAmendSince,
) {
  if (!Array.isArray(peerMols)) return [];
  const peerSeqByMol = new Map();
  for (const item of peerMols) {
    if (typeof item?.molId === "string" && typeof item?.seq === "number") {
      const itemSource = item.source !== undefined ? item.source : peerSource;
      peerSeqByMol.set(molMessageKey(itemSource, item.molId), item.seq);
    }
  }
  const awarenessMessages = [];
  for (const local of localOpenMols) {
    const peerSeq = peerSeqByMol.get(molMessageKey(local.source, local.molId));
    const payload = queryMolAmendSince(local.molId, peerSeq ?? 0);
    if (payload === null) continue;
    if (peerSeq === undefined) {
      awarenessMessages.push({
        kind: "mol-begin",
        molId: payload.molId,
        source: payload.source,
        groupId: payload.groupId,
        baseParentIds: [...payload.baseParentIds],
        entries: payload.entries,
      });
    }
    if (payload.amends.length > 0) {
      awarenessMessages.push({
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
  return awarenessMessages;
}

export {
  REQUEST_INIT_TRAILING_GRACE_MS,
  molMessageKey,
  createSyncProtocolState,
  toPublicCoordinatorState,
  transitionConnect,
  transitionJoined,
  transitionRetire,
  mergeRequestInitLastSeen,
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
};
