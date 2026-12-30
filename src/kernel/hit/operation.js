/**
 * @file 操作记录定义
 * @description 定义 hit 的操作记录模型：白板操作、Undo/Redo、闭合超分子、分支、合并与恢复版本记录，以及公共属性、校验与排序辅助。
 * @module kernel/hit/operation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  isValidBlobRef,
  normalizeBlobRef,
  summarizeSnapshotRef,
} from "./blob-store.js";

/**
 * 分子操作类型
 * @typedef {"add-object" | "modify-object" | "delete-object" | "choose-object" | "unchoose-object" | "undo" | "redo" | "close-supra" | "branch-group" | "merge-version" | "restore-version"} OperationType
 */

/**
 * 分子操作类型常量
 * @readonly
 * @type {Readonly<Object<string, OperationType>>}
 */
const OPERATION_TYPES = Object.freeze({
  ADD_OBJECT: "add-object",
  MODIFY_OBJECT: "modify-object",
  DELETE_OBJECT: "delete-object",
  CHOOSE_OBJECT: "choose-object",
  UNCHOOSE_OBJECT: "unchoose-object",
  UNDO: "undo",
  REDO: "redo",
  CLOSE_SUPRA: "close-supra",
  BRANCH_GROUP: "branch-group",
  MERGE_VERSION: "merge-version",
  RESTORE_VERSION: "restore-version",
});

/**
 * 初始版本的保留来源标识
 * @description 共享历史 DAG 的内置初始版本使用该来源命名，任何真实操作记录都禁止占用，
 * 以此保证初始版本 id 不与任何记录 id 冲突。
 * @type {string}
 */
const INITIAL_VERSION_SOURCE = "@init";

/**
 * 内置初始版本 id（`"@init"`，与保留来源标识同形）
 * @description 初始版本不是日志记录，而是 kernel 内置的 DAG 根：空板的写入 frontier 指向它，
 * 首个真实操作以它为父版本，fork/preview/restore 可直接引用它从初始状态分支。
 * id 不使用 `{source}/op-{n}` 形，与任何真实记录 id 都不会冲突。
 * @type {string}
 */
const INITIAL_VERSION_ID = INITIAL_VERSION_SOURCE;

/**
 * 对象级操作类型：效果落在白板文档状态上，可被撤销操作抵消
 * @type {Readonly<OperationType[]>}
 */
const WHITEBOARD_OPERATION_TYPES = Object.freeze([
  OPERATION_TYPES.ADD_OBJECT,
  OPERATION_TYPES.MODIFY_OBJECT,
  OPERATION_TYPES.DELETE_OBJECT,
  OPERATION_TYPES.CHOOSE_OBJECT,
  OPERATION_TYPES.UNCHOOSE_OBJECT,
  OPERATION_TYPES.RESTORE_VERSION,
]);

/**
 * 分子操作记录
 * @typedef {Object} OperationRecord
 * @property {string} id - 操作 id，形如 `"{source}/op-{n}"`
 * @property {OperationType} type - 分子操作类型
 * @property {string} source - 发起者标识，即 hit 节点的 author
 * @property {number} time - 毫秒时间标记（unix 纪元），操作级 CRDT 重建的排序依据
 * @property {?string} parentId - 记录时刻本地视角的父节点 id；首个操作为 null
 * @property {string[]} parentIds - 历史版本父节点 id 列表；首个操作为空数组
 * @property {?string} operationSetRoot - 父操作集加当前记录后的持久化集合根哈希
 * @property {Object<string, number>} sourceWatermark - 各 source 的日志序号水位（仅用于同步）
 * @property {string} [groupId="main"] - 所属 follow group id；缺省为 main
 * @property {?string} supraOpId - 旧日志形态（草稿凝聚）的超分子关联；三级容器模型新记录不写，恒为 null
 * @property {?string} molId - 增量式分子标识，形如 `"{source}/mol-{n}"`；即时分子与 choose/unchoose 为 null
 * @property {?string} supraId - 归属超分子 id，形如 `"{source}/supra-{n}"`；独立分子为 null
 * @property {boolean} discard - 放弃型闭合标志（仅 unchoose-object 有意义：true 表示放弃修改回选择前快照）
 * @property {string[]} properties - 涉及属性的集合（如 `position`、`property`、`data.points`），冲突合并的判定粒度
 * @property {Object} payload - 类型载荷，结构由 type 决定
 */

/**
 * 构造操作 id
 * @param {string} source - 发起者标识
 * @param {number} n - 该发起者的操作序号
 * @returns {string} 操作 id，形如 `"{source}/op-{n}"`
 */
function makeOperationId(source, n) {
  return `${source}/op-${n}`;
}

/**
 * 解析操作 id
 * @param {string} id - 操作 id
 * @returns {?{ source: string, n: number }} 解析结果；id 形如 `"{source}/op-{n}"` 以外时返回 null
 */
