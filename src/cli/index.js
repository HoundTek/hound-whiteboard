#!/usr/bin/env node
/**
 * @file Hound Whiteboard CLI 入口
 * @description 命令行前端：读命令直读板文件或经 daemon 查询；写命令经 daemon 执行，无 owner 时需显式 --autonomous 才直写分片（布局 v2）。
 * @module cli/index
 * @author Zhou Chenyu
 */

import { openBoardSession } from "./board-session.js";
import {
  connectDaemonByName,
  connectDaemonByPath,
  shutdownDaemon,
} from "./daemon-client.js";
import { resolveCliIdentity } from "./cli-identity.js";
import {
  isValidDaemonName,
  daemonLogFile,
  readEntry,
  removeEntry,
  isEntryAlive,
  listEntries,
} from "./daemon-registry.js";
import { isOwnerClaimAlive, readOwnerClaim, acquireOwnerLock } from "./board-claim.js";
import { connectOwnerByClaim } from "./owner-client.js";
import { OWNER_TRANSPORT_KINDS } from "../kernel/board/owner-claim.js";
import { resolveBoardPath } from "./board-path.js";
import { parseArgv } from "./args.js";
import { initI18n, t } from "./i18n.js";
import {
  EXIT_CODES,
  usageError,
  notFoundError,
  conflictError,
  rpcError,
} from "./errors.js";
import {
  formatOverview,
  formatCommandHelp,
  formatHelpJson,
  resolveTopicName,
} from "./help.js";
import { formatCompletion } from "./completion.js";
import {
  COMMANDS,
  READ_COMMANDS,
  requireHistorySubcommand,
  classifyHistorySubcommand,
  cmdExport,
  cmdImport,
  cmdStatus,
} from "./commands.js";
import { cmdRender } from "./render.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 包版本号（读 package.json，供 --version 输出）
 * @type {string}
 */
const VERSION = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
).version;

/**
 * daemon 进程入口（spawn detached 的目标）
 * @type {string}
 */
const START_DAEMON_PATH = fileURLToPath(new URL("./start-daemon.js", import.meta.url));

/** 等待后台 daemon 就绪的超时毫秒数 */
const START_READY_TIMEOUT_MS = 15000;

/** 是否以 JSON 输出错误（由 --json-errors 设置） */
let errorAsJson = false;

/**
 * 将 CLI 错误格式化为 stderr 文本
 * @param {Error & {code?: string, exitCode?: number}} error - 错误
 * @param {boolean} asJson - 是否按 JSON 输出
 * @returns {string} 格式化后的错误文本
 */
function formatCliError(error, asJson) {
  const message = error?.message ?? String(error);
  if (asJson) {
    return JSON.stringify(
      {
        ok: false,
        error: { code: error?.code ?? "error", message },
      },
      null,
      2,
    );
  }
  return message;
}

/**
 * 输出错误并按退出码结束进程
 * @param {Error & {code?: string, exitCode?: number}} error - 错误
 * @returns {void}
 */
function reportError(error) {
  console.error(formatCliError(error, errorAsJson));
  process.exit(error?.exitCode ?? EXIT_CODES.GENERAL);
}

/**
 * 等待后台 daemon 就绪（注册表条目出现且端口可连通）
 * @param {string} name - daemon 名
 * @returns {Promise<boolean>} 是否就绪
 */
