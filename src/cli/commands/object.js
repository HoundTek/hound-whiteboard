/**
 * @file CLI 对象增删与撤销重做命令
 * @description 提供 add、delete、undo、redo、ops 命令以及对象创建 spec 规范化辅助函数。
 * @module cli/commands/object
 * @author Zhou Chenyu
 */

import { t } from "../i18n.js";
import { usageError } from "../errors.js";
import {
  assertAddProps,
  assertAddSpecHasNoTransformDelta,
} from "../add-validation.js";
import {
  normalizeJsonValue,
  normalizeMatrix,
  normalizePosition,
  parseDataArgument,
  parseLenientJson,
  parsePosition,
  printResult,
  readJsonInput,
  readStdinText,
} from "./parse.js";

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

export {
  prepareAddSpec,
  cmdAdd,
  cmdAddFile,
  cmdDelete,
  cmdUndo,
  cmdRedo,
  cmdOps,
};