function parseOperationId(id) {
  if (typeof id !== "string") {
    return null;
  }
  const match = /^(.+)\/op-(\d+)$/.exec(id);
  if (match === null) {
    return null;
  }
  return { source: match[1], n: Number(match[2]) };
}

/**
 * 构造分子 id
 * @param {string} source - 发起者标识
 * @param {number} n - 该发起者的分子序号
 * @returns {string} 分子 id，形如 `"{source}/mol-{n}"`
 */
function makeMoleculeId(source, n) {
  return `${source}/mol-${n}`;
}

/**
 * 解析分子 id
 * @param {string} id - 分子 id
 * @returns {?{ source: string, n: number }} 解析结果；id 形如 `"{source}/mol-{n}"` 以外时返回 null
 */
function parseMoleculeId(id) {
  if (typeof id !== "string") {
    return null;
  }
  const match = /^(.+)\/mol-(\d+)$/.exec(id);
  if (match === null) {
    return null;
  }
  return { source: match[1], n: Number(match[2]) };
}

/**
 * 构造超分子 id
 * @param {string} source - 发起者标识
 * @param {number} n - 该发起者的超分子序号
 * @returns {string} 超分子 id，形如 `"{source}/supra-{n}"`
 */
function makeSupraId(source, n) {
  return `${source}/supra-${n}`;
}

/**
 * 解析超分子 id
 * @param {string} id - 超分子 id
 * @returns {?{ source: string, n: number }} 解析结果；id 形如 `"{source}/supra-{n}"` 以外时返回 null
 */
function parseSupraId(id) {
  if (typeof id !== "string") {
    return null;
  }
  const match = /^(.+)\/supra-(\d+)$/.exec(id);
  if (match === null) {
    return null;
  }
  return { source: match[1], n: Number(match[2]) };
}

/**
 * 比较两条记录的时间标记（时钟环：毫秒数，相同毫秒按 author 字典序）
 * @param {OperationRecord} a - 记录 a
 * @param {OperationRecord} b - 记录 b
 * @returns {number} a 排在 b 前为负，相等为 0，a 排在 b 后为正
 */
function compareTimeMarks(a, b) {
  if (a.time !== b.time) {
    return a.time - b.time;
  }
  if (a.source === b.source) {
    return 0;
  }
  return a.source < b.source ? -1 : 1;
}

/**
 * 比较两条记录的全序（时间标记时钟环，同刻同 author 按操作序号决胜）
 * @param {OperationRecord} a - 记录 a
 * @param {OperationRecord} b - 记录 b
 * @returns {number} a 排在 b 前为负，相等为 0，a 排在 b 后为正
 */
function compareRecords(a, b) {
  const byTime = compareTimeMarks(a, b);
  if (byTime !== 0) {
    return byTime;
  }
  return parseOperationId(a.id).n - parseOperationId(b.id).n;
}

/**
 * 构造分子操作记录的公共属性
 * @param {Object} fields - 公共属性
 * @param {string} fields.id - 操作 id
 * @param {OperationType} fields.type - 分子操作类型
 * @param {string} fields.source - 发起者标识
 * @param {number} fields.time - 毫秒时间标记
 * @param {?string} [fields.parentId] - 记录时刻本地视角的父节点 id
 * @param {string[]} [fields.parentIds] - 历史版本父节点 id 列表
 * @param {?string} [fields.operationSetRoot] - 操作集合根哈希
 * @param {Object<string, number>} [fields.sourceWatermark] - 各 source 的日志序号水位
 * @param {string} [fields.groupId="main"] - 所属 follow group id；缺省为 main
 * @param {?string} [fields.supraOpId] - 旧日志形态的超分子关联（新记录不传）
 * @param {?string} [fields.molId] - 增量式分子标识（仅增量式分子记录携带）
 * @param {?string} [fields.supraId] - 归属超分子 id（挂入超分子时携带）
 * @param {boolean} [fields.discard] - 放弃型闭合标志（仅 unchoose-object）
 * @param {string[]} [fields.properties] - 涉及属性的集合
 * @param {Object} payload - 类型载荷
 * @returns {OperationRecord} 分子操作记录
 * @private
 */
function _buildRecord(fields, payload) {
  return {
    id: fields.id,
    type: fields.type,
    source: fields.source,
    time: fields.time,
    parentId: fields.parentId ?? null,
    parentIds: fields.parentIds ?? (fields.parentId ? [fields.parentId] : []),
    operationSetRoot: fields.operationSetRoot ?? null,
    sourceWatermark: fields.sourceWatermark ?? {},
    groupId: fields.groupId === undefined ? "main" : fields.groupId,
    supraOpId: fields.supraOpId ?? null,
    molId: fields.molId ?? null,
    supraId: fields.supraId ?? null,
    discard: fields.discard ?? false,
    properties: fields.properties ?? [],
    payload,
  };
}

