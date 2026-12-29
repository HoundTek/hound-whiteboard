/**
 * @file 调试轨迹记录器与协议摘要
 * @description 提供客户端与 Sync Hub 共用的分级事件记录器、安全序列化与 WebSocket 帧摘要，作为调试导出格式的单一事实源。
 * @module host/debug-trace
 * @author Zhou Chenyu
 */

/**
 * 调试轨迹格式标识
 * @type {string}
 */
const TRACE_SCHEMA = "hwb-debug-trace";

/**
 * 调试轨迹格式版本
 * @type {number}
 */
const TRACE_VERSION = 1;

/**
 * 轨迹档位常量
 * @description
 * - 0：摘要与异常（错误、告警、物化分歧、自愈、断连重连、人工书签、成员上下线）
 * - 1：语义操作（OperationRecord 入账、Hub 录单）
 * - 2：同步协议（WS 帧、blob 拉取、digest、非光标 awareness）
 * - 3：全量明细（一般日志、光标移动、高频输入/渲染事件）
 * @type {{ SUMMARY: 0, OPS: 1, WIRE: 2, VERBOSE: 3 }}
 */
const TRACE_TIERS = Object.freeze({
  SUMMARY: 0,
  OPS: 1,
  WIRE: 2,
  VERBOSE: 3,
});

/**
 * 默认内存环形缓冲上限
 * @type {number}
 */
const DEFAULT_MAX_EVENTS = 20000;

/**
 * 单个字符串字段截断上限
 * @type {number}
 */
const MAX_STRING_LENGTH = 4096;

/**
 * 单个数组截断上限
 * @type {number}
 */
const MAX_ARRAY_ITEMS = 64;

/**
 * 递归清洗最大深度
 * @type {number}
 */
const MAX_SANITIZE_DEPTH = 6;

/**
 * 获取当前单调毫秒数（优先 performance.now）
 * @returns {number} 毫秒时间戳
 */
function monotonicNow() {
  if (typeof globalThis.performance?.now === "function") {
    return globalThis.performance.now();
  }
  return Date.now();
}

/**
 * 将任意值清洗为可 JSON 序列化的安全副本
 * @description 拦截循环引用、Error 实例、Map/Set 与超大字符串或数组，避免调试采集抛出异常或撑爆导出体积。
 * @param {*} value - 待清洗值
 * @param {number} [depth=0] - 当前递归深度
 * @param {WeakSet<object>} [seen] - 已访问对象集合
 * @returns {*} 清洗后的安全值
 */
