/**
 * @file CLI 命令实现
 * @description 板会话上的各命令处理器；命令只经 session.api（BoardApi 契约面）执行，文件模式与 daemon 模式同一条路。
 * @module cli/commands
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveBoardPath } from "./board-path.js";
import { exportBoard, importBoard } from "./board-zip.js";
import { isOwnerClaimAlive, readOwnerClaim } from "./board-claim.js";
import {
  isEntryAlive,
  listEntries,
  readEntry,
} from "./daemon-registry.js";
import {
  loadChoices,
  setChoice,
  removeChoice,
  findChoiceOf,
} from "./choice-buffer.js";
import { t } from "./i18n.js";
import {
  notFoundError,
  usageError,
} from "./errors.js";
import {
  assertAddProps,
  assertAddSpecHasNoTransformDelta,
} from "./add-validation.js";
import { canonicalJson } from "../kernel/utils/canonical-json.js";
import { isValidChoiceName } from "../kernel/board/active-object-manager.js";
import { formatHistoryDag } from "../kernel/hit/history-dag-text.js";
import { detectGraphSymbols } from "./graph-symbols.js";
import { runGraphTui } from "./graph-tui.js";

/**
 * 宽松化 JSON 文本：单引号转双引号、裸属性名补引号、裸字符串值补引号
 * @param {string} text - 原始文本
 * @returns {string} 宽松化后的文本
 *
 * @description
 * PowerShell 传参会吃掉内嵌双引号（如 `"#000"` 变成裸 token `#000`），故值位置上
 * 的裸 token（`#` 开头或字母开头，非 true/false/null）也补引号；数字、布尔、null、
 * 已带引号的字符串与嵌套结构不受影响。
 */
function relaxJsonText(text) {
  let relaxed = text.replace(/'/g, '"');
  relaxed = relaxed.replace(/([{,]\s*)([a-zA-Z_$][\w$]*)(\s*:)/g, '$1"$2"$3');
  relaxed = relaxed.replace(
    /([:\[,]\s*)(#[0-9a-fA-F]{3,8}|[a-zA-Z_$][\w$-]*)(\s*[,}\]])/g,
    (match, prefix, value, suffix) => {
      if (value === "true" || value === "false" || value === "null") {
        return match;
      }
      return `${prefix}"${value}"${suffix}`;
    },
  );
  return relaxed;
}

/**
 * 宽松解析 JSON：先试严格解析；失败则宽松化后重试
 * @param {string} text - 待解析文本
 * @returns {Object} 解析结果
 *
 * @description
 * PowerShell/cmd 手写 JSON 转义繁琐，宽松模式兼容 `'{radius: 20}'`、`{'a':1}`、
 * `{color: #000}`（引号被 shell 吃掉）这类写法。复杂结构仍建议写标准 JSON 或用 --data @文件。
 */
function parseLenientJson(text, flagName = "--data") {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(relaxJsonText(text));
    } catch (error) {
      throw usageError(
        t("err.invalidJson", { flag: flagName, message: error.message }),
      );
    }
  }
}

/**
 * 解析 --data 参数：@ 前缀从文件读取，否则按（宽松）JSON 解析
 * @param {string} dataText - --data 参数值（必传：对象数据无默认值）
 * @returns {Promise<Object>} 数据
 */
async function parseDataArgument(dataText) {
  if (typeof dataText !== "string" || dataText === "") {
    throw usageError(t("err.addNeedData"));
  }
  if (dataText.startsWith("@")) {
    const filePath = resolveBoardPath(dataText.slice(1));
    const text = await fs.readFile(filePath, "utf-8");
    return parseLenientJson(text);
  }
  return parseLenientJson(dataText);
}

/**
 * 解析位置参数
 * @param {string} [text] - "x,y" 形式的坐标文本
 * @returns {{x: number, y: number}} 位置（未提供时为原点）
 */
function parsePosition(text) {
  if (typeof text !== "string") return { x: 0, y: 0 };
  return parsePair(text, t("label.position"));
}

/**
 * 读取 stdin 全部文本
 * @returns {Promise<string>} 文本
 */
async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * 读取 JSON 文件并宽松解析
 * @param {string} filePath - 文件路径（支持 ~ 展开）
 * @param {string} flagName - 错误提示用的标志名
 * @returns {Promise<*>} 解析结果
 */
async function readJsonFile(filePath, flagName) {
  const resolved = resolveBoardPath(filePath);
  const text = await fs.readFile(resolved, "utf-8");
  return parseLenientJson(text, flagName);
}

/**
 * 读取 JSON 输入：`-` 读 stdin，其余读文件
 * @param {string} filePath - 文件路径或 `-`（stdin）
 * @param {string} flagName - 错误提示用的标志名
 * @returns {Promise<*>} 解析结果
 */
async function readJsonInput(filePath, flagName) {
  return filePath === "-"
    ? parseLenientJson(await readStdinText(), flagName)
    : readJsonFile(filePath, flagName);
}

/**
 * 归一化位置值（对象 / 数组 / "x,y" 文本）
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {{x: number, y: number}} 位置
 */
function normalizePosition(value, name) {
  if (Array.isArray(value)) {
    return parsePair(value.join(","), name);
  }
  if (typeof value === "string") {
    return parsePair(value, name);
  }
  if (value !== null && typeof value === "object") {
    const x = Number(value.x);
    const y = Number(value.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  throw usageError(
    t("err.invalidPair", { name, text: JSON.stringify(value) }),
  );
}

/**
 * 归一化矩阵值（对象 / 数组 / "a,b,c,d" 文本）
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {{a: number, b: number, c: number, d: number}} 矩阵
 */
function normalizeMatrix(value, name) {
  if (Array.isArray(value)) {
    return parseMatrix(value.join(","), name);
  }
  if (typeof value === "string") {
    return parseMatrix(value, name);
  }
  if (value !== null && typeof value === "object") {
    const a = Number(value.a);
    const b = Number(value.b);
    const c = Number(value.c);
    const d = Number(value.d);
    if ([a, b, c, d].every(Number.isFinite)) return { a, b, c, d };
  }
  throw usageError(
    t("err.invalidMatrix", { name, text: JSON.stringify(value) }),
  );
}

/**
 * 归一化 JSON 值：字符串按宽松 JSON 解析，其余原样返回
 * @param {*} value - 原始值
 * @param {string} name - 错误提示用名称
 * @returns {*} JSON 值
 */
function normalizeJsonValue(value, name) {
  return typeof value === "string" ? parseLenientJson(value, name) : value;
}

/**
 * 解析带下限的整数标志
 * @param {string} value - 标志值
 * @param {string} name - 标志名（错误提示用）
 * @param {number} min - 允许的最小值
 * @returns {number} 整数值
 */
function parseBoundedInteger(value, name, min) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw usageError(t("err.invalidInteger", { name, value, min }));
  }
  return parsed;
}

/**
 * 解析矩形范围参数
 * @param {string} text - "x,y,w,h" 文本
 * @param {string} name - 标志名（错误提示用）
 * @returns {{left: number, top: number, width: number, height: number}} 矩形范围
 */
function parseRect(text, name) {
  const [left, top, width, height] = String(text).split(",").map(Number);
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    width < 0 ||
    height < 0
  ) {
    throw usageError(t("err.invalidRect", { name, text }));
  }
  return { left, top, width, height };
}

/** 点查询使用的极小面积，保证退化矩形仍参与相交判定 */
const FIND_POINT_EPSILON = 1e-6;

/**
 * 按 --json 模式输出：--json 输出纯 JSON，默认输出人类可读文本
 * @param {Object} flags - 命令标志
 * @param {*} jsonValue - --json 模式下的输出值
 * @param {string} humanText - 默认模式下的输出文本
 * @returns {void}
 */
function printResult(flags, jsonValue, humanText) {
  if (flags.json === true) {
    console.log(JSON.stringify(jsonValue, null, 2));
  } else {
    console.log(humanText);
  }
}

/**
 * export 命令：导出板目录为 .hwb 文件
 * @param {Object} flags - 标志（path、out、json）
 * @returns {Promise<void>}
 *
 * @description
 * 离线读操作，不接 daemon；打包 zip 平铺（board.json 在根），排除 .owner.json 等运行时标记。
 */
async function cmdExport(flags) {
  const boardRoot = resolveBoardPath(flags.path);
  const outFile = flags.out;
  if (typeof outFile !== "string" || outFile === "") {
    throw usageError(t("err.exportNeedOut", { file: t("ph.file") }));
  }
  await exportBoard(boardRoot, outFile);
  printResult(
    flags,
    { out: outFile, root: boardRoot },
    t("out.exported", { file: outFile }),
  );
}

/**
 * import 命令：导入 .hwb 文件为板目录
 * @param {string[]} args - 位置参数（.hwb 文件路径）
 * @param {Object} flags - 标志（path、json）
 * @returns {Promise<void>}
 *
 * @description
 * 离线建板操作，不接 daemon；校验 zip 内 board.json 与 formatVersion 后平铺解压。
 */
async function cmdImport(args, flags) {
  const zipFile = args[0];
  if (!zipFile) throw usageError(t("err.importNeedFile"));
  const targetRoot = resolveBoardPath(flags.path);
  await importBoard(zipFile, targetRoot);
  printResult(
    flags,
    { root: targetRoot, from: zipFile },
    t("out.imported", { path: targetRoot }),
  );
}

/**
 * create 命令：创建空板并打印确认
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 *
 * @description
 * 纯离线建板，不接 daemon；板目录已存在时在开会话阶段报错。
 * 创建成功后默认输出人类可读确认，--json 输出板概要。
 */
async function cmdCreate(session, _args, flags) {
  if (flags.json === true) {
    const info = await session.api.queryBoardInfo();
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  console.log(t("out.boardCreated", { path: session.rootPath }));
}

/**
 * info 命令：打印板元数据与统计
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdInfo(session, _args, flags) {
  const info = await session.api.queryBoardInfo();
  if (flags.json === true) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  const config = info.boardConfig
    ? `${info.boardConfig.width}×${info.boardConfig.height}`
    : t("out.infoConfigUnset");
  const lines = [
    t("out.infoBoardConfig", { config }),
    t("out.infoRecords", {
      records: info.records,
      historyHash: info.historyHash,
    }),
    t("out.infoCursor", {
      group: info.groupId,
      view: info.viewCursor?.key ?? t("out.infoCursorNone"),
      write: info.writeParentIds?.length > 0
        ? info.writeParentIds.join(", ")
        : t("out.infoCursorNone"),
    }),
    t("out.infoObjects", { objects: info.objects, trash: info.trash }),
  ];
  console.log(lines.join("\n"));
}

/**
 * list 命令：列出活动与 trash 对象
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（type、limit、offset、trash、json）
 * @returns {Promise<void>}
 */
async function cmdList(session, _args, flags) {
  const { objects, trash } = await session.api.queryObjectList();
  const filterType =
    typeof flags.type === "string" && flags.type !== "" ? flags.type : null;
  const onlyTrash = flags.trash === true;
  let visibleObjects = onlyTrash
    ? []
    : filterType
      ? objects.filter((object) => object.type === filterType)
      : objects;
  let visibleTrash = filterType ? [] : trash;
  const offset =
    typeof flags.offset === "string"
      ? parseBoundedInteger(flags.offset, "--offset", 0)
      : 0;
  const limit =
    typeof flags.limit === "string"
      ? parseBoundedInteger(flags.limit, "--limit", 1)
      : null;
  visibleObjects = visibleObjects.slice(
    offset,
    limit === null ? undefined : offset + limit,
  );
  if (flags.json === true) {
    console.log(JSON.stringify({ objects: visibleObjects, trash: visibleTrash }, null, 2));
    return;
  }
  const lines = [];
  if (visibleObjects.length > 0) {
    lines.push(t("out.listObjects"));
    for (const obj of visibleObjects) {
      lines.push(`  ${obj.id}  ${obj.type}`);
    }
  }
  if (visibleTrash.length > 0) {
    lines.push(t("out.listTrash"));
    for (const id of visibleTrash) {
      lines.push(`  ${id}`);
    }
  }
  if (lines.length === 0) {
    console.log(t("out.emptyBoard"));
    return;
  }
  console.log(lines.join("\n"));
}

/**
 * show 命令：打印一个或多个对象的序列化数据
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id 列表）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 *
 * @description
 * 单个对象保持原有 JSON 形状；多个对象时 --json 输出序列化数据数组。
 */
async function cmdShow(session, args, flags) {
  if (args.length === 0) throw usageError(t("err.showNeedId"));
  // 先一次性准备全部对象的驻留，避免逐条 RPC 之间发生区块驱逐
  const summaries = await session.api.queryObjects(args);
  const missing = args.filter((id, index) => !summaries[index]);
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }
  const datas = [];
  for (const id of args) {
    const data = await session.api.queryObject(id);
    if (!data) {
      throw notFoundError(t("err.objectNotFound", { ids: id }));
    }
    datas.push(data);
  }
  if (flags.json === true) {
    console.log(
      JSON.stringify(datas.length === 1 ? datas[0] : datas, null, 2),
    );
    return;
  }
  datas.forEach((data, index) => {
    if (index > 0) console.log("");
    console.log(`${args[index]}  ${data.type ?? "?"}`);
    console.log(JSON.stringify(data, null, 2));
  });
}

/**
 * inspect 命令：打印对象诊断详情
 * @description
 * 与 show 的区别是关注点不同：show 输出对象自身的序列化数据（文档内容），
 * inspect 输出对象在板上的运行态（AOM 成员身份、引用计数、覆盖区块、几何数据快照），
 * 用于回答「它为什么没被渲染 / 为什么还在内存里 / 落在哪些区块」。
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id，可多个）
 * @param {Object} flags - 标志（all、json）
 * @returns {Promise<void>}
 */
async function cmdInspect(session, args, flags) {
  const inspectAll = flags.all === true;
  if (inspectAll && args.length > 0) {
    throw usageError(t("err.inspectAllOrIds"));
  }
  if (!inspectAll && args.length === 0) {
    throw usageError(t("err.inspectNeedId"));
  }
  const ids = inspectAll
    ? (await session.api.queryObjectList()).objects.map((object) => object.id)
    : args;
  if (ids.length === 0) {
    if (flags.json === true) {
      console.log("[]");
      return;
    }
    console.log(t("out.emptyBoard"));
    return;
  }
  const details = await session.api.queryObjectDetails(ids);
  const found = new Set((details ?? []).map((item) => String(item?.id)));
  const missing = ids.filter((id) => !found.has(String(id)));
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }

  if (flags.json === true) {
    console.log(JSON.stringify(details, null, 2));
    return;
  }
  for (const detail of details) {
    console.log(
      `${detail.id}  ${detail.type}  active=${detail.isActive}  refs=${detail.loadedCount}  chunks=[${detail.coveredChunkIds.join(", ")}]`,
    );
    console.log(JSON.stringify(detail, null, 2));
  }
}

