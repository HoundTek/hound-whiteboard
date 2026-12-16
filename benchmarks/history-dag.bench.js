/**
 * @file 共享历史 DAG 增量成本基准
 * @description 比较 1,000/10,000 记录下普通追加、显式合并、Join、检查点恢复、无检查点初始化与 historyHash 的毫秒成本，并拦截热路径全量工作。
 * @module benchmarks/history-dag
 * @author Zhou Chenyu
 */

import { BoardCore } from "../src/kernel/board/board-core.js";
import { HistoryProjection } from "../src/kernel/projection/history-projection.js";
import { PersistentOperationSet } from "../src/kernel/hit/operation-set.js";
import { VersionCheckpointStore } from "../src/kernel/hit/version-checkpoint-store.js";
import { createJoinCursor } from "../src/kernel/hit/join-cursor.js";
import {
  createAddObjectOperation,
  createMergeVersionOperation,
  createRedoOperation,
  createRestoreVersionOperation,
  createUndoOperation,
  makeOperationId,
} from "../src/kernel/hit/operation.js";
import { printHeader, printFooter } from "./helpers.js";

/** 测量轮数。 */
const ROUNDS = 5;

/** 热路径每轮迭代数。 */
const HOT_ITERATIONS = Number(process.env.HWB_BENCH_HOT_ITERATIONS ?? 12);

/** 基准记录规模，可用逗号分隔的环境变量做开发期缩小验证。 */
const RECORD_SIZES = (process.env.HWB_BENCH_SIZES ?? "1000,10000")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);

/** 10 倍历史规模允许的时间放大上限，用于拦截明显线性退化并容忍计时噪声。 */
const SCALE_LIMIT = 12;

/**
 * 创建内存日志与历史图
 * @returns {{boardCore: BoardCore, graph: Object, log: Object, projection: HistoryProjection, heads: Map<string, string>, sequences: Map<string, number>, records: Object[], time: number, lastVersionId: ?string, lastUndoId: ?string}} 上下文
 */
function createContext() {
  const boardCore = new BoardCore({ width: 800, height: 600, source: "bench" });
  const log = boardCore.operationLog;
  return {
    boardCore,
    graph: boardCore.historyGraph,
    log,
    projection: new HistoryProjection({ log, width: 800, height: 600 }),
    heads: new Map(),
    sequences: new Map(),
    records: [],
    time: 0,
    lastVersionId: null,
    lastUndoId: null,
  };
}

/**
 * 向夹具追加一个真实操作与对应版本
 * @param {Object} context - 夹具上下文
 * @param {string} source - 操作来源
 * @param {"add"|"undo"|"redo"|"restore"|"merge"} kind - 操作类别
 * @param {Object} [options] - 操作选项
 * @returns {Object} 操作记录
 */
