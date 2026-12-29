/**
 * @file CLI 历史 DAG 查看与版本导航命令
 * @description 提供 history 各子命令（tree、graph、preview、back、fork、merge、restore、groups、join、status、diff）及路由分类。
 * @module cli/commands/history
 * @author Zhou Chenyu
 */

import { t } from "../i18n.js";
import { notFoundError, usageError } from "../errors.js";
import { canonicalJson } from "../../kernel/utils/canonical-json.js";
import { formatHistoryDag } from "../../kernel/hit/history-dag-text.js";
import { detectGraphSymbols } from "../graph-symbols.js";
import { runGraphTui } from "../graph-tui.js";
import { printResult } from "./parse.js";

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
  cmdHistory,
  requireHistorySubcommand,
  classifyHistorySubcommand,
};