/**
 * find 命令：按点或矩形范围查询命中对象
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（point、rect、json）
 * @returns {Promise<void>}
 */
async function cmdFind(session, _args, flags) {
  const hasPoint = typeof flags.point === "string" && flags.point !== "";
  const hasRect = typeof flags.rect === "string" && flags.rect !== "";
  if (hasPoint === hasRect) {
    throw usageError(t("err.findNeedRange"));
  }
  let range;
  if (hasPoint) {
    const point = parsePair(flags.point, "--point");
    range = {
      left: point.x,
      top: point.y,
      width: FIND_POINT_EPSILON,
      height: FIND_POINT_EPSILON,
    };
  } else {
    range = parseRect(flags.rect, "--rect");
  }
  const ids = await session.api.hitTest(range);
  if (flags.json === true) {
    console.log(JSON.stringify({ ids }, null, 2));
    return;
  }
  if (ids.length === 0) {
    console.log(t("out.findNone"));
    return;
  }
  const summaries = await session.api.queryObjects(ids);
  for (let index = 0; index < ids.length; index++) {
    console.log(`${ids[index]}  ${summaries[index]?.type ?? "?"}`);
  }
}

/**
 * stats 命令：打印对象、操作与历史统计
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdStats(session, _args, flags) {
  const info = await session.api.queryBoardInfo();
  const { objects, trash } = await session.api.queryObjectList();
  const records = await session.api.queryOperations({});
  const byObjectType = {};
  for (const object of objects) {
    const type = object.type ?? "Unknown";
    byObjectType[type] = (byObjectType[type] ?? 0) + 1;
  }
  const bySource = {};
  const byOperationType = {};
  for (const record of records) {
    bySource[record.source] = (bySource[record.source] ?? 0) + 1;
    byOperationType[record.type] = (byOperationType[record.type] ?? 0) + 1;
  }
  const stats = {
    boardConfig: info.boardConfig,
    records: info.records,
    historyHash: info.historyHash,
    groupId: info.groupId,
    objects: { total: objects.length, byType: byObjectType },
    trash: trash.length,
    operations: {
      total: records.length,
      bySource,
      byType: byOperationType,
    },
  };
  if (flags.json === true) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }
  const config = info.boardConfig
    ? `${info.boardConfig.width}×${info.boardConfig.height}`
    : t("out.infoConfigUnset");
  const lines = [
    t("out.statsBoard", { config }),
    t("out.statsObjects", { total: objects.length, trash: trash.length }),
  ];
  if (Object.keys(byObjectType).length > 0) {
    lines.push(t("out.statsObjectTypes"));
    for (const [type, count] of Object.entries(byObjectType)) {
      lines.push(`  ${type}  ${count}`);
    }
  }
  lines.push(
    t("out.statsOperations", {
      total: records.length,
      records: info.records,
      historyHash: info.historyHash,
    }),
  );
  if (Object.keys(bySource).length > 0) {
    lines.push(t("out.statsOperationSources"));
    for (const [source, count] of Object.entries(bySource)) {
      lines.push(`  ${source}  ${count}`);
    }
  }
  if (Object.keys(byOperationType).length > 0) {
    lines.push(t("out.statsOperationTypes"));
    for (const [type, count] of Object.entries(byOperationType)) {
      lines.push(`  ${type}  ${count}`);
    }
  }
  console.log(lines.join("\n"));
}

/**
 * status 命令：汇总板、owner claim 与 daemon 注册表
 * @param {Object} flags - 标志（daemon、path、json）
 * @returns {Promise<void>}
 *
 * @description
 * 不打开板会话，只读 board.json、.owner.json 与 daemon 注册表，适合排障时先看全局状态。
 */