/**
 * 归一化层位边集合（逐区块的主体前驱/后继）
 * @description below = 主体之下的对象（前驱），above = 主体之上的对象（后继）；归一化为可 JSON 序列化的数组形态。
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [chunks] - 层位边集合
 * @returns {?Array<{chunkId: string, below: string[], above: string[]}>} 归一化结果；未提供时为 undefined
 * @private
 */
function normalizeLayerEdgeChunks(chunks) {
  if (chunks === undefined) {
    return undefined;
  }
  return (chunks ?? []).map((entry) => ({
    chunkId: String(entry.chunkId),
    below: [...(entry.below ?? [])],
    above: [...(entry.above ?? [])],
  }));
}

/**
 * 将输入（ObjectBlobRef 或对象快照）归一化为薄引用
 * @param {*} ref - 显式引用
 * @param {*} snapshot - 对象快照（缺省 ref 时自动提取）
 * @returns {import("./blob-store.js").ObjectBlobRef|undefined}
 * @private
 */
function _resolveBlobRef(ref, snapshot) {
  if (ref !== undefined) {
    return isValidBlobRef(ref) ? normalizeBlobRef(ref) : ref;
  }
  if (snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    return summarizeSnapshotRef(snapshot);
  }
  return undefined;
}

/**
 * 归一化 restore-version 快照为薄引用结构
 * @param {*} snapshot - 原始快照
 * @returns {*} 归一化后的薄快照
 * @private
 */
function _normalizeRestoreSnapshot(snapshot) {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return snapshot;
  }
  const objects = Array.isArray(snapshot.objects)
    ? snapshot.objects.map((entry) => {
        if (entry && typeof entry === "object" && entry.ref !== undefined) {
          return {
            id: entry.id,
            ref: isValidBlobRef(entry.ref) ? normalizeBlobRef(entry.ref) : entry.ref,
          };
        }
        if (entry && typeof entry === "object" && typeof entry.id === "string") {
          return {
            id: entry.id,
            ref: summarizeSnapshotRef(entry),
          };
        }
        return entry;
      })
    : snapshot.objects;
  const trash = Array.isArray(snapshot.trash)
    ? snapshot.trash.map((entry) => {
        if (entry && typeof entry === "object" && entry.ref !== undefined) {
          return {
            id: entry.id,
            ref: isValidBlobRef(entry.ref) ? normalizeBlobRef(entry.ref) : entry.ref,
            chunks: normalizeLayerEdgeChunks(entry.chunks) ?? [],
          };
        }
        if (entry && typeof entry === "object" && entry.data && typeof entry.data === "object") {
          return {
            id: entry.id ?? entry.data.id,
            ref: summarizeSnapshotRef(entry.data),
            chunks: normalizeLayerEdgeChunks(entry.chunks) ?? [],
          };
        }
        return entry;
      })
    : snapshot.trash;
  return {
    objects,
    trash,
    chunkMetadataList: snapshot.chunkMetadataList,
  };
}

/**
 * 构造增加对象操作记录（薄记录：载荷仅含内容寻址 ref 与层位边）
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.chunkId - 区块 id
 * @param {string} fields.objectId - 对象 id
 * @param {import("./blob-store.js").ObjectBlobRef} [fields.ref] - 对象快照内容寻址引用
 * @param {Object} [fields.data] - 对象全量内容（未传 ref 时自动提取薄引用）
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [fields.chunks] - 提交时刻主体在各覆盖区块的层位边
 * @param {{objectId: string, recordId: string}} [fields.splitFrom] - 擦除分裂来源（源对象 id 与对应修改记录 id）
 * @returns {OperationRecord} 增加对象操作记录
 */
function createAddObjectOperation(fields) {
  const ref = _resolveBlobRef(fields.ref, fields.data);
  return _buildRecord({ ...fields, type: OPERATION_TYPES.ADD_OBJECT }, {
    chunkId: fields.chunkId,
    objectId: fields.objectId,
    ref,
    ...(fields.chunks !== undefined
      ? { chunks: normalizeLayerEdgeChunks(fields.chunks) }
      : {}),
    ...(fields.splitFrom !== undefined
      ? {
          splitFrom:
            fields.splitFrom !== null && typeof fields.splitFrom === "object"
              ? {
                  objectId: fields.splitFrom.objectId,
                  recordId: fields.splitFrom.recordId,
                }
              : fields.splitFrom,
        }
      : {}),
  });
}

