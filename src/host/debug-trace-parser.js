/**
 * @file 调试轨迹分档解析器
 * @description 解析客户端 .json 与 Sync Hub .jsonl 轨迹包，支持按 L0-L3 四档过滤、多端跨机分叉检测、延迟/时钟偏置估算、时间窗切片以及导出 defineSyncScenario 回归测例骨架。
 * @module host/debug-trace-parser
 * @author Zhou Chenyu
 */

import { TRACE_SCHEMA, TRACE_TIERS } from "./debug-trace.js";

/**
 * 解析文本内容为标准化轨迹包（兼容单 JSON 与流式 JSONL）
 * @param {string} rawText - 文件原始文本
 * @param {string} [label="trace"] - 来源文件名或标签
 * @returns {Object} 标准化轨迹包
 */
function parseTraceText(rawText, label = "trace") {
  if (typeof rawText !== "string" || rawText.trim() === "") {
    throw new Error(`轨迹内容为空：${label}`);
  }
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.schema === TRACE_SCHEMA && Array.isArray(parsed.events)) {
        return {
          label,
          schema: parsed.schema,
          version: parsed.version ?? 1,
          role: parsed.role ?? "client",
          startedAt: parsed.startedAt ?? 0,
          exportedAt: parsed.exportedAt ?? null,
          meta: parsed.meta ?? {},
          droppedCount: parsed.droppedCount ?? 0,
          events: parsed.events,
          snapshot: parsed.snapshot ?? null,
        };
      }
    } catch {
      // 多行 JSONL 也会以 "{" 开头，回退逐行解析
    }
  }

  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== "");
  let header = null;
  let snapshot = null;
  const events = [];
  for (let i = 0; i < lines.length; i++) {
    let item;
    try {
      item = JSON.parse(lines[i]);
    } catch (error) {
      throw new Error(`解析 JSONL 第 ${i + 1} 行失败（${label}）：${error.message}`);
    }
    if (item.lineType === "header") {
      header = item;
    } else if (item.lineType === "snapshot") {
      snapshot = item.snapshot ?? null;
    } else if (item.lineType === "event" && item.event) {
      events.push(item.event);
    } else if (typeof item.seq === "number" && typeof item.t === "number") {
      events.push(item);
    }
  }
  if (!header && events.length === 0) {
    throw new Error(`未识别为 ${TRACE_SCHEMA} 格式：${label}`);
  }
  return {
    label,
    schema: header?.schema ?? TRACE_SCHEMA,
    version: header?.version ?? 1,
    role: header?.role ?? "hub",
    startedAt: header?.startedAt ?? events[0]?.t ?? 0,
    exportedAt: header?.exportedAt ?? null,
    meta: header?.meta ?? {},
    droppedCount: 0,
    events,
    snapshot,
  };
}

/**
 * 格式化毫秒时间戳为紧凑本地/UTC 时分秒毫秒
 * @param {number} ts - 毫秒时间戳
 * @returns {string} 形如 HH:MM:SS.mmm 的时间字符串
 */
