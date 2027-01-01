/**
 * @file Board API 增量式分子与超分子会话服务
 * @description
 * 封装 BoardApi 的增量式分子（beginMol / amendMol / endMol / abortMol / queryOpenMols / queryMolAmendSince）
 * 与超分子会话（beginSupra / endSupra / abortSupra）生命周期，维护进行中分子表与 amend 事件流。
 * @module kernel/api/board-api-molecule
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  OPERATION_TYPES,
  compareRecords,
  parseMoleculeId,
} from "../hit/operation.js";
import { resolveOperationActivation } from "../hit/operation-activation.js";

/**
 * 深拷贝可 JSON 序列化的快照
 * @param {*} value - 快照值
 * @returns {*} 独立快照
 */
function cloneSnapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * BoardApi 增量式分子与超分子会话服务
 * @class
 * @description 由 BoardApi 持有并委托执行分子与超分子会话管理。
 * @author Zhou Chenyu
 */
class BoardApiMoleculeService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 内部超分子自增序号
   * @type {number}
   * @private
   */
  #internalSupraSeq = 0;

  /**
   * 进行中的增量式分子表（molId → 分子状态）
   * @type {Map<string, { supraKey: ?string, create: boolean, objects: Map<string, { before: ?Object, create: ?Object }>, seq: number, history: Array<{ seq: number, entries: Object[] }>, groupId: string, baseParentIds: string[] }>}
   * @private
   */
  #mols = new Map();

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 闭合本端全部在途增量式分子
   * @returns {void}
   * @private
   */
  closeOpenMols() {
    const closedIds = [];
    for (const molId of [...this.#mols.keys()]) {
      if (this.endMol(molId)) {
        closedIds.push(molId);
      }
    }
    return closedIds;
  }

  /**
   * 中止本端全部在途增量式分子
   * @description 用于远端记录触发的历史群组迁移，丢弃无法跨群组延续的未提交手势。
   * @returns {void}
   * @private
   */
  abortOpenMols() {
    for (const molId of [...this.#mols.keys()]) this.#abortMolInternal(molId);
  }


  /**
   * 开启一个增量式分子（手势 begin）
   * @description 逐对象捕获 before 快照并分配 molId；分子进行中只产生 amend 流（原子，永不落盘），
   * endMol 时折叠物化为分子记录。对象须在活动层（准入不变式）。
   * @param {string[]} objectIds - 分子覆盖的对象 id 列表
   * @param {Object} [options] - 选项
   * @param {string} [options.supraKey] - 归属的超分子 key（须已开启）
   * @param {boolean} [options.create] - 创建型分子（before 为 null，endMol 物化为 add-object 记录）
   * @param {string} [options.molId] - 调用方预分配的分子 id（须归属本端 source 且未重复占用）
   * @returns {string} 分子 id
   * @throws {Error} 对象不是活动对象、对象列表为空、分子 id 非法或重复、或指定的超分子未开启时抛出
   */
  beginMol(objectIds, options = {}) {
    const ids = Array.isArray(objectIds) ? objectIds : [];
    if (ids.length === 0) {
      throw new Error("beginMol 需要至少一个对象");
    }
    const boardCore = this.#host.boardCore;
    if (
      options.supraKey !== undefined &&
      !boardCore.hitCommitter.hasSupra(options.supraKey)
    ) {
      throw new Error(`超分子 ${options.supraKey} 未开启（分子无法指定进入）`);
    }
    let preallocatedMolId = null;
    if (options.molId !== undefined) {
      const parts = parseMoleculeId(options.molId);
      if (
        parts === null ||
        parts.n <= 0 ||
        parts.source !== boardCore.hitCommitter.source
      ) {
        throw new Error(`非法分子 id：${String(options.molId)}`);
      }
      if (
        this.#mols.has(options.molId) ||
        boardCore.operationLog.getMoleculeMembers(options.molId).length > 0
      ) {
        throw new Error(`重复分子 id：${options.molId}`);
      }
      preallocatedMolId = options.molId;
    }
    const objects = new Map();
    for (const objectId of ids) {
      const obj = this.#host.requireActiveObject(objectId);
      objects.set(objectId, {
        before: options.create === true ? null : cloneSnapshot(obj.serialize()),
        create: options.create === true ? cloneSnapshot(obj.serialize()) : null,
      });
    }
    let molId;
    if (preallocatedMolId !== null) {
      boardCore.hitCommitter.observeMolId(preallocatedMolId);
      molId = preallocatedMolId;
    } else {
      molId = boardCore.hitCommitter.allocateMolId();
    }
    const baseParentIds = this.#host.historyCursor.getWriteParentIds();
    this.#mols.set(molId, {
      supraKey: options.supraKey ?? null,
      create: options.create === true,
      objects,
      seq: 0,
      history: [],
      groupId: this.#host.historyCursor.groupId,
      baseParentIds,
    });
    this.#emitAmend({
      kind: "begin-mol",
      molId,
      entries: [...objects].map(([objectId, state]) => {
        const entry = { objectId, before: state.before };
        if (state.create !== null) {
          entry.create = state.create;
        }
        return entry;
      }),
    });
    return molId;
  }

  /**
   * 对进行中的分子施加增量修正（原子载体；手势的每帧）
   * @description 补丁即时应用到活动层实例（本地渲染与 amend 流的数据源），不产生记录；
   * 对已关闭的分子幂等空操作（RPC 竞态防护）。
   * @param {string} molId - 分子 id
   * @param {Object<string, import("../types/board-api-types.js").ObjectPatch>} patchesByObject - 对象 id -> 修改 patch
   * @returns {boolean} 分子是否仍在进行中
   */
  amendMol(molId, patchesByObject) {
    this.#host.assertWriteAllowed();
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    const entries = [];
    for (const [objectId, patch] of Object.entries(patchesByObject ?? {})) {
      if (!mol.objects.has(objectId) || !patch) continue;
      this.#host.applyObjectPatch(this.#host.requireActiveObject(objectId), patch);
      this.#host.materializedMarks.delete(objectId);
      entries.push({ objectId, patch });
    }
    if (entries.length > 0) {
      mol.seq += 1;
      // 保留全量 amend 历史（断线重连对账重放用），endMol/abortMol 时随分子清理
      mol.history.push({ seq: mol.seq, entries });
      this.#emitAmend({ kind: "amend", molId, seq: mol.seq, entries });
    }
    return true;
  }

  /**
   * 定稿一个增量式分子（end-amend）：折叠为分子记录，即时物化上链
   * @description 逐对象取当前实例快照为 after，生成 modify-object（创建型为 add-object）记录：
   * 每对象一条、同 molId、带 supraId；多对象手势在树上归并为一个分子节点。
   * 无实际差异的对象不产生记录。对已关闭的分子幂等空操作。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否仍在进行中（false 表示本就未开启或已关闭）
   */
  endMol(molId) {
    this.#host.assertWriteAllowed();
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    this.#mols.delete(molId);
    const boardCore = this.#host.boardCore;
    const committer = boardCore.hitCommitter;
    for (const [objectId, state] of mol.objects) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      const chunkId = this.#host.resolveObjectChunkId(objectId);
      const after = obj.serialize();
      if (state.before === null) {
        // 创建型物化：主体仍在 AOM 未入静态图，无权威层位边可采（省略 chunks，重放按后到者居上）
        committer.commitAdd({
          chunkId,
          objectId,
          data: after,
          supraKey: mol.supraKey ?? undefined,
          molId,
        });
        this.#host.pendingObjectCreations.delete(objectId);
        // 创建型物化水位：后续 commitObjects 凭此跳过重复的增加对象分子
        this.#host.materializedMarks.add(objectId);
        continue;
      }
      const properties = this.#host.diffProperties(state.before, after);
      if (properties.length === 0) continue;
      // 手势修改的层位变化由配对的 choose/unchoose 记录承载，分子记录不携带层位边
      committer.commitModify({
        chunkId,
        objectId,
        properties,
        before: state.before,
        after,
        supraKey: mol.supraKey ?? undefined,
        molId,
      });
      this.#host.materializedMarks.add(objectId);
    }
    this.#emitAmend({
      kind: "end-mol",
      molId,
      groupId: mol.groupId,
      baseParentIds: mol.baseParentIds,
    });
    return true;
  }

  /**
   * 中止一个增量式分子：丢弃 amend 流，实例还原到手势起点，不产生记录
   * @description 创建型分子的中止移除暂存对象。对已关闭的分子幂等空操作。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否曾在进行中
   */
  abortMol(molId) {
    this.#host.assertWriteAllowed();
    return this.#abortMolInternal(molId);
  }

  /**
   * 中止增量式分子的内部实现
   * @description 不做写权限守卫，供公开 abortMol 与远端群组迁移清理共用。
   * @param {string} molId - 分子 id
   * @returns {boolean} 分子是否曾在进行中
   * @private
   */
  #abortMolInternal(molId) {
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return false;
    }
    this.#mols.delete(molId);
    const boardCore = this.#host.boardCore;
    for (const [objectId, state] of mol.objects) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      if (state.before === null) {
        // 创建型中止：暂存对象随分子一并移除（尚未物化，无需记录）
        boardCore.activeObjectManager.discard(new Set([obj]));
        boardCore.objectLoaded.delete(objectId);
        this.#host.pendingObjectCreations.delete(objectId);
        boardCore.unsetObjectCoverChunks(objectId);
        boardCore.markObjectRemoved(objectId);
        continue;
      }
      if (
        state.before.property &&
        typeof state.before.property === "object" &&
        obj.property &&
        typeof obj.property === "object"
      ) {
        for (const key of Object.keys(obj.property)) {
          if (!(key in state.before.property)) {
            delete obj.property[key];
          }
        }
      }
      if (
        state.before.data &&
        typeof state.before.data === "object" &&
        obj.data &&
        typeof obj.data === "object"
      ) {
        for (const key of Object.keys(obj.data)) {
          if (!(key in state.before.data)) {
            delete obj.data[key];
          }
        }
      }
      this.#host.applyObjectPatch(obj, {
        position: state.before.position,
        transform: state.before.transform,
        property: state.before.property,
        data: state.before.data,
      });
    }
    this.#emitAmend({
      kind: "abort-mol",
      molId,
      groupId: mol.groupId,
      baseParentIds: mol.baseParentIds,
    });
    return true;
  }

  /**
   * 查询本端未闭合的增量式分子清单（断线重连对账用）
   * @returns {Array<{ molId: string, source: string, groupId: string, baseParentIds: string[], supraKey: ?string, create: boolean, seq: number, entries: Array<{ objectId: string, before: ?Object }> }>} 未闭合分子清单
   */
  queryOpenMols() {
    const list = [];
    for (const [molId, mol] of this.#mols) {
      list.push({
        molId,
        supraKey: mol.supraKey,
        create: mol.create,
        seq: mol.seq,
        source: this.#host.boardCore.hitCommitter.source,
        groupId: mol.groupId,
        baseParentIds: [...mol.baseParentIds],
        entries: [...mol.objects].map(([objectId, state]) => ({
          objectId,
          before: state.before,
        })),
      });
    }
    return list;
  }

  /**
   * 取指定分子在给定 seq 水位之后的 amend 段（断线重连对账重发用）
   * @param {string} molId - 分子 id
   * @param {number} [sinceSeq=0] - 对端已持有的 seq 水位
   * @returns {?{ molId: string, source: string, groupId: string, baseParentIds: string[], supraKey: ?string, create: boolean, seq: number, entries: Array<{ objectId: string, before: ?Object }>, amends: Array<{ seq: number, entries: Array<{ objectId: string, patch: Object }> }> }} 重发载荷；分子不存在时为 null
   */
  queryMolAmendSince(molId, sinceSeq = 0) {
    const mol = this.#mols.get(molId);
    if (mol === undefined) {
      return null;
    }
    return {
      molId,
      supraKey: mol.supraKey,
      create: mol.create,
      seq: mol.seq,
      source: this.#host.boardCore.hitCommitter.source,
      groupId: mol.groupId,
      baseParentIds: [...mol.baseParentIds],
      entries: [...mol.objects].map(([objectId, state]) => {
        const entry = { objectId, before: state.before };
        if (state.create !== null) {
          entry.create = state.create;
        }
        return entry;
      }),
      amends: mol.history.filter((frame) => frame.seq > sinceSeq),
    };
  }

  /**
   * 发射 amend 事件（分子生命周期：begin-mol / amend / end-mol / abort-mol）
   * @param {Object} message - amend 消息
   * @returns {void}
   * @private
   */
  #emitAmend(message) {
    const mol = this.#mols.get(message.molId);
    const groupId = mol === undefined ? message.groupId : mol.groupId;
    const baseParentIds = mol === undefined ? message.baseParentIds : mol.baseParentIds;
    this.#host.boardCore.activityEventBus.emit("amend", {
      ...message,
      source: this.#host.boardCore.hitCommitter.source,
      groupId,
      baseParentIds: Array.isArray(baseParentIds) ? [...baseParentIds] : [],
    });
  }


  /**
   * 开启一个超分子
   * @description 开启期间指定该 key 的增加节点类提交即时物化上链（记录携带 supraId）；
   * endSupra(key) 追加 close-supra 记录，聚合撤销按 supraId 展开全部成员。
   * 未指定 key 的提交永远独立成录。谁开启谁关闭。
   * @param {string} key - 超分子 key（调用方提供的会话标识，可跨通道序列化）
   * @returns {void}
   */
  beginSupra(key) {
    this.#host.assertWriteAllowed();
    this.#host.boardCore.hitCommitter.beginSupra(key);
  }

  /**
   * 闭合一个超分子：先闭合其下未闭合的分子（endMol 物化），再追加 close-supra 记录
   * @param {string} key - 超分子 key
   * @returns {void}
   */
  endSupra(key) {
    this.#host.assertWriteAllowed();
    // 防御 RPC 乱序：amend 流先于闭合记录定稿
    for (const [molId, mol] of [...this.#mols]) {
      if (mol.supraKey === key) {
        this.endMol(molId);
      }
    }
    this.#host.boardCore.hitCommitter.endSupra(key);
  }

  /**
   * 中止一个超分子：丢弃其下未闭合分子（还原实例），并逐个撤销仍参与投影的已物化成员
   * @description 异常路径语义（组件卸载等）：产生撤销动作；没有活动成员可撤销时
   * 退化为纯句柄清理，不产生任何记录。
   * @param {string} key - 超分子 key
   * @returns {void}
   */
  abortSupra(key) {
    this.#host.assertWriteAllowed();
    for (const [molId, mol] of [...this.#mols]) {
      if (mol.supraKey === key) {
        this.abortMol(molId);
      }
    }
    const supraId = this.#host.boardCore.hitCommitter.abortSupra(key);
    const operationSet = this.#host.currentHistoryOperationSet();
    const active = resolveOperationActivation(operationSet, this.#host.boardCore.operationLog);
    const records = operationSet.ids()
      .map((id) => this.#host.boardCore.operationLog.get(id))
      .filter(Boolean)
      .sort(compareRecords);
    for (const record of records.reverse()) {
      if (record.supraId === supraId && active.get(record.id) === true) {
        this.#host.undoCore(record.id);
      }
    }
  }

  /**
   * 开启一个内部匿名超分子并返回其 key
   * @description 单次复合调用（提交/删除/擦除等）的内部成组用，调用方在 finally 中闭合。
   * @returns {string} 内部超分子 key
   * @private
   */
  beginInternalSupra() {
    this.#internalSupraSeq += 1;
    const key = `__board/${this.#internalSupraSeq}`;
    this.#host.boardCore.hitCommitter.beginSupra(key);
    return key;
  }

}

export { BoardApiMoleculeService };
