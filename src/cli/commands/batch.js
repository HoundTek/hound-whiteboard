/**
 * @file CLI 批量操作命令
 * @description 提供 batch 命令及其 JSON 操作序列规范化、执行与 dry-run 规划逻辑。
 * @module cli/commands/batch
 * @author Zhou Chenyu
 */

import { t } from "../i18n.js";
import { notFoundError, usageError } from "../errors.js";
import {
  multiplyMatrix,
  normalizeJsonValue,
  normalizeMatrix,
  normalizePosition,
  printResult,
  readJsonInput,
} from "./parse.js";
import { prepareAddSpec } from "./object.js";
import { ensureActive, queryOne } from "./choice-modify.js";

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
      const molId = await session.api.allocateMolId();
      try {
        await ensureActive(session, [id], { molId });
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

export { cmdBatch };