/**
 * 构造修改对象操作记录（薄记录：载荷仅含 beforeRef / afterRef 与可选层位边）
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields；properties 承载涉及属性集合
 * @param {string} fields.chunkId - 区块 id
 * @param {string} fields.objectId - 对象 id
 * @param {import("./blob-store.js").ObjectBlobRef} [fields.beforeRef] - 修改前快照引用
 * @param {import("./blob-store.js").ObjectBlobRef} [fields.afterRef] - 修改后快照引用
 * @param {Object} [fields.before] - 修改前快照（未传 beforeRef 时自动提取薄引用）
 * @param {Object} [fields.after] - 修改后快照（未传 afterRef 时自动提取薄引用）
 * @param {{before: Array, after: Array}} [fields.chunks] - 修改前后的层位边
 * @returns {OperationRecord} 修改对象操作记录
 */
function createModifyObjectOperation(fields) {
  const beforeRef = _resolveBlobRef(fields.beforeRef, fields.before);
  const afterRef = _resolveBlobRef(fields.afterRef, fields.after);
  return _buildRecord({ ...fields, type: OPERATION_TYPES.MODIFY_OBJECT }, {
    chunkId: fields.chunkId,
    objectId: fields.objectId,
    beforeRef,
    afterRef,
    ...(fields.chunks !== undefined
      ? {
          chunks: {
            before: normalizeLayerEdgeChunks(fields.chunks.before) ?? [],
            after: normalizeLayerEdgeChunks(fields.chunks.after) ?? [],
          },
        }
      : {}),
  });
}

/**
 * 构造删除对象操作记录（薄记录：载荷仅含 ref 与层位边）
 * @description 接收端凭 ref 与层位边重建轻量 trash 指针（撤销删除可从 BlobStore 恢复）。
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.chunkId - 区块 id
 * @param {string} fields.objectId - 对象 id
 * @param {import("./blob-store.js").ObjectBlobRef} [fields.ref] - 对象快照引用
 * @param {Object} [fields.data] - 对象序列化快照（未传 ref 时自动提取薄引用）
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [fields.chunks] - 层位边（归一化为数组）
 * @returns {OperationRecord} 删除对象操作记录
 */
function createDeleteObjectOperation(fields) {
  const ref = _resolveBlobRef(fields.ref, fields.data);
  return _buildRecord({ ...fields, type: OPERATION_TYPES.DELETE_OBJECT }, {
    chunkId: fields.chunkId,
    objectId: fields.objectId,
    ref,
    chunks: normalizeLayerEdgeChunks(fields.chunks) ?? [],
  });
}

/**
 * 构造选择对象操作记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.chunkId - 区块 id
 * @param {string} fields.objectId - 对象 id
 * @param {string} [fields.choice] - 命名选择名；缺省为匿名选择（不记录）
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [fields.chunks] - 选择时刻主体在各覆盖区块的层位边（提取边：撤销选择或撤销整个会话时凭以恢复）
 * @returns {OperationRecord} 选择对象操作记录
 */
function createChooseObjectOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.CHOOSE_OBJECT }, {
    chunkId: fields.chunkId,
    objectId: fields.objectId,
    // 命名选择名；匿名选择不记录（旧记录无此字段即匿名）
    ...(fields.choice !== undefined ? { choice: fields.choice } : {}),
    ...(fields.chunks !== undefined
      ? { chunks: normalizeLayerEdgeChunks(fields.chunks) }
      : {}),
  });
}

/**
 * 构造取消选择操作记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.chunkId - 区块 id
 * @param {string} fields.objectId - 对象 id
 * @param {string} [fields.choice] - 命名选择名；缺省为匿名选择（不记录）
 * @param {Object} [fields.restore] - discard 型闭合的选择前快照（重放/重做时凭以还原实例）
 * @param {Array<{chunkId: string, below: Iterable<string>, above: Iterable<string>}>} [fields.chunks] - 写回静态图后主体在各覆盖区块的层位边（提交边：重放/远端凭以应用，不经本地重算）
 * @returns {OperationRecord} 取消选择操作记录
 */
function createUnchooseObjectOperation(fields) {
  const restoreRef =
    fields.restoreRef !== undefined || fields.restore !== undefined
      ? _resolveBlobRef(fields.restoreRef, fields.restore)
      : undefined;
  return _buildRecord({ ...fields, type: OPERATION_TYPES.UNCHOOSE_OBJECT }, {
    chunkId: fields.chunkId,
    objectId: fields.objectId,
    // 命名选择名；匿名选择不记录
    ...(fields.choice !== undefined ? { choice: fields.choice } : {}),
    // discard 型闭合的还原点：选择前快照引用（仅 discard 时携带）
    ...(restoreRef !== undefined ? { restoreRef } : {}),
    ...(fields.chunks !== undefined
      ? { chunks: normalizeLayerEdgeChunks(fields.chunks) }
      : {}),
  });
}

