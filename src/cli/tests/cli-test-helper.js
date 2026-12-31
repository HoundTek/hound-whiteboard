/**
 * @file CLI 测试支撑
 * @description 提供 CLI 端到端测试通用的子进程执行、测试内 daemon 启动、临时板目录与环境隔离辅助。
 * @author Zhou Chenyu
 */

import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { afterAll, beforeAll } from "@jest/globals";
import { startBoardDaemon } from "../board-daemon.js";
import { openBoardSession } from "../board-session.js";
import { executeCli } from "../index.js";

/**
 * CLI 入口文件绝对路径
 * @type {string}
 */
const CLI_PATH = fileURLToPath(new URL("../index.js", import.meta.url));

/** 测试前 HWB_LANG 的原值（未设置则为 undefined，afterAll 据此还原） */
let savedHwbLang;

/** 测试前 HWB_GRAPH_SYMBOLS 的原值（未设置则为 undefined，afterAll 据此还原） */
let savedHwbGraphSymbols;

/**
 * 注册测试环境隔离钩子：注册表指向临时目录，避免子进程读到真实 daemon
 * @returns {void}
 *
 * @description
 * 同时把 CLI 子进程语言固定为中文（HWB_LANG），断言中文文案的测试不随运行环境 LANG 漂移；
 * 历史图字形固定为 box（HWB_GRAPH_SYMBOLS），断言图区文本的测试不随运行终端漂移。
 */
export function setupCliTestEnv() {
  beforeAll(() => {
    process.env.HWB_DAEMON_DIR = path.join(
      tmpdir(),
      `hwb-cli-test-registry-${process.pid}`,
    );
    savedHwbLang = process.env.HWB_LANG;
    process.env.HWB_LANG ??= "zh_CN";
    savedHwbGraphSymbols = process.env.HWB_GRAPH_SYMBOLS;
    process.env.HWB_GRAPH_SYMBOLS = "box";
  });

  afterAll(() => {
    delete process.env.HWB_DAEMON_DIR;
    if (savedHwbLang === undefined) {
      delete process.env.HWB_LANG;
    } else {
      process.env.HWB_LANG = savedHwbLang;
    }
    if (savedHwbGraphSymbols === undefined) {
      delete process.env.HWB_GRAPH_SYMBOLS;
    } else {
      process.env.HWB_GRAPH_SYMBOLS = savedHwbGraphSymbols;
    }
  });
}

/**
 * 在当前进程内执行 CLI 命令并拦截 stdout/stderr，避免每次调用冷启动 Node 子进程
 * @param {string[]} argv - 命令参数
 * @param {Object} [env={}] - 环境变量覆盖
 * @param {boolean} [asBuffer=false] - stdout 是否按 Buffer 返回
 * @returns {Promise<{stdout: string|Buffer, stderr: string}>} 进程输出
 */
async function runCliInProcess(argv, env = {}, asBuffer = false) {
  const stdoutChunks = [];
  const stderrChunks = [];
  const savedEnv = new Map();
  for (const [key, value] of Object.entries(env)) {
    savedEnv.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }

  const origLog = console.log;
  const origError = console.error;
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;

  const pushChunk = (target, chunk, encoding) => {
    if (Buffer.isBuffer(chunk)) {
      target.push(chunk);
    } else {
      target.push(Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf-8"));
    }
    return true;
  };

  console.log = (...args) => {
    stdoutChunks.push(Buffer.from(`${format(...args)}\n`, "utf-8"));
  };
  console.error = (...args) => {
    stderrChunks.push(Buffer.from(`${format(...args)}\n`, "utf-8"));
  };
  process.stdout.write = (chunk, encoding, cb) => {
    pushChunk(stdoutChunks, chunk, encoding);
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  process.stderr.write = (chunk, encoding, cb) => {
    pushChunk(stderrChunks, chunk, encoding);
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };

  let exitCode = 0;
  try {
    const result = await executeCli(argv);
    exitCode = result.exitCode;
  } finally {
    console.log = origLog;
    console.error = origError;
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    for (const [key, prev] of savedEnv) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }

  const stdoutBuf = Buffer.concat(stdoutChunks);
  const stdout = asBuffer ? stdoutBuf : stdoutBuf.toString("utf-8");
  const stderr = Buffer.concat(stderrChunks).toString("utf-8");
  if (exitCode !== 0) {
    throw Object.assign(new Error(stderr || `exit ${exitCode}`), {
      code: exitCode,
      stdout,
      stderr,
    });
  }
  return { stdout, stderr };
}

/**
 * 运行一次 CLI 命令
 * @param {string[]} argv - 命令参数
 * @param {Object} [env] - 环境变量覆盖（如 { HWB_LANG: "en_US" }）
 * @returns {Promise<{stdout: string, stderr: string}>} 进程输出
 *
 * @description
 * 默认在测试热进程内执行，消除数百次 Node 冷启动开销；需要独立子进程的场景（如 --follow）回退 execFile。
 */
export function runCli(argv, env = {}) {
  const isHelp = argv.includes("--help") || argv.includes("-h");
  const needsSubprocess =
    !isHelp &&
    (argv.includes("--follow") ||
      argv.includes("-f") ||
      (argv[0] === "daemon" && (argv[1] === "start" || argv[1] === "restart")));
  if (needsSubprocess) {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [CLI_PATH, ...argv], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stdout, stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      });
    });
  }
  return runCliInProcess(argv, env, false);
}