async function cmdStatus(flags) {
  const hasName = typeof flags.daemon === "string" && flags.daemon !== "";
  const hasPath = typeof flags.path === "string" && flags.path !== "";
  if (hasName && hasPath) {
    throw usageError(t("err.daemonPathConflict"));
  }
  if (!hasName && !hasPath) {
    throw usageError(
      t("err.statusNeedTarget", {
        name: t("ph.name"),
        boardDir: t("ph.boardDir"),
      }),
    );
  }
  let desc = null;
  let rootPath;
  if (hasName) {
    desc = await readEntry(flags.daemon);
    if (desc === null) {
      throw notFoundError(t("err.daemonNotRunning", { name: flags.daemon }));
    }
    rootPath = desc.rootPath;
  } else {
    rootPath = resolveBoardPath(flags.path);
    desc =
      (await listEntries()).find((entry) => entry.rootPath === rootPath) ??
      null;
  }
  let boardExists = false;
  let boardConfig = null;
  try {
    const meta = JSON.parse(
      await fs.readFile(path.join(rootPath, "board.json"), "utf-8"),
    );
    boardExists = true;
    boardConfig = meta.boardConfig ?? null;
  } catch {
    // 板目录不存在或不是板：status 只报告状态，不在此处报错
  }
  const claim = await readOwnerClaim(rootPath);
  const ownerAlive =
    claim !== null ? await isOwnerClaimAlive(claim) : false;
  const daemonAlive = desc !== null ? await isEntryAlive(desc) : false;
  const status = {
    board: { path: rootPath, exists: boardExists, config: boardConfig },
    owner: claim
      ? {
          ownerId: claim.ownerId,
          source: claim.source,
          pid: claim.pid,
          kind: claim.transport?.kind ?? null,
          port: claim.transport?.port ?? null,
          alive: ownerAlive,
        }
      : null,
    daemon: desc
      ? {
          name: desc.name,
          pid: desc.pid,
          port: desc.port,
          source: desc.source,
          mode: desc.mode ?? "owner",
          refCount: desc.refCount ?? 1,
          startedAt: desc.startedAt,
          alive: daemonAlive,
        }
      : null,
  };
  if (flags.json === true) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  const config = boardConfig
    ? `${boardConfig.width}×${boardConfig.height}`
    : t("out.infoConfigUnset");
  const lines = [
    t("out.statusBoard", {
      path: rootPath,
      state: boardExists ? t("out.statusExists") : t("out.statusMissing"),
    }),
    t("out.statusConfig", { config }),
    claim
      ? t("out.statusOwner", {
          source: claim.source,
          kind: claim.transport?.kind ?? "?",
          port: claim.transport?.port ?? "?",
          pid: claim.pid,
          state: ownerAlive ? t("out.statusAlive") : t("out.statusZombie"),
        })
      : t("out.statusNoOwner"),
    desc
      ? t("out.statusDaemon", {
          name: desc.name,
          mode: desc.mode ?? "owner",
          port: desc.port,
          refCount: desc.refCount ?? 1,
          state: daemonAlive ? t("out.statusAlive") : t("out.statusZombie"),
        })
      : t("out.statusNoDaemon"),
  ];
  console.log(lines.join("\n"));
}

/**
 * add 命令：创建并提交一个对象
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（type、data、file、position、property、dry-run、json）
 * @returns {Promise<void>}
 *
 * @description
 * 对象 id 由 CLI 侧 id 池按板上计数续号分配，创建后经 commit 入静态图并记录日志。
 * --file 批量读取对象数组（或 {objects:[...]}）；--data - 从 stdin 读取 JSON。
 * 默认输出单行 id（脚本捕获用）；--json 输出 {"id": ...}，批量输出 {"ids": [...]}。
 */
async function cmdAdd(session, _args, flags) {
  assertAddSpecHasNoTransformDelta(
    { transformDelta: flags["transform-delta"] },
    "add",
  );
  if (typeof flags.file === "string" && flags.file !== "") {
    await cmdAddFile(session, flags);
    return;
  }
  const type = flags.type;
  if (!type) throw usageError(t("err.addNeedType"));
  const data =
    flags.data === "-"
      ? parseLenientJson(await readStdinText(), "--data")
      : await parseDataArgument(flags.data);
  const position = parsePosition(flags.position);
  const props = { position, data };
  if (typeof flags.property === "string") {
    props.property = parseLenientJson(flags.property, "--property");
  }
  if (flags.transform !== undefined) {
    props.transform = normalizeMatrix(flags.transform, "transform");
  }
  assertAddProps(type, props, "add");
  if (flags["dry-run"] === true) {
    printResult(
      flags,
      { dryRun: true, wouldAdd: { type, ...props } },
      t("out.addDryRun", {
        type,
        position: `${position.x},${position.y}`,
      }),
    );
    return;
  }
  const id = await session.api.addObject(type, props);
  printResult(flags, { id }, id);
}

/**
 * 准备批量 add 的单个对象
 * @param {*} spec - 对象规格（type/data/position/property）
 * @param {number} index - 数组下标（错误提示用）
 * @returns {{type: string, props: Object}} 可直接传给 addObject 的规格
 */
function prepareAddSpec(spec, index) {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw usageError(t("err.addSpecInvalid", { index }));
  }
  if (typeof spec.type !== "string" || spec.type === "") {
    throw usageError(t("err.addNeedType"));
  }
  if (!("data" in spec)) {
    throw usageError(t("err.addNeedData"));
  }
  assertAddSpecHasNoTransformDelta(spec, `objects[${index}]`);
  const position =
    spec.position === undefined
      ? { x: 0, y: 0 }
      : normalizePosition(spec.position, `objects[${index}].position`);
  const props = {
    position,
    data: normalizeJsonValue(spec.data, `objects[${index}].data`),
  };
  if (spec.property !== undefined) {
    props.property = normalizeJsonValue(
      spec.property,
      `objects[${index}].property`,
    );
  }
  if (spec.transform !== undefined) {
    props.transform = normalizeMatrix(
      spec.transform,
      `objects[${index}].transform`,
    );
  }
  assertAddProps(spec.type, props, `objects[${index}]`);
  return { type: spec.type, props };
}

/**
 * add --file：批量创建对象
 * @param {Object} session - 板会话
 * @param {Object} flags - 标志（file、dry-run、json）
 * @returns {Promise<void>}
 */
async function cmdAddFile(session, flags) {
  if (
    flags.type !== undefined ||
    flags.data !== undefined ||
    flags.position !== undefined ||
    flags.property !== undefined ||
    flags.transform !== undefined ||
    flags["transform-delta"] !== undefined
  ) {
    throw usageError(t("err.addFileConflict"));
  }
  const parsed = await readJsonInput(flags.file, "--file");
  const specs = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.objects)
      ? parsed.objects
      : null;
  if (specs === null) {
    throw usageError(t("err.addFileShape"));
  }
  const prepared = specs.map((spec, index) => prepareAddSpec(spec, index));
  if (flags["dry-run"] === true) {
    printResult(
      flags,
      { dryRun: true, wouldAdd: prepared },
      t("out.addFileDryRun", { count: prepared.length }),
    );
    return;
  }
  const ids = [];
  for (const item of prepared) {
    ids.push(await session.api.addObject(item.type, item.props));
  }
  printResult(flags, { ids }, ids.join("\n"));
}

/**
 * delete 命令：删除对象（移入 trash，可撤销）
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id 列表）
 * @param {Object} flags - 标志（source、dry-run、json）
 * @returns {Promise<void>}
 */
async function cmdDelete(session, args, flags) {
  if (args.length === 0) throw usageError(t("err.deleteNeedIds"));
  if (flags["dry-run"] === true) {
    printResult(
      flags,
      { dryRun: true, wouldDelete: args },
      t("out.deleteDryRun", { ids: args.join(", ") }),
    );
    return;
  }
  await session.api.deleteObjects(args);
  printResult(
    flags,
    { deleted: args },
    t("out.deleted", { ids: args.join(", ") }),
  );
}

/**
 * undo 命令：撤销一步
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[0] 为可选目标节点 id）
 * @param {Object} flags - 标志（source）
 * @returns {Promise<void>}
 */
async function cmdUndo(session, args, flags) {
  const targetNodeId = args[0];
  const result = await session.api.undo(targetNodeId);
  printResult(
    flags,
    { undone: result.undone, targetNodeId: result.targetNodeId ?? null },
    result.undone
      ? t("out.undoOk", { id: result.targetNodeId })
      : t("out.undoNone") +
          (targetNodeId
            ? t("out.undoNotActive", { id: targetNodeId })
            : t("out.undoNoLocal")),
  );
}

