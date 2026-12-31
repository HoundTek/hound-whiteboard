/**
 * @file 同步协议纯状态机单元测试
 * @description 覆盖 4 态生命周期转移、request-init 限流合并、digest 分歧决策、容忍窗与远端分子对账。
 * @author Zhou Chenyu
 */

import {
  REQUEST_INIT_TRAILING_GRACE_MS,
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
  applyRemoteMolAwareness,
  closeRemoteMolState,
  clearRemoteMolStatesForSource,
  buildOpenMolsWithPreviews,
  planOpenMolReconciliation,
} from "../sync-protocol.js";

describe("sync-protocol 生命周期状态机", () => {
  test("idle -> connecting -> joined -> retired 正常流转且对外状态映射兼容", () => {
    const s0 = createSyncProtocolState();
    expect(s0.phase).toBe("idle");
    expect(toPublicCoordinatorState(s0.phase)).toBe("closed");

    const c1 = transitionConnect(s0);
    expect(c1.ok).toBe(true);
    expect(c1.state.phase).toBe("connecting");
    expect(toPublicCoordinatorState(c1.state.phase)).toBe("connecting");

    const j1 = transitionJoined(c1.state);
    expect(j1.accepted).toBe(true);
    expect(j1.state.phase).toBe("joined");
    expect(toPublicCoordinatorState(j1.state.phase)).toBe("joined");

    const r1 = transitionRetire(j1.state, "disconnected");
    expect(r1.state.phase).toBe("retired");
    expect(toPublicCoordinatorState(r1.state.phase)).toBe("closed");
    expect(r1.wasJoined).toBe(true);
    expect(r1.wasConnecting).toBe(false);
    expect(r1.shouldNotifyDisconnect).toBe(true);
  });

  test("主动关闭或连接期失败不触发 onDisconnect，且 retired 态禁止重连", () => {
    const connecting = transitionConnect(createSyncProtocolState()).state;
    const joined = transitionJoined(connecting).state;

    const userClosed = transitionRetire(joined, "user-closed");
    expect(userClosed.shouldNotifyDisconnect).toBe(false);
    expect(transitionConnect(userClosed.state)).toEqual({
      ok: false,
      error: "协调器实例不可重连，请创建新实例",
    });

    const connectFailed = transitionRetire(connecting, "connect-failed");
    expect(connectFailed.wasConnecting).toBe(true);
    expect(connectFailed.shouldNotifyDisconnect).toBe(false);
    expect(transitionJoined(connectFailed.state).accepted).toBe(false);

    expect(transitionConnect(joined)).toEqual({
      ok: false,
      error: "协调器已连接",
    });
  });
});

describe("sync-protocol request-init 节流与合并", () => {
  test("窗口外立即发送，窗口内合并水位并调度 trailing 定时器，冲刷后发出合并结果", () => {
    const joined = transitionJoined(transitionConnect(createSyncProtocolState()).state).state;

    const r1 = planRequestInit(joined, {
      lastSeen: { a: 5, b: 2 },
      now: 1000,
      minIntervalMs: 1000,
      hasPendingTimer: false,
    });
    expect(r1.effects).toEqual([{ type: "SEND_REQUEST_INIT", lastSeen: { a: 5, b: 2 } }]);

    const r2 = planRequestInit(r1.state, {
      lastSeen: { a: 3, b: 4 },
      now: 1200,
      minIntervalMs: 1000,
      hasPendingTimer: false,
    });
    expect(r2.effects).toEqual([
      {
        type: "SCHEDULE_REQUEST_INIT_TIMER",
        delayMs: 800 + REQUEST_INIT_TRAILING_GRACE_MS,
      },
    ]);

    const r3 = planRequestInit(r2.state, {
      lastSeen: { a: 6, b: 1, c: 2 },
      now: 1500,
      minIntervalMs: 1000,
      hasPendingTimer: true,
    });
    expect(r3.effects).toEqual([]);

    const flushed = flushQueuedRequestInit(r3.state, 2050);
    expect(flushed.effects).toEqual([
      { type: "SEND_REQUEST_INIT", lastSeen: { a: 3, b: 1, c: 2 } },
    ]);
    expect(flushed.state.requestInit.queued).toBe(false);
  });

  test("任一全量请求（undefined）覆盖增量水位", () => {
    expect(mergeRequestInitLastSeen({ a: 2 }, undefined)).toBeUndefined();
    expect(mergeRequestInitLastSeen(undefined, { a: 2 })).toBeUndefined();
    expect(mergeRequestInitLastSeen({ a: 5, b: 2 }, { a: 3, c: 1 })).toEqual({
      a: 3,
      b: 2,
      c: 1,
    });
  });

  test("filterGapRecords 与 isHubAheadOfLocal 正确识别缺口", () => {
    const records = [
      { id: "a/op-1", source: "a" },
      { id: "a/op-2", source: "a" },
      { id: "b/op-1", source: "b" },
    ];
    expect(filterGapRecords(records, undefined)).toHaveLength(3);
    expect(filterGapRecords(records, { a: 1 }).map((r) => r.id)).toEqual(["a/op-2", "b/op-1"]);
    expect(isHubAheadOfLocal({ a: 3 }, { a: 2 })).toBe(true);
    expect(isHubAheadOfLocal({ a: 2 }, { a: 2 })).toBe(false);
  });
});