/**
 * 构造撤销操作记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} [fields.targetNodeId] - 旧日志形态的撤销目标操作 id
 * @param {string[]} [fields.targetOperationIds] - 撤销目标操作 id 列表
 * @param {string} [fields.targetSupraId] - 撤销目标超分子 id
 * @param {string} [fields.previousHeadId] - 旧日志的共享 HEAD 字段，仅作只读兼容保留
 * @returns {OperationRecord} 撤销操作记录
 */
function createUndoOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.UNDO }, {
    ...(fields.targetNodeId !== undefined ? { targetNodeId: fields.targetNodeId } : {}),
    ...(fields.targetOperationIds !== undefined
      ? { targetOperationIds: [...fields.targetOperationIds] }
      : {}),
    ...(fields.targetSupraId !== undefined ? { targetSupraId: fields.targetSupraId } : {}),
    ...(fields.previousHeadId !== undefined ? { previousHeadId: fields.previousHeadId } : {}),
  });
}

/**
 * 构造重做操作记录
 * @description 重做携带目标撤销记录 id：生效判定是纯日志谓词（撤销已生效、未重做、未被同源新工作洗刷），
 * 不依赖投递交错；效果为按目标事件流重新激活撤销目标。
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.targetUndoId - 被重做的撤销记录 id
 * @returns {OperationRecord} 重做操作记录
 */
function createRedoOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.REDO }, {
    targetUndoId: fields.targetUndoId,
  });
}

/**
 * 构造闭合超分子操作记录
 * @description 超分子闭合信号：Undo 凭它确定目标 supraId 的完整成员集合。
 * 无白板效果，自身不作为超分子成员。
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.supraId - 待闭合的超分子 id
 * @returns {OperationRecord} 闭合超分子操作记录
 */
function createCloseSupraOperation(fields) {
  // 顶层 supraId 固定为 null（本记录不是超分子成员），待闭合的超分子 id 只在载荷中
  return _buildRecord({ ...fields, supraId: null, type: OPERATION_TYPES.CLOSE_SUPRA }, {
    supraId: fields.supraId,
  });
}

/**
 * 构造恢复历史版本记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {string} fields.targetVersionId - 目标历史版本 id
 * @param {Object} fields.snapshot - 目标版本的完整纯数据快照
 * @returns {OperationRecord} 恢复版本记录
 */
function createRestoreVersionOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.RESTORE_VERSION }, {
    targetVersionId: fields.targetVersionId,
    snapshot: _normalizeRestoreSnapshot(fields.snapshot),
  });
}

/**
 * 构造 follow group 分支记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @param {?string} [fields.originGroupId="main"] - 来源组 id；null 表示独立组无 origin
 * @param {string} fields.targetVersionId - 分支起点版本 id
 * @returns {OperationRecord} 分支记录
 */
function createBranchGroupOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.BRANCH_GROUP }, {
    originGroupId: fields.originGroupId === undefined ? "main" : fields.originGroupId,
    targetVersionId: fields.targetVersionId,
  });
}

/**
 * 构造多父合并版本记录
 * @param {Object} fields - 公共属性，同 _buildRecord 的 fields
 * @returns {OperationRecord} 合并版本记录
 */
function createMergeVersionOperation(fields) {
  return _buildRecord({ ...fields, type: OPERATION_TYPES.MERGE_VERSION }, {});
}

/**
 * 校验分子操作记录
 * @param {*} record - 待校验的记录
 * @returns {string[]} 错误列表；空数组表示记录合法
 */