function appendOperation(context, source, kind, options = {}) {
  const seq = (context.sequences.get(source) ?? 0) + 1;
  context.sequences.set(source, seq);
  const id = makeOperationId(source, seq);
  const parentIds = options.parentIds ?? (context.heads.has(source)
    ? [context.heads.get(source)]
    : context.lastVersionId ? [context.lastVersionId] : []);
  let operationSet = new PersistentOperationSet();
  for (const parentId of parentIds) {
    operationSet = operationSet.union(context.graph.getOperationSet(parentId));
  }
  const common = {
    id,
    source,
    time: ++context.time,
    parentId: parentIds[0] ?? null,
    parentIds,
    operationSetRoot: operationSet.add(id).rootHash,
    sourceWatermark: { [source]: seq },
  };
  let record;
  if (kind === "undo") {
    record = createUndoOperation({ ...common, targetOperationIds: [options.targetId] });
    context.lastUndoId = id;
  } else if (kind === "redo") {
    record = createRedoOperation({ ...common, targetUndoId: options.targetUndoId });
  } else if (kind === "restore") {
    record = createRestoreVersionOperation({
      ...common,
      targetVersionId: options.targetVersionId,
      snapshot: options.snapshot,
    });
  } else if (kind === "merge") {
    record = createMergeVersionOperation(common);
  } else {
    const objectId = `${source}/object-${seq}`;
    record = createAddObjectOperation({
      ...common,
      chunkId: "1",
      objectId,
      data: {
        id: objectId,
        type: "StrokeObject",
        position: { x: seq % 100, y: Math.floor(seq / 100) },
        transform: { a: 1, b: 0, c: 0, d: 1 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
      },
      chunks: [{ chunkId: "1", below: [], above: [] }],
    });
  }
  const errors = context.log.append(record);
  if (errors.length > 0) throw new Error(errors.join("；"));
  context.graph.applyRecord(record);
  if (context.graph.getVersion(id).operationSetRoot !== record.operationSetRoot) {
    throw new Error(`操作集根不一致：${id}`);
  }
  context.heads.set(source, id);
  context.lastVersionId = id;
  context.records.push(record);
  return record;
}

/**
 * 建立含多来源、Undo/Redo、restore 与分支的夹具
 * @param {number} count - 记录数
 * @returns {Object} 夹具上下文
 */
function createFixture(count) {
  const context = createContext();
  for (let index = 1; index <= count; index += 1) {
    if (index % 1000 === 0) console.log(`夹具进度 ${index}/${count}`);
    const source = index % 10 === 0 ? "b" : "a";
    if (index % 2000 === 0) {
      const target = context.records[Math.max(0, index - 1000)];
      const snapshot = context.projection.project(context.graph.getOperationSet(target.id)).snapshot();
      appendOperation(context, source, "restore", { targetVersionId: target.id, snapshot });
    } else if (index % 1500 === 0) {
      appendOperation(context, source, "add", {
        parentIds: [context.records[Math.max(0, index - 500)].id],
      });
    } else if (index % 700 === 0 && context.lastUndoId) {
      appendOperation(context, source, "redo", { targetUndoId: context.lastUndoId });
    } else if (index % 500 === 0) {
      appendOperation(context, source, "undo", { targetId: context.records.at(-1).id });
    } else if (index % 3000 === 0) {
      appendOperation(context, "merge", "merge", {
        parentIds: [context.lastVersionId, context.records[index - 500].id],
      });
    } else {
      appendOperation(context, source, "add");
    }
  }
  if (context.records.length !== count) throw new Error("历史基准夹具记录数不正确");
  context.projection.project(context.graph.getMergedOperationSet());
  return context;
}

/**
 * 测量单轮毫秒成本与堆变化
 * @param {number} iterations - 迭代数
 * @param {() => void} fn - 被测函数
 * @returns {{mean: number, min: number, max: number, heapDeltaKb: number}} 测量结果
 */
function measure(iterations, fn) {
  for (let index = 0; index < Math.min(5, iterations); index += 1) fn();
  globalThis.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const samples = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const start = performance.now();
    for (let index = 0; index < iterations; index += 1) fn();
    samples.push((performance.now() - start) / iterations);
  }
  globalThis.gc?.();
  const heapAfter = process.memoryUsage().heapUsed;
  return {
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    min: Math.min(...samples),
    max: Math.max(...samples),
    heapDeltaKb: (heapAfter - heapBefore) / 1024,
  };
}

/**
 * 测量一个增量用例并拦截全量工作
 * @param {Object} context - 夹具上下文
 * @param {"append"|"merge"|"join"|"checkpoint"} kind - 用例类别
 * @returns {Object} 测量与拦截结果
 */
function measureIncremental(context, kind) {
  let fullBuilds = 0;
  let fullExports = 0;
  const project = context.projection.project;
  const toJSON = context.log.toJSON;
  if (kind !== "checkpoint") {
    context.projection.project = function countedProject(...args) {
      fullBuilds += 1;
      return project.apply(this, args);
    };
  }
  context.log.toJSON = function countedExport(...args) {
    fullExports += 1;
    return toJSON.apply(this, args);
  };
  let checkpoints = 0;
  const mergeVersionCountBefore = context.records.filter((record) => record.type === "merge-version").length;
  const run = () => {
    const previousSet = context.graph.getMergedOperationSet();
    if (kind === "join") {
      const parentId = context.lastVersionId;
      const left = appendOperation(context, "join-a", "add", { parentIds: [parentId] });
      const right = appendOperation(context, "join-b", "add", { parentIds: [parentId] });
      const cursor = createJoinCursor({
        groupId: "main",
        parentIds: [right.id, left.id],
        historyGraph: context.graph,
      });
      if (cursor.parentIds.length !== 2) throw new Error("Join  frontier 未包含两个真实父版本");
      appendOperation(context, "hot", "add", { parentIds: cursor.parentIds });
      context.projection.projectChangedObjects(
        { operationSet: previousSet },
        context.graph.getMergedOperationSet(),
      );
      return;
    }
    if (kind === "checkpoint") {
      const checkpointStore = new VersionCheckpointStore({ limit: 8 });
      const checkpoint = checkpointStore.pin(
        context.lastVersionId,
        context.projection.project(previousSet),
        previousSet,
      );
      const record = appendOperation(context, "hot", "add");
      context.projection.repairFrom(checkpoint, [record]);
      checkpoints = checkpointStore.size;
      return;
    }
    appendOperation(context, "hot", "add");
    context.projection.projectChangedObjects(
      { operationSet: previousSet },
      context.graph.getMergedOperationSet(),
    );
  };
  const result = measure(HOT_ITERATIONS, run);
  const automaticMergeVersions = context.records.filter((record) => record.type === "merge-version").length - mergeVersionCountBefore;
  context.projection.project = project;
  context.log.toJSON = toJSON;
  if (kind === "join" && automaticMergeVersions !== 0) {
    throw new Error(`Join 热路径生成了 ${automaticMergeVersions} 条自动 merge-version`);
  }
  if (kind !== "checkpoint" && fullBuilds > 0) {
    throw new Error(`${kind} 热路径触发了 ${fullBuilds} 次全量投影`);
  }
  if (fullExports > 0) throw new Error(`${kind} 热路径触发了 ${fullExports} 次全日志导出`);
  return { ...result, fullBuilds, fullExports, checkpoints, automaticMergeVersions };
}

