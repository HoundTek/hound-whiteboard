/**
 * @file CLI 命名选择与对象修改命令
 * @description 提供 choose、choices、unchoose 与 modify 命令及活动集选择/补丁构造辅助函数。
 * @module cli/commands/choice-modify
 * @author Zhou Chenyu
 */

import {
  loadChoices,
  setChoice,
  removeChoice,
  findChoiceOf,
} from "../choice-buffer.js";
import { t } from "../i18n.js";
import { notFoundError, usageError } from "../errors.js";
import { isValidChoiceName } from "../../kernel/board/active-object-manager.js";
import {
  multiplyMatrix,
  parseDataArgument,
  parseLenientJson,
  parseMatrix,
  parsePair,
  printResult,
} from "./parse.js";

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
 * @param {Object} [options] - 选择选项（molId 指定分子批次；choice 命名选择）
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
  // 单对象未选中：choose→modify→commit 共享同一 molId，作为单次原子批次提交
  const patch = await buildModifyPatch(flags, summary);
  const molId = await session.api.allocateMolId();
  try {
    await session.api.addActiveObjects([id], { molId });
    await session.api.modifyObject(id, patch);
    await session.api.commitObjects([id], { molId });
  } catch (error) {
    try {
      await session.api.discardActiveObjects([id], { molId });
    } catch {
      /* 清理失败不覆盖原始错误 */
    }
    try {
      await session.api.undo({ targetMolIds: [molId] });
    } catch {
      /* 回滚失败不覆盖原始错误 */
    }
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
  // 非 daemon 连接（直读会话）不应到达写路径；防御性保留原子成批语义
  const molId = await session.api.allocateMolId();
  try {
    await ensureActive(session, ids, { molId, choice: name });
    await session.api.modifyObjects(patches);
    await session.api.commitObjects(ids, { molId });
  } catch (error) {
    try {
      await session.api.discardActiveObjects(ids, { molId });
    } catch {
      /* 清理失败不覆盖原始错误 */
    }
    try {
      await session.api.undo({ targetMolIds: [molId] });
    } catch {
      /* 回滚失败不覆盖原始错误 */
    }
    throw error;
  }
  printResult(
    flags,
    { choice: name, ids, committed: true },
    t("out.modifyOkCommitted", { name, ids: ids.join(", ") }),
  );
}

export {
  ensureActive,
  queryOne,
  cmdChoose,
  cmdChoices,
  cmdUnchoose,
  cmdModify,
};