/**
 * redo 命令：重做一步
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（source）
 * @returns {Promise<void>}
 */
async function cmdRedo(session, _args, flags) {
  const result = await session.api.redo();
  printResult(
    flags,
    { redone: result.redone, targetNodeId: result.targetNodeId ?? null },
    result.redone
      ? t("out.redoOk", { id: result.targetNodeId })
      : t("out.redoNone"),
  );
}

/**
 * ops 命令：打印操作日志记录明细
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（source、type、limit）
 * @returns {Promise<void>}
 */
async function cmdOps(session, _args, flags) {
  const options = {};
  if (typeof flags.source === "string") options.source = flags.source;
  if (typeof flags.type === "string") options.type = flags.type;
  if (typeof flags.limit === "string") {
    const limit = Number(flags.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw usageError(t("err.invalidLimit", { limit: flags.limit }));
    }
    options.limit = limit;
  }
  const records = await session.api.queryOperations(options);
  if (flags.json === true) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }
  for (const record of records) {
    const parentIds = record.parentIds ?? (record.parentId ? [record.parentId] : []);
    console.log(
      `${record.id}  ${record.type}  ${record.source}  ${record.time}${parentIds.length > 0 ? `  ${t("out.opsParent", { id: parentIds.join(",") })}` : ""}`,
    );
  }
}

/**
 * 将共享历史 DAG 排版为缩进文本
 * @param {Object} history - queryHistory 返回的历史视图
 * @returns {string} 缩进树文本
 *
 * @description
 * 本端 view/write cursor 分别标记；异组节点标出 groupId，当前视图外的节点标 [不在当前视图]，
 * 只有当前视图内被 Undo 的白板操作标 [已撤销]。
 */
function formatHistoryTree(history) {
  return history.nodes
    .map((node) => {
      const indent = "  ".repeat(Math.max(0, node.depth - 1));
      const marks = [];
      if (node.groupId !== history.groupId) {
        marks.push(t("out.treeGroup", { group: node.groupId }));
      }
      if (node.isView) marks.push(t("out.treeView"));
      if (node.isWrite) marks.push(t("out.treeWrite"));
      if (!node.inView) {
        marks.push(t("out.treeNotInView"));
      } else if (node.active === false) {
        marks.push(t("out.treeUndone"));
      }
      const suffix = marks.length > 0 ? `  [${marks.join(", ")}]` : "";
      return `${indent}${node.id}  ${node.type ?? "?"}${suffix}`;
    })
    .join("\n");
}

/**
 * history tree 子命令：以缩进树形式打印共享历史 DAG
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdTree(session, _args, flags) {
  const history = await session.api.queryHistory();
  if (flags.json === true) {
    console.log(JSON.stringify(history, null, 2));
    return;
  }
  console.log(t("out.treeCursor", {
    group: history.groupId,
    view: history.viewCursor?.key ?? t("out.infoCursorNone"),
    write: history.writeParentIds?.length > 0
      ? history.writeParentIds.join(", ")
      : t("out.infoCursorNone"),
  }));
  console.log(formatHistoryTree(history));
  if (history.redoStack.length > 0) {
    console.log(
      t("out.redoStack", {
        ids: history.redoStack.map((entry) => entry.targetId).join(", "),
      }),
    );
  }
}

/**
 * 拉取 history graph 的展示视图（首行游标信息与正文行）
 * @param {Object} session - 板会话
 * @returns {Promise<{header: string, body: string[]}>} 展示视图
 *
 * @description
 * 一次性打印与 --tui 轮询共用的取数面；正文行为图各行，末尾按需追加可重做栈行。
 */
async function loadGraphView(session) {
  const [history, groups] = await Promise.all([
    session.api.queryHistory(),
    session.api.queryGroups(),
  ]);
  const header = t("out.treeCursor", {
    group: history.groupId,
    view: history.viewCursor?.key ?? t("out.infoCursorNone"),
    write: history.writeParentIds?.length > 0
      ? history.writeParentIds.join(", ")
      : t("out.infoCursorNone"),
  });
  const graph = formatHistoryDag(history.nodes, {
    labels: {
      view: t("out.treeView"),
      write: t("out.treeWrite"),
      undone: t("out.treeUndone"),
      group: t("out.graphGroup"),
      groupHead: t("out.graphGroupHead"),
      members: t("out.graphMembers"),
    },
    groups,
    symbols: detectGraphSymbols(),
  });
  const body = graph.split("\n");
  if (history.redoStack.length > 0) {
    body.push(t("out.redoStack", {
      ids: history.redoStack.map((entry) => entry.targetId).join(", "),
    }));
  }
  return { header, body };
}

/**
 * history graph 子命令：以类 lazygit 字符图打印共享历史 DAG
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（json、tui）
 * @returns {Promise<void>}
 *
 * @description
 * 与 tree 共用同一历史视图（queryHistory）与游标文案；图形渲染由 kernel 的
 * formatHistoryDag 承担，最新版本在顶部：○ 普通版本，◎ 多父合并版本；被 Undo 的白板操作标 [已撤销]。
 * 终端支持时（kitty/ghostty）自动切换平滑分支字形，HWB_GRAPH_SYMBOLS=box|branch 可强制覆盖。
 * 所有分支（含其他 follow group）一律入图，节点追加组标记（组成员标组名、frontier 头标头并列出组成员）。
 * --tui 进入交互式终端视图：定时轮询刷新，支持键盘与鼠标滚轮滚动。
 */
async function cmdGraph(session, _args, flags) {
  if (flags.tui === true) {
    if (flags.json === true) throw usageError(t("err.graphTuiJson"));
    if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
      throw usageError(t("err.graphTuiNotTty"));
    }
    await runGraphTui({
      load: () => loadGraphView(session),
      hint: t("out.graphTuiHint"),
    });
    return;
  }
  const [history, groups] = await Promise.all([
    session.api.queryHistory(),
    session.api.queryGroups(),
  ]);
  if (flags.json === true) {
    console.log(JSON.stringify(history, null, 2));
    return;
  }
  console.log(t("out.treeCursor", {
    group: history.groupId,
    view: history.viewCursor?.key ?? t("out.infoCursorNone"),
    write: history.writeParentIds?.length > 0
      ? history.writeParentIds.join(", ")
      : t("out.infoCursorNone"),
  }));
  const graph = formatHistoryDag(history.nodes, {
    labels: {
      view: t("out.treeView"),
      write: t("out.treeWrite"),
      undone: t("out.treeUndone"),
      group: t("out.graphGroup"),
      groupHead: t("out.graphGroupHead"),
      members: t("out.graphMembers"),
    },
    groups,
    symbols: detectGraphSymbols(),
  });
  console.log(graph);
  if (history.redoStack.length > 0) {
    console.log(
      t("out.redoStack", {
        ids: history.redoStack.map((entry) => entry.targetId).join(", "),
      }),
    );
  }
}

/**
 * 断言会话能承载跨命令的历史视图状态
 * @param {Object} session - 板会话
 * @returns {void}
 * @throws {Error} 自治文件会话（预览状态随进程退出丢失）时
 *
 * @description
 * preview/back 把预览游标保存在 owner 进程内；自治文件会话是短进程，
 * 命令结束后预览即消失，因此只允许 daemon 或 GUI owner 会话。
 */
function assertHistoryViewSession(session) {
  if (session.mode !== "daemon" && session.mode !== "owner") {
    throw usageError(t("err.historyViewNeedsOwner"));
  }
}

/**
 * 读取必需的版本 id 位置参数
 * @param {string[]} args - 位置参数（args[1] 为版本 id）
 * @param {string} sub - 子命令名（错误提示用）
 * @returns {string} 版本 id
 */
function requireVersionId(args, sub) {
  const versionId = args[1];
  if (typeof versionId !== "string" || versionId === "") {
    throw usageError(t("err.historyNeedVersion", { sub }));
  }
  return versionId;
}

/**
 * 校验版本 id 并返回共享历史视图
 * @param {Object} session - 板会话
 * @param {string[]} versionIds - 待校验的版本 id 列表
 * @returns {Promise<Object>} queryHistory 结果
 * @throws {Error} 版本不存在时
 */
async function queryHistoryWithVersions(session, versionIds) {
  const history = await session.api.queryHistory();
  const known = new Set(history.versions.map((version) => version.id));
  const missing = versionIds.filter((versionId) => !known.has(versionId));
  if (missing.length > 0) {
    throw notFoundError(
      t("err.historyVersionNotFound", { ids: missing.join(", ") }),
    );
  }
  return history;
}