function validateOperation(record) {
  const errors = [];
  if (record === null || typeof record !== "object") {
    return ["记录必须是对象"];
  }
  const idParts = parseOperationId(record.id);
  if (idParts === null) {
    errors.push(`id 形如 "{source}/op-{n}"：${String(record.id)}`);
  }
  if (typeof record.source !== "string" || record.source.length === 0) {
    errors.push("source 必须是非空字符串");
  } else if (record.source === INITIAL_VERSION_SOURCE) {
    errors.push(`source 不能是保留标识：${INITIAL_VERSION_SOURCE}`);
  } else if (idParts !== null && idParts.source !== record.source) {
    errors.push(`id 的 source 段（${idParts.source}）与 source（${record.source}）不一致`);
  }
  if (!Object.values(OPERATION_TYPES).includes(record.type)) {
    errors.push(`未知操作类型：${String(record.type)}`);
  }
  if (typeof record.time !== "number" || !Number.isFinite(record.time)) {
    errors.push("time 必须是有限数值");
  }
  if (record.parentId !== null && parseOperationId(record.parentId) === null && record.parentId !== INITIAL_VERSION_ID) {
    errors.push(`parentId 非法：${String(record.parentId)}`);
  }
  if (record.parentIds !== undefined) {
    if (
      !Array.isArray(record.parentIds) ||
      record.parentIds.some((id) => parseOperationId(id) === null && id !== INITIAL_VERSION_ID)
    ) {
      errors.push("parentIds 必须是合法版本 id 数组");
    }
  }
  if (
    record.operationSetRoot !== undefined &&
    record.operationSetRoot !== null &&
    typeof record.operationSetRoot !== "string"
  ) {
    errors.push("operationSetRoot 必须是字符串或 null");
  }
  if (record.sourceWatermark !== undefined) {
    if (
      record.sourceWatermark === null ||
      typeof record.sourceWatermark !== "object" ||
      Array.isArray(record.sourceWatermark) ||
      Object.values(record.sourceWatermark).some((n) => !Number.isInteger(n) || n < 0)
    ) {
      errors.push("sourceWatermark 必须是 source 到非负整数序号的映射");
    }
  }
  if (typeof record.groupId !== "string" || record.groupId.length === 0) {
    errors.push("groupId 必须是非空字符串");
  }
  if (record.supraOpId !== null && parseOperationId(record.supraOpId) === null) {
    errors.push(`supraOpId 非法：${String(record.supraOpId)}`);
  }
  if (
    record.supraOpId !== null &&
    !WHITEBOARD_OPERATION_TYPES.includes(record.type)
  ) {
    errors.push("仅增加节点类操作可属于超分子操作");
  }
  // molId/supraId/discard 为三级容器模型新增字段：旧记录无此字段（undefined），读入侧归一为 null/false
  if (record.molId !== null && record.molId !== undefined) {
    const molParts = parseMoleculeId(record.molId);
    if (molParts === null) {
      errors.push(`molId 非法：${String(record.molId)}`);
    } else if (molParts.source !== record.source) {
      errors.push(`molId 的 source 段（${molParts.source}）与 source（${record.source}）不一致`);
    }
    if (
      record.type !== OPERATION_TYPES.ADD_OBJECT &&
      record.type !== OPERATION_TYPES.MODIFY_OBJECT
    ) {
      errors.push("仅增加/修改对象操作可携带 molId");
    }
  }
  if (record.supraId !== null && record.supraId !== undefined) {
    const supraParts = parseSupraId(record.supraId);
    if (supraParts === null) {
      errors.push(`supraId 非法：${String(record.supraId)}`);
    } else if (supraParts.source !== record.source) {
      errors.push(`supraId 的 source 段（${supraParts.source}）与 source（${record.source}）不一致`);
    }
    if (!WHITEBOARD_OPERATION_TYPES.includes(record.type)) {
      errors.push("仅白板操作可携带 supraId");
    }
  }
  if (record.discard !== undefined && typeof record.discard !== "boolean") {
    errors.push("discard 必须是布尔值");
  }
  if (record.discard === true && record.type !== OPERATION_TYPES.UNCHOOSE_OBJECT) {
    errors.push("仅 unchoose-object 可携带 discard 标志");
  }
  if (!Array.isArray(record.properties) || record.properties.some((p) => typeof p !== "string")) {
    errors.push("properties 必须是字符串数组");
  }
  if (record.payload === null || typeof record.payload !== "object") {
    errors.push("payload 必须是对象");
    return errors;
  }
  _validatePayload(record, errors);
  return errors;
}

/**
 * 校验记录的载荷
 * @param {OperationRecord} record - 分子操作记录
 * @param {string[]} errors - 错误收集列表
 * @private
 */