async function waitDaemonReady(name) {
  const deadline = Date.now() + START_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const desc = await readEntry(name);
    if (desc !== null && (await isEntryAlive(desc))) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/**
 * daemon start 子命令：后台 spawn 并等待就绪
 * @param {Object} flags - 标志
 * @param {Object} [options={}] - 内部选项
 * @param {boolean} [options.restarting=false] - 是否由 daemon restart 调用（仅影响输出）
 * @returns {Promise<void>}
 */
async function runDaemonStart(flags, { restarting = false } = {}) {
  const name = flags.name;
  const rootPath = resolveBoardPath(flags.path);
  if (!isValidDaemonName(name)) {
    throw usageError(t("err.invalidDaemonName", { name }));
  }
  // 分支 1：同名存活 daemon → 幂等引用 +1（同板）或报错（换板）
  const registered = await readEntry(name);
  if (registered !== null && (await isEntryAlive(registered))) {
    if (registered.rootPath !== rootPath) {
      throw conflictError(
        t("err.daemonHoldsOtherBoard", { name, path: registered.rootPath }),
      );
    }
    if (flags.foreground === true) {
      throw conflictError(
        t("err.daemonAlreadyRunning", {
          name,
          path: registered.rootPath,
          port: registered.port,
        }),
      );
    }
    // 重复 start 同板 = 引用 +1（误操作安全：不会因重复 start 报错，也不会被一次 release 误关）
    const session = await connectDaemonByName(name);
    if (session !== null) {
      try {
        const result = await session.api.hold();
        console.log(t("out.daemonRefUp", { name, refCount: result.refCount }));
      } finally {
        session.close();
      }
      return;
    }
    // 探活与连接之间 daemon 可能刚好退出，留下僵尸条目。
    // 端口仍通说明是真实连接故障，应当报错；端口已断则清掉条目按新建流程重来
    if (await isEntryAlive(registered)) {
      throw rpcError(
        t("err.daemonConnectFailed", { name, port: registered.port }),
      );
    }
    await removeEntry(name);
  }
  // 分支 2：新创建（含僵尸覆盖）
  // 板必须已存在（create 建板）；board.json 是板的标志文件
  try {
    await access(path.join(rootPath, "board.json"));
  } catch {
    throw notFoundError(
      t("err.boardNotFoundWithHint", {
        path: rootPath,
        boardDir: t("ph.boardDir"),
      }),
    );
  }
  // 板占用检查：活 daemon owner 拒绝；活 GUI owner 允许启动 proxy daemon
  const existingClaim = await readOwnerClaim(rootPath);
  if (existingClaim !== null && (await isOwnerClaimAlive(existingClaim))) {
    if (existingClaim.transport.kind === OWNER_TRANSPORT_KINDS.DAEMON) {
      throw conflictError(
        t("err.boardOccupied", { port: existingClaim.transport.port }),
      );
    }
    if (existingClaim.transport.kind !== OWNER_TRANSPORT_KINDS.GUI) {
      throw conflictError(t("err.boardOwnedByOther"));
    }
  }
  const logFile =
    typeof flags["log-file"] === "string" && flags["log-file"] !== ""
      ? resolveBoardPath(flags["log-file"])
      : daemonLogFile(name);
  const childArgs = [
    START_DAEMON_PATH,
    "--name",
    name,
    "--path",
    rootPath,
    "--log-file",
    logFile,
  ];
  if (typeof flags.source === "string" && flags.source !== "") {
    childArgs.push("--source", flags.source);
  }
  if (typeof flags.relay === "string" && flags.relay !== "") {
    childArgs.push("--relay", flags.relay);
  }
  if (typeof flags["board-id"] === "string" && flags["board-id"] !== "") {
    childArgs.push("--board-id", flags["board-id"]);
  }
  if (typeof flags.port === "string" && flags.port !== "") {
    childArgs.push("--port", flags.port);
  }
  if (
    typeof flags["resident-chunks"] === "string" &&
    flags["resident-chunks"] !== ""
  ) {
    childArgs.push("--resident-chunks", flags["resident-chunks"]);
  }
  if (flags.foreground === true) {
    console.log(
      t("out.daemonForeground", { name, path: rootPath, log: logFile }),
    );
    const child = spawn(process.execPath, childArgs, {
      stdio: "inherit",
      env: { ...process.env },
    });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (exitCode) => resolve(exitCode ?? 1));
    });
    if (code !== 0) {
      throw rpcError(t("err.daemonForegroundExit", { name, code }));
    }
    return;
  }
  await mkdir(path.dirname(logFile), { recursive: true });
  const logHandle = await open(logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ["ignore", logHandle.fd, logHandle.fd],
      env: { ...process.env },
    });
  } finally {
    await logHandle.close();
  }
  child.unref();
  if (!(await waitDaemonReady(name))) {
    throw rpcError(
      t("err.daemonStartTimeout", { name, ms: START_READY_TIMEOUT_MS }),
    );
  }
  const desc = await readEntry(name);
  console.log(
    restarting
      ? t("out.daemonRestarted", {
          name,
          path: desc.rootPath,
          port: desc.port,
          source: desc.source,
        })
      : t("out.daemonStarted", {
          name,
          path: desc.rootPath,
          port: desc.port,
          source: desc.source,
        }),
  );
  console.log(t("out.daemonLogFile", { file: logFile }));
}