/**
 * history preview：进入指定版本的只读预览
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryPreview(session, args, flags) {
  assertHistoryViewSession(session);
  const versionId = requireVersionId(args, "preview");
  await queryHistoryWithVersions(session, [versionId]);
  const result = await session.api.previewVersion(versionId);
  printResult(
    flags,
    { ...result, previewing: true },
    t("out.historyPreviewOk", {
      versionId: result.versionId,
      stateHash: result.stateHash,
      layerHash: result.layerHash,
    }),
  );
}

/**
 * history back：退出预览并返回当前写入视图
 * @param {Object} session - 板会话
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryBack(session, flags) {
  assertHistoryViewSession(session);
  await session.api.returnToCurrent();
  printResult(flags, { previewing: false }, t("out.historyBackOk"));
}

/**
 * history fork：从指定版本新建协作组并加入
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryFork(session, args, flags) {
  const versionId = requireVersionId(args, "fork");
  await queryHistoryWithVersions(session, [versionId]);
  const result = await session.api.branchFromVersion(versionId);
  printResult(
    flags,
    {
      groupId: result.groupId,
      targetVersionId: result.targetVersionId,
      ...(flags.verbose === true ? { branchId: result.branchId } : {}),
    },
    t("out.historyForkOk", {
      branchId: result.branchId,
      groupId: result.groupId,
      targetVersionId: result.targetVersionId,
    }),
  );
}

/**
 * history fork --detach：从指定或当前唯一版本创建独立协作组
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为可选版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryForkDetach(session, args, flags) {
  const versionId = args[1];
  if (versionId !== undefined) {
    await queryHistoryWithVersions(session, [versionId]);
  }
  const result = await session.api.createGroup(versionId);
  printResult(
    flags,
    {
      groupId: result.groupId,
      targetVersionId: result.targetVersionId,
      ...(flags.verbose === true ? { branchId: result.branchId } : {}),
    },
    t("out.historyForkDetachOk", {
      branchId: result.branchId,
      groupId: result.groupId,
      targetVersionId: result.targetVersionId,
    }),
  );
}

/**
 * history merge：把当前写入 frontier 与指定版本显式合并
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1..] 为版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryMerge(session, args, flags) {
  const versionIds = args.slice(1);
  if (versionIds.length === 0) {
    throw usageError(t("err.historyMergeNeedVersions"));
  }
  const history = await queryHistoryWithVersions(session, versionIds);
  if (history.previewing) {
    throw usageError(t("err.historyMergeWhilePreviewing"));
  }
  const result = await session.api.mergeVersions(versionIds);
  printResult(
    flags,
    result,
    t("out.historyMergeOk", {
      mergeId: result.mergeId,
      parentIds: result.parentIds.join(", "),
      groupId: result.groupId,
    }),
  );
}

/**
 * history restore：在当前写入位置追加恢复基线
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryRestore(session, args, flags) {
  const versionId = requireVersionId(args, "restore");
  await queryHistoryWithVersions(session, [versionId]);
  const result = await session.api.restoreVersion(versionId);
  printResult(
    flags,
    result,
    t("out.historyRestoreOk", {
      restoreId: result.restoreId,
      targetVersionId: result.targetVersionId,
    }),
  );
}

/**
 * history groups：列出全部 follow group
 * @param {Object} session - 板会话
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryGroups(session, flags) {
  const [groups, history] = await Promise.all([
    session.api.queryGroups(),
    session.api.queryHistory(),
  ]);
  const entries = groups.map((group) => ({
    groupId: group.groupId,
    originGroupId: group.originGroupId,
    headIds: group.headIds,
    current: group.groupId === history.groupId,
    ...(flags.verbose === true ? { branchRecordId: group.branchRecordId } : {}),
  }));
  if (flags.json === true) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log(t("out.historyNoGroups"));
    return;
  }
  for (const group of entries) {
    const parts = [group.groupId];
    if (group.current) parts.push(t("out.historyGroupCurrent"));
    if (group.headIds.length > 0) {
      parts.push(t("out.historyGroupHeads", { ids: group.headIds.join(", ") }));
    }
    if (group.originGroupId !== null) {
      parts.push(
        t("out.historyGroupOrigin", { id: group.originGroupId }),
      );
    }
    console.log(parts.join("  "));
  }
}

/**
 * history join：切换 follow group；exact 为 true 时精确落点，不重放 successor
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为组 id）
 * @param {Object} flags - 标志（json）
 * @param {boolean} [exact=false] - 是否精确定位指定组
 * @returns {Promise<void>}
 */
async function cmdHistoryJoin(session, args, flags, exact = false) {
  assertHistoryViewSession(session);
  const groupId = args[1];
  if (typeof groupId !== "string" || groupId === "") {
    throw usageError(
      t("err.historyNeedGroup", { sub: exact ? "join --exact" : "join" }),
    );
  }
  const result = exact
    ? await session.api.refollowGroup(groupId)
    : await session.api.followGroup(groupId);
  printResult(
    flags,
    {
      groupId: result.groupId,
      ...(flags.verbose === true ? { viewCursor: result.viewCursor } : {}),
    },
    t("out.historyJoinOk", {
      action: exact ? "join --exact" : "join",
      groupId: result.groupId,
      view: result.viewCursor?.key ?? t("out.infoCursorNone"),
    }),
  );
}

/**
 * history status：查看当前组、head、写入位置与预览状态
 * @param {Object} session - 板会话
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 */
async function cmdHistoryStatus(session, flags) {
  const [history, groups] = await Promise.all([
    session.api.queryHistory(),
    session.api.queryGroups(),
  ]);
  const currentGroup =
    groups.find((group) => group.groupId === history.groupId) ?? null;
  const previewVersionId = history.previewing
    ? history.viewCursor?.parentIds?.[0] ?? null
    : null;
  const result = {
    groupId: history.groupId,
    previewing: history.previewing,
    previewVersionId,
    headIds: currentGroup === null ? [] : [...currentGroup.headIds],
    writeParentIds: [...history.writeParentIds],
    ...(flags.verbose === true ? { viewCursor: history.viewCursor } : {}),
  };
  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const none = t("out.infoCursorNone");
  console.log(
    [
      t("out.historyStatusGroup", {
        group: history.groupId,
      }),
      t("out.historyStatusHeads", {
        ids: result.headIds.length > 0 ? result.headIds.join(", ") : none,
      }),
      t("out.historyStatusWrite", {
        ids:
          result.writeParentIds.length > 0
            ? result.writeParentIds.join(", ")
            : none,
      }),
      t("out.historyStatusPreviewing", {
        state: history.previewing
          ? t("out.historyStatusPreviewingVersion", {
              versionId: previewVersionId ?? none,
            })
          : t("out.historyStatusNo"),
      }),
    ].join("\n"),
  );
}

/**
 * history diff：比较两个历史版本的对象差异
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（args[1] 为起始版本，args[2] 可选目标版本）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 *
 * @description
 * 目标版本省略时使用当前写入 frontier；frontier 有多父时要求显式指定目标版本。
 */
async function cmdHistoryDiff(session, args, flags) {
  const fromId = args[1];
  if (typeof fromId !== "string" || fromId === "") {
    throw usageError(t("err.historyNeedVersion", { sub: "diff" }));
  }
  let toId = args[2];
  if (typeof toId !== "string" || toId === "") {
    const history = await session.api.queryHistory();
    if (history.writeParentIds.length !== 1) {
      throw usageError(t("err.historyDiffNeedTarget"));
    }
    toId = history.writeParentIds[0];
  }
  const [from, to] = await Promise.all([
    session.api.queryVersionObjects(fromId),
    session.api.queryVersionObjects(toId),
  ]);
  const index = (snapshot) =>
    new Map(
      snapshot.objects.map((data) => [data.id, canonicalJson(data)]),
    );
  const fromIndex = index(from);
  const toIndex = index(to);
  const added = [...toIndex.keys()].filter((id) => !fromIndex.has(id)).sort();
  const removed = [...fromIndex.keys()].filter((id) => !toIndex.has(id)).sort();
  const changed = [...toIndex.keys()]
    .filter(
      (id) =>
        fromIndex.has(id) && fromIndex.get(id) !== toIndex.get(id),
    )
    .sort();
  const diff = { from: fromId, to: toId, added, removed, changed };
  if (flags.json === true) {
    console.log(JSON.stringify(diff, null, 2));
    return;
  }
  const lines = [t("out.historyDiffHeader", { from: fromId, to: toId })];
  for (const id of added) lines.push(`+ ${id}`);
  for (const id of removed) lines.push(`- ${id}`);
  for (const id of changed) lines.push(`~ ${id}`);
  if (added.length + removed.length + changed.length === 0) {
    lines.push(t("out.historyDiffNone"));
  }
  console.log(lines.join("\n"));
}

/**
 * history 命令：共享历史 DAG 的版本导航
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（子命令与版本 id）
 * @param {Object} flags - 标志（json）
 * @returns {Promise<void>}
 *
 * @description
 * 子命令语义：tree 打印缩进历史 DAG、graph 打印类 lazygit 字符图、preview 进入只读预览、
 * back 退出预览、fork 从版本新建协作组并加入（--detach 建不迁移 follower 的独立组）、
 * merge 显式合并版本、restore 追加恢复基线、groups 列出分组、join 沿 successor 链跟随
 * （--exact 精确定位）、status 查看当前视图状态、diff 比较两个版本的对象差异。
 * 版本 id 见 history tree 输出与 history tree --json 的 versions 字段。
 */
