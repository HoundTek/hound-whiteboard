/**
 * @file CLI 板查询、状态检查与导入导出命令
 * @description 提供 create、info、list、show、inspect、find、stats、status、export 与 import 命令实现。
 * @module cli/commands/inspect
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveBoardPath } from "../board-path.js";
import { exportBoard, importBoard } from "../board-zip.js";
import { isOwnerClaimAlive, readOwnerClaim } from "../board-claim.js";
import { isEntryAlive, listEntries, readEntry } from "../daemon-registry.js";
import { t } from "../i18n.js";
import { notFoundError, usageError } from "../errors.js";
import {
  parseBoundedInteger,
  parsePair,
  parseRect,
  printResult,
} from "./parse.js";

/**
 * 点查询使用的极小面积，保证退化矩形仍参与相交判定
 * @type {number}
 */
const FIND_POINT_EPSILON = 1e-6;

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
 * 离线建板操作，不接 daemon；校验 zip 内存在合法 board.json 后平铺解压。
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

export {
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
};
