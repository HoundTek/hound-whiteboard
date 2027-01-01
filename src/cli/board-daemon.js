/**
 * @file 板 daemon
 * @description owner/proxy 两态常驻进程：无 owner 时持板落盘，GUI 持盘时把 CLI RPC 代理给 owner。
 * @module cli/board-daemon
 * @author Zhou Chenyu
 */

import { WebSocketServer } from "ws";
import { openBoardSession } from "./board-session.js";
import { t } from "./i18n.js";
import { BOARD_API_ROUTES } from "../kernel/api/board-api-routes.js";
import { invokeBoardApiRoute } from "../kernel/api/board-api-residency.js";
import {
  DEFAULT_OWNER_RESIDENT_CHUNKS,
  createOwnerResidencyCache,
} from "../kernel/board/residency-cache.js";
import { createNetworkCoordinator } from "../host/sync/network-coordinator.js";
import { createAmendForwarder } from "../host/sync/amend-forwarder.js";
import {
  isValidDaemonName,
  resolveDaemonIdentity,
  writeEntry,
  removeEntry,
  readEntry,
  isDaemonAlive,
} from "./daemon-registry.js";
import {
  OWNER_FILE,
  OWNER_LOCK_FILE,
  OWNER_TRANSPORT_KINDS,
  createDaemonOwnerClaim,
  ownerClaimToDaemonDescriptor,
} from "../kernel/board/owner-claim.js";
import {
  acquireOwnerLock,
  claimBoard,
  isOwnerClaimAlive,
  readOwnerClaim,
  releaseOwnerClaim,
  removeOwnerClaimFile,
  writeOwnerClaim,
} from "./board-claim.js";
import { connectOwnerByClaim } from "./owner-client.js";

/** daemon 模式：无 owner 时持板落盘 */
const DAEMON_MODE_OWNER = "owner";
/** daemon 模式：GUI 持盘时代理 CLI RPC */
const DAEMON_MODE_PROXY = "proxy";

/**
 * 创建串行任务队列
 * @returns {{enqueue: Function, drain: Function}} 队列操作面
 *
 * @description
 * 队列保证前一条任务（RPC 的 invoke+落盘）完成后才执行下一条：并发客户端到达的
 * 异步方法（addObject/commitObjects 等内部有真实 await 让出）不会交错执行。
 * 单条失败不中断队列（错误已在任务内转为响应或日志）。
 */
function createQueue() {
  /** @type {Promise<void>} 队列尾链 */
  let tail = Promise.resolve();
  return {
    /**
     * 将任务排入队尾
     * @param {() => Promise<void>} task - 任务
     * @returns {Promise<void>} 任务结果
     */
    enqueue(task) {
      const run = tail.then(task);
      tail = run.catch(() => {});
      return run;
    },
    /**
     * 排空：等待全部已入队任务完成
     * @returns {Promise<void>}
     */
    drain() {
      return tail;
    },
  };
}

/**
 * daemon 反向让权给 GUI 后的保护宽限窗口（毫秒）
 * @description 防止 GUI 读盘与启动 owner RPC 期间被轮询抢回写权；GUI 启动成功连接后立即解除，
 * 若 GUI 启动中途崩溃则宽限到期后 daemon 自动接回。
 * @type {number}
 */
const DEFAULT_HANDOVER_GRACE_MS = 5000;

/**
 * 虽不触发视口渲染 flush 但会写入日志/盘面状态的路由（daemon 侧响应前须 flush 落盘）
 * @type {Set<string>}
 */
const DAEMON_DISK_FLUSH_ROUTES = new Set([
  "commitObjects",
  "addActiveObjects",
  "discardActiveObjects",
  "endSupra",
  "abortSupra",
]);

/**
 * 读取板目录下的 daemon 描述
 * @param {string} rootPath - 板目录
 * @returns {Promise<Object|null>} daemon 描述；无 daemon owner 或非法时为 null
 */
async function readDaemonDescriptor(rootPath) {
  const claim = await readOwnerClaim(rootPath);
  const daemon = ownerClaimToDaemonDescriptor(claim);
  if (daemon === null) return null;
  return { ...daemon, rootPath };
}