async function cmdHistory(session, args, flags) {
  const sub = args[0];
  switch (sub) {
    case "tree":
      await cmdTree(session, args.slice(1), flags);
      return;
    case "graph":
      await cmdGraph(session, args.slice(1), flags);
      return;
    case "preview":
      await cmdHistoryPreview(session, args, flags);
      return;
    case "back":
      await cmdHistoryBack(session, flags);
      return;
    case "fork":
      if (flags.detach === true) {
        await cmdHistoryForkDetach(session, args, flags);
      } else {
        await cmdHistoryFork(session, args, flags);
      }
      return;
    case "merge":
      await cmdHistoryMerge(session, args, flags);
      return;
    case "restore":
      await cmdHistoryRestore(session, args, flags);
      return;
    case "groups":
      await cmdHistoryGroups(session, flags);
      return;
    case "join":
      await cmdHistoryJoin(session, args, flags, flags.exact === true);
      return;
    case "status":
      await cmdHistoryStatus(session, flags);
      return;
    case "diff":
      await cmdHistoryDiff(session, args, flags);
      return;
    default:
      throw usageError(
        sub
          ? t("err.unknownHistorySub", { sub })
          : t("err.historyNeedSub"),
      );
  }
}

/**
 * 解析逗号分隔的数对
 * @param {string} text - "x,y" 文本
 * @param {string} flagName - 标志名（错误提示用）
 * @returns {{x: number, y: number}} 坐标
 */
function parsePair(text, flagName) {
  const [x, y] = String(text).split(",").map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw usageError(t("err.invalidPair", { name: flagName, text }));
  }
  return { x, y };
}

/**
 * 解析四元矩阵参数
 * @param {string} text - "a,b,c,d" 文本
 * @param {string} flagName - 标志名（错误提示用）
 * @returns {{a: number, b: number, c: number, d: number}} 矩阵线性部分
 */
function parseMatrix(text, flagName) {
  const [a, b, c, d] = String(text).split(",").map(Number);
  if (![a, b, c, d].every(Number.isFinite)) {
    throw usageError(t("err.invalidMatrix", { name: flagName, text }));
  }
  return { a, b, c, d };
}

/**
 * 2x2 矩阵左乘：返回 delta × current
 * @param {{a: number, b: number, c: number, d: number}} delta - 增量矩阵
 * @param {{a: number, b: number, c: number, d: number}} current - 当前矩阵
 * @returns {{a: number, b: number, c: number, d: number}} 乘积
 */
function multiplyMatrix(delta, current) {
  return {
    a: delta.a * current.a + delta.b * current.c,
    b: delta.a * current.b + delta.b * current.d,
    c: delta.c * current.a + delta.d * current.c,
    d: delta.c * current.b + delta.d * current.d,
  };
}

/**
 * 由 flags 构造 modify patch；增量标志换算为全量（CLI 侧读当前值计算）
 * @param {Object} flags - 标志
 * @param {Object} current - 对象当前状态（含 position、transform）
 * @returns {Promise<Object>} patch（position/transform/property/data 子集）
 */
async function buildModifyPatch(flags, current) {
  const patch = {};
  if (typeof flags.displacement === "string") {
    const d = parsePair(flags.displacement, "displacement");
    patch.position = {
      x: (current?.position?.x ?? 0) + d.x,
      y: (current?.position?.y ?? 0) + d.y,
    };
  }
  if (typeof flags["transform-delta"] === "string") {
    const delta = parseMatrix(flags["transform-delta"], "transform-delta");
    const base = current?.transform ?? { a: 1, b: 0, c: 0, d: 1 };
    patch.transform = multiplyMatrix(delta, base);
  }
  if (typeof flags.position === "string") {
    patch.position = parsePair(flags.position, "position");
  }
  if (typeof flags.transform === "string") {
    patch.transform = parseMatrix(flags.transform, "transform");
  }
  if (typeof flags.property === "string") {
    patch.property = parseLenientJson(flags.property, "--property");
  }
  if (typeof flags.data === "string") {
    patch.data = await parseDataArgument(flags.data);
  }
  if (Object.keys(patch).length === 0) {
    throw usageError(t("err.modifyNeedFlag"));
  }
  return patch;
}

/**
 * 修改是否含全量标志（choice 全量仅单对象 choice 允许）
 * @param {Object} flags - 标志
 * @returns {boolean} 是否含全量标志
 */
function hasFullPatchFlags(flags) {
  return ["position", "transform", "property", "data"].some(
    (key) => typeof flags[key] === "string",
  );
}

/**
 * 确保对象在 AOM 活动图中（未选中则补选择），返回其当前状态
 * @param {Object} session - 板会话
 * @param {string[]} ids - 对象 id 列表
 * @param {Object} [options] - 选择选项（supraKey 指定超分子；choice 命名选择）
 * @returns {Promise<Object[]>} 对象当前状态（queryObjects 摘要）
 */
async function ensureActive(session, ids, options) {
  const summaries = await session.api.queryObjects(ids);
  const missing = ids.filter((id, i) => !summaries[i]);
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }
  const inactive = ids.filter((id, i) => !summaries[i].isActive);
  if (inactive.length > 0) {
    await session.api.addActiveObjects(inactive, options);
  }
  return summaries;
}

/**
 * 判断会话是否带 AOM 命名选择注册表（daemon 或 GUI owner）
 * @param {Object} session - 板会话
 * @returns {boolean} 是否可查询权威注册表
 */
function hasChoiceRegistry(session) {
  return session.mode === "daemon" || session.mode === "owner";
}

/**
 * 解析 choice 的成员对象 id 列表
 * @param {Object} session - 板会话
 * @param {string} name - choice 名
 * @returns {Promise<string[]>} 成员对象 id 列表
 * @throws {Error} choice 不存在时
 *
 * @description
 * owner 连接（daemon / GUI owner）优先走 AOM 注册表（权威：在册即在板上且活动）；
 * 注册表未命中再回退 buffer 文件（daemon 重启后未恢复的种子）。
 */
async function resolveChoiceMembers(session, name) {
  if (hasChoiceRegistry(session)) {
    const choices = await session.api.queryChoices();
    const choice = choices.find((h) => h.name === name);
    if (choice) return choice.ids;
  }
  const buffer = await loadChoices(session.rootPath);
  const ids = buffer.choices[name];
  if (!ids) throw notFoundError(t("err.choiceNotFound", { name }));
  return ids;
}

/**
 * choose 命令：把对象选入命名 choice（同一对象同时只属一个 choice）
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id 列表）
 * @param {Object} flags - 标志（choice）
 * @returns {Promise<void>}
 */
async function cmdChoose(session, args, flags) {
  const name = typeof flags.choice === "string" ? flags.choice : null;
  if (!name) {
    throw usageError(
      t("err.chooseNeedChoice", { choice: t("ph.choice") }),
    );
  }
  if (!isValidChoiceName(name)) {
    throw usageError(t("err.invalidChoiceName", { name }));
  }
  if (args.length === 0) throw usageError(t("err.chooseNeedIds"));
  const summaries = await session.api.queryObjects(args);
  const missing = args.filter((id, i) => !summaries[i]);
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }
  await session.api.addActiveObjects(args, { choice: name });
  // buffer 文件仍维护：daemon 重启后的自愈种子
  await setChoice(session.rootPath, name, args);
  printResult(
    flags,
    { choice: name, ids: args },
    t("out.chooseOk", { name, ids: args.join(", ") }),
  );
}

/**
 * choices 命令：列出全部 choice 及成员状态
 * @param {Object} session - 板会话
 * @returns {Promise<void>}
 *
 * @description
 * owner 模式（daemon / GUI owner）以 AOM 注册表为权威（在册成员必然在板上且活动，
 * 无需 missing/active 标注）；buffer 文件中未恢复的 choice（daemon 重启后未再操作）
 * 以 active:false 标注。文件模式选择不跨进程驻留，直接列 buffer 文件并标注。
 */
async function cmdChoices(session, _args, flags) {
  const buffer = await loadChoices(session.rootPath);
  const out = {};
  const registered = new Set();
  if (hasChoiceRegistry(session)) {
    for (const { name, ids } of await session.api.queryChoices()) {
      registered.add(name);
      out[name] = ids.map((id) => ({ id, missing: false, active: true }));
    }
  }
  for (const [name, ids] of Object.entries(buffer.choices)) {
    if (registered.has(name)) continue;
    const summaries = await session.api.queryObjects(ids);
    out[name] = ids.map((id, i) => ({
      id,
      missing: !summaries[i],
      active: summaries[i]?.isActive ?? false,
    }));
  }
  if (flags.json === true) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const entries = Object.entries(out);
  if (entries.length === 0) {
    console.log(t("out.noChoice"));
    return;
  }
  const lines = [];
  for (const [name, members] of entries) {
    lines.push(t("out.choiceHeader", { name, count: members.length }));
    for (const member of members) {
      lines.push(
        `  ${member.id}  ${member.active ? t("out.memberActive") : t("out.memberInactive")}${member.missing ? `  ${t("out.memberMissing")}` : ""}`,
      );
    }
  }
  console.log(lines.join("\n"));
}