function _validatePayload(record, errors) {
  const { type, payload } = record;
  /**
   * 校验字符串字段
   * @param {string} key - 字段名
   * @returns {void}
   */
  const requireString = (key) => {
    if (typeof payload[key] !== "string" || payload[key].length === 0) {
      errors.push(`${type} 载荷的 ${key} 必须是非空字符串`);
    }
  };
  /**
   * 校验节点 id 字段
   * @param {string} key - 字段名
   * @returns {void}
   */
  const requireNodeId = (key) => {
    if (parseOperationId(payload[key]) === null) {
      errors.push(`${type} 载荷的 ${key} 非法：${String(payload[key])}`);
    }
  };
  /**
   * 校验历史版本 id 字段（额外接受内置初始版本 @init，fork/restore 可以初始状态为目标）
   * @param {string} key - 字段名
   * @returns {void}
   */
  const requireVersionId = (key) => {
    if (parseOperationId(payload[key]) === null && payload[key] !== INITIAL_VERSION_ID) {
      errors.push(`${type} 载荷的 ${key} 非法：${String(payload[key])}`);
    }
  };
  switch (type) {
    case OPERATION_TYPES.ADD_OBJECT:
      requireString("chunkId");
      requireString("objectId");
      if (!isValidBlobRef(payload.ref)) {
        errors.push("add-object 载荷缺合法 ref");
      }
      if (payload.splitFrom !== undefined) {
        if (
          payload.splitFrom === null ||
          typeof payload.splitFrom !== "object" ||
          Array.isArray(payload.splitFrom) ||
          typeof payload.splitFrom.objectId !== "string" ||
          payload.splitFrom.objectId.length === 0 ||
          parseOperationId(payload.splitFrom.recordId) === null
        ) {
          errors.push("add-object 载荷的 splitFrom 必须是合法 {objectId, recordId}");
        }
      }
      _validateLayerStackSnapshot(payload, errors);
      _validateLayerEdgeChunks(payload.chunks, errors, "add-object");
      break;
    case OPERATION_TYPES.MODIFY_OBJECT:
      requireString("chunkId");
      requireString("objectId");
      if (!isValidBlobRef(payload.beforeRef) || !isValidBlobRef(payload.afterRef)) {
        errors.push("modify-object 载荷缺合法 beforeRef/afterRef");
      }
      _validateLayerStackSnapshot(payload, errors);
      if (payload.chunks !== undefined) {
        if (payload.chunks === null || typeof payload.chunks !== "object" || Array.isArray(payload.chunks)) {
          errors.push("modify-object 载荷的 chunks 必须是 {before, after} 形态");
        } else {
          _validateLayerEdgeChunks(payload.chunks.before, errors, "modify-object chunks.before");
          _validateLayerEdgeChunks(payload.chunks.after, errors, "modify-object chunks.after");
        }
      }
      break;
    case OPERATION_TYPES.DELETE_OBJECT:
      requireString("chunkId");
      requireString("objectId");
      if (!isValidBlobRef(payload.ref)) {
        errors.push("delete-object 载荷缺合法 ref");
      }
      if (!Array.isArray(payload.chunks)) {
        errors.push("delete-object 载荷缺 chunks 层位边");
      } else {
        _validateLayerEdgeChunks(payload.chunks, errors, "delete-object");
      }
      break;
    case OPERATION_TYPES.CHOOSE_OBJECT:
    case OPERATION_TYPES.UNCHOOSE_OBJECT:
      requireString("chunkId");
      requireString("objectId");
      if (
        payload.choice !== undefined &&
        typeof payload.choice !== "string"
      ) {
        errors.push(`${type} 载荷的 choice 必须是字符串`);
      }
      if (
        type === OPERATION_TYPES.UNCHOOSE_OBJECT &&
        payload.restoreRef !== undefined &&
        !isValidBlobRef(payload.restoreRef)
      ) {
        errors.push("unchoose-object 载荷的 restoreRef 非法");
      }
      _validateLayerEdgeChunks(payload.chunks, errors, type);
      break;
    case OPERATION_TYPES.UNDO:
      if (payload.targetOperationIds !== undefined) {
        if (
          !Array.isArray(payload.targetOperationIds) ||
          payload.targetOperationIds.length === 0 ||
          payload.targetOperationIds.some((id) => parseOperationId(id) === null)
        ) {
          errors.push("undo 载荷的 targetOperationIds 必须是非空操作 id 数组");
        }
      } else if (payload.targetNodeId !== undefined) {
        requireNodeId("targetNodeId");
      } else if (payload.targetSupraId !== undefined) {
        if (parseSupraId(payload.targetSupraId) === null) {
          errors.push(`undo 载荷的 targetSupraId 非法：${String(payload.targetSupraId)}`);
        }
      } else {
        errors.push("undo 载荷缺少撤销目标");
      }
      if (payload.targetNodeId !== undefined || payload.previousHeadId !== undefined) {
        requireNodeId("previousHeadId");
      }
      break;
    case OPERATION_TYPES.REDO:
      requireNodeId("targetUndoId");
      break;
    case OPERATION_TYPES.BRANCH_GROUP:
      if (payload.originGroupId !== null) requireString("originGroupId");
      requireVersionId("targetVersionId");
      break;
    case OPERATION_TYPES.RESTORE_VERSION:
      requireVersionId("targetVersionId");
      if (payload.snapshot === null || typeof payload.snapshot !== "object" || Array.isArray(payload.snapshot)) {
        errors.push("restore-version 载荷的 snapshot 必须是完整对象快照");
      } else {
        if (!Array.isArray(payload.snapshot.objects)) {
          errors.push("restore-version 快照缺 objects 数组");
        } else if (
          payload.snapshot.objects.some(
            (entry) => !entry || typeof entry.id !== "string" || !isValidBlobRef(entry.ref),
          )
        ) {
          errors.push("restore-version 快照的 objects 条目须含 id 与合法 ref");
        }
        if (!Array.isArray(payload.snapshot.trash)) {
          errors.push("restore-version 快照缺 trash 数组");
        } else if (
          payload.snapshot.trash.some(
            (entry) => !entry || typeof entry.id !== "string" || !isValidBlobRef(entry.ref),
          )
        ) {
          errors.push("restore-version 快照的 trash 条目须含 id 与合法 ref");
        }
        if (!Array.isArray(payload.snapshot.chunkMetadataList)) {
          errors.push("restore-version 快照缺 chunkMetadataList 数组");
        }
      }
      break;
    case OPERATION_TYPES.CLOSE_SUPRA:
      if (parseSupraId(payload.supraId) === null) {
        errors.push(`close-supra 载荷的 supraId 非法：${String(payload.supraId)}`);
      }
      break;
    default:
      break;
  }
}