printHeader("共享历史 DAG 增量成本基准");
const rows = [];
for (const count of RECORD_SIZES) {
  const fixtureStart = performance.now();
  const context = createFixture(count);
  const fixtureMs = performance.now() - fixtureStart;
  console.log(`${count} 记录夹具就绪（${fixtureMs.toFixed(1)}ms）`);
  for (const kind of ["append", "merge", "join", "checkpoint"]) {
    const result = measureIncremental(context, kind);
    console.log(`测量完成 ${count} ${kind}：${result.mean.toFixed(4)}ms/op`);
    rows.push({ records: count, case: kind, ...result });
  }
  const fullStart = performance.now();
  const cold = new HistoryProjection({ log: context.log, width: 800, height: 600 });
  const coldProjection = cold.project(context.graph.getMergedOperationSet());
  const fullMs = performance.now() - fullStart;
  if (coldProjection.stateHash !== context.projection.project(context.graph.getMergedOperationSet()).stateHash) {
    throw new Error("无检查点初始化与增量投影不一致");
  }
  rows.push({
    records: count,
    case: "full-init",
    mean: fullMs,
    min: fullMs,
    max: fullMs,
    heapDeltaKb: 0,
    fullBuilds: 1,
    fullExports: 0,
    checkpoints: 0,
    automaticMergeVersions: 0,
  });
  const hashSamples = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const hashStart = performance.now();
    context.graph.historyHash;
    hashSamples.push(performance.now() - hashStart);
  }
  const hashMean = hashSamples.reduce((sum, value) => sum + value, 0) / hashSamples.length;
  rows.push({
    records: count,
    case: "historyHash",
    mean: hashMean,
    min: Math.min(...hashSamples),
    max: Math.max(...hashSamples),
    heapDeltaKb: 0,
    fullBuilds: 0,
    fullExports: 0,
    checkpoints: 0,
    automaticMergeVersions: 0,
  });
}

if (RECORD_SIZES.length > 1) {
  for (const kind of ["append", "merge", "join", "checkpoint"]) {
    const small = rows.find((row) => row.records === RECORD_SIZES[0] && row.case === kind);
    const large = rows.find((row) => row.records === RECORD_SIZES.at(-1) && row.case === kind);
    const ratio = large.mean / Math.max(small.mean, 0.000001);
    console.log(`${kind} 时间放大 ${ratio.toFixed(2)}x（记录规模 10x）`);
    if (ratio > SCALE_LIMIT) {
      throw new Error(`${kind} 出现疑似线性退化：${ratio.toFixed(2)}x > ${SCALE_LIMIT}x`);
    }
  }
}

console.table(rows.map((row) => ({
  records: row.records,
  case: row.case,
  msPerOp: Number(row.mean.toFixed(4)),
  minMs: Number(row.min.toFixed(4)),
  maxMs: Number(row.max.toFixed(4)),
  heapDeltaKb: Number(row.heapDeltaKb.toFixed(1)),
  fullBuilds: row.fullBuilds,
  fullExports: row.fullExports,
  checkpoints: row.checkpoints,
  automaticMergeVersions: row.automaticMergeVersions,
})));
printFooter();
