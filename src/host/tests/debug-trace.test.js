/**
 * @file 调试轨迹采集与分档解析测试
 * @description 验证调试记录器的安全清洗、协议摘要、客户端+Sync Hub 双端真实同步流式采包以及分档解析与跨端分叉定位。
 * @module host/tests/debug-trace.test
 * @author Zhou Chenyu
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { WebSocket } from "ws";
import {
  DebugTraceRecorder,
  TRACE_SCHEMA,
  TRACE_TIERS,
  sanitizeTraceValue,
  summarizeWireMessage,
} from "../debug-trace.js";
import {
  analyzeTraces,
  formatTraceReport,
  generateScenarioSkeleton,
  parseTraceText,
} from "../debug-trace-parser.js";
import { createRelayServer } from "../sync/relay-server.js";
import { createNetworkCoordinator } from "../sync/network-coordinator.js";
import { BoardCore } from "../../kernel/board/board-core.js";
import { BoardApi } from "../../kernel/api/board-api.js";
import { CoreWorkerRuntime } from "../core-worker.js";
import { BoardApiRpc } from "../bridges/board-api-rpc.js";
import { installSyncConsole } from "../../demo/config/sync-console.js";

/**
 * 轮询等待条件满足
 * @param {() => boolean} predicate - 判定函数
 * @param {number} [timeoutMs=3000] - 超时时间
 * @returns {Promise<void>}
 */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor 超时");
}