/**
 * daemon restart 子命令：停止当前实例并按注册表参数重新启动
 * @param {Object} flags - 标志（name）
 * @returns {Promise<void>}
 */
async function runDaemonRestart(flags) {
  const name = flags.name;
  if (!isValidDaemonName(name)) {
    throw usageError(t("err.daemonRestartNeedName", { name: t("ph.name") }));
  }
  const desc = await readEntry(name);
  if (desc === null) {
    throw notFoundError(t("err.daemonNotRunning", { name }));
  }
  if (await isEntryAlive(desc)) {
    const stopped = await shutdownDaemon(name);
    if (!stopped) {
      throw rpcError(t("err.daemonStopTimeout", { name }));
    }
  } else {
    await removeEntry(name);
  }
  await runDaemonStart(
    {
      name,
      path: desc.rootPath,
      source: desc.source,
      relay: desc.relayUrl ?? undefined,
      "board-id": desc.boardId ?? undefined,
      port: desc.requestedPort ? String(desc.requestedPort) : undefined,
      "resident-chunks": desc.residentChunks
        ? String(desc.residentChunks)
        : undefined,
      "log-file": desc.logFile ?? undefined,
    },
    { restarting: true },
  );
}

/**
 * daemon prune 子命令：清理进程已死的注册表条目
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function runDaemonPrune(flags) {
  const entries = await listEntries();
  const removed = [];
  for (const desc of entries) {
    if (await isEntryAlive(desc)) continue;
    await removeEntry(desc.name);
    removed.push(desc.name);
  }
  if (flags.json === true) {
    console.log(JSON.stringify({ removed }, null, 2));
    return;
  }
  if (removed.length === 0) {
    console.log(t("out.daemonPruneNone"));
    return;
  }
  console.log(t("out.daemonPruned", { names: removed.join(", ") }));
}

/**
 * 读取日志文件尾部
 * @param {string} file - 日志文件
 * @param {number} lines - 保留行数（0 表示全部）
 * @returns {Promise<string>} 尾部分文本
 */
async function readLogTail(file, lines) {
  const text = await readFile(file, "utf-8");
  if (lines === 0) return text;
  const rows = text.split("\n");
  if (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
  return rows.length > 0 ? `${rows.slice(-lines).join("\n")}\n` : "";
}

/**
 * daemon logs 子命令：打印或跟随 daemon 日志
 * @param {Object} flags - 标志（name、lines、follow、json）
 * @returns {Promise<void>}
 */
async function runDaemonLogs(flags) {
  const name = flags.name;
  if (!isValidDaemonName(name)) {
    throw usageError(t("err.daemonLogsNeedName", { name: t("ph.name") }));
  }
  const lines =
    typeof flags.lines === "string" ? Number(flags.lines) : 100;
  if (!Number.isInteger(lines) || lines < 0) {
    throw usageError(
      t("err.invalidInteger", { name: "--lines", value: flags.lines, min: 0 }),
    );
  }
  if (flags.follow === true && flags.json === true) {
    throw usageError(t("err.daemonLogsFollowJson"));
  }
  const desc = await readEntry(name);
  const file = desc?.logFile ?? daemonLogFile(name);
  let tail;
  try {
    tail = await readLogTail(file, lines);
  } catch {
    throw notFoundError(t("err.daemonLogNotFound", { name, file }));
  }
  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          name,
          file,
          lines: tail.split("\n").filter((line) => line !== ""),
        },
        null,
        2,
      ),
    );
    return;
  }
  process.stdout.write(tail);
  if (flags.follow !== true) return;
  let offset = (await stat(file)).size;
  const timer = setInterval(async () => {
    try {
      const info = await stat(file);
      if (info.size < offset) offset = 0;
      if (info.size <= offset) return;
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.alloc(info.size - offset);
        await handle.read(buffer, 0, buffer.length, offset);
        process.stdout.write(buffer);
      } finally {
        await handle.close();
      }
      offset = info.size;
    } catch {
      // 文件暂时不可读：下一轮再试
    }
  }, 300);
  process.once("SIGINT", () => {
    clearInterval(timer);
    process.exit(0);
  });
}

