/**
 * @file 同步中心服务器（Sync Hub）
 * @description 按板房间组织的轻量中心化 WebSocket 同步仓库（类 git bare）：持久化/缓存薄操作日志与内容寻址 blob，单跳响应 init 与按需拉取，并实时转发 awareness 与 AOM 事件。
 * @module host/sync/relay-server
 * @author Zhou Chenyu
 */

import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { createHubStore } from "./hub-store.js";
import { DebugTraceRecorder, TRACE_TIERS } from "../debug-trace.js";

/** Sync Hub 内部来源标识 */
const HUB_SOURCE = "__hub__";

/**
 * 中继消息协议（JSON over WebSocket）
 *
 * 客户端 → 服务器：
 * - `{type:"join", boardId, source}` 加入房间
 * - `{type:"records", records:[], blobs?}` 操作记录广播（薄记录）
 * - `{type:"aom", event:{}}` AOM 活动事件广播
 * - `{type:"awareness", data:{}}` awareness 广播（volatile：可丢、不进日志不参与收敛）
 * - `{type:"request-init", lastSeen?, openMols?}` 请求增量日志（无 lastSeen 为全量；openMols 为未闭合分子清单，供对端对账重放）
 * - `{type:"respond-init", to, records, blobs?, openMols?}` 定向全量响应
 * - `{type:"request-blobs", requestId, hashes:[]}` 按内容哈希批量请求缺失快照
 * - `{type:"respond-blobs", to, requestId, blobs:{}}` 定向返回命中的快照字典
 * - `{type:"digest", digest}` 周期状态摘要
 *
 * 服务器 → 客户端：
 * - `{type:"joined", source, peers:[]}` 加入确认与成员列表
 * - `{type:"peer-joined", source}` / `{type:"peer-left", source}` 成员变动
 * - `{type:"records", source, records:[], blobs?}` 记录转发（附来源）
 * - `{type:"aom", source, event:{}}` AOM 事件转发
 * - `{type:"awareness", source, data:{}}` awareness 转发
 * - `{type:"request-init", source, lastSeen?, openMols?}` 增量请求转发
 * - `{type:"respond-init", source, records, blobs?, openMols?}` 全量响应转发（定向）
 * - `{type:"request-blobs", source, requestId, hashes:[]}` 快照拉取请求转发
 * - `{type:"respond-blobs", source, requestId, blobs:{}}` 快照响应转发（定向）
 * - `{type:"digest", source, digest}` 摘要转发
 *
 * 连接管理：
 * - 心跳：服务器按 heartbeatMs 周期 ping 全部连接，一轮未回 pong 的连接被 terminate
 *   （走与 close 相同的移出路径，广播 peer-left）；ws 客户端与浏览器/undici WebSocket
 *   均按协议自动回 pong，正常端无感
 * - 同 source 重复 join：踢旧迎新——旧连接被 terminate（不广播 peer-left，由新连接的
 *   peer-joined 覆盖成员关系），合法重连可快速顶替半开死连接
 * - 默认绑定 127.0.0.1（仅本机）；显式传 host 才绑其他接口
 */

/**
 * 默认单条入站消息上限（16 MiB）
 * @type {number}
 */
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024;

/**
 * 默认单连接已排队发送字节上限（4 MiB）
 * @type {number}
 */
const DEFAULT_MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024;

/**
 * 默认 request-init 最小间隔毫秒数
 * @type {number}
 */
const DEFAULT_REQUEST_INIT_MIN_INTERVAL_MS = 1000;

/**
 * 校验非空字符串字段
 * @param {*} value - 待校验值
 * @returns {boolean} 是否合法
 */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * 向单个连接发送消息，背压超限或发送失败时清理连接
 * @param {WebSocket} ws - 连接
 * @param {Object} message - 消息体
 * @param {number} maxBufferedAmount - 已排队发送字节上限（<=0 不限制）
 * @param {Function} onError - 背压超限或发送失败回调
 * @returns {void}
 */
function send(ws, message, maxBufferedAmount, onError) {
  if (ws.readyState !== ws.OPEN) return;
  if (maxBufferedAmount > 0 && ws.bufferedAmount > maxBufferedAmount) {
    onError();
    return;
  }
  try {
    ws.send(JSON.stringify(message), (error) => {
      if (error) onError();
    });
  } catch {
    onError();
  }
}