describe("调试轨迹记录器与分档解析器", () => {
  test("sanitizeTraceValue 安全处理循环引用、Error、Map/Set 与超长字符串", () => {
    const cyclic = { name: "root" };
    cyclic.self = cyclic;
    const err = new Error("boom");
    err.code = "E_TEST";
    const big = "x".repeat(5000);
    const out = sanitizeTraceValue({
      cyclic,
      err,
      big,
      set: new Set(["a", "b"]),
      map: new Map([["k", 1]]),
    });

    expect(out.cyclic.self).toBe("[Circular]");
    expect(out.err.message).toBe("boom");
    expect(out.err.code).toBe("E_TEST");
    expect(out.big).toContain("truncated 5000 chars");
    expect(out.set).toEqual(["a", "b"]);
    expect(out.map).toEqual({ k: 1 });
  });

  test("summarizeWireMessage 不泄露原始 blob 载荷且按协议类型正确分档", () => {
    const bigPayload = { data: { points: Array.from({ length: 100 }, (_, i) => ({ x: i, y: i })) } };
    const rec = summarizeWireMessage({
      type: "records",
      source: "a",
      records: [{ id: "a/op-1" }, { id: "a/op-2" }],
      blobs: { h1: bigPayload, h2: bigPayload },
    });
    expect(rec.tier).toBe(TRACE_TIERS.WIRE);
    expect(rec.summary.count).toBe(2);
    expect(rec.summary.ids).toEqual(["a/op-1", "a/op-2"]);
    expect(rec.summary.blobCount).toBe(2);
    expect(JSON.stringify(rec.summary)).not.toContain("points");

    const cursor = summarizeWireMessage({
      type: "awareness",
      source: "a",
      data: { kind: "cursor", point: { x: 1, y: 2 } },
    });
    expect(cursor.tier).toBe(TRACE_TIERS.VERBOSE);

    const erase = summarizeWireMessage({
      type: "awareness",
      source: "a",
      data: { kind: "erase-preview", affectedIds: ["s1"] },
    });
    expect(erase.tier).toBe(TRACE_TIERS.WIRE);
    expect(erase.summary.affectedIds).toEqual(["s1"]);
  });

  test("环形缓冲超出上限时统计 droppedCount 并支持 mark 与 clear", () => {
    const recorder = new DebugTraceRecorder({
      role: "client",
      meta: { source: "me" },
      maxEvents: 3,
    });
    recorder.record({ tier: 3, cat: "log", kind: "log", data: { n: 1 } });
    recorder.record({ tier: 2, cat: "wire", kind: "wire-in", data: { n: 2 } });
    recorder.record({ tier: 1, cat: "op", kind: "op-append", data: { id: "a/op-1" } });
    recorder.mark("测试书签");

    const bundle = recorder.exportBundle();
    expect(bundle.schema).toBe(TRACE_SCHEMA);
    expect(bundle.droppedCount).toBe(1);
    expect(bundle.events).toHaveLength(3);
    expect(bundle.events[2].cat).toBe("mark");
    expect(bundle.events[2].tier).toBe(TRACE_TIERS.SUMMARY);

    recorder.clear();
    expect(recorder.getStats().eventCount).toBe(0);
    expect(recorder.getStats().droppedCount).toBe(0);
  });

  test("分档解析器支持跨端哈希分叉定位、时间窗切片、实体过滤与测例骨架生成", () => {
    const t0 = 1700000000000;
    const bundleA = {
      schema: TRACE_SCHEMA,
      version: 1,
      role: "client",
      startedAt: t0,
      meta: { source: "me", boardId: "b1" },
      droppedCount: 0,
      events: [
        { seq: 1, t: t0 + 100, dt: 100, tier: 0, cat: "mark", kind: "mark", level: "INFO", data: { label: "开擦" } },
        {
          seq: 2,
          t: t0 + 200,
          dt: 200,
          tier: 1,
          cat: "op",
          kind: "op-append",
          level: "INFO",
          data: {
            id: "me/op-1",
            type: "add-object",
            source: "me",
            isLocal: true,
            groupId: "main",
            objectId: "s1",
            historyHash: "h-1",
            stateHash: "s-ok",
            derivedStateHash: "s-ok",
            layerHash: "l-ok",
            derivedLayerHash: "l-ok",
            diverged: false,
          },
        },
        {
          seq: 3,
          t: t0 + 500,
          dt: 500,
          tier: 0,
          cat: "op",
          kind: "op-append",
          level: "WARN",
          data: {
            id: "frank/op-1",
            type: "modify-object",
            source: "frank",
            isLocal: false,
            groupId: "main",
            objectId: "s1",
            historyHash: "h-2",
            stateHash: "s-bad",
            derivedStateHash: "s-good",
            layerHash: "l-ok",
            derivedLayerHash: "l-ok",
            diverged: true,
          },
        },
        { seq: 4, t: t0 + 900, dt: 900, tier: 3, cat: "log", kind: "log", level: "DEBUG", data: { logger: "Demo", args: ["noise"] } },
      ],
      snapshot: {
        history: {
          groupId: "main",
          historyHash: "h-2",
          stateHash: "s-bad",
          derivedStateHash: "s-good",
          layerHash: "l-ok",
          derivedLayerHash: "l-ok",
        },
        records: [{ id: "me/op-1" }, { id: "frank/op-1" }],
      },
    };

    const bundleB = {
      schema: TRACE_SCHEMA,
      version: 1,
      role: "client",
      startedAt: t0,
      meta: { source: "frank", boardId: "b1" },
      droppedCount: 0,
      events: [
        {
          seq: 1,
          t: t0 + 260,
          dt: 260,
          tier: 1,
          cat: "op",
          kind: "op-append",
          level: "INFO",
          data: {
            id: "me/op-1",
            type: "add-object",
            source: "me",
            isLocal: false,
            groupId: "main",
            objectId: "s1",
            historyHash: "h-1",
            stateHash: "s-ok",
            derivedStateHash: "s-ok",
            layerHash: "l-ok",
            derivedLayerHash: "l-ok",
            diverged: false,
          },
        },
        {
          seq: 2,
          t: t0 + 440,
          dt: 440,
          tier: 1,
          cat: "op",
          kind: "op-append",
          level: "INFO",
          data: {
            id: "frank/op-1",
            type: "modify-object",
            source: "frank",
            isLocal: true,
            groupId: "main",
            objectId: "s1",
            historyHash: "h-2",
            stateHash: "s-good",
            derivedStateHash: "s-good",
            layerHash: "l-ok",
            derivedLayerHash: "l-ok",
            diverged: false,
          },
        },
      ],
      snapshot: {
        history: {
          groupId: "main",
          historyHash: "h-2",
          stateHash: "s-good",
          derivedStateHash: "s-good",
          layerHash: "l-ok",
          derivedLayerHash: "l-ok",
        },
        records: [{ id: "me/op-1" }, { id: "frank/op-1" }],
      },
    };

    const parsedA = parseTraceText(JSON.stringify(bundleA), "me.json");
    const parsedB = parseTraceText(JSON.stringify(bundleB), "frank.json");

    // L0 只含 tier 0（书签 + 分歧告警）并精准发现分叉与单向传播延迟
    const l0 = analyzeTraces([parsedA, parsedB], { tier: 0 });
    expect(l0.events.map((e) => e.kind)).toEqual(["mark", "op-append"]);
    expect(l0.comparison.converged).toBe(false);
    expect(l0.comparison.hashMismatches).toHaveLength(1);
    expect(l0.comparison.hashMismatches[0].field).toBe("stateHash");
    expect(l0.comparison.sameHistoryDivergences).toHaveLength(1);
    expect(l0.comparison.sameHistoryDivergences[0].historyHash).toBe("h-2");
    expect(l0.comparison.deliveryStats["me->frank"].medianMs).toBe(60);
    expect(l0.comparison.deliveryStats["frank->me"].medianMs).toBe(60);

    // L1 含全部 op-append 但不含 L3 DEBUG 噪声
    const l1 = analyzeTraces([parsedA, parsedB], { tier: 1 });
    expect(l1.events.every((e) => e.tier <= 1)).toBe(true);
    expect(l1.events.some((e) => e.cat === "log")).toBe(false);

    // 时间窗 + objectId 过滤
    const sliced = analyzeTraces([parsedA, parsedB], {
      tier: 3,
      around: t0 + 230,
      windowMs: 50,
      objectId: "s1",
    });
    expect(sliced.events.map((e) => `${e.peer}:${e.data.id}`)).toEqual([
      "me:me/op-1",
      "frank:me/op-1",
    ]);

    const md = formatTraceReport(l0, "md");
    expect(md).toContain("# HWB 调试轨迹分析（L0 档）");
    expect(md).toContain("存在分叉或缺失");

    const skeleton = generateScenarioSkeleton([parsedA, parsedB]);
    expect(skeleton).toContain("defineSyncScenario");
    expect(skeleton).toContain("me/op-1");
    expect(skeleton).toContain("frank/op-1");
  });

  test("真实双端同步 + Sync Hub 流式 JSONL 轨迹全链路采集与联合分档解析", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hwb-trace-e2e-"));
    const hubTracePath = path.join(tmpDir, "hub.jsonl");
    const server = createRelayServer({
      port: 0,
      host: "127.0.0.1",
      tracePath: hubTracePath,
    });
    await server.ready;

    const url = `ws://127.0.0.1:${server.port}`;
    const makePeer = (source) => {
      const boardCore = new BoardCore({ width: 1024, height: 1024, source });
      const boardApi = new BoardApi(boardCore);
      const recorder = new DebugTraceRecorder({
        role: "client",
        meta: { source, boardId: "room-e2e", syncUrl: url },
      });
      boardCore.operationLog.onAppend((record) => {
        const stateHash = boardApi.queryStateHash();
        const derivedStateHash = boardApi.queryDerivedStateHash();
        const layerHash = boardApi.queryLayerHash();
        const derivedLayerHash = boardApi.queryDerivedLayerHash();
        recorder.record({
          tier: TRACE_TIERS.OPS,
          cat: "op",
          kind: "op-append",
          level: "INFO",
          data: {
            id: record.id,
            type: record.type,
            source: record.source,
            isLocal: record.source === source,
            groupId: record.groupId,
            objectId: record.payload?.objectId ?? null,
            historyHash: boardApi.queryHistoryHash(),
            stateHash,
            derivedStateHash,
            layerHash,
            derivedLayerHash,
            diverged: stateHash !== derivedStateHash || layerHash !== derivedLayerHash,
          },
        });
      });
      const coordinator = createNetworkCoordinator({
        boardCore,
        boardApi,
        url,
        boardId: "room-e2e",
        WebSocketImpl: WebSocket,
        onTrace: (event) => recorder.record(event),
      });
      return { boardCore, boardApi, recorder, coordinator };
    };

    const peerA = makePeer("shanghai");
    const peerB = makePeer("nanjing");
    try {
      await peerA.coordinator.connect();
      await peerB.coordinator.connect();

      peerA.boardApi.createObject("StrokeObject", {
        id: "stroke-1",
        position: { x: 10, y: 20 },
        property: { width: 2 },
        data: {
          points: [
            { x: 0, y: 0 },
            { x: 50, y: 50 },
          ],
        },
      });
      await peerA.boardApi.commitObjects(["stroke-1"]);
      await waitFor(() => peerB.boardCore.getObjectById("stroke-1") !== undefined);

      const exportPeer = (peer) =>
        peer.recorder.exportBundle({
          history: {
            groupId: peer.boardApi.queryHistory().groupId,
            historyHash: peer.boardApi.queryHistoryHash(),
            stateHash: peer.boardApi.queryStateHash(),
            derivedStateHash: peer.boardApi.queryDerivedStateHash(),
            layerHash: peer.boardApi.queryLayerHash(),
            derivedLayerHash: peer.boardApi.queryDerivedLayerHash(),
          },
          records: peer.boardCore.operationLog.toJSON(),
        });

      const bundleA = parseTraceText(JSON.stringify(exportPeer(peerA)), "shanghai.json");
      const bundleB = parseTraceText(JSON.stringify(exportPeer(peerB)), "nanjing.json");

      await peerA.coordinator.close();
      await peerB.coordinator.close();
      await server.close();

      // 读取 Hub 流式 JSONL 文件并联合解析
      const hubRaw = fs.readFileSync(hubTracePath, "utf8");
      const bundleHub = parseTraceText(hubRaw, "hub.jsonl");
      expect(bundleHub.role).toBe("hub");
      expect(bundleHub.events.some((e) => e.kind === "hub-join")).toBe(true);
      expect(bundleHub.events.some((e) => e.kind === "hub-records-ingested")).toBe(true);

      const report = analyzeTraces([bundleA, bundleB, bundleHub], { tier: 2 });
      expect(report.comparison.converged).toBe(true);
      expect(report.comparison.hashMismatches).toEqual([]);
      expect(report.comparison.missingByPeer).toEqual({});
      expect(report.events.some((e) => e.peer === "shanghai" && e.kind === "op-append")).toBe(true);
      expect(report.events.some((e) => e.peer === "nanjing" && e.kind === "op-append")).toBe(true);
      expect(report.events.some((e) => e.role === "hub" && e.kind === "wire-in")).toBe(true);
    } finally {
      await peerA.coordinator.close().catch(() => {});
      await peerB.coordinator.close().catch(() => {});
      await server.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("hwb.trace 控制台命令可打书签、合并导出 UI 与 Worker 轨迹并清空", async () => {
    const prevHwb = globalThis.hwb;
    delete globalThis.hwb;
    try {
      const workerBundle = {
        schema: TRACE_SCHEMA,
        version: 1,
        role: "client",
        startedAt: 1000,
        meta: { source: "me", boardId: "demo" },
        droppedCount: 0,
        events: [
          { seq: 1, t: 1050, dt: 50, tier: 1, cat: "op", kind: "op-append", level: "INFO", data: { id: "me/op-1" } },
        ],
        snapshot: { history: { groupId: "main", historyHash: "h1", stateHash: "s1", derivedStateHash: "s1", layerHash: "l1", derivedLayerHash: "l1" } },
      };
      const fakeApi = {
        getTraceStats: jest.fn(async () => ({ eventCount: 1, warnCount: 0, errorCount: 0 })),
        exportTrace: jest.fn(async () => workerBundle),
        clearTrace: jest.fn(async () => ({ ok: true })),
      };
      installSyncConsole({ getBoard: () => ({ getBoardApi: () => fakeApi }) });

      globalThis.hwb.trace.mark("准备开始擦除");
      const status = await globalThis.hwb.trace.status();
      expect(status.ui.eventCount).toBeGreaterThanOrEqual(1);
      expect(status.worker.eventCount).toBe(1);

      const exported = await globalThis.hwb.trace.export({ download: false });
      expect(exported.events.some((e) => e.cat === "mark" && e.data?.label === "准备开始擦除")).toBe(true);
      expect(exported.events.some((e) => e.cat === "op" && e.data?.id === "me/op-1")).toBe(true);

      await globalThis.hwb.trace.clear();
      expect(fakeApi.clearTrace).toHaveBeenCalledTimes(1);
    } finally {
      if (prevHwb === undefined) {
        delete globalThis.hwb;
      } else {
        globalThis.hwb = prevHwb;
      }
    }
  });

  test("BoardApiRpc 与 CoreWorkerRuntime 端到端采集 op-append、导出轨迹并支持清空", async () => {
    const listenersA = new Set();
    const listenersB = new Set();
    const workerEndpoint = {
      postMessage: (data) => queueMicrotask(() => listenersB.forEach((fn) => fn({ data }))),
      addEventListener: (_type, fn) => listenersA.add(fn),
      removeEventListener: (_type, fn) => listenersA.delete(fn),
    };
    const uiEndpoint = {
      postMessage: (data) => queueMicrotask(() => listenersA.forEach((fn) => fn({ data }))),
      addEventListener: (_type, fn) => listenersB.add(fn),
      removeEventListener: (_type, fn) => listenersB.delete(fn),
    };

    const runtime = new CoreWorkerRuntime(workerEndpoint).start();
    const rpc = new BoardApiRpc(uiEndpoint);
    try {
      await rpc.waitUntilReady();
      await rpc.createBoard({ width: 1024, height: 1024, source: "worker-peer", boardId: "b-rpc" });
      await rpc.createObject("StrokeObject", {
        id: "s-rpc-1",
        position: { x: 0, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 30, y: 30 }] },
      });
      await rpc.commitObjects(["s-rpc-1"]);

      const stats = await rpc.getTraceStats();
      expect(stats.opCount).toBe(1);
      expect(stats.divergedCount).toBe(0);
      expect(stats.stateHash).toBe(stats.derivedStateHash);

      const bundle = await rpc.exportTrace();
      expect(bundle.schema).toBe(TRACE_SCHEMA);
      expect(bundle.meta.source).toBe("worker-peer");
      expect(bundle.snapshot.counts.records).toBe(1);
      expect(bundle.snapshot.records).toHaveLength(1);
      expect(bundle.events.some((e) => e.cat === "op" && e.data?.objectId === "s-rpc-1")).toBe(true);

      await rpc.clearTrace();
      const cleared = await rpc.getTraceStats();
      expect(cleared.eventCount).toBe(0);
    } finally {
      await rpc.destroyBoard().catch(() => {});
      rpc.destroy();
      runtime.stop();
    }
  });
});