/**
 * 运行一次 CLI 命令并通过 stdin 输入文本
 * @param {string[]} argv - 命令参数
 * @param {string} input - stdin 文本
 * @param {Object} [env] - 环境变量覆盖
 * @returns {Promise<{stdout: string, stderr: string}>} 进程输出
 */
export function runCliInput(argv, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...argv], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(Object.assign(new Error(stderr || `exit ${code}`), {
        code,
        stdout,
        stderr,
      }));
    });
    child.stdin.end(input);
  });
}

/**
 * 运行一次 CLI 命令并以 Buffer 收集 stdout
 * @param {string[]} argv - 命令参数
 * @param {Object} [env] - 环境变量覆盖
 * @returns {Promise<{stdout: Buffer, stderr: string}>} 进程输出
 *
 * @description
 * 用于图片等二进制 stdout；stderr 仍按 UTF-8 解码。
 */
export function runCliBuffer(argv, env = {}) {
  return runCliInProcess(argv, env, true);
}

/**
 * 运行一次 CLI 命令并解析 stdout 为 JSON
 * @param {string[]} argv - 命令参数
 * @returns {Promise<Object>} 解析结果
 *
 * @description
 * 自动追加 --json（已显式传入时不重复），保证 stdout 为纯 JSON。
 */
export async function runCliJson(argv) {
  const { stdout } = await runCli(
    argv.includes("--json") ? argv : [...argv, "--json"],
  );
  return JSON.parse(stdout);
}

/**
 * 创建临时板目录路径（不创建目录本身）
 * @returns {{dir: string, cleanup: () => void}} 路径与清理函数
 */
export function tempBoardDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "hwb-cli-test-"));
  const board = path.join(dir, "board");
  return {
    dir: board,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * 在测试进程内启动一个板 daemon（不经子进程，可靠且快速）
 * @param {string} name - daemon 名
 * @param {string} boardDir - 板目录（已存在或 --create 语义由调用方保证）
 * @param {Object} [options] - 启动选项（source 等）
 * @returns {Promise<{name: string, rootPath: string, port: number, close: Function}>} daemon 句柄
 */
export async function startTestDaemon(name, boardDir, options = {}) {
  // 测试内嵌 daemon：引用归零只清理不退出（退出会杀掉测试进程）
  return startBoardDaemon({ name, rootPath: boardDir, exitOnZero: false, ...options });
}

/**
 * 创建空板（测试内直开会话建板）
 * @param {string} boardDir - 板目录
 * @param {{width?: number, height?: number}} [config] - 板尺寸
 * @returns {Promise<void>}
 */
export async function createTestBoard(boardDir, config = {}) {
  const session = await openBoardSession(boardDir, {
    create: true,
    width: config.width ?? 800,
    height: config.height ?? 600,
  });
  await session.flush();
  await session.close();
}

/**
 * 笔画数据样例
 * @type {string}
 */
export const STROKE_DATA = JSON.stringify({
  points: [
    { x: 1, y: 1 },
    { x: 100, y: 100 },
  ],
});
