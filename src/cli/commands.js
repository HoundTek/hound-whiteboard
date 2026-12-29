/**
 * @file CLI 命令注册与统一导出入口
 * @description 聚合板会话上的各命令处理器与路由分类集合；命令只经 session.api（BoardApi 契约面）执行。
 * @module cli/commands
 * @author Zhou Chenyu
 */

import {
  cmdExport,
  cmdImport,
  cmdCreate,
  cmdInfo,
  cmdList,
  cmdShow,
  cmdInspect,
  cmdFind,
  cmdStats,
  cmdStatus,
} from "./commands/inspect.js";
import {
  cmdAdd,
  cmdDelete,
  cmdUndo,
  cmdRedo,
  cmdOps,
} from "./commands/object.js";
import {
  cmdHistory,
  requireHistorySubcommand,
  classifyHistorySubcommand,
} from "./commands/history.js";
import {
  cmdChoose,
  cmdChoices,
  cmdUnchoose,
  cmdModify,
} from "./commands/choice-modify.js";
import { cmdBatch } from "./commands/batch.js";

/**
 * 命令表
 * @description 键为命令名；create 标志为 true 的命令在板目录不存在时创建空板。
 * @type {Object<string, {run: Function, create?: boolean}>}
 */
const COMMANDS = {
  create: { run: cmdCreate, create: true },
  info: { run: cmdInfo },
  list: { run: cmdList },
  show: { run: cmdShow },
  inspect: { run: cmdInspect },
  find: { run: cmdFind },
  stats: { run: cmdStats },
  add: { run: cmdAdd },
  batch: { run: cmdBatch },
  delete: { run: cmdDelete },
  undo: { run: cmdUndo },
  redo: { run: cmdRedo },
  ops: { run: cmdOps },
  history: { run: cmdHistory },
  choose: { run: cmdChoose },
  choices: { run: cmdChoices },
  unchoose: { run: cmdUnchoose },
  modify: { run: cmdModify },
};

/**
 * 读命令集合（--path 直读板文件 或 --daemon 连接均可）
 * @type {Set<string>}
 */
const READ_COMMANDS = new Set([
  "info",
  "list",
  "show",
  "inspect",
  "find",
  "stats",
  "ops",
  "choices",
]);

/**
 * 写命令与 owner 会话命令集合（--path 时优先走持有 owner；无 owner 时写命令需显式 --autonomous）
 * @description history 子命令按 HISTORY_*_SUBS 细分为只读、owner-only 与可自治写三类。
 * @type {Set<string>}
 */
const WRITE_COMMANDS = new Set([
  "add",
  "batch",
  "delete",
  "undo",
  "redo",
  "choose",
  "unchoose",
  "modify",
  "history",
]);

export {
  COMMANDS,
  READ_COMMANDS,
  WRITE_COMMANDS,
  requireHistorySubcommand,
  classifyHistorySubcommand,
  cmdExport,
  cmdImport,
  cmdStatus,
};