/**
 * 启动板 daemon
 * @param {Object} options - 启动选项
 * @param {string} options.name - daemon 名（注册表唯一标识，不可与存活 daemon 重复）
 * @param {string} options.rootPath - 板目录（必须是既有板）
 * @param {string} [options.source] - 协作身份；省略时按注册表 name→source 映射解析（首启生成持久化）
 * @param {string} [options.boardId] - 中继房间 id；省略时用板目录路径
 * @param {string} [options.relayUrl] - 中继地址；省略时 daemon 不参与协作
 * @param {number} [options.port=0] - 监听端口（0 为随机）
 * @param {string} [options.host="127.0.0.1"] - 监听地址
 * @param {string} [options.logFile] - 日志文件路径（仅登记到注册表，供 daemon logs/restart 使用）
 * @param {number} [options.handoverPollMs=1000] - proxy 模式下轮询 GUI claim 是否消失并接管的间隔（毫秒，0 关闭轮询）
 * @param {number} [options.residentChunks=32] - owner 模式驻留缓存预算（FULL 持有的区块数）
 * @param {boolean} [options.exitOnZero=true] - 引用归零时是否退出进程
 * @returns {Promise<{name: string, rootPath: string, port: number, source: string, mode: string, close: Function, residencyStats: Function}>} daemon 句柄
 *
 * @description
 * 无活 owner 时进入 owner 模式：写 `.owner.json`、以部分驻留打开 BoardCore 并落盘。
 * 已有活 GUI owner 时进入 proxy 模式：不打开 BoardCore、不写 claim，只把 CLI RPC 转发给 GUI owner；
 * GUI 关闭并释放 claim 后，daemon 经请求触发或轮询接管板目录并切换为 owner 模式。
 * 已有活 daemon owner 时拒绝启动。
 *
 * 启动全程持有板目录 owner 锁（.owner.lock）；所有退出路径（含中途失败）都释放锁。
 */
async function startBoardDaemon(options) {
  const rootPath = options?.rootPath;
  if (typeof rootPath !== "string" || rootPath.trim() === "") {
    throw new Error(t("err.boardPathMissing"));
  }
  const residentChunks =
    options?.residentChunks ?? DEFAULT_OWNER_RESIDENT_CHUNKS;
  if (!Number.isInteger(residentChunks) || residentChunks <= 0) {
    throw new Error(t("err.invalidResidentChunks"));
  }
  const releaseOwnerLock = await acquireOwnerLock(rootPath);
  try {
    return await startBoardDaemonLocked(options);
  } finally {
    await releaseOwnerLock();
  }
}

/**
 * 持锁执行 daemon 启动（startBoardDaemon 的内层，调用方必须已持有 owner 锁）
 * @param {Object} options - 启动选项（同 startBoardDaemon）
 * @returns {Promise<Object>} daemon 句柄
 * @private
 */