/**
 * daemon stats 子命令：查询运行态与驻留统计
 * @param {Object} flags - 标志（name、json）
 * @returns {Promise<void>}
 */
async function runDaemonStats(flags) {
  const name = flags.name;
  if (!isValidDaemonName(name)) {
    throw usageError(t("err.daemonStatsNeedName", { name: t("ph.name") }));
  }
  const session = await connectDaemonByName(name);
  if (session === null) {
    throw rpcError(t("err.daemonUnavailable", { name }));
  }
  let stats;
  try {
    stats = await session.invoke("daemon-stats", {});
  } finally {
    session.close();
  }
  if (flags.json === true) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }
  const lines = [
    t("out.daemonStatsLine", {
      name: stats.name,
      mode: stats.mode,
      port: stats.port,
      refCount: stats.refCount,
      pid: stats.pid,
    }),
  ];
  if (stats.residency) {
    lines.push(
      t("out.daemonStatsResidency", {
        full: stats.residency.fullChunks,
        budget: stats.residency.budget,
        objects: stats.residency.residentObjects,
        pinned: stats.residency.pinnedChunks,
      }),
    );
  } else {
    lines.push(t("out.daemonStatsNoResidency"));
  }
  console.log(lines.join("\n"));
}

/**
 * daemon status 子命令
 * @param {Object} flags - 标志
 * @returns {Promise<void>}
 */
async function runDaemonStatus(flags) {
  if (typeof flags.name === "string" && flags.name !== "") {
    const desc = await readEntry(flags.name);
    if (desc === null) {
      throw notFoundError(t("err.daemonNotRunning", { name: flags.name }));
    }
    const alive = await isEntryAlive(desc);
    if (flags.json === true) {
      console.log(JSON.stringify({ ...desc, alive }, null, 2));
    } else {
      console.log(
        t("out.daemonStatusLine", {
          name: desc.name,
          status: alive ? t("out.statusAlive") : t("out.statusZombie"),
          refCount: desc.refCount ?? 1,
          mode: desc.mode ?? "owner",
          path: desc.rootPath,
          port: desc.port,
          source: desc.source,
          startedAt: desc.startedAt,
        }),
      );
    }
    return;
  }
  const entries = await listEntries();
  const out = [];
  for (const desc of entries) {
    const alive = await isEntryAlive(desc);
    if (flags.json === true) {
      out.push({ ...desc, alive });
    } else {
      console.log(
        t("out.daemonStatusLine", {
          name: desc.name,
          status: alive ? t("out.statusAlive") : t("out.statusZombie"),
          refCount: desc.refCount ?? 1,
          mode: desc.mode ?? "owner",
          path: desc.rootPath,
          port: desc.port,
          source: desc.source,
          startedAt: desc.startedAt,
        }),
      );
    }
  }
  if (flags.json === true) {
    console.log(JSON.stringify(out, null, 2));
  } else if (entries.length === 0) {
    console.log(t("out.noDaemons"));
  }
}

/**
 * daemon 子命令分发
 * @param {string[]} args - 位置参数（子命令名）
 * @param {Object} flags - 标志
 * @returns {Promise<void>}
 */