function formatTimestamp(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "--:--:--.---";
  const d = new Date(ts);
  const pad2 = (n) => String(n).padStart(2, "0");
  const pad3 = (n) => String(n).padStart(3, "0");
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

/**
 * 解析时间参数（支持毫秒整数、ISO 字符串或 HH:MM:SS[.mmm]）
 * @param {string|number|null|undefined} input - 时间参数
 * @param {number} [referenceTs] - 用于补齐日期的参考时间戳
 * @returns {number|null} 毫秒时间戳
 */
function parseTimeInput(input, referenceTs) {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input === "number" && Number.isFinite(input)) return input;
  const text = String(input).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const hms = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
  if (hms && Number.isFinite(referenceTs)) {
    const base = new Date(referenceTs);
    base.setHours(
      Number(hms[1]),
      Number(hms[2]),
      Number(hms[3]),
      hms[4] ? Number(hms[4].padEnd(3, "0")) : 0,
    );
    return base.getTime();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 判断事件是否命中对象 id 或操作 id 过滤
 * @param {Object} event - 轨迹事件
 * @param {{ objectId?: string|null, opId?: string|null }} filters - 过滤条件
 * @returns {boolean} 是否匹配
 */
function matchesEntityFilters(event, filters) {
  if (!filters.objectId && !filters.opId) return true;
  const serialized = JSON.stringify(event.data ?? {});
  if (filters.objectId && !serialized.includes(filters.objectId)) return false;
  if (filters.opId && !serialized.includes(filters.opId)) return false;
  return true;
}

/**
 * 提取单个轨迹包的摘要信息（L0）
 * @param {Object} bundle - 标准化轨迹包
 * @returns {Object} 单端摘要
 */
function summarizeBundle(bundle) {
  const events = bundle.events ?? [];
  const tierCounts = [0, 0, 0, 0];
  let warnCount = 0;
  let errorCount = 0;
  let opCount = 0;
  let repairCount = 0;
  let disconnectCount = 0;
  const divergedEvents = [];
  const marks = [];

  for (const ev of events) {
    if (ev.tier >= 0 && ev.tier <= 3) tierCounts[ev.tier] += 1;
    if (ev.level === "WARN") warnCount += 1;
    if (ev.level === "ERROR") errorCount += 1;
    if (ev.cat === "op" && ev.kind === "op-append") opCount += 1;
    if (ev.kind === "sync-repair-state" || ev.kind === "sync-repair-history") {
      repairCount += 1;
    }
    if (ev.kind === "sync-disconnect" || ev.kind === "hub-heartbeat-timeout") {
      disconnectCount += 1;
    }
    if (ev.data?.diverged === true) {
      divergedEvents.push({
        t: ev.t,
        seq: ev.seq,
        opId: ev.data.id ?? null,
        stateHash: ev.data.stateHash ?? null,
        derivedStateHash: ev.data.derivedStateHash ?? null,
        layerHash: ev.data.layerHash ?? null,
        derivedLayerHash: ev.data.derivedLayerHash ?? null,
      });
    }
    if (ev.cat === "mark") {
      marks.push({ t: ev.t, label: ev.data?.label ?? "" });
    }
  }

  const firstT = events[0]?.t ?? bundle.startedAt ?? 0;
  const lastT = events[events.length - 1]?.t ?? firstT;
  const history = bundle.snapshot?.history ?? null;
  const counts = bundle.snapshot?.counts ?? null;
  const finalDerivedConsistent = history
    ? history.stateHash === history.derivedStateHash &&
      history.layerHash === history.derivedLayerHash
    : null;

  return {
    label: bundle.label,
    role: bundle.role,
    source: bundle.meta?.source ?? (bundle.role === "hub" ? "__hub__" : bundle.label),
    boardId: bundle.meta?.boardId ?? null,
    syncUrl: bundle.meta?.syncUrl ?? null,
    timeSpanMs: Math.max(0, lastT - firstT),
    firstT,
    lastT,
    eventCount: events.length,
    droppedCount: bundle.droppedCount ?? 0,
    tierCounts,
    warnCount,
    errorCount,
    opCount,
    repairCount,
    disconnectCount,
    divergedCount: divergedEvents.length,
    firstDivergence: divergedEvents[0] ?? null,
    marks,
    history,
    counts,
    finalDerivedConsistent,
  };
}

/**
 * 对比多份客户端轨迹包的最终状态、缺失记录与跨端传播延迟
 * @param {Object[]} bundles - 全部轨迹包
 * @returns {Object} 多端对比结果
 */
function compareBundles(bundles) {
  const clients = bundles.filter((b) => b.role === "client");
  if (clients.length < 2) {
    return { comparable: false, clients: clients.length };
  }

  const ref = clients[0];
  const refSource = ref.meta?.source ?? ref.label;
  const refHistory = ref.snapshot?.history ?? null;
  const hashMismatches = [];

  for (let i = 1; i < clients.length; i++) {
    const peer = clients[i];
    const peerSource = peer.meta?.source ?? peer.label;
    const peerHistory = peer.snapshot?.history ?? null;
    if (!refHistory || !peerHistory) continue;
    for (const field of ["groupId", "historyHash", "stateHash", "layerHash"]) {
      if (refHistory[field] !== peerHistory[field]) {
        hashMismatches.push({
          field,
          [refSource]: refHistory[field],
          [peerSource]: peerHistory[field],
        });
      }
    }
  }

  // 记录集合差异
  const recordSets = new Map();
  for (const client of clients) {
    const src = client.meta?.source ?? client.label;
    const ids = new Set();
    for (const r of client.snapshot?.records ?? []) {
      if (typeof r?.id === "string") ids.add(r.id);
    }
    for (const ev of client.events ?? []) {
      if (ev.cat === "op" && ev.kind === "op-append" && typeof ev.data?.id === "string") {
        ids.add(ev.data.id);
      }
    }
    recordSets.set(src, ids);
  }
  const allIds = new Set();
  for (const set of recordSets.values()) {
    for (const id of set) allIds.add(id);
  }
  const missingByPeer = {};
  for (const [src, set] of recordSets.entries()) {
    const missing = [...allIds].filter((id) => !set.has(id)).sort();
    if (missing.length > 0) missingByPeer[src] = missing;
  }

  // 跨端记录传播时间差统计（发送端本地 op-append 到接收端远端 op-append 的墙钟差）
  const localAppendTime = new Map();
  for (const client of clients) {
    for (const ev of client.events ?? []) {
      if (ev.cat === "op" && ev.kind === "op-append" && ev.data?.isLocal === true) {
        localAppendTime.set(ev.data.id, {
          from: client.meta?.source ?? client.label,
          t: ev.t,
        });
      }
    }
  }
  const linkDeltas = new Map();
  for (const client of clients) {
    const to = client.meta?.source ?? client.label;
    for (const ev of client.events ?? []) {
      if (ev.cat === "op" && ev.kind === "op-append" && ev.data?.isLocal === false) {
        const sent = localAppendTime.get(ev.data.id);
        if (!sent || sent.from === to) continue;
        const key = `${sent.from}->${to}`;
        const list = linkDeltas.get(key) ?? [];
        list.push(ev.t - sent.t);
        linkDeltas.set(key, list);
      }
    }
  }
  const deliveryStats = {};
  for (const [link, deltas] of linkDeltas.entries()) {
    deltas.sort((a, b) => a - b);
    const sum = deltas.reduce((acc, v) => acc + v, 0);
    deliveryStats[link] = {
      count: deltas.length,
      minMs: deltas[0],
      medianMs: deltas[Math.floor(deltas.length / 2)],
      avgMs: Math.round(sum / deltas.length),
      maxMs: deltas[deltas.length - 1],
    };
  }

  // 同历史哈希（相同记录集合）下最早出现状态或层序分叉的点
  const stateByHistoryHash = new Map();
  const sameHistoryDivergences = [];
  for (const client of clients) {
    const src = client.meta?.source ?? client.label;
    for (const ev of client.events ?? []) {
      if (ev.cat !== "op" || ev.kind !== "op-append") continue;
      const hh = ev.data?.historyHash;
      if (!hh) continue;
      const prev = stateByHistoryHash.get(hh);
      const entry = {
        source: src,
        t: ev.t,
        opId: ev.data.id,
        groupId: ev.data.groupId ?? null,
        stateHash: ev.data.stateHash ?? null,
        layerHash: ev.data.layerHash ?? null,
      };
      if (!prev) {
        stateByHistoryHash.set(hh, entry);
      } else if (
        prev.source !== src &&
        prev.groupId === entry.groupId &&
        (prev.stateHash !== entry.stateHash || prev.layerHash !== entry.layerHash)
      ) {
        sameHistoryDivergences.push({
          historyHash: hh,
          groupId: entry.groupId,
          a: prev,
          b: entry,
        });
      }
    }
  }

  return {
    comparable: true,
    converged: hashMismatches.length === 0 && Object.keys(missingByPeer).length === 0,
    hashMismatches,
    missingByPeer,
    deliveryStats,
    sameHistoryDivergences: sameHistoryDivergences.slice(0, 10),
  };
}

/**
 * 综合分析单份或多份轨迹包并按档位筛选合并事件流
 * @param {Object[]} bundles - 标准化轨迹包数组
 * @param {Object} [options={}] - 筛选选项
 * @param {0|1|2|3} [options.tier=0] - 输出最高档位（包含 <= tier 的事件）
 * @param {string|null} [options.source=null] - 仅保留指定端（source 或 label）
 * @param {string|null} [options.objectId=null] - 按对象 id 过滤
 * @param {string|null} [options.opId=null] - 按操作记录 id 过滤
 * @param {string|number|null} [options.around=null] - 时间窗中心点
 * @param {number} [options.windowMs=2000] - 时间窗半径毫秒数
 * @param {number} [options.limit=500] - 最多返回事件数（<=0 不限）
 * @returns {Object} 结构化分析报告
 */
function analyzeTraces(bundles, options = {}) {
  const tier =
    options.tier === 0 || options.tier === 1 || options.tier === 2 || options.tier === 3
      ? options.tier
      : TRACE_TIERS.SUMMARY;
  const sourceFilter = options.source ? String(options.source) : null;
  const objectId = options.objectId ? String(options.objectId) : null;
  const opId = options.opId ? String(options.opId) : null;
  const windowMs =
    typeof options.windowMs === "number" && options.windowMs >= 0
      ? options.windowMs
      : 2000;
  const limit = typeof options.limit === "number" ? options.limit : 500;

  const summaries = bundles.map(summarizeBundle);
  const comparison = compareBundles(bundles);

  const referenceTs = summaries.find((s) => s.firstT > 0)?.firstT ?? Date.now();
  const aroundTs = parseTimeInput(options.around, referenceTs);

  const timeline = [];
  for (const bundle of bundles) {
    const peerLabel =
      bundle.meta?.source ?? (bundle.role === "hub" ? "hub" : bundle.label);
    if (sourceFilter && peerLabel !== sourceFilter && bundle.label !== sourceFilter) {
      continue;
    }
    for (const ev of bundle.events ?? []) {
      if (ev.tier > tier) continue;
      if (aroundTs !== null && Math.abs(ev.t - aroundTs) > windowMs) continue;
      if (!matchesEntityFilters(ev, { objectId, opId })) continue;
      timeline.push({
        peer: peerLabel,
        role: bundle.role,
        ...ev,
      });
    }
  }
  timeline.sort((a, b) => a.t - b.t || a.seq - b.seq);

  const totalMatched = timeline.length;
  const events = limit > 0 && timeline.length > limit ? timeline.slice(0, limit) : timeline;

  return {
    options: { tier, source: sourceFilter, objectId, opId, aroundTs, windowMs, limit },
    summaries,
    comparison,
    totalMatched,
    truncated: totalMatched > events.length,
    events,
  };
}

/**
 * 格式化单条事件为紧凑可读单行
 * @param {Object} ev - 合并后的轨迹事件
 * @returns {string} 可读行
 */
function formatEventLine(ev) {
  const ts = formatTimestamp(ev.t);
  const head = `[${ts}] [L${ev.tier}] [${ev.peer}] ${ev.cat}/${ev.kind}`;
  const d = ev.data ?? {};
  if (ev.cat === "mark") {
    return `${head} === ${d.label ?? ""} ===`;
  }
  if (ev.cat === "op" && ev.kind === "op-append") {
    const dir = d.isLocal ? "LOCAL" : "REMOTE";
    const obj = d.objectId ? ` obj=${d.objectId}` : "";
    const group = d.groupId ? ` grp=${d.groupId}` : "";
    const div = d.diverged ? " [DIVERGED!]" : "";
    return `${head} ${dir} ${d.id} (${d.type})${obj}${group} state=${d.stateHash ?? "?"} layer=${d.layerHash ?? "?"}${div}`;
  }
  if (ev.cat === "wire") {
    const dir = ev.kind === "wire-in" ? "<-" : "->";
    const extra =
      d.type === "records"
        ? ` count=${d.count} ids=[${(d.ids ?? []).join(",")}] blobs=${d.blobCount}`
        : d.type === "respond-init"
          ? ` count=${d.count} blobs=${d.blobCount}`
          : d.type === "request-blobs" || d.type === "respond-blobs"
            ? ` req=${d.requestId} count=${d.count}`
            : d.type === "awareness"
              ? ` kind=${d.kind}${d.molId ? ` mol=${d.molId}` : ""}${d.affectedIds ? ` affected=[${d.affectedIds.join(",")}]` : ""}`
              : d.type === "digest"
                ? ` grp=${d.groupId} hist=${d.historyHash} state=${d.stateHash} layer=${d.layerHash}`
                : "";
    const src = d.source ? ` src=${d.source}` : "";
    const to = d.to ? ` to=${d.to}` : "";
    return `${head} ${dir} ${d.type}${src}${to}${extra}`;
  }
  if (ev.cat === "log" || ev.cat === "ui") {
    const argsText = Array.isArray(d.args)
      ? d.args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")
      : JSON.stringify(d);
    return `${head} [${ev.level}] ${d.logger ? `${d.logger}: ` : ""}${argsText}`;
  }
  return `${head} [${ev.level}] ${JSON.stringify(d)}`;
}

/**
 * 将分析报告渲染为文本或 Markdown
 * @param {Object} report - analyzeTraces 的返回值
 * @param {"text"|"md"} [format="text"] - 输出格式
 * @returns {string} 格式化后的报告文本
 */
function formatTraceReport(report, format = "text") {
  const isMd = format === "md";
  const lines = [];
  const h1 = (t) => (isMd ? `# ${t}` : `=== ${t} ===`);
  const h2 = (t) => (isMd ? `## ${t}` : `--- ${t} ---`);

  lines.push(h1(`HWB 调试轨迹分析（L${report.options.tier} 档）`));
  lines.push("");
  lines.push(h2("端与中心摘要（L0）"));
  for (const s of report.summaries) {
    const hashInfo = s.history
      ? `group=${s.history.groupId} hist=${s.history.historyHash} state=${s.history.stateHash} layer=${s.history.layerHash} derivedOK=${s.finalDerivedConsistent}`
      : "无客户端历史快照";
    const spanSec = (s.timeSpanMs / 1000).toFixed(2);
    lines.push(
      `- [${s.role}] ${s.source} (${s.label}) | 时长 ${spanSec}s | 事件 ${s.eventCount} (L0:${s.tierCounts[0]} L1:${s.tierCounts[1]} L2:${s.tierCounts[2]} L3:${s.tierCounts[3]}, 丢弃 ${s.droppedCount}) | WARN:${s.warnCount} ERROR:${s.errorCount} 自愈:${s.repairCount} 断连:${s.disconnectCount} 分歧:${s.divergedCount}`,
    );
    lines.push(`  状态：${hashInfo}`);
    if (s.firstDivergence) {
      lines.push(
        `  ⚠️ 首次应然/物化分歧：${formatTimestamp(s.firstDivergence.t)} op=${s.firstDivergence.opId} state=${s.firstDivergence.stateHash} vs derived=${s.firstDivergence.derivedStateHash} layer=${s.firstDivergence.layerHash} vs derived=${s.firstDivergence.derivedLayerHash}`,
      );
    }
    if (s.marks.length > 0) {
      lines.push(
        `  书签：${s.marks.map((m) => `${formatTimestamp(m.t)} "${m.label}"`).join("；")}`,
      );
    }
  }

  if (report.comparison.comparable) {
    lines.push("");
    lines.push(h2("多端一致性对比"));
    lines.push(
      `- 最终收敛：${report.comparison.converged ? "✅ 一致" : "❌ 存在分叉或缺失"}`,
    );
    for (const m of report.comparison.hashMismatches) {
      lines.push(`  - 哈希不一致 (${m.field})：${JSON.stringify(m)}`);
    }
    for (const [peer, missing] of Object.entries(report.comparison.missingByPeer)) {
      lines.push(`  - ${peer} 缺失 ${missing.length} 条记录：${missing.slice(0, 12).join(", ")}`);
    }
    for (const div of report.comparison.sameHistoryDivergences) {
      lines.push(
        `  - ⚠️ 同历史哈希 (${div.historyHash}, group=${div.groupId}) 下物化分叉：${div.a.source}(state=${div.a.stateHash}, layer=${div.a.layerHash}) vs ${div.b.source}(state=${div.b.stateHash}, layer=${div.b.layerHash})`,
      );
    }
    const links = Object.entries(report.comparison.deliveryStats);
    if (links.length > 0) {
      lines.push("- 跨端观测延迟（含两机时钟偏置）：");
      for (const [link, st] of links) {
        lines.push(
          `  - ${link}：n=${st.count}, min=${st.minMs}ms, median=${st.medianMs}ms, avg=${st.avgMs}ms, max=${st.maxMs}ms`,
        );
      }
    }
  }

  lines.push("");
  lines.push(
    h2(
      `事件时间轴（命中 ${report.totalMatched} 条${report.truncated ? `，已截断显示前 ${report.events.length} 条` : ""}）`,
    ),
  );
  if (isMd) lines.push("```text");
  if (report.events.length === 0) {
    lines.push("(无匹配事件)");
  } else {
    for (const ev of report.events) {
      lines.push(formatEventLine(ev));
    }
  }
  if (isMd) lines.push("```");

  return lines.join("\n");
}

/**
 * 从轨迹包生成 defineSyncScenario 回归测例骨架代码
 * @param {Object[]} bundles - 轨迹包数组
 * @returns {string} 可粘贴到 tests/ 的 Jest 测例骨架
 */
function generateScenarioSkeleton(bundles) {
  const clients = bundles.filter((b) => b.role === "client");
  const peers = clients.map((c) => c.meta?.source ?? c.label);
  const comp = compareBundles(bundles);

  // 收集各端本地操作按相对秒数排列
  const localOps = [];
  let t0 = Infinity;
  for (const client of clients) {
    const src = client.meta?.source ?? client.label;
    for (const ev of client.events ?? []) {
      if (ev.cat === "op" && ev.kind === "op-append" && ev.data?.isLocal === true) {
        if (ev.t < t0) t0 = ev.t;
        localOps.push({
          t: ev.t,
          source: src,
          id: ev.data.id,
          type: ev.data.type,
          objectId: ev.data.objectId ?? null,
          groupId: ev.data.groupId ?? "main",
        });
      }
    }
  }
  localOps.sort((a, b) => a.t - b.t);
  if (!Number.isFinite(t0)) t0 = 0;

  const latencyObj = {};
  for (const [link, st] of Object.entries(comp.deliveryStats ?? {})) {
    const [from, to] = link.split("->");
    latencyObj[from] = latencyObj[from] ?? {};
    latencyObj[from][to] = Math.max(0.05, Number((Math.abs(st.medianMs) / 1000).toFixed(2)));
  }

  const timelineLines = localOps.map((op) => {
    const at = Number(((op.t - t0) / 1000).toFixed(3));
    return `    // ${op.id} (${op.type}${op.objectId ? ` obj=${op.objectId}` : ""}, group=${op.groupId})\n    { at: ${at}, source: ${JSON.stringify(op.source)}, action: custom(async ({ api }) => { /* TODO: 填入对应动作 */ }) },`;
  });

  const endAt =
    localOps.length > 0
      ? Number(((localOps[localOps.length - 1].t - t0) / 1000 + 2).toFixed(2))
      : 2;

  return `// 由 parse-trace --to-scenario 从真实联调轨迹生成的声明式测例骨架
import { custom, defineSyncScenario } from "./sync-scenario.js";

test("从跨端轨迹提取的回归场景", async () => {
  const scenario = defineSyncScenario({
    peers: ${JSON.stringify(peers.length > 0 ? peers : ["a", "b"])},
    latency: ${JSON.stringify(latencyObj, null, 2).replace(/\n/g, "\n    ")},
    timeline: [
${timelineLines.join("\n")}
    ],
    checkpoints: {
      converged: ${endAt},
    },
  });

  const sim = await scenario.start();
  await sim.runTo("converged");
  // TODO: 补充状态/层序/对象一致性断言
});
`;
}

export {
  analyzeTraces,
  compareBundles,
  formatEventLine,
  formatTraceReport,
  formatTimestamp,
  generateScenarioSkeleton,
  parseTimeInput,
  parseTraceText,
  summarizeBundle,
};