async function startBoardDaemonLocked(options) {
  const name = options?.name;
  if (!isValidDaemonName(name)) {
    throw new Error(t("err.invalidDaemonName", { name }));
  }
  const rootPath = options?.rootPath;
  if (typeof rootPath !== "string" || rootPath.trim() === "") {
    throw new Error(t("err.boardPathMissing"));
  }

  // name 查重：注册表同名且存活的 daemon 拒绝启动；僵尸条目可覆盖
  const registered = await readEntry(name);
  if (registered !== null && (await isDaemonAlive(registered.port))) {
    throw new Error(
      t("err.daemonAlreadyRunning", {
        name,
        path: registered.rootPath,
        port: registered.port,
      }),
    );
  }

  // 板目录占用：活 daemon owner 拒绝启动；活 GUI owner 进入 proxy 模式
  const existingClaim = await readOwnerClaim(rootPath);
  const existingLive =
    existingClaim !== null && (await isOwnerClaimAlive(existingClaim));
  let mode = DAEMON_MODE_OWNER;
  if (existingLive) {
    if (existingClaim.transport.kind === OWNER_TRANSPORT_KINDS.DAEMON) {
      throw new Error(
        t("err.boardOccupiedByDaemon", {
          port: existingClaim.transport.port,
          source: existingClaim.source,
        }),
      );
    }
    if (existingClaim.transport.kind !== OWNER_TRANSPORT_KINDS.GUI) {
      throw new Error(
        t("err.boardClaimedByOtherOwner", {
          pid: existingClaim.pid,
          source: existingClaim.source,
        }),
      );
    }
    mode = DAEMON_MODE_PROXY;
  }

  // 身份解析：显式 --source 优先；否则按注册表 name→source 映射（首启生成持久化）
  const source =
    typeof options.source === "string" && options.source !== ""
      ? options.source
      : await resolveDaemonIdentity(name);

  let closed = false;
  /** @type {Promise<void>|null} 共享关闭承诺 */
  let closePromise = null;
  /** @type {Object|null} owner 模式的板会话 */
  let session = null;
  /** @type {Object|null} proxy 模式的 GUI owner RPC 会话 */
  let ownerSession = null;
  /** @type {Object|null} owner 模式的 daemon claim */
  let claim = null;
  /** @type {Object|null} owner 模式的区块驻留缓存 */
  let residencyCache = null;
  /** @type {Object|null} 注册表镜像条目 */
  let desc = null;
  /** @type {number} 创建者引用 */
  let ownerRefs = 1;
  /** @type {Object|null} relay 协调器 */
  let coordinator = null;
  /** @type {Object|null} amend 转发器 */
  let amendForwarder = null;
  /** @type {ReturnType<typeof setTimeout>|null} relay 重连定时器 */
  let relayRetryTimer = null;
  /** @type {ReturnType<typeof setInterval>|null} proxy 模式下 GUI claim 消失轮询定时器 */
  let handoverTimer = null;
  /** @type {number} 反向让权后的宽限截止时间戳（毫秒） */
  let handoverGraceUntil = 0;
  /** @type {Promise<void>} 注册表镜像写队列 */
  let refSyncTail = Promise.resolve();
  let wss = null;
  let port = null;

  const queue = createQueue();
  const totalRefs = () => ownerRefs;

  /**
   * 把 refCount 镜像进注册表
   * @returns {Promise<void>}
   */
  const syncRefCount = () => {
    if (desc === null || closed) return refSyncTail;
    refSyncTail = refSyncTail
      .then(() => writeEntry({ ...desc, refCount: totalRefs() }))
      .catch(() => {});
    return refSyncTail;
  };

  /**
   * 关闭并退出进程（引用归零或强制停机共用）
   * @returns {void}
   */
  const closeAndExit = () => {
    void (async () => {
      await close();
      if (options.exitOnZero !== false) {
        process.exit(0);
      }
    })();
  };

  /**
   * 引用归零检查
   * @returns {void}
   */
  const checkZeroAndExit = () => {
    if (ownerRefs === 0) closeAndExit();
  };

  /**
   * 确保 proxy 模式有一条可用的 owner RPC 会话
   * @returns {Promise<Object>} owner 会话
   * @throws {Error} owner 不存在或连接/鉴权失败时
   */
  const ensureProxySession = async () => {
    if (ownerSession !== null) {
      if (ownerSession.isOpen()) return ownerSession;
      // 缓存的代理连接已断（GUI 关闭）：丢弃后按最新 claim 重连
      ownerSession.close();
      ownerSession = null;
    }
    const latestClaim = await readOwnerClaim(rootPath);
    if (
      latestClaim === null ||
      latestClaim.transport.kind !== OWNER_TRANSPORT_KINDS.GUI ||
      !(await isOwnerClaimAlive(latestClaim))
    ) {
      throw new Error(t("err.ownerUnavailable"));
    }
    const next = await connectOwnerByClaim(latestClaim, { rootPath, source });
    if (next === null) {
      throw new Error(t("err.ownerRpcConnectFailed"));
    }
    ownerSession = next;
    handoverGraceUntil = 0;
    return ownerSession;
  };

  /**
   * 启动 proxy 模式下的交接轮询（GUI 退出后自动接管回 owner）
   * @returns {void}
   */
  const startHandoverPolling = () => {
    if (handoverTimer !== null) return;
    const pollMs = options.handoverPollMs ?? 1000;
    if (pollMs > 0) {
      handoverTimer = setInterval(() => {
        void queue.enqueue(() => tryHandoverToOwner()).catch(() => {});
      }, pollMs);
      handoverTimer.unref?.();
    }
  };

  /**
   * 反向让权给即将打开同目录的 GUI：flush 落盘、关板、释放 claim 并切为 proxy 模式
   * @param {number} [graceMs=DEFAULT_HANDOVER_GRACE_MS] - 宽限窗口（毫秒）
   * @returns {Promise<{ yielded: boolean, mode: string }>} 让权结果
   */
  const yieldOwnerToGui = async (graceMs = DEFAULT_HANDOVER_GRACE_MS) => {
    if (closed) return { yielded: false, mode };
    if (mode === DAEMON_MODE_PROXY) {
      return { yielded: true, mode };
    }
    if (relayRetryTimer !== null) {
      clearTimeout(relayRetryTimer);
      relayRetryTimer = null;
    }
    amendForwarder?.close();
    amendForwarder = null;
    if (coordinator !== null) {
      const currentCoordinator = coordinator;
      coordinator = null;
      await currentCoordinator.close().catch(() => {});
    }
    if (session !== null) {
      const currentSession = session;
      session = null;
      await currentSession.flush();
      await currentSession.close();
    }
    residencyCache?.destroy();
    residencyCache = null;
    if (claim !== null) {
      const currentClaim = claim;
      claim = null;
      await releaseOwnerClaim(rootPath, currentClaim.ownerId);
    }
    mode = DAEMON_MODE_PROXY;
    handoverGraceUntil =
      Date.now() +
      (Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : DEFAULT_HANDOVER_GRACE_MS);
    if (desc !== null) {
      desc = { ...desc, mode };
      await writeEntry(desc).catch(() => {});
    }
    startHandoverPolling();
    return { yielded: true, mode };
  };

  /**
   * 连中继（仅 owner 模式）；失败降级单机并每 3s 重试
   * @returns {Promise<void>}
   */
  const connectRelay = async () => {
    if (closed || session === null) return;
    const next = createNetworkCoordinator({
      boardCore: session.boardCore,
      boardApi: session.api,
      url: options.relayUrl,
      boardId: options.boardId ?? rootPath,
      onAwareness: () => {},
      onDisconnect: () => scheduleRelayRetry(),
    });
    try {
      await next.connect();
      if (closed || mode !== DAEMON_MODE_OWNER) {
        await next.close();
        return;
      }
      coordinator = next;
      amendForwarder?.close();
      amendForwarder = createAmendForwarder({
        boardCore: session.boardCore,
        sendAwareness: (data) => coordinator?.sendAwareness(data),
      });
      relayRetryTimer = null;
      console.log(
        t("out.daemonRelayConnected", {
          relay: options.relayUrl,
          room: options.boardId ?? rootPath,
        }),
      );
    } catch {
      await next.close();
      scheduleRelayRetry();
    }
  };

  /**
   * 调度 relay 重连
   * @returns {void}
   */
  const scheduleRelayRetry = () => {
    if (closed || relayRetryTimer !== null) return;
    relayRetryTimer = setTimeout(() => {
      relayRetryTimer = null;
      void connectRelay();
    }, 3000);
  };

  /**
   * 尝试从 proxy 模式接管板目录
   * @returns {Promise<boolean>} 是否完成交接
   *
   * @description
   * 以 `.owner.json` 为准：claim 仍可连时不动盘，消失或持有者已死时重新认领、
   * 打开 BoardCore 并切换为 owner 模式。GUI 关闭时先 flush 再释放 claim，
   * 因此认领成功即代表盘上数据已完整。
   * 空窗不排队：失败直接返回 false，由下一次请求或轮询重试。
   */
  const tryHandoverToOwner = async () => {
    if (closed || mode !== DAEMON_MODE_PROXY) return false;
    if (Date.now() < handoverGraceUntil) return false;
    const latestClaim = await readOwnerClaim(rootPath);
    if (latestClaim !== null && (await isOwnerClaimAlive(latestClaim))) {
      return false;
    }
    const nextClaim = createDaemonOwnerClaim({
      name,
      pid: process.pid,
      source,
      boardId: options.boardId ?? null,
      host: options.host ?? "127.0.0.1",
      port,
    });
    try {
      await claimBoard(rootPath, nextClaim);
    } catch {
      // GUI flush 期间 claim 仍可连，或与另一请求者竞争失败：留给下一轮
      return false;
    }
    let nextSession = null;
    let nextCache = null;
    try {
      nextSession = await openBoardSession(rootPath, {
        source,
        partialResidency: true,
      });
      nextCache = createOwnerResidencyCache(nextSession.boardCore, {
        maxChunks: options.residentChunks ?? DEFAULT_OWNER_RESIDENT_CHUNKS,
      });
    } catch {
      await nextSession?.close().catch(() => {});
      await releaseOwnerClaim(rootPath, nextClaim.ownerId).catch(() => {});
      return false;
    }
    if (closed) {
      await nextSession.close().catch(() => {});
      nextCache.destroy();
      await releaseOwnerClaim(rootPath, nextClaim.ownerId).catch(() => {});
      return false;
    }
    residencyCache?.destroy();
    residencyCache = nextCache;
    nextSession.boardCore.setResidencyManager(nextCache);
    session = nextSession;
    claim = nextClaim;
    ownerSession?.close();
    ownerSession = null;
    mode = DAEMON_MODE_OWNER;
    desc = { ...desc, mode };
    if (handoverTimer !== null) {
      clearInterval(handoverTimer);
      handoverTimer = null;
    }
    try {
      await writeEntry(desc);
    } catch {
      // 注册表镜像失败不影响 daemon 继续持板
    }
    console.log(t("out.daemonHandover", { path: rootPath }));
    if (options.relayUrl) {
      void connectRelay();
    }
    return true;
  };

  try {
    if (mode === DAEMON_MODE_OWNER) {
      session = await openBoardSession(rootPath, {
        source,
        partialResidency: true,
      });
      residencyCache = createOwnerResidencyCache(session.boardCore, {
        maxChunks: options.residentChunks ?? DEFAULT_OWNER_RESIDENT_CHUNKS,
      });
      session.boardCore.setResidencyManager(residencyCache);
      if (options.relayUrl) {
        try {
          await connectRelay();
          if (coordinator === null) {
            console.warn(t("out.daemonRelayFallback"));
          }
        } catch (error) {
          console.warn(
            t("out.daemonRelayFailed", { error: error?.message ?? error }),
          );
        }
      }
    }

    wss = new WebSocketServer({
      port: options.port ?? 0,
      host: options.host ?? "127.0.0.1",
    });
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    port = wss.address().port;

    desc = {
      name,
      rootPath,
      pid: process.pid,
      port,
      source,
      boardId: options.boardId ?? null,
      mode,
      refCount: totalRefs(),
      startedAt: new Date().toISOString(),
      relayUrl: options.relayUrl ?? null,
      residentChunks:
        options.residentChunks ?? DEFAULT_OWNER_RESIDENT_CHUNKS,
      requestedPort: options.port ?? 0,
      logFile: options.logFile ?? null,
    };

    if (mode === DAEMON_MODE_OWNER) {
      claim = createDaemonOwnerClaim({
        name,
        pid: process.pid,
        source,
        boardId: options.boardId ?? null,
        host: options.host ?? "127.0.0.1",
        port,
      });
      await writeOwnerClaim(rootPath, claim);
    } else {
      await ensureProxySession();
    }
    await writeEntry(desc);
    if (mode === DAEMON_MODE_PROXY) {
      startHandoverPolling();
    }
  } catch (error) {
    if (wss !== null) {
      await new Promise((resolve) => wss.close(resolve)).catch(() => {});
    }
    amendForwarder?.close();
    if (coordinator !== null) {
      await coordinator.close().catch(() => {});
    }
    if (session !== null) {
      await session.close().catch(() => {});
    }
    residencyCache?.destroy();
    residencyCache = null;
    ownerSession?.close();
    if (claim !== null) {
      removeOwnerClaimFile(rootPath).catch(() => {});
    }
    throw error;
  }

  /**
   * 关闭 daemon
   * @returns {Promise<void>}
   */
  const close = () => {
    if (closePromise !== null) return closePromise;
    closed = true;
    closePromise = (async () => {
      await queue.drain();
      if (relayRetryTimer !== null) {
        clearTimeout(relayRetryTimer);
        relayRetryTimer = null;
      }
      if (handoverTimer !== null) {
        clearInterval(handoverTimer);
        handoverTimer = null;
      }
      amendForwarder?.close();
      if (coordinator !== null) {
        await coordinator.close();
      }
      ownerSession?.close();
      ownerSession = null;
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          /* 忽略单个客户端关闭失败 */
        }
      }
      await new Promise((resolve) => wss.close(resolve));
      if (session !== null) {
        await session.flush();
        await session.close();
      }
      residencyCache?.destroy();
      residencyCache = null;
      await refSyncTail;
      if (claim !== null) {
        try {
          await releaseOwnerClaim(rootPath, claim.ownerId);
        } finally {
          await removeEntry(name);
        }
      } else {
        await removeEntry(name);
      }
    })();
    return closePromise;
  };

  wss.on("connection", (ws) => {
    if (closed) {
      ws.terminate();
      return;
    }
    ws.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message?.route === "daemon-shutdown") {
        ws.send(JSON.stringify({ id: message.id, ok: true, result: null }));
        closeAndExit();
        return;
      }
      if (closed) {
        if (typeof message?.id === "number" && typeof message?.route === "string") {
          ws.send(
            JSON.stringify({
              id: message.id,
              ok: false,
              error: t("err.daemonShuttingDown"),
            }),
          );
        }
        return;
      }
      if (message?.route === "daemon-stats") {
        ws.send(
          JSON.stringify({
            id: message.id,
            ok: true,
            result: {
              name,
              rootPath,
              port,
              pid: process.pid,
              mode,
              refCount: totalRefs(),
              startedAt: desc?.startedAt ?? null,
              relayUrl: options.relayUrl ?? null,
              boardId: options.boardId ?? null,
              logFile: options.logFile ?? null,
              residency: residencyCache?.stats() ?? null,
            },
          }),
        );
        return;
      }
      if (message?.route === "daemon-handover") {
        queue.enqueue(async () => {
          try {
            const result = await yieldOwnerToGui(message?.params?.graceMs);
            ws.send(JSON.stringify({ id: message.id, ok: true, result }));
          } catch (error) {
            ws.send(
              JSON.stringify({
                id: message.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        });
        return;
      }
      if (message?.route === "daemon-hold") {
        ownerRefs += 1;
        void syncRefCount().then(() => {
          ws.send(
            JSON.stringify({
              id: message.id,
              ok: true,
              result: { refCount: totalRefs() },
            }),
          );
        });
        return;
      }
      if (message?.route === "daemon-release") {
        ownerRefs = Math.max(0, ownerRefs - 1);
        void syncRefCount().then(() => {
          ws.send(
            JSON.stringify({
              id: message.id,
              ok: true,
              result: { refCount: totalRefs() },
            }),
          );
          checkZeroAndExit();
        });
        return;
      }
      if (typeof message?.id === "number" && typeof message?.route === "string") {
        queue.enqueue(async () => {
          if (mode === DAEMON_MODE_OWNER) {
            await handleOwnerRpc(session, ws, message);
            return;
          }
          try {
            const proxy = await ensureProxySession();
            const result = await proxy.invoke(
              message.route,
              message.params ?? {},
              message.source ?? source,
            );
            ws.send(
              JSON.stringify({ id: message.id, ok: true, result: result ?? null }),
            );
          } catch (error) {
            ownerSession?.close();
            ownerSession = null;
            // GUI 已退出：就地完成交接，让本次请求继续由 daemon 执行
            if (await tryHandoverToOwner()) {
              await handleOwnerRpc(session, ws, message);
              return;
            }
            ws.send(
              JSON.stringify({
                id: message.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        });
      }
    });
  });

  return {
    name,
    rootPath,
    port,
    source,
    get mode() {
      return mode;
    },
    close,
    residencyStats() {
      return residencyCache?.stats() ?? null;
    },
  };
}

/**
 * 分发 owner 模式的 RPC 消息
 * @param {Object} session - 板会话
 * @param {Object} ws - WebSocket 连接
 * @param {Object} message - RPC 消息
 * @returns {Promise<void>}
 * @private
 */
async function handleOwnerRpc(session, ws, message) {
  const { id, route, params } = message ?? {};
  const entry = BOARD_API_ROUTES[route];
  if (!entry) {
    ws.send(
      JSON.stringify({
        id,
        ok: false,
        error: t("err.unknownRoute", { route }),
      }),
    );
    return;
  }
  try {
    const result = await invokeBoardApiRoute(
      session.boardCore,
      session.api,
      route,
      params ?? {},
    );
    if (
      entry.flush === "sync" ||
      entry.flush === "async" ||
      DAEMON_DISK_FLUSH_ROUTES.has(route)
    ) {
      await session.flush();
    }
    ws.send(JSON.stringify({ id, ok: true, result: result ?? null }));
  } catch (error) {
    ws.send(
      JSON.stringify({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export {
  startBoardDaemon,
  readDaemonDescriptor,
  OWNER_FILE,
  OWNER_LOCK_FILE,
  acquireOwnerLock,
  isDaemonAlive,
};