/**
 * 创建同步中继服务器
 * @param {Object} [options={}] - 服务器选项
 * @param {number} [options.port=0] - 监听端口（0 为随机）
 * @param {string} [options.host="127.0.0.1"] - 监听地址（默认仅本机；跨设备需显式传 "0.0.0.0"）
 * @param {number} [options.heartbeatMs=30000] - 心跳间隔毫秒数（<=0 关闭心跳）；一轮未回 pong 的连接被 terminate
 * @param {number} [options.maxPayload=16777216] - 单条入站消息字节上限，由 ws 在接收时执行（0 不限制）
 * @param {number} [options.maxBufferedAmount=4194304] - 单连接已排队发送字节上限，超过时 terminate（<=0 不限制）
 * @param {number} [options.requestInitMinIntervalMs=1000] - 单连接 request-init 最小间隔毫秒数（<=0 不限制）
 * @param {string|null} [options.dataDir=null] - 可选磁盘持久化目录（缺省纯内存裸仓）
 * @param {string|null} [options.tracePath=null] - 可选流式 JSONL 轨迹落盘路径
 * @param {boolean} [options.trace=false] - 是否在内存中保留轨迹记录器（tracePath 有效时自动开启）
 * @returns {{ready: Promise<void>, port: number, address: () => Object|string|null, close: () => Promise<void>, roomSize: (boardId: string) => number, hubStats: (boardId: string) => {records: number, blobs: number, lastSeen: Object<string, number>}, exportTrace: () => Object|null}} 服务器句柄
 *
 * @description
 * 轻量中心化 Sync Hub（类 git init --bare）：不运行 BoardCore、AOM 或对象几何，
 * 仅按板房间维护薄操作日志与内容寻址 blob 裸仓，单跳响应 request-init / request-blobs，
 * 并在成员发来新薄记录时按需向发送端回拉缺失 blob，支持离线编辑上线 push/pull 与无其他在线端进房。
 */