async function runDaemonCommand(args, flags) {
  const sub = args[0];
  switch (sub) {
    case "start":
      await runDaemonStart(flags);
      return;
    case "restart":
      await runDaemonRestart(flags);
      return;
    case "prune":
      await runDaemonPrune(flags);
      return;
    case "logs":
      await runDaemonLogs(flags);
      return;
    case "stats":
      await runDaemonStats(flags);
      return;
    case "stop": {
      const name = flags.name;
      if (!isValidDaemonName(name)) {
        throw usageError(t("err.daemonStopNeedName", { name: t("ph.name") }));
      }
      const ok = await shutdownDaemon(name);
      if (!ok) {
        throw rpcError(t("err.daemonStopTimeout", { name }));
      }
      console.log(t("out.daemonStopped", { name }));
      return;
    }
    case "release": {
      const name = flags.name;
      if (!isValidDaemonName(name)) {
        throw usageError(
          t("err.daemonReleaseNeedName", { name: t("ph.name") }),
        );
      }
      const session = await connectDaemonByName(name);
      if (session === null) {
        throw rpcError(t("err.daemonUnavailable", { name }));
      }
      let refCountAfter;
      try {
        const result = await session.api.release();
        refCountAfter = result.refCount;
      } finally {
        session.close();
      }
      console.log(t("out.daemonRefDown", { name, refCount: refCountAfter }));
      if (refCountAfter === 0) {
        // 归零自动退出：等待注册表条目消失确认
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if ((await readEntry(name)) === null) {
            console.log(t("out.daemonExited", { name }));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw rpcError(t("err.daemonExitTimeout", { name }));
      }
      return;
    }
    case "status":
      await runDaemonStatus(flags);
      return;
    default:
      throw usageError(t("err.unknownDaemonSub", { sub }));
  }
}

/**
 * 持 owner 锁执行自治写；持锁后复查 owner，出现则改走 RPC
 * @param {string} board - 板目录
 * @param {Object} spec - 命令 spec
 * @param {string[]} args - 位置参数
 * @param {Object} flags - 标志
 * @param {string} source - 自治写身份
 * @returns {Promise<void>}
 *
 * @description
 * 自治写是短生命周期 owner：先拿 `.owner.lock`，再复查 daemon 与 claim，确认仍无 owner
 * 才打开板会话写入；若持锁期间 owner 出现，先释放锁再按 owner 类型走 RPC 或报冲突。
 */
async function runAutonomousWrite(board, spec, args, flags, source) {
  let releaseLock;
  try {
    releaseLock = await acquireOwnerLock(board);
  } catch (error) {
    throw conflictError(error?.message ?? String(error));
  }
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await releaseLock();
  };
  try {
    const live = await connectDaemonByPath(board);
    if (live !== null) {
      await release();
      live.mode = "daemon";
      try {
        await spec.run(live, args, flags);
      } finally {
        live.close();
      }
      return;
    }
    const ownerClaim = await readOwnerClaim(board);
    if (ownerClaim !== null && (await isOwnerClaimAlive(ownerClaim))) {
      await release();
      if (ownerClaim.transport.kind === OWNER_TRANSPORT_KINDS.GUI) {
        const owner = await connectOwnerByClaim(ownerClaim, {
          rootPath: board,
          source,
        });
        if (owner === null) {
          throw rpcError(t("err.ownerRpcConnectFailed"));
        }
        owner.mode = "owner";
        try {
          await spec.run(owner, args, flags);
        } finally {
          owner.close();
        }
        return;
      }
      throw conflictError(t("err.boardOwnedByOther"));
    }
    const session = await openBoardSession(board, {
      create: false,
      source,
    });
    session.rootPath = board;
    session.mode = "file";
    try {
      await spec.run(session, args, flags);
      await session.flush();
    } finally {
      await session.close();
    }
  } finally {
    await release();
  }
}

/**
 * CLI 主流程：解析 → 寻址 → 执行命令
 * @param {string[]} [argv=process.argv.slice(2)] - 命令行参数列表
 * @returns {Promise<void>}
 */