/**
 * unchoose 命令：结束一个 choice（--apply 提交修改 / --discard 放弃修改）
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（choice 名）
 * @param {Object} flags - 标志（apply、discard）
 * @returns {Promise<void>}
 *
 * @description
 * 两标志必传其一。--apply 经 commitObjects 提交（含取消选择分子）；--discard 经 discardActiveObjects 放弃。
 * 文件模式下选择不跨进程驻留，本命令主要语义是清理 buffer（apply/discard 对不在 AOM 的对象为空操作）。
 */
async function cmdUnchoose(session, args, flags) {
  const name = args[0];
  if (!name) throw usageError(t("err.unchooseNeedName"));
  const apply = flags.apply === true;
  const discard = flags.discard === true;
  if (apply === discard) {
    throw usageError(t("err.unchooseNeedFlag"));
  }
  const ids = await resolveChoiceMembers(session, name);
  const summaries = await session.api.queryObjects(ids);
  const alive = ids.filter((id, i) => summaries[i]);
  if (alive.length > 0) {
    if (apply) {
      await session.api.commitObjects(alive);
    } else {
      await session.api.discardActiveObjects(alive);
    }
  }
  await removeChoice(session.rootPath, name);
  const dropped = ids.length - alive.length;
  printResult(
    flags,
    {
      choice: name,
      action: apply ? "apply" : "discard",
      dropped,
    },
    t("out.unchooseOk", {
      name,
      action: apply ? t("out.unchooseApplied") : t("out.unchooseDiscarded"),
    }) + (dropped > 0 ? t("out.unchooseDropped", { count: dropped }) : ""),
  );
}

/**
 * 打印 choice 或单对象的修改计划（dry-run）
 * @param {Object} session - 板会话
 * @param {Object} flags - 修改标志
 * @param {string[]} ids - 目标对象 id
 * @param {string} name - choice 名
 * @returns {Promise<void>}
 */
async function printModifyPlan(session, flags, ids, name) {
  if (hasFullPatchFlags(flags) && ids.length > 1) {
    throw usageError(
      t("err.choiceFullPatchMulti", { name, count: ids.length }),
    );
  }
  const summaries = await session.api.queryObjects(ids);
  const missing = ids.filter((id, index) => !summaries[index]);
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }
  const patches = [];
  for (let index = 0; index < ids.length; index++) {
    patches.push({
      objectId: ids[index],
      patch: await buildModifyPatch(flags, summaries[index]),
    });
  }
  printResult(
    flags,
    { dryRun: true, choice: name, patches },
    t("out.modifyDryRunChoice", { name, count: patches.length }),
  );
}

/**
 * 计算修改计划但不写入（dry-run）
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id；与 --choice 二选一）
 * @param {Object} flags - 修改标志
 * @returns {Promise<void>}
 */
async function planModify(session, args, flags) {
  const choiceName = typeof flags.choice === "string" ? flags.choice : null;
  if (choiceName) {
    const ids = await resolveChoiceMembers(session, choiceName);
    await printModifyPlan(session, flags, ids, choiceName);
    return;
  }
  const id = args[0];
  if (!id) {
    throw usageError(
      t("err.modifyNeedTarget", { choice: t("ph.choice") }),
    );
  }
  const summary = await queryOne(session, id);
  const owner = summary.choice ?? (await findChoiceOf(session.rootPath, id));
  if (owner) {
    await printModifyPlan(session, flags, [id], owner);
    return;
  }
  const patch = await buildModifyPatch(flags, summary);
  printResult(
    flags,
    { dryRun: true, objectId: id, patch },
    t("out.modifyDryRun", { id }),
  );
}

/**
 * modify 命令：修改 choice 或单对象
 * @param {Object} session - 板会话
 * @param {string[]} args - 位置参数（对象 id；与 --choice 二选一）
 * @param {Object} flags - 标志（choice、修改标志、dry-run、json）
 * @returns {Promise<void>}
 *
 * @description
 * 语义矩阵：
 * - choice 增量（--displacement/--transform-delta）：逐成员换算后批量修改
 * - choice 全量（--position/--transform/--property/--data）：仅单成员 choice 允许
 * - 单对象（args[0]，不在任何 choice）：自动 choose→modify→commit 超分子链，一条记录原子完成
 * - 单对象（在某 choice）：按该 choice 语义修改
 *
 * daemon 模式 choice 修改驻留 AOM（等 unchoose --apply 一次性提交）；
 * 文件模式 choice 修改原子完成 choose→modify→commit（每次一条记录）。
 */
async function cmdModify(session, args, flags) {
  if (flags["dry-run"] === true) {
    await planModify(session, args, flags);
    return;
  }
  const choiceName = typeof flags.choice === "string" ? flags.choice : null;
  if (choiceName) {
    await modifyChoice(session, choiceName, flags);
    return;
  }
  const id = args[0];
  if (!id)
    throw usageError(t("err.modifyNeedTarget", { choice: t("ph.choice") }));
  // 注册表权威（对象摘要携带所属 choice 名）；未驻留时回退 buffer 文件（重启后未恢复的 choice）
  const summary = await queryOne(session, id);
  const owner = summary.choice ?? (await findChoiceOf(session.rootPath, id));
  if (owner) {
    await modifyChoice(session, owner, flags, id);
    return;
  }
  // 单对象未选中：choose→modify→commit 超分子链，一条记录原子完成
  // supraKey 显式传给每个分子操作，否则其内部各自开启内层超分子，合并不到一处
  const patch = await buildModifyPatch(flags, summary);
  const supraKey = `cli-supra/${Date.now()}`;
  await session.api.beginSupra(supraKey);
  try {
    await session.api.addActiveObjects([id], { supraKey });
    await session.api.modifyObject(id, patch);
    await session.api.commitObjects([id], { supraKey });
    await session.api.endSupra(supraKey);
  } catch (error) {
    await session.api.abortSupra(supraKey);
    throw error;
  }
  printResult(
    flags,
    { objectId: id, committed: true },
    t("out.modifyOkChain", { id }),
  );
}

/**
 * 查询单个对象当前状态（不存在时报错）
 * @param {Object} session - 板会话
 * @param {string} id - 对象 id
 * @returns {Promise<Object>} 对象摘要
 */
async function queryOne(session, id) {
  const [summary] = await session.api.queryObjects([id]);
  if (!summary) throw notFoundError(t("err.objectNotFound", { ids: id }));
  return summary;
}

/**
 * 按 choice 语义修改对象
 * @param {Object} session - 板会话
 * @param {string} name - choice 名
 * @param {Object} flags - 修改标志
 * @param {string} [onlyId] - 仅修改该成员（单对象走 choice 路径时）
 * @returns {Promise<void>}
 */
async function modifyChoice(session, name, flags, onlyId) {
  const all = await resolveChoiceMembers(session, name);
  const ids = onlyId ? [onlyId] : all;
  if (hasFullPatchFlags(flags) && ids.length > 1) {
    throw usageError(
      t("err.choiceFullPatchMulti", { name, count: ids.length }),
    );
  }
  const summaries = await session.api.queryObjects(ids);
  const missing = ids.filter((id, i) => !summaries[i]);
  if (missing.length > 0) {
    throw notFoundError(t("err.objectNotFound", { ids: missing.join(", ") }));
  }
  // 逐对象换算 patch（增量依赖各自当前值）
  const patches = [];
  for (let i = 0; i < ids.length; i++) {
    patches.push({
      objectId: ids[i],
      patch: await buildModifyPatch(flags, summaries[i]),
    });
  }
  if (session.mode === "daemon") {
    // daemon 持有：修改驻留 AOM，等 unchoose --apply 一次性提交；
    // 自愈重选携带 choice，重启后重建注册表
    await ensureActive(session, ids, { choice: name });
    await session.api.modifyObjects(patches);
    printResult(
      flags,
      { choice: name, ids, committed: false, pending: true },
      t("out.modifyOkPending", { name, ids: ids.join(", ") }),
    );
    return;
  }
  // 非 daemon 连接（直读会话）不应到达写路径；防御性保留原子成链语义
  const supraKey = `cli-supra/${Date.now()}`;
  await session.api.beginSupra(supraKey);
  try {
    await ensureActive(session, ids, { supraKey, choice: name });
    await session.api.modifyObjects(patches);
    await session.api.commitObjects(ids, { supraKey });
    await session.api.endSupra(supraKey);
  } catch (error) {
    await session.api.abortSupra(supraKey);
    throw error;
  }
  printResult(
    flags,
    { choice: name, ids, committed: true },
    t("out.modifyOkCommitted", { name, ids: ids.join(", ") }),
  );
}

/**
 * 读取批量操作列表
 * @param {*} parsed - 文件解析结果
 * @returns {Object[]} 操作列表
 */
function readOperationList(parsed) {
  const operations = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.operations)
      ? parsed.operations
      : null;
  if (operations === null) {
    throw usageError(t("err.batchFileShape"));
  }
  return operations;
}