function createRelayServer(options = {}) {
  const heartbeatMs = options.heartbeatMs ?? 30000;
  const maxBufferedAmount =
    options.maxBufferedAmount ?? DEFAULT_MAX_BUFFERED_AMOUNT;
  const requestInitMinIntervalMs =
    options.requestInitMinIntervalMs ?? DEFAULT_REQUEST_INIT_MIN_INTERVAL_MS;
  const hubStore = createHubStore({ dataDir: options.dataDir ?? null });
  const tracePath =
    typeof options.tracePath === "string" && options.tracePath.trim() !== ""
      ? options.tracePath
      : null;
  const traceEnabled = tracePath !== null || options.trace === true;
  /** @type {fs.WriteStream|null} */
  let traceStream = null;
  if (tracePath !== null) {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    traceStream = fs.createWriteStream(tracePath, { flags: "w", encoding: "utf8" });
  }
  const traceRecorder = traceEnabled
    ? new DebugTraceRecorder({
        role: "hub",
        meta: {
          host: options.host ?? "127.0.0.1",
          port: options.port ?? 0,
          dataDir: options.dataDir ?? null,
        },
        onEvent: (event) => {
          traceStream?.write(`${JSON.stringify({ lineType: "event", event })}\n`);
        },
      })
    : null;
  if (traceStream && traceRecorder) {
    traceStream.write(`${JSON.stringify(traceRecorder.createHeaderLine())}\n`);
  }
  let hubBlobReqSeq = 0;
  const wss = new WebSocketServer({
    port: options.port ?? 0,
    host: options.host ?? "127.0.0.1",
    maxPayload: options.maxPayload ?? DEFAULT_MAX_PAYLOAD,
  });
  /**
   * 监听就绪承诺：显式 host 时绑定经 DNS 查找为异步，就绪前 port/address 不可用
   * @type {Promise<void>}
   */
  const ready = new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  /**
   * 房间表
   * @type {Map<string, Map<string, WebSocket>>}
   */
  const rooms = new Map();

  /**
   * 向单个连接发送消息，失败时移出并断开
   * @param {WebSocket} ws - 连接
   * @param {Object} message - 消息体
   * @returns {void}
   */
  const sendTo = (ws, message) => {
    traceRecorder?.recordWire("out", message, {
      peer: ws.source ?? null,
      boardId: ws.boardId ?? null,
    });
    send(ws, message, maxBufferedAmount, () => terminateConnection(ws));
  };

  /**
   * 向房间内除排除者外全部成员广播
   * @param {Map<string, WebSocket>} room - 房间
   * @param {string|null} exceptSource - 排除的来源
   * @param {Object} message - 消息体
   * @returns {void}
   */
  const broadcast = (room, exceptSource, message) => {
    for (const [source, ws] of room) {
      if (source === exceptSource) continue;
      sendTo(ws, message);
    }
  };

  /**
   * 移出连接并广播离开
   * @param {WebSocket} ws - 连接
   * @returns {void}
   */
  const removeConnection = (ws) => {
    if (!ws.boardId || !ws.source) return;
    const room = rooms.get(ws.boardId);
    if (!room) return;
    if (room.get(ws.source) !== ws) return;
    room.delete(ws.source);
    traceRecorder?.record({
      tier: TRACE_TIERS.SUMMARY,
      cat: "hub",
      kind: "hub-peer-left",
      level: "INFO",
      data: { boardId: ws.boardId, source: ws.source, remaining: room.size },
    });
    broadcast(room, null, { type: "peer-left", source: ws.source });
    if (room.size === 0) {
      rooms.delete(ws.boardId);
    }
  };

  /**
   * 移出连接并安全终止底层套接字
   * @param {WebSocket} ws - 连接
   * @returns {void}
   */
  const terminateConnection = (ws) => {
    removeConnection(ws);
    try {
      ws.terminate();
    } catch {
      // 移出已完成，终止异常不再向其他连接扩散
    }
  };

  /**
   * 处理已加入房间后的业务消息
   * @param {WebSocket} ws - 连接
   * @param {Object} message - 已解析消息
   * @returns {void}
   */
  const handleRoomMessage = (ws, message) => {
    const room = rooms.get(ws.boardId);
    if (!room) return;
    switch (message.type) {
      case "records": {
        if (!Array.isArray(message.records)) return;
        if (
          message.blobs &&
          typeof message.blobs === "object" &&
          !Array.isArray(message.blobs)
        ) {
          hubStore.ingestBlobs(ws.boardId, message.blobs);
        traceRecorder?.record({
          tier: TRACE_TIERS.WIRE,
          cat: "hub",
          kind: "hub-blob-backfill",
          level: "INFO",
          data: {
            boardId: ws.boardId,
            from: ws.source,
            to: message.to,
            requestId: message.requestId,
            count: Object.keys(message.blobs).length,
          },
        });
        }
        const { missingHashes } = hubStore.ingestRecords(ws.boardId, message.records);
        traceRecorder?.record({
          tier: TRACE_TIERS.OPS,
          cat: "hub",
          kind: "hub-records-ingested",
          level: "INFO",
          data: {
            boardId: ws.boardId,
            source: ws.source,
            count: message.records.length,
            ids: message.records.slice(0, 12).map((r) => r?.id).filter(Boolean),
            missingBlobCount: missingHashes.length,
          },
        });
        broadcast(room, ws.source, {
          type: "records",
          source: ws.source,
          records: message.records,
          ...(message.blobs && typeof message.blobs === "object" && !Array.isArray(message.blobs)
            ? { blobs: message.blobs }
            : {}),
        });
        // 裸仓尚缺的 blob 哈希由发送端按需回传（已存在哈希天然去重零上传）
        if (missingHashes.length > 0) {
          sendTo(ws, {
            type: "request-blobs",
            source: HUB_SOURCE,
            requestId: `hub:${++hubBlobReqSeq}`,
            hashes: missingHashes,
          });
        }
        return;
      }
      case "aom":
        if (message.event === undefined || message.event === null) return;
        broadcast(room, ws.source, {
          type: "aom",
          source: ws.source,
          event: message.event,
        });
        return;
      case "awareness":
        // volatile 通道：纯转发，无确认无重发无缓存
        if (message.data === undefined || message.data === null) return;
        broadcast(room, ws.source, {
          type: "awareness",
          source: ws.source,
          data: message.data,
        });
        return;
      case "request-init": {
        const now = Date.now();
        if (
          requestInitMinIntervalMs > 0 &&
          now - ws.lastRequestInitAt < requestInitMinIntervalMs
        ) {
          return;
        }
        ws.lastRequestInitAt = now;
        const hubHasRecords = hubStore.hasRecords(ws.boardId);
        if (hubHasRecords) {
          const gapRecords = hubStore.filterGapRecords(ws.boardId, message.lastSeen);
          if (!message.lastSeen || gapRecords.length > 0) {
            sendTo(ws, {
              type: "respond-init",
              source: HUB_SOURCE,
              records: gapRecords,
            });
          }
          // 裸仓已单跳回答缺口记录：仅转发 openMols 供在线对端对账在途预览，不再触发 N 端重复 respond-init
          if (room.size > 1 && Array.isArray(message.openMols)) {
            broadcast(room, ws.source, {
              type: "request-init",
              source: ws.source,
              openMols: message.openMols,
              recordsHandledByHub: true,
            });
          }
          return;
        }
        broadcast(room, ws.source, {
          type: "request-init",
          source: ws.source,
          ...(message.lastSeen && typeof message.lastSeen === "object"
            ? { lastSeen: message.lastSeen }
            : {}),
          ...(Array.isArray(message.openMols)
            ? { openMols: message.openMols }
            : {}),
        });
        return;
      }
      case "respond-init": {
        if (!isNonEmptyString(message.to)) return;
        if (
          message.blobs &&
          typeof message.blobs === "object" &&
          !Array.isArray(message.blobs)
        ) {
          hubStore.ingestBlobs(ws.boardId, message.blobs);
        traceRecorder?.record({
          tier: TRACE_TIERS.WIRE,
          cat: "hub",
          kind: "hub-blob-backfill",
          level: "INFO",
          data: {
            boardId: ws.boardId,
            from: ws.source,
            to: message.to,
            requestId: message.requestId,
            count: Object.keys(message.blobs).length,
          },
        });
        }
        if (Array.isArray(message.records)) {
          hubStore.ingestRecords(ws.boardId, message.records);
        }
        if (message.to === HUB_SOURCE) return;
        const target = room.get(message.to);
        if (!target) return;
        sendTo(target, {
          type: "respond-init",
          source: ws.source,
          records: message.records,
          ...(message.blobs && typeof message.blobs === "object" && !Array.isArray(message.blobs)
            ? { blobs: message.blobs }
            : {}),
          ...(Array.isArray(message.openMols)
            ? { openMols: message.openMols }
            : {}),
        });
        return;
      }
      case "request-blobs": {
        if (
          !isNonEmptyString(message.requestId) ||
          !Array.isArray(message.hashes) ||
          message.hashes.length === 0
        ) {
          return;
        }
        const hashes = message.hashes.filter(
          (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash),
        );
        if (hashes.length === 0) return;
        const { found, foundCount, missing } = hubStore.getBlobs(ws.boardId, hashes);
        if (foundCount > 0) {
          sendTo(ws, {
            type: "respond-blobs",
            source: HUB_SOURCE,
            requestId: message.requestId,
            blobs: found,
          });
        }
        if (missing.length > 0) {
          broadcast(room, ws.source, {
            type: "request-blobs",
            source: ws.source,
            requestId: message.requestId,
            hashes: missing,
          });
        }
        return;
      }
      case "respond-blobs": {
        if (
          !isNonEmptyString(message.to) ||
          !isNonEmptyString(message.requestId) ||
          !message.blobs ||
          typeof message.blobs !== "object" ||
          Array.isArray(message.blobs)
        ) {
          return;
        }
        hubStore.ingestBlobs(ws.boardId, message.blobs);
        traceRecorder?.record({
          tier: TRACE_TIERS.WIRE,
          cat: "hub",
          kind: "hub-blob-backfill",
          level: "INFO",
          data: {
            boardId: ws.boardId,
            from: ws.source,
            to: message.to,
            requestId: message.requestId,
            count: Object.keys(message.blobs).length,
          },
        });
        if (message.to === HUB_SOURCE) return;
        const target = room.get(message.to);
        if (!target) return;
        sendTo(target, {
          type: "respond-blobs",
          source: ws.source,
          requestId: message.requestId,
          blobs: message.blobs,
        });
        return;
      }
      case "digest":
        broadcast(room, ws.source, {
          type: "digest",
          source: ws.source,
          digest: message.digest,
        });
        return;
      default:
        return;
    }
  };

  wss.on("connection", (ws) => {
    // 心跳存活标记：每轮 ping 前置 false，收到 pong 置回 true
    ws.isAlive = true;
    ws.lastRequestInitAt = -Infinity;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!message || typeof message.type !== "string") return;
      traceRecorder?.recordWire("in", message, {
        peer: ws.source ?? message.source ?? null,
        boardId: ws.boardId ?? message.boardId ?? null,
      });

      if (!ws.source) {
        // 首条消息必须是 join
        if (
          message.type !== "join" ||
          !isNonEmptyString(message.boardId) ||
          !isNonEmptyString(message.source)
        ) {
          return;
        }
        ws.boardId = message.boardId;
        ws.source = message.source;
        const finishJoin = () => {
          if (ws.readyState !== ws.OPEN) return;
          let room = rooms.get(message.boardId);
          if (!room) {
            room = new Map();
            rooms.set(message.boardId, room);
          }
          // 同 source 踢旧迎新：先落新连接再 terminate 旧连接，
          // 旧连接的 close 因房间表已易主而不再广播 peer-left
          const previous = room.get(message.source);
          const peers = [...room.keys()].filter((s) => s !== message.source);
          room.set(message.source, ws);
          if (previous && previous !== ws) {
            traceRecorder?.record({
              tier: TRACE_TIERS.SUMMARY,
              cat: "hub",
              kind: "hub-peer-replace",
              level: "WARN",
              data: { boardId: message.boardId, source: message.source },
            });
            terminateConnection(previous);
          }
          traceRecorder?.record({
            tier: TRACE_TIERS.SUMMARY,
            cat: "hub",
            kind: "hub-join",
            level: "INFO",
            data: { boardId: message.boardId, source: message.source, peers },
          });
          sendTo(ws, {
            type: "joined",
            source: message.source,
            peers,
            hub: {
              lastSeen: hubStore.getLastSeen(message.boardId),
            },
          });
          broadcast(room, message.source, {
            type: "peer-joined",
            source: message.source,
          });
        };
        if (options.dataDir) {
          void hubStore.ensureLoaded(message.boardId).then(finishJoin);
        } else {
          finishJoin();
        }
        return;
      }

      handleRoomMessage(ws, message);
    });
    ws.on("close", () => removeConnection(ws));
    ws.on("error", () => terminateConnection(ws));
  });

  /**
   * 心跳定时器：一轮未回 pong 的连接 terminate 并广播 peer-left，
   * 存活连接置假后 ping 一轮；ping 失败同样安全清出房间
   * @type {NodeJS.Timeout|null}
   */
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const ws of wss.clients) {
            if (!ws.isAlive) {
              traceRecorder?.record({
                tier: TRACE_TIERS.SUMMARY,
                cat: "hub",
                kind: "hub-heartbeat-timeout",
                level: "WARN",
                data: { boardId: ws.boardId ?? null, source: ws.source ?? null },
              });
              terminateConnection(ws);
              continue;
            }
            ws.isAlive = false;
            try {
              ws.ping((error) => {
                if (error) terminateConnection(ws);
              });
            } catch {
              terminateConnection(ws);
            }
          }
        }, heartbeatMs)
      : null;

  return {
    /**
     * 监听就绪承诺（ready 前 port/address 不可用）
     * @type {Promise<void>}
     */
    ready,

    /**
     * 实际监听端口
     * @type {number}
     */
    get port() {
      const address = wss.address();
      return typeof address === "object" && address !== null ? address.port : 0;
    },

    /**
     * 实际监听地址（net.Server.address() 原样返回）
     * @returns {Object|string|null} 地址信息
     */
    address() {
      return wss.address();
    },

    /**
     * 查询房间成员数
     * @param {string} boardId - 板 id
     * @returns {number} 成员数
     */
    roomSize(boardId) {
      return rooms.get(boardId)?.size ?? 0;
    },

    /**
     * 查询指定板在中心裸仓中的记录与快照统计
     * @param {string} boardId - 板 id
     * @returns {{records: number, blobs: number, lastSeen: Object<string, number>}}
     */
    hubStats(boardId) {
      return hubStore.stats(boardId);
    },

    /**
     * 导出 Sync Hub 轨迹快照（开启 trace 或 tracePath 时有效）
     * @returns {Object|null} 轨迹包；未开启时为 null
     */
    exportTrace() {
      if (!traceRecorder) return null;
      const roomSnapshot = {};
      for (const [boardId, room] of rooms.entries()) {
        roomSnapshot[boardId] = {
          peers: [...room.keys()],
          ...hubStore.stats(boardId),
        };
      }
      return traceRecorder.exportBundle({ rooms: roomSnapshot });
    },

    /**
     * 关闭服务器、断开全部连接并排空裸仓落盘与轨迹流
     * @returns {Promise<void>}
     */
    async close() {
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      const finalSnapshot = traceRecorder ? this.exportTrace()?.snapshot ?? null : null;
      for (const ws of wss.clients) {
        ws.terminate();
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await hubStore.close();
      if (traceStream) {
        if (finalSnapshot !== null) {
          traceStream.write(
            `${JSON.stringify({ lineType: "snapshot", snapshot: finalSnapshot })}\n`,
          );
        }
        await new Promise((resolve) => traceStream.end(resolve));
        traceStream = null;
      }
    },
  };
}

export { createRelayServer };