function sanitizeTraceValue(value, depth = 0, seen = new WeakSet()) {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return Number.isNaN(value) ? "NaN" : value;
  }
  if (typeof value === "string") {
    if (value.length <= MAX_STRING_LENGTH) return value;
    return `${value.slice(0, MAX_STRING_LENGTH)}...[truncated ${value.length} chars]`;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(typeof value.code === "string" ? { code: value.code } : {}),
      ...(typeof value.stack === "string"
        ? { stack: value.stack.split("\n").slice(0, 8).join("\n") }
        : {}),
    };
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return "[MaxDepth]";
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (value instanceof Set) {
      const items = [...value];
      return sanitizeTraceValue(items, depth + 1, seen);
    }
    if (value instanceof Map) {
      const obj = {};
      let count = 0;
      for (const [k, v] of value.entries()) {
        if (count >= MAX_ARRAY_ITEMS) {
          obj.__truncated = `${value.size - count} more entries`;
          break;
        }
        obj[String(k)] = sanitizeTraceValue(v, depth + 1, seen);
        count += 1;
      }
      return obj;
    }
    if (Array.isArray(value)) {
      const out = [];
      const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
      for (let i = 0; i < limit; i++) {
        out.push(sanitizeTraceValue(value[i], depth + 1, seen));
      }
      if (value.length > limit) {
        out.push(`[+${value.length - limit} more items]`);
      }
      return out;
    }
    const out = {};
    const keys = Object.keys(value);
    const limit = Math.min(keys.length, MAX_ARRAY_ITEMS);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      out[k] = sanitizeTraceValue(value[k], depth + 1, seen);
    }
    if (keys.length > limit) {
      out.__truncated = `${keys.length - limit} more keys`;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 将日志级别映射为默认轨迹档位
 * @param {string} level - 日志级别
 * @returns {0|1|2|3} 档位
 */
function tierForLogLevel(level) {
  if (level === "ERROR" || level === "WARN") return TRACE_TIERS.SUMMARY;
  if (level === "INFO") return TRACE_TIERS.WIRE;
  return TRACE_TIERS.VERBOSE;
}

/**
 * 生成 WebSocket 同步消息的轻量摘要（避免把整块 blob 写入事件流）
 * @param {Object} message - 原始同步消息
 * @returns {{ tier: 0|1|2|3, summary: Object }} 建议档位与摘要对象
 */
function summarizeWireMessage(message) {
  if (!message || typeof message !== "object") {
    return { tier: TRACE_TIERS.WIRE, summary: { type: "unknown" } };
  }
  const type = String(message.type ?? "unknown");
  const base = { type };
  if (typeof message.source === "string") base.source = message.source;
  if (typeof message.to === "string") base.to = message.to;
  if (typeof message.boardId === "string") base.boardId = message.boardId;

  switch (type) {
    case "join":
    case "joined":
    case "peer-joined":
    case "peer-left":
      if (Array.isArray(message.peers)) base.peers = [...message.peers];
      return { tier: TRACE_TIERS.SUMMARY, summary: base };

    case "records": {
      const records = Array.isArray(message.records) ? message.records : [];
      const blobKeys =
        message.blobs && typeof message.blobs === "object"
          ? Object.keys(message.blobs)
          : [];
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          count: records.length,
          ids: records.slice(0, 12).map((r) => r?.id).filter(Boolean),
          ...(records.length > 12 ? { more: records.length - 12 } : {}),
          blobCount: blobKeys.length,
        },
      };
    }

    case "request-init":
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          ...(message.lastSeen ? { lastSeen: { ...message.lastSeen } } : { full: true }),
          openMolCount: Array.isArray(message.openMols) ? message.openMols.length : 0,
        },
      };

    case "respond-init": {
      const records = Array.isArray(message.records) ? message.records : [];
      const blobKeys =
        message.blobs && typeof message.blobs === "object"
          ? Object.keys(message.blobs)
          : [];
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          count: records.length,
          firstId: records[0]?.id ?? null,
          lastId: records[records.length - 1]?.id ?? null,
          blobCount: blobKeys.length,
          openMolCount: Array.isArray(message.openMols) ? message.openMols.length : 0,
        },
      };
    }

    case "request-blobs": {
      const hashes = Array.isArray(message.hashes) ? message.hashes : [];
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          requestId: message.requestId ?? null,
          count: hashes.length,
          hashes: hashes.slice(0, 8),
        },
      };
    }

    case "respond-blobs": {
      const keys =
        message.blobs && typeof message.blobs === "object"
          ? Object.keys(message.blobs)
          : [];
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          requestId: message.requestId ?? null,
          count: keys.length,
          hashes: keys.slice(0, 8),
        },
      };
    }

    case "digest": {
      const digest = message.digest ?? {};
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          groupId: digest.groupId ?? null,
          historyHash: digest.historyHash ?? null,
          stateHash: digest.stateHash ?? null,
          layerHash: digest.layerHash ?? null,
          lastSeen: digest.lastSeen ?? null,
        },
      };
    }

    case "awareness": {
      const data = message.data ?? {};
      const kind = typeof data.kind === "string" ? data.kind : "unknown";
      const tier = kind === "cursor" ? TRACE_TIERS.VERBOSE : TRACE_TIERS.WIRE;
      return {
        tier,
        summary: {
          ...base,
          kind,
          ...(typeof data.groupId === "string" ? { groupId: data.groupId } : {}),
          ...(typeof data.molId === "string" ? { molId: data.molId } : {}),
          ...(typeof data.seq === "number" ? { seq: data.seq } : {}),
          ...(Array.isArray(data.affectedIds)
            ? { affectedIds: data.affectedIds.slice(0, 12) }
            : {}),
        },
      };
    }

    case "aom": {
      const event = message.event ?? {};
      return {
        tier: TRACE_TIERS.WIRE,
        summary: {
          ...base,
          action: event.action ?? event.type ?? null,
          objectIds: Array.isArray(event.objectIds) ? event.objectIds.slice(0, 12) : undefined,
        },
      };
    }

    default:
      return {
        tier: TRACE_TIERS.WIRE,
        summary: sanitizeTraceValue(base),
      };
  }
}

/**
 * 调试轨迹记录器
 * @class
 * @description 在客户端或 Sync Hub 进程内记录分级调试事件，支持环形容量控制、实时流式回调与结构化导出。
 * @author Zhou Chenyu
 */