/**
 * 校验并归一化单条批量操作
 * @param {*} op - 操作对象
 * @param {number} index - 下标（错误提示用）
 * @returns {Object} 归一化操作
 */
function normalizeBatchOperation(op, index) {
  if (op === null || typeof op !== "object" || Array.isArray(op)) {
    throw usageError(t("err.batchOpInvalid", { index }));
  }
  switch (op.op) {
    case "add": {
      const prepared = prepareAddSpec(op, index);
      return { kind: "add", type: prepared.type, props: prepared.props };
    }
    case "delete": {
      if (
        !Array.isArray(op.ids) ||
        op.ids.length === 0 ||
        !op.ids.every((id) => typeof id === "string" && id !== "")
      ) {
        throw usageError(t("err.batchDeleteNeedIds", { index }));
      }
      return { kind: "delete", ids: [...op.ids] };
    }
    case "undo":
      return {
        kind: "undo",
        targetNodeId:
          typeof op.targetNodeId === "string" && op.targetNodeId !== ""
            ? op.targetNodeId
            : undefined,
      };
    case "redo":
      return { kind: "redo" };
    case "modify": {
      if (typeof op.objectId !== "string" || op.objectId === "") {
        throw usageError(t("err.batchModifyNeedObject", { index }));
      }
      const hasField = [
        "position",
        "transform",
        "property",
        "data",
        "displacement",
        "transformDelta",
      ].some((key) => op[key] !== undefined);
      if (!hasField) {
        throw usageError(t("err.batchModifyNeedFields", { index }));
      }
      return { kind: "modify", op };
    }
    default:
      throw usageError(
        t("err.batchUnknownOp", { index, op: String(op.op) }),
      );
  }
}

/**
 * 由批量 modify 操作构造 patch（增量按当前值换算）
 * @param {Object} op - 操作对象
 * @param {Object} current - 对象当前状态
 * @returns {Object} patch
 */
function buildBatchPatch(op, current) {
  const patch = {};
  if (op.displacement !== undefined) {
    const delta = normalizePosition(op.displacement, "displacement");
    patch.position = {
      x: (current?.position?.x ?? 0) + delta.x,
      y: (current?.position?.y ?? 0) + delta.y,
    };
  }
  if (op.transformDelta !== undefined) {
    const delta = normalizeMatrix(op.transformDelta, "transformDelta");
    const base = current?.transform ?? { a: 1, b: 0, c: 0, d: 1 };
    patch.transform = multiplyMatrix(delta, base);
  }
  if (op.position !== undefined) {
    patch.position = normalizePosition(op.position, "position");
  }
  if (op.transform !== undefined) {
    patch.transform = normalizeMatrix(op.transform, "transform");
  }
  if (op.property !== undefined) {
    patch.property = normalizeJsonValue(op.property, "property");
  }
  if (op.data !== undefined) {
    patch.data = normalizeJsonValue(op.data, "data");
  }
  return patch;
}

/**
 * 执行单条批量操作
 * @param {Object} session - 板会话
 * @param {Object} operation - 归一化操作
 * @param {number} index - 操作下标
 * @returns {Promise<Object>} 结果
 */
async function executeBatchOperation(session, operation, index) {
  switch (operation.kind) {
    case "add":
      return {
        index,
        op: "add",
        id: await session.api.addObject(operation.type, operation.props),
      };
    case "delete":
      await session.api.deleteObjects(operation.ids);
      return { index, op: "delete", deleted: operation.ids };
    case "undo": {
      const result = await session.api.undo(operation.targetNodeId);
      return { index, op: "undo", result };
    }
    case "redo": {
      const result = await session.api.redo();
      return { index, op: "redo", result };
    }
    case "modify": {
      const { op } = operation;
      const id = op.objectId;
      const summary = await queryOne(session, id);
      if (summary.choice) {
        throw usageError(
          t("err.batchModifyChoice", {
            index,
            id,
            choice: summary.choice,
          }),
        );
      }
      const patch = buildBatchPatch(op, summary);
      const supraKey = `cli-batch/${Date.now()}/${index}`;
      await session.api.beginSupra(supraKey);
      try {
        await ensureActive(session, [id], { supraKey });
        await session.api.modifyObject(id, patch);
        await session.api.commitObjects([id], { supraKey });
        await session.api.endSupra(supraKey);
      } catch (error) {
        await session.api.abortSupra(supraKey);
        throw error;
      }
      return { index, op: "modify", objectId: id, committed: true };
    }
    default:
      throw usageError(
        t("err.batchUnknownOp", { index, op: operation.kind }),
      );
  }
}

/**
 * 计算批量操作计划但不写入（dry-run）
 * @param {Object} session - 板会话
 * @param {Object} operation - 归一化操作
 * @param {number} index - 操作下标
 * @returns {Promise<Object>} 计划条目
 */
async function planBatchOperation(session, operation, index) {
  if (operation.kind === "modify") {
    const summary = await queryOne(session, operation.op.objectId);
    if (summary.choice) {
      throw usageError(
        t("err.batchModifyChoice", {
          index,
          id: operation.op.objectId,
          choice: summary.choice,
        }),
      );
    }
    return {
      index,
      op: "modify",
      objectId: operation.op.objectId,
      patch: buildBatchPatch(operation.op, summary),
    };
  }
  if (operation.kind === "delete") {
    const summaries = await session.api.queryObjects(operation.ids);
    const missing = operation.ids.filter((id, i) => !summaries[i]);
    if (missing.length > 0) {
      throw notFoundError(
        t("err.objectNotFound", { ids: missing.join(", ") }),
      );
    }
  }
  return { index, op: operation.kind, ...operation };
}

/**
 * batch 命令：按 JSON 操作列表在同一会话内顺序执行
 * @param {Object} session - 板会话
 * @param {string[]} _args - 位置参数（未使用）
 * @param {Object} flags - 标志（file、dry-run、json）
 * @returns {Promise<void>}
 *
 * @description
 * 支持 add/delete/undo/redo/modify；遇到错误立即停止并报告操作下标。
 * --dry-run 只校验并打印计划；--file - 从 stdin 读取 JSON。
 */
async function cmdBatch(session, _args, flags) {
  if (typeof flags.file !== "string" || flags.file === "") {
    throw usageError(t("err.batchNeedFile"));
  }
  const parsed = await readJsonInput(flags.file, "--file");
  const operations = readOperationList(parsed).map((op, index) =>
    normalizeBatchOperation(op, index),
  );
  if (flags["dry-run"] === true) {
    const plan = [];
    for (let index = 0; index < operations.length; index++) {
      plan.push(await planBatchOperation(session, operations[index], index));
    }
    printResult(
      flags,
      { dryRun: true, operations: plan },
      t("out.batchDryRun", { count: plan.length }),
    );
    return;
  }
  const results = [];
  for (let index = 0; index < operations.length; index++) {
    const operation = operations[index];
    try {
      results.push(await executeBatchOperation(session, operation, index));
    } catch (error) {
      const wrapped = new Error(
        t("err.batchFailed", {
          index,
          op: operation.kind,
          message: error?.message ?? String(error),
        }),
      );
      wrapped.cause = error;
      throw wrapped;
    }
  }
  printResult(
    flags,
    { results },
    results
      .map((result) => t("out.batchLine", {
        index: result.index,
        op: result.op,
        detail: JSON.stringify(result),
      }))
      .join("\n"),
  );
}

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

/**
 * history 只读子命令（零写盘，不需要 owner）
 * @type {Set<string>}
 */
const HISTORY_READ_SUBS = new Set(["tree", "graph", "groups", "status", "diff"]);

/**
 * history 需要活 owner 的视图子命令
 * @type {Set<string>}
 */
const HISTORY_OWNER_SUBS = new Set([
  "preview",
  "back",
  "join",
]);

/**
 * history 可自治写的子命令
 * @type {Set<string>}
 */
const HISTORY_WRITE_SUBS = new Set([
  "fork",
  "merge",
  "restore",
]);

/**
 * 校验 history 子命令存在且已知
 * @param {string[]} args - 位置参数（args[0] 为子命令）
 * @returns {string} 子命令名
 * @throws {CliError} 缺失或未知时抛出用法错误
 */
function requireHistorySubcommand(args) {
  const sub = args[0];
  if (typeof sub !== "string" || sub === "") {
    throw usageError(t("err.historyNeedSub"));
  }
  if (
    !HISTORY_READ_SUBS.has(sub) &&
    !HISTORY_OWNER_SUBS.has(sub) &&
    !HISTORY_WRITE_SUBS.has(sub)
  ) {
    throw usageError(t("err.unknownHistorySub", { sub }));
  }
  return sub;
}

/**
 * 分类 history 子命令的路由模式
 * @param {string} sub - 已校验的子命令名
 * @returns {"read"|"owner"|"write"} 只读、owner-only 或可自治写
 */
function classifyHistorySubcommand(sub) {
  if (HISTORY_READ_SUBS.has(sub)) return "read";
  if (HISTORY_OWNER_SUBS.has(sub)) return "owner";
  return "write";
}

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