describe("sync-protocol digest 分歧纯决策", () => {
  const baseDigest = {
    logSize: 10,
    logHash: "lh-1",
    historyHash: "hh-1",
    openMols: 0,
    groupId: "main",
    viewOperationSetRoot: "vr-1",
    derivedStateHash: "ds-1",
    derivedLayerHash: "dl-1",
    stateHash: "ds-1",
    layerHash: "dl-1",
  };

  test("阶段一：识别日志落后、logHash 分歧与 historyHash 分歧", () => {
    expect(decideDigestLogStep(null, baseDigest)).toBe("noop");
    expect(decideDigestLogStep({ ...baseDigest, logSize: 11 }, baseDigest)).toBe("request-init");
    expect(decideDigestLogStep({ ...baseDigest, logHash: "lh-2" }, baseDigest)).toBe("request-init");
    expect(decideDigestLogStep({ ...baseDigest, historyHash: "hh-2" }, baseDigest)).toBe("repair-history");
    expect(decideDigestLogStep(baseDigest, baseDigest)).toBe("proceed-view");
  });

  test("阶段二：openMols 与 groupId 门禁及 cursor 重建判定", () => {
    expect(decideDigestViewStep({ ...baseDigest, openMols: 1 }, baseDigest, 0)).toBe("noop");
    expect(decideDigestViewStep(baseDigest, baseDigest, 1)).toBe("noop");
    expect(decideDigestViewStep({ ...baseDigest, groupId: "g2" }, baseDigest, 0)).toBe("noop");
    expect(
      decideDigestViewStep({ ...baseDigest, viewOperationSetRoot: "vr-2" }, baseDigest, 0),
    ).toBe("rebuild-cursor");
    expect(decideDigestViewStep(baseDigest, baseDigest, 0)).toBe("proceed-derived");
  });

  test("阶段三：应然分歧、缺失 blob 补拉与物化修复判定", () => {
    expect(hasDerivedProjectionMismatch(baseDigest, baseDigest)).toBe(false);
    expect(
      hasDerivedProjectionMismatch({ ...baseDigest, derivedLayerHash: "dl-2" }, baseDigest),
    ).toBe(true);

    expect(
      decideDigestMaterializationStep(baseDigest, baseDigest, { hasMissingBlobs: false }),
    ).toEqual({ action: "noop", stateMismatch: false, layerMismatch: false });

    const localStaleState = { ...baseDigest, stateHash: "ds-old" };
    expect(
      decideDigestMaterializationStep(baseDigest, localStaleState, { hasMissingBlobs: true }),
    ).toEqual({ action: "backfill-blobs", stateMismatch: true, layerMismatch: false });
    expect(
      decideDigestMaterializationStep(baseDigest, localStaleState, { hasMissingBlobs: false }),
    ).toEqual({ action: "repair-state", stateMismatch: true, layerMismatch: false });
  });
});

describe("sync-protocol 容忍窗与远端分子对账", () => {
  test("stepWindowElapsed 达到 maxWindows 后触发 INIT 并重置计数", () => {
    let s = createSyncProtocolState();
    const r1 = stepWindowElapsed(s, { pendingCount: 2, maxWindows: 3 });
    expect(r1.shouldRequestInit).toBe(false);
    expect(r1.shouldReschedule).toBe(true);
    expect(r1.state.windowsElapsed).toBe(1);

    const r2 = stepWindowElapsed(r1.state, { pendingCount: 2, maxWindows: 3 });
    expect(r2.shouldRequestInit).toBe(false);
    expect(r2.state.windowsElapsed).toBe(2);

    const r3 = stepWindowElapsed(r2.state, { pendingCount: 2, maxWindows: 3 });
    expect(r3.shouldRequestInit).toBe(true);
    expect(r3.state.windowsElapsed).toBe(0);

    expect(resetWindowElapsed(r2.state).windowsElapsed).toBe(0);
  });

  test("远端分子水位更新、清理与 INIT 重放规划", () => {
    const remoteMols = new Map();
    applyRemoteMolAwareness(remoteMols, "peerA", {
      kind: "mol-begin",
      molId: "m1",
      groupId: "main",
      baseParentIds: ["p1"],
    });
    applyRemoteMolAwareness(remoteMols, "peerA", {
      kind: "mol-amend",
      mols: [{ molId: "m1", seq: 4 }],
    });
    expect(buildOpenMolsWithPreviews([], remoteMols)).toEqual([
      {
        molId: "m1",
        source: "peerA",
        groupId: "main",
        baseParentIds: ["p1"],
        seq: 4,
      },
    ]);

    closeRemoteMolState(remoteMols, "peerA", "m1");
    expect(buildOpenMolsWithPreviews([], remoteMols)).toEqual([]);

    clearRemoteMolStatesForSource(remoteMols, "peerA");
    expect(remoteMols.size).toBe(0);

    const localOpen = [{ source: "local", molId: "m2" }];
    const queryAmendSince = (_molId, sinceSeq) => ({
      molId: "m2",
      source: "local",
      groupId: "main",
      baseParentIds: ["p0"],
      entries: [{ objectId: "obj-1" }],
      amends: sinceSeq === 0
        ? [{ seq: 1, entries: [] }, { seq: 2, entries: [] }]
        : [{ seq: 2, entries: [] }],
    });

    const fullReplay = planOpenMolReconciliation([], "peerB", localOpen, queryAmendSince);
    expect(fullReplay.map((m) => m.kind)).toEqual(["mol-begin", "mol-amend"]);
    expect(fullReplay[1].mols).toHaveLength(2);

    const deltaReplay = planOpenMolReconciliation(
      [{ source: "local", molId: "m2", seq: 1 }],
      "peerB",
      localOpen,
      queryAmendSince,
    );
    expect(deltaReplay.map((m) => m.kind)).toEqual(["mol-amend"]);
    expect(deltaReplay[0].mols).toHaveLength(1);
  });
});