async function main(argv = process.argv.slice(2)) {
  initI18n();
  const parsed = parseArgv(argv);
  const { command, args, flags } = parsed;
  errorAsJson = flags["json-errors"] === true;
  if (flags.version === true) {
    console.log(VERSION);
    return;
  }
  // help 路由：--help/-h 与 help 命令统一入口；无主题打总览
  if (command === "help" || flags.help === true) {
    let topic;
    let topicLabel;
    if (command === undefined) {
      topic = undefined;
    } else if (command === "help" && args.length === 0) {
      // hwb help --help / -h 展示 help 自身；裸 help 打总览
      topic = flags.help === true ? "help" : undefined;
      topicLabel = "help";
    } else {
      const topicArgs = command === "help" ? args : [command, ...args];
      topicLabel = topicArgs.join(" ");
      topic = resolveTopicName(topicArgs);
      if (topic === null) {
        throw usageError(t("err.unknownHelpTopic", { topic: topicLabel }));
      }
    }
    if (flags.json === true) {
      const data = formatHelpJson(topic);
      if (data === null) {
        throw usageError(t("err.unknownHelpTopic", { topic: topicLabel }));
      }
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (topic === undefined) {
      console.log(formatOverview());
      return;
    }
    const text = formatCommandHelp(topic);
    if (text === null) {
      throw usageError(t("err.unknownHelpTopic", { topic: topicLabel }));
    }
    console.log(text);
    return;
  }
  if (command === "completion") {
    const shell = args[0];
    if (typeof shell !== "string" || shell === "") {
      throw usageError(t("err.completionNeedShell"));
    }
    const script = formatCompletion(shell);
    if (script === null) {
      throw usageError(t("err.unknownShell", { shell }));
    }
    process.stdout.write(script);
    return;
  }
  const spec = COMMANDS[command];
  if (!spec) {
    if (command === "daemon") {
      await runDaemonCommand(args, flags);
      return;
    }
    if (command === "export") {
      // 离线导出：不接 daemon，直读板文件打包
      await cmdExport(flags);
      return;
    }
    if (command === "import") {
      // 离线导入：解压校验建板，不接 daemon
      await cmdImport(args, flags);
      return;
    }
    if (command === "status") {
      // 状态总览：只读 board.json、owner claim 与注册表，不打开板会话
      await cmdStatus(flags);
      return;
    }
    if (command === "render") {
      // 离线渲染：只读板文件，复用 ViewportRenderer 输出图片
      await cmdRender(flags);
      return;
    }
    console.log(formatOverview());
    if (command) {
      throw usageError(t("err.unknownCommand", { command }));
    }
    return;
  }

  let commandMode = READ_COMMANDS.has(command) ? "read" : "write";
  if (command === "history") {
    const sub = requireHistorySubcommand(args);
    commandMode = classifyHistorySubcommand(sub);
  }
  if (command === "create") {
    // 离线建板：不经 daemon，直开会话创建
    const board = resolveBoardPath(flags.path);
    const session = await openBoardSession(board, {
      create: true,
      // 区块边长决定盘上区块划分，只在建板时生效
      width: Number(flags["chunk-width"] ?? 0) || undefined,
      height: Number(flags["chunk-height"] ?? 0) || undefined,
      source: flags.source ?? "cli",
    });
    session.rootPath = board;
    try {
      await spec.run(session, args, flags);
      await session.flush();
    } finally {
      await session.close();
    }
    return;
  }
  const hasName = typeof flags.daemon === "string" && flags.daemon !== "";
  const hasPath = typeof flags.path === "string" && flags.path !== "";
  if (hasName && hasPath) {
    throw usageError(t("err.daemonPathConflict"));
  }
  if (flags.autonomous === true && hasName) {
    throw usageError(t("err.autonomousWithDaemon"));
  }
  if (!hasName && !hasPath) {
    throw usageError(
      commandMode === "write"
        ? t("err.missingTargetWrite", {
            command,
            name: t("ph.name"),
            boardDir: t("ph.boardDir"),
          })
        : t("err.missingTargetRead", {
            name: t("ph.name"),
            boardDir: t("ph.boardDir"),
          }),
    );
  }

  if (hasPath) {
    const board = resolveBoardPath(flags.path);
    if (commandMode === "read") {
      // history graph --tui 优先直连活着的 daemon 或 GUI owner，实现本机同目录实时刷新
      const wantsLiveRead =
        command === "history" && args[0] === "graph" && flags.tui === true;
      if (wantsLiveRead) {
        const live = await connectDaemonByPath(board);
        if (live !== null) {
          live.mode = "daemon";
          try {
            await spec.run(live, args, flags);
          } finally {
            live.close();
          }
          return;
        }
        const ownerClaim = await readOwnerClaim(board);
        if (
          ownerClaim !== null &&
          ownerClaim.transport.kind === OWNER_TRANSPORT_KINDS.GUI &&
          (await isOwnerClaimAlive(ownerClaim))
        ) {
          const source = flags.source ?? (await resolveCliIdentity());
          const owner = await connectOwnerByClaim(ownerClaim, {
            rootPath: board,
            source,
          });
          if (owner !== null) {
            owner.mode = "owner";
            try {
              await spec.run(owner, args, flags);
            } finally {
              owner.close();
            }
            return;
          }
        }
      }
      // 直读板文件：不接 daemon，指纹种子保证 flush 零写盘
      const session = await openBoardSession(board, {
        create: false,
        source: flags.source ?? "cli",
        writeMeta: false,
      });
      session.rootPath = board;
      try {
        await spec.run(session, args, flags);
        await session.flush();
      } finally {
        await session.close();
      }
      return;
    }
    try {
      await access(path.join(board, "board.json"));
    } catch {
      throw notFoundError(
        t("err.boardNotFoundWithHint", {
          path: board,
          boardDir: t("ph.boardDir"),
        }),
      );
    }
    // owner-only 与写命令：优先走当前 owner
    const source = flags.source ?? (await resolveCliIdentity());
    const live = await connectDaemonByPath(board);
    if (live !== null) {
      live.mode = "daemon";
      try {
        await spec.run(live, args, flags);
      } finally {
        live.close();
      }
      return;
    }
    const ownerClaim = await readOwnerClaim(board);
    if (ownerClaim !== null && (await isOwnerClaimAlive(ownerClaim))) {
      if (ownerClaim.transport.kind === OWNER_TRANSPORT_KINDS.GUI) {
        const owner = await connectOwnerByClaim(ownerClaim, {
          rootPath: board,
          source,
        });
        if (owner === null) {
          throw rpcError(t("err.ownerRpcConnectFailed"));
        }
        owner.mode = "owner";
        try {
          await spec.run(owner, args, flags);
        } finally {
          owner.close();
        }
        return;
      }
      throw conflictError(t("err.boardOwnedByOther"));
    }
    if (commandMode === "owner") {
      throw usageError(t("err.historyViewNeedsOwner"));
    }
    if (flags.autonomous !== true) {
      throw usageError(
        t("err.autonomousRequired", {
          name: t("ph.name"),
          boardDir: t("ph.boardDir"),
        }),
      );
    }
    await runAutonomousWrite(board, spec, args, flags, source);
    return;
  }

  const session = await connectDaemonByName(flags.daemon);
  if (session === null) {
    throw rpcError(
      t("err.daemonUnavailableWithHint", {
        name: flags.daemon,
        boardDir: t("ph.boardDir"),
      }),
    );
  }
  session.mode = "daemon";
  try {
    await spec.run(session, args, flags);
  } finally {
    await session.close();
  }
}

/**
 * 进程内执行一次 CLI 命令（不调用 process.exit，供测试复用热进程消除冷启动开销）
 * @param {string[]} argv - 命令行参数列表
 * @returns {Promise<{ exitCode: number }>} 执行结果
 */
async function executeCli(argv) {
  errorAsJson = false;
  try {
    await main(argv);
    return { exitCode: 0 };
  } catch (error) {
    console.error(formatCliError(error, errorAsJson));
    return { exitCode: error?.exitCode ?? EXIT_CODES.GENERAL };
  }
}

const CLI_SELF_PATH = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === CLI_SELF_PATH) {
  main(process.argv.slice(2)).catch(reportError);
}

export { executeCli };