/**
 * 校验层栈快照字段（旧日志形态）
 * @description 层栈快照已退役：新记录不再携带（层位信息由层位边承载）；旧记录存在该字段时仍须为字符串数组。
 * @param {Object} payload - 类型载荷
 * @param {string[]} errors - 错误收集列表
 * @private
 */
function _validateLayerStackSnapshot(payload, errors) {
  if (payload.layerStackSnapshot === undefined) {
    return;
  }
  if (!Array.isArray(payload.layerStackSnapshot) || payload.layerStackSnapshot.some((id) => typeof id !== "string")) {
    errors.push("layerStackSnapshot 必须是字符串数组");
  }
}

/**
 * 校验层位边集合字段（可选）
 * @param {?Array<{chunkId: string, below: string[], above: string[]}>} chunks - 层位边集合；undefined 合法（未携带）
 * @param {string[]} errors - 错误收集列表
 * @param {string} label - 错误信息的字段前缀
 * @returns {void}
 * @private
 */
function _validateLayerEdgeChunks(chunks, errors, label) {
  if (chunks === undefined) {
    return;
  }
  if (!Array.isArray(chunks)) {
    errors.push(`${label} 的 chunks 必须是数组`);
    return;
  }
  for (const entry of chunks) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.chunkId !== "string" ||
      !Array.isArray(entry.below) ||
      entry.below.some((id) => typeof id !== "string") ||
      !Array.isArray(entry.above) ||
      entry.above.some((id) => typeof id !== "string")
    ) {
      errors.push(`${label} 的 chunks 条目必须是 {chunkId, below: string[], above: string[]} 形态`);
      return;
    }
  }
}

/**
 * 归一化记录的可选容器字段
 * @param {OperationRecord} record - 操作记录
 * @returns {OperationRecord} 归一化记录
 */
function normalizeOperationRecord(record) {
  return {
    ...record,
    parentIds: record.parentIds ?? (record.parentId ? [record.parentId] : []),
    operationSetRoot: record.operationSetRoot ?? null,
    sourceWatermark: record.sourceWatermark ?? {},
    groupId: record.groupId === undefined ? "main" : record.groupId,
    molId: record.molId ?? null,
    supraId: record.supraId ?? null,
    discard: record.discard ?? false,
  };
}

/**
 * 收集单条薄操作记录引用的全部内容寻址 blob 哈希
 * @param {OperationRecord} record - 操作记录
 * @returns {Set<string>} 引用的哈希集合
 */
function collectRecordBlobHashes(record) {
  const hashes = new Set();
  const payload = record?.payload;
  if (!payload || typeof payload !== "object") return hashes;
  const addRef = (ref) => {
    if (ref && typeof ref.hash === "string") hashes.add(ref.hash);
  };
  switch (record.type) {
    case OPERATION_TYPES.ADD_OBJECT:
    case OPERATION_TYPES.DELETE_OBJECT:
      addRef(payload.ref);
      break;
    case OPERATION_TYPES.MODIFY_OBJECT:
      addRef(payload.beforeRef);
      addRef(payload.afterRef);
      break;
    case OPERATION_TYPES.UNCHOOSE_OBJECT:
      addRef(payload.restoreRef);
      break;
    case OPERATION_TYPES.RESTORE_VERSION:
      for (const entry of payload.snapshot?.objects ?? []) addRef(entry?.ref);
      for (const entry of payload.snapshot?.trash ?? []) addRef(entry?.ref);
      break;
    default:
      break;
  }
  return hashes;
}

export {
  OPERATION_TYPES,
  WHITEBOARD_OPERATION_TYPES,
  INITIAL_VERSION_SOURCE,
  INITIAL_VERSION_ID,
  makeOperationId,
  parseOperationId,
  makeMoleculeId,
  parseMoleculeId,
  makeSupraId,
  parseSupraId,
  compareTimeMarks,
  compareRecords,
  createAddObjectOperation,
  createModifyObjectOperation,
  createDeleteObjectOperation,
  createChooseObjectOperation,
  createUnchooseObjectOperation,
  createUndoOperation,
  createRedoOperation,
  createCloseSupraOperation,
  createBranchGroupOperation,
  createMergeVersionOperation,
  createRestoreVersionOperation,
  validateOperation,
  normalizeOperationRecord,
  normalizeLayerEdgeChunks,
  collectRecordBlobHashes,
};