class DebugTraceRecorder {
  /**
   * 角色标识（client 或 hub）
   * @type {"client" | "hub"}
   * @private
   */
  #role;

  /**
   * 上下文元数据
   * @type {Record<string, any>}
   * @private
   */
  #meta;

  /**
   * 内存事件上限
   * @type {number}
   * @private
   */
  #maxEvents;

  /**
   * 记录器启动墙钟毫秒数
   * @type {number}
   * @private
   */
  #startedAt;

  /**
   * 记录器启动单调毫秒数
   * @type {number}
   * @private
   */
  #startedMono;

  /**
   * 递增事件序号
   * @type {number}
   * @private
   */
  #seq;

  /**
   * 因缓冲上限丢弃的事件计数
   * @type {number}
   * @private
   */
  #droppedCount;

  /**
   * 已缓存事件列表
   * @type {Array<Object>}
   * @private
   */
  #events;

  /**
   * 实时写入回调（如 Hub 流式落盘）
   * @type {((event: Object) => void) | null}
   * @private
   */
  #onEvent;

  /**
   * 统计计数器
   * @type {{ warnCount: number, errorCount: number, opCount: number, divergedCount: number }}
   * @private
   */
  #counters;

  /**
   * 构造调试轨迹记录器
   * @param {Object} [options={}] - 构造选项
   * @param {"client" | "hub"} [options.role="client"] - 记录器角色
   * @param {Record<string, any>} [options.meta={}] - 初始元数据
   * @param {number} [options.maxEvents=20000] - 内存缓冲上限
   * @param {(event: Object) => void} [options.onEvent] - 逐条实时回调
   */
  constructor(options = {}) {
    this.#role = options.role === "hub" ? "hub" : "client";
    this.#meta = { ...(options.meta ?? {}) };
    this.#maxEvents =
      Number.isInteger(options.maxEvents) && options.maxEvents > 0
        ? options.maxEvents
        : DEFAULT_MAX_EVENTS;
    this.#startedAt = Date.now();
    this.#startedMono = monotonicNow();
    this.#seq = 0;
    this.#droppedCount = 0;
    this.#events = [];
    this.#onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this.#counters = {
      warnCount: 0,
      errorCount: 0,
      opCount: 0,
      divergedCount: 0,
    };
  }

  /**
   * 更新上下文元数据（如建板后补齐 source / boardId / syncUrl）
   * @param {Record<string, any>} patch - 元数据增量
   * @returns {void}
   */
  updateMeta(patch = {}) {
    if (!patch || typeof patch !== "object") return;
    Object.assign(this.#meta, sanitizeTraceValue(patch));
  }

  /**
   * 记录一条轨迹事件
   * @param {Object} entry - 事件输入
   * @param {0|1|2|3} [entry.tier=2] - 档位
   * @param {string} [entry.cat="log"] - 类别
   * @param {string} [entry.kind="event"] - 子类型
   * @param {string} [entry.level="INFO"] - 级别
   * @param {*} [entry.data] - 附加结构化数据
   * @param {number} [entry.t] - 可选覆盖墙钟时间戳
   * @returns {Object} 已记录的事件条目
   */
  record(entry = {}) {
    const tier =
      entry.tier === 0 || entry.tier === 1 || entry.tier === 2 || entry.tier === 3
        ? entry.tier
        : TRACE_TIERS.WIRE;
    const level = typeof entry.level === "string" ? entry.level : "INFO";
    const cat = typeof entry.cat === "string" ? entry.cat : "log";
    const kind = typeof entry.kind === "string" ? entry.kind : "event";
    const t = typeof entry.t === "number" && Number.isFinite(entry.t) ? entry.t : Date.now();
    const dt = Number((monotonicNow() - this.#startedMono).toFixed(2));
    const event = {
      seq: ++this.#seq,
      t,
      dt,
      tier,
      cat,
      kind,
      level,
      ...(entry.data !== undefined ? { data: sanitizeTraceValue(entry.data) } : {}),
    };

    if (level === "WARN") this.#counters.warnCount += 1;
    if (level === "ERROR") this.#counters.errorCount += 1;
    if (cat === "op" && kind === "op-append") this.#counters.opCount += 1;
    if (entry.data?.diverged === true) this.#counters.divergedCount += 1;

    if (this.#events.length >= this.#maxEvents) {
      this.#events.shift();
      this.#droppedCount += 1;
    }
    this.#events.push(event);

    if (this.#onEvent !== null) {
      try {
        this.#onEvent(event);
      } catch {
        // 调试流式回调失败不得影响业务路径
      }
    }
    return event;
  }

  /**
   * 写入一条来自 LogBus 的结构化日志
   * @param {{ level?: string, logger?: string, args?: any[], meta?: Object, timestamp?: number }} logEntry - 日志条目
   * @param {string} [cat="log"] - 类别（区分 worker / ui）
   * @returns {Object} 已记录的事件条目
   */
  recordLog(logEntry, cat = "log") {
    const level = String(logEntry?.level ?? "INFO");
    return this.record({
      tier: tierForLogLevel(level),
      cat,
      kind: "log",
      level,
      t: typeof logEntry?.timestamp === "number" ? logEntry.timestamp : Date.now(),
      data: {
        logger: logEntry?.logger ?? "unknown",
        args: Array.isArray(logEntry?.args) ? logEntry.args : [],
        ...(logEntry?.meta && Object.keys(logEntry.meta).length > 0
          ? { meta: logEntry.meta }
          : {}),
      },
    });
  }

  /**
   * 写入一条 WebSocket 协议帧摘要
   * @param {"in" | "out"} direction - 方向
   * @param {Object} message - 原始消息
   * @param {Record<string, any>} [extra] - 附加字段（如连接 source / boardId）
   * @returns {Object} 已记录的事件条目
   */
  recordWire(direction, message, extra = {}) {
    const { tier, summary } = summarizeWireMessage(message);
    return this.record({
      tier,
      cat: "wire",
      kind: direction === "in" ? "wire-in" : "wire-out",
      level: "INFO",
      data: { ...summary, ...extra },
    });
  }

  /**
   * 写入一条人工书签事件（始终归入 L0 摘要档）
   * @param {string} label - 书签描述
   * @param {Record<string, any>} [extra] - 附加信息
   * @returns {Object} 已记录的事件条目
   */
  mark(label, extra = {}) {
    return this.record({
      tier: TRACE_TIERS.SUMMARY,
      cat: "mark",
      kind: "mark",
      level: "INFO",
      data: { label: String(label ?? ""), ...extra },
    });
  }

  /**
   * 读取当前统计摘要
   * @returns {{ role: "client"|"hub", meta: Record<string, any>, startedAt: number, eventCount: number, droppedCount: number, warnCount: number, errorCount: number, opCount: number, divergedCount: number }} 统计信息
   */
  getStats() {
    return {
      role: this.#role,
      meta: { ...this.#meta },
      startedAt: this.#startedAt,
      eventCount: this.#events.length,
      droppedCount: this.#droppedCount,
      ...this.#counters,
    };
  }

  /**
   * 清空已缓存事件并重置计数
   * @returns {void}
   */
  clear() {
    this.#events = [];
    this.#droppedCount = 0;
    this.#startedAt = Date.now();
    this.#startedMono = monotonicNow();
    this.#seq = 0;
    this.#counters = {
      warnCount: 0,
      errorCount: 0,
      opCount: 0,
      divergedCount: 0,
    };
  }

  /**
   * 导出自包含的完整轨迹包
   * @param {Object} [snapshot] - 导出时刻状态快照
   * @returns {Object} 完整轨迹包
   */
  exportBundle(snapshot = null) {
    return {
      schema: TRACE_SCHEMA,
      version: TRACE_VERSION,
      role: this.#role,
      startedAt: this.#startedAt,
      exportedAt: new Date().toISOString(),
      meta: { ...this.#meta },
      droppedCount: this.#droppedCount,
      stats: this.getStats(),
      events: this.#events.map((event) => ({ ...event })),
      ...(snapshot !== null && snapshot !== undefined ? { snapshot } : {}),
    };
  }

  /**
   * 生成流式 JSONL 的首行头记录
   * @returns {Object} JSONL 头对象
   */
  createHeaderLine() {
    return {
      lineType: "header",
      schema: TRACE_SCHEMA,
      version: TRACE_VERSION,
      role: this.#role,
      startedAt: this.#startedAt,
      meta: { ...this.#meta },
    };
  }
}

export {
  DEFAULT_MAX_EVENTS,
  DebugTraceRecorder,
  TRACE_SCHEMA,
  TRACE_TIERS,
  TRACE_VERSION,
  sanitizeTraceValue,
  summarizeWireMessage,
  tierForLogLevel,
};
