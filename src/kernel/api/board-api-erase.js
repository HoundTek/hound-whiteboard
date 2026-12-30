/**
 * @file Board API 原子化擦除与数据切割服务
 * @description
 * 封装 BoardApi 的擦除会话（beginEraseSession / appendEraseTrail / commitEraseSession / cancelEraseSession）
 * 与单次数据擦除（eraseData），负责串行排队、草稿预览通知与分裂对象的层级重建。
 * @module kernel/api/board-api-erase
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../objects/object-deserializer.js";
import { RectangleRange } from "../range/index.js";

/**
 * 数据擦除粗筛的范围余量（世界单位）
 * @description 覆盖笔画宽度等对象自身渲染留白；宽度超过该余量的对象可能在粗筛阶段被遗漏。
 * @type {number}
 */
const ERASE_COARSE_MARGIN = 64;

/**
 * 获取对象当前世界包围矩形
 * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
 * @returns {RectangleRange|null} 世界包围矩形
 */
function getObjectWorldRect(obj) {
  if (!obj?.position) return null;
  const range = obj.getRange();
  if (!range) return null;
  return RectangleRange.from(range.withPosition(obj.position));
}

/**
 * BoardApi 擦除会话与数据切割服务
 * @class
 * @description 由 BoardApi 持有并委托执行，保持串行异步队列与会话草稿状态隔离。
 * @author Zhou Chenyu
 */
class BoardApiEraseService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 数据擦除串行队列
   * @type {Promise<void>}
   * @private
   */
  #eraseDataQueue = Promise.resolve();

  /**
   * 活跃橡皮会话表（sessionId → 会话草稿）
   * @type {Map<string, { sessionId: string, supraKey: ?string, drafts: Map<string, { originalObj: Object, surviving: Object[] }> }>}
   * @private
   */
  #eraseSessions = new Map();

  /**
   * 橡皮会话自增序号
   * @type {number}
   * @private
   */
  #eraseSessionSeq = 0;

  /**
   * 橡皮预览态变更回调
   * @type {((state: { affectedIds: string[], previews: Map<string, { surviving: Object[] }>, phase: "update"|"commit"|"cancel", committedIds: string[] }) => void) | null}
   * @private
   */
  #onErasePreviewChange = null;

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   * @param {Function|null} [onErasePreviewChange=null] - 橡皮预览态变更回调
   */
  constructor(host, onErasePreviewChange = null) {
    this.#host = host;
    this.#onErasePreviewChange =
      typeof onErasePreviewChange === "function" ? onErasePreviewChange : null;
  }

  /**
   * 通知宿主与渲染层橡皮预览态已变化
   * @param {{ phase?: "update"|"commit"|"cancel", committedIds?: string[] }} [options={}] - 阶段信息
   * @returns {void}
   * @private
   */
  #notifyErasePreviewChanged({ phase = "update", committedIds = [] } = {}) {
    if (!this.#onErasePreviewChange) return;
    const previews = new Map();
    for (const session of this.#eraseSessions.values()) {
      for (const [objectId, draft] of session.drafts.entries()) {
        previews.set(objectId, { surviving: [...draft.surviving] });
      }
    }
    this.#onErasePreviewChange({
      affectedIds: [...previews.keys()],
      previews,
      phase,
      committedIds,
    });
  }

  /**
   * 开启原子橡皮会话
   * @description 仅建立内存草稿态，不修改静态图，不写入 OperationLog。
   * @param {{ source?: string, radius?: number }} [payload={}] - 会话参数
   * @returns {{ sessionId: string }} 会话标识
   */
  beginEraseSession(payload = {}) {
    this.#host.assertWriteAllowed();
    this.#eraseSessionSeq += 1;
    const sessionId = `erase-session/${this.#eraseSessionSeq}`;
    this.#eraseSessions.set(sessionId, {
      sessionId,
      source: typeof payload?.source === "string" ? payload.source : "",
      radius: Number.isFinite(payload?.radius) && payload.radius > 0 ? payload.radius : 0,
      drafts: new Map(),
      affectedIds: new Set(),
      committing: false,
    });
    return { sessionId };
  }

  /**
   * 向原子橡皮会话追加一段轨迹（仅更新草稿态与预览，不改正式对象与日志）
   * @param {{ sessionId: string, points: Array<{x: number, y: number}>, radius?: number }} payload - 轨迹段参数
   * @returns {Promise<{ affectedIds: string[] }>} 当前会话累计受影响对象 id 列表
   */
  appendEraseTrail(payload = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performAppendEraseTrail(payload));
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 串行执行追加橡皮轨迹草稿计算
   * @param {{ sessionId: string, points: Array<{x: number, y: number}>, radius?: number }} payload - 轨迹段参数
   * @returns {Promise<{ affectedIds: string[] }>}
   * @private
   */
  async #performAppendEraseTrail(payload) {
    const session = this.#eraseSessions.get(payload?.sessionId);
    if (!session) {
      return { affectedIds: [] };
    }
    if (session.committing) {
      return { affectedIds: [...session.affectedIds] };
    }
    const points = Array.isArray(payload?.points) ? payload.points : [];
    const radius =
      Number.isFinite(payload?.radius) && payload.radius > 0
        ? payload.radius
        : session.radius;
    if (points.length === 0 || radius <= 0) {
      return { affectedIds: [...session.affectedIds] };
    }

    const boardCore = this.#host.boardCore;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const margin = radius + ERASE_COARSE_MARGIN;
    const minX = Math.min(...xs) - margin;
    const minY = Math.min(...ys) - margin;
    const maxX = Math.max(...xs) + margin;
    const maxY = Math.max(...ys) + margin;
    const queryRange = new RectangleRange(
      minX,
      minY,
      maxX - minX,
      maxY - minY,
    );

    const candidateIds = await this.#host.collectHitObjects(boardCore, queryRange);
    const release = await boardCore.ensureObjectsResident(
      candidateIds,
      "route:appendEraseTrail",
    );
    let previewChanged = false;
    try {
      for (const objectId of candidateIds) {
        const obj = boardCore.getObjectById(objectId);
        if (!obj) continue;
        if (typeof obj.isErasable !== "function" || !obj.isErasable()) continue;
        if (typeof obj.eraseData !== "function") continue;
        if (
          boardCore.activeObjectManager.isActive(objectId) ||
          boardCore.activeObjectManager.isRemoteActive(objectId)
        ) {
          continue;
        }

        const existingDraft = session.drafts.get(objectId);
        const currentClones = existingDraft
          ? existingDraft.surviving
          : [deserialize(obj.serialize())];
        if (currentClones.length === 0) continue;

        let objectHit = false;
        const nextClones = [];
        for (const clone of currentClones) {
          const eraseResult = clone.eraseData(points, radius);
          if (eraseResult == null) {
            nextClones.push(clone);
            continue;
          }
          if (eraseResult.kind !== "delete" && eraseResult.kind !== "replace") {
            throw new Error(`对象 ${objectId} 的 eraseData 返回了非法结果`);
          }
          objectHit = true;
          if (eraseResult.kind === "delete") {
            continue;
          }
          const patch =
            eraseResult.patch && typeof eraseResult.patch === "object"
              ? eraseResult.patch
              : {};
          this.#host.applyObjectPatch(clone, patch);
          nextClones.push(clone);

          const splits = Array.isArray(eraseResult.splits)
            ? eraseResult.splits
            : [];
          if (splits.length > 0) {
            const serialized = clone.serialize();
            for (const splitDesc of splits) {
              const splitData =
                splitDesc?.data && typeof splitDesc.data === "object"
                  ? { ...serialized.data, ...splitDesc.data }
                  : { ...serialized.data };
              nextClones.push(
                deserialize({
                  type: splitDesc?.type ?? serialized.type,
                  id: serialized.id,
                  position: splitDesc?.position ?? serialized.position,
                  transform: splitDesc?.transform ?? serialized.transform,
                  property: splitDesc?.property
                    ? { ...serialized.property, ...splitDesc.property }
                    : { ...serialized.property },
                  data: splitData,
                }),
              );
            }
          }
        }

        if (objectHit) {
          session.drafts.set(objectId, { surviving: nextClones });
          session.affectedIds.add(objectId);
          previewChanged = true;
        }
      }
    } finally {
      release?.();
    }

    if (previewChanged) {
      this.#notifyErasePreviewChanged();
    }
    return { affectedIds: [...session.affectedIds] };
  }

  /**
   * 原子提交橡皮会话：将累计草稿一次性落盘，每个受影响对象最多产 1 条最终记录
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>}
   */
  commitEraseSession(payload = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performCommitEraseSession(payload));
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 串行执行橡皮会话原子提交
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>}
   * @private
   */
  async #performCommitEraseSession(payload) {
    const result = { modified: [], created: [], deleted: [] };
    const session = this.#eraseSessions.get(payload?.sessionId);
    if (!session) return result;
    session.committing = true;

    if (session.affectedIds.size === 0) {
      this.#eraseSessions.delete(session.sessionId);
      this.#notifyErasePreviewChanged({ phase: "cancel", committedIds: [] });
      return result;
    }

    const boardCore = this.#host.boardCore;
    const affectedIds = [...session.affectedIds];
    const release = await boardCore.ensureObjectsResident(
      affectedIds,
      "route:commitEraseSession",
    );
    const internalKey = this.#host.beginInternalSupra();
    let committed = false;
    try {
      const modifiedStaticObjects = [];
      const previousWorldRects = new Map();
      const splitRebuilds = [];
      const splitOriginById = new Map();
      const modifiedInfos = [];
      const logSizeBefore = boardCore.operationLog.size;
      const createdIds = [];
      const appliedModifyInfos = [];

      try {
        for (const objectId of affectedIds) {
          const obj = boardCore.getObjectById(objectId);
          if (!obj) continue;
          if (
            boardCore.activeObjectManager.isActive(objectId) ||
            boardCore.activeObjectManager.isRemoteActive(objectId)
          ) {
            continue;
          }
          const draft = session.drafts.get(objectId);
          if (!draft) continue;

          if (draft.surviving.length === 0) {
            result.deleted.push(objectId);
            continue;
          }

          const zSnapshot = this.#host.captureZRelations(objectId);
          const previousWorldRect = getObjectWorldRect(obj);
          if (previousWorldRect) {
            previousWorldRects.set(objectId, previousWorldRect);
          }
          const beforeErase = obj.serialize();
          const primarySerialized = draft.surviving[0].serialize();
          this.#host.applyObjectPatch(obj, {
            position: primarySerialized.position,
            transform: primarySerialized.transform,
            property: primarySerialized.property,
            data: primarySerialized.data,
          });
          const afterErase = obj.serialize();
          const properties = this.#host.diffProperties(beforeErase, afterErase);
          modifiedInfos.push({
            objectId,
            beforeErase,
            zSnapshot,
            properties: properties.length > 0 ? properties : ["data"],
          });
          appliedModifyInfos.push({ objectId, beforeErase });
          result.modified.push(objectId);
          modifiedStaticObjects.push(obj);

          const splitIds = [];
          for (let i = 1; i < draft.surviving.length; i += 1) {
            const splitSnapshot = draft.surviving[i].serialize();
            let newObjectId = boardCore.allocateObjectId(session.source);
            while (
              boardCore.isObjectKnown(newObjectId) ||
              boardCore.trash.has(newObjectId)
            ) {
              newObjectId = boardCore.allocateObjectId(session.source);
            }
            const splitObj = deserialize({
              ...splitSnapshot,
              id: newObjectId,
            });
            this.#host.syncObjectCoverChunks(splitObj);
            boardCore.registerObjectInstance(splitObj);
            this.#host.pendingObjectCreations.add(newObjectId);
            createdIds.push(newObjectId);
            boardCore.trash.delete(newObjectId);
            const splitCovered =
              boardCore.getObjectCoverChunks(newObjectId) ?? new Set();
            for (const chunkId of splitCovered) {
              const chunk =
                boardCore.chunkLoaded.get(chunkId)?.chunk ??
                boardCore.getChunkById(chunkId);
              if (!chunk) continue;
              chunk.addObject(splitObj);
              if (!boardCore.chunkLoaded.has(chunk.id)) {
                boardCore.chunkLoaded.set(chunk.id, {
                  chunk,
                  fullLoadedCount: 0,
                  tempLoadedCount: 0,
                });
              }
            }
            splitIds.push(newObjectId);
            splitOriginById.set(newObjectId, objectId);
            result.created.push(newObjectId);
          }
          splitRebuilds.push({ originId: objectId, splitIds, zSnapshot });
        }

        const correctedChunks = new Set();
        for (const { originId, splitIds, zSnapshot } of splitRebuilds) {
          for (const chunk of this.#host.rebuildZRelationsAfterSplit(
            originId,
            splitIds,
            zSnapshot,
          )) {
            correctedChunks.add(chunk);
          }
        }

        this.#host.runBatchedCommit(() => {
          if (result.deleted.length > 0) {
            this.#host.deleteObjects(result.deleted, { supraKey: internalKey });
          }

          const splitLayerEdges = new Map(
            result.created.map((splitId) => [
              splitId,
              this.#host.captureLayerEdges(splitId),
            ]),
          );
          const committer = boardCore.hitCommitter;
          const modifyRecordByOrigin = new Map();
          for (const { objectId, beforeErase, zSnapshot, properties } of modifiedInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            const modifyRecord = committer.commitModify({
              chunkId: this.#host.resolveObjectChunkId(objectId),
              objectId,
              properties,
              before: beforeErase,
              after: obj.serialize(),
              chunks: {
                before: zSnapshot.chunks.map((entry) => ({
                  chunkId: String(entry.chunk.id),
                  below: [...entry.in],
                  above: [...entry.out],
                })),
                after: this.#host.captureLayerEdges(objectId),
              },
              supraKey: internalKey,
            });
            modifyRecordByOrigin.set(objectId, modifyRecord);
          }
          for (const splitId of result.created) {
            const obj = boardCore.getObjectById(splitId);
            if (!obj) continue;
            const originId = splitOriginById.get(splitId);
            const originRecord = originId ? modifyRecordByOrigin.get(originId) : null;
            committer.commitAdd({
              chunkId: this.#host.resolveObjectChunkId(splitId),
              objectId: splitId,
              data: obj.serialize(),
              chunks: splitLayerEdges.get(splitId),
              ...(originId && originRecord
                ? { splitFrom: { objectId: originId, recordId: originRecord.id } }
                : {}),
              supraKey: internalKey,
            });
            this.#host.pendingObjectCreations.delete(splitId);
          }
        });

        this.#host.refreshMaterializedProjection({
          objectIds: [
            ...new Set([...result.modified, ...result.created, ...result.deleted]),
          ],
          chunkIds: [...boardCore.chunkLoaded.keys()],
        });

        if (correctedChunks.size > 0) {
          boardCore.aomRenderHooks.requestStaticRender([...correctedChunks]);
        }
        if (modifiedStaticObjects.length > 0) {
          boardCore.aomRenderHooks.requestStaticRenderForObjects(
            modifiedStaticObjects,
            [],
            previousWorldRects,
          );
        }
        committed = true;
      } catch (error) {
        if (boardCore.operationLog.size === logSizeBefore) {
          for (const objectId of [...createdIds].reverse()) {
            this.#host.pendingObjectCreations.delete(objectId);
            const created = boardCore.getObjectById(objectId);
            if (created && boardCore.activeObjectManager.has(objectId)) {
              boardCore.activeObjectManager.discard(new Set([created]));
            }
            this.#host.removeObjectEffect(objectId, new Set());
          }
          for (const { objectId, beforeErase } of appliedModifyInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            this.#host.applyObjectPatch(obj, {
              position: beforeErase.position,
              transform: beforeErase.transform,
              property: beforeErase.property,
              data: beforeErase.data,
            });
          }
        }
        throw error;
      }
    } finally {
      boardCore.hitCommitter.endSupra(internalKey);
      release?.();
      this.#eraseSessions.delete(session.sessionId);
      if (committed) {
        this.#notifyErasePreviewChanged({
          phase: "commit",
          committedIds: affectedIds,
        });
      } else {
        this.#notifyErasePreviewChanged({
          phase: "cancel",
          committedIds: [],
        });
      }
    }
    return result;
  }

  /**
   * 取消橡皮会话：直接丢弃草稿并清理预览，不触碰静态图与 OperationLog
   * @param {{ sessionId: string }} payload - 会话标识
   * @returns {Promise<{ cancelled: boolean }>}
   */
  cancelEraseSession(payload = {}) {
    const run = this.#eraseDataQueue.then(() => {
      const existed = this.#eraseSessions.delete(payload?.sessionId);
      if (existed) {
        this.#notifyErasePreviewChanged({ phase: "cancel", committedIds: [] });
      }
      return { cancelled: existed };
    });
    this.#eraseDataQueue = run.catch(() => {});
    return run;
  }

  /**
   * 按橡皮轨迹擦除命中对象的数据
   * @description
   * 数据擦除的 Core 侧统一入口。调用进入串行队列依次执行，返回的 Promise
   * 在本次调用（含队列等待）完成后兑现。
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @param {Object} [options] - 擦除选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key（缺省本次调用自成一个超分子）
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   */
  eraseData(payload, options = {}) {
    const run = this.#eraseDataQueue.then(() => this.#performEraseData(payload, options.supraKey));
    this.#eraseDataQueue = run.catch(() => { });
    return run;
  }

  /**
   * 执行单次数据擦除
   * @description
   * 粗筛命中 → 过滤 → 逐对象 eraseData 精确切割，
   * 按剩余点段分流（整笔删除 / 首段回写 / 其余段分裂新建并提交静态图）。
   * 分裂对象的 id 从 Core 侧分配器表按来源取用。
   *
   * 过滤规则：仅处理 isErasable() 为 true 且不是活动对象的对象——
   * 已被选中的对象不能被擦除，与选择逻辑的互斥一致；
   * 非活动层成员（被 pickup 一并纳入 AOM）与静态对象均可擦除。
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   * @private
   */
  async #performEraseData(payload, supraKey) {
    // 一次 FD 擦除 = 修改对象（回写首段）+ 增加对象（分裂段）+ 删除对象（整笔擦没）的有序组合
    const internalKey = supraKey === undefined ? this.#host.beginInternalSupra() : null;
    try {
      return await this.#performEraseDataInner(payload, supraKey ?? internalKey);
    } finally {
      if (internalKey !== null) {
        this.#host.boardCore.hitCommitter.endSupra(internalKey);
      }
    }
  }

  /**
   * 单次数据擦除的内部实现
   * @param {{ points: Array<{x: number, y: number}>, radius: number, source?: string }} payload - 轨迹段（世界坐标）、橡皮半径与来源标识
   * @param {string} supraKey - 内部超分子 key
   * @returns {Promise<{ modified: string[], created: string[], deleted: string[] }>} 受影响对象 id 三组
   * @private
   */
  async #performEraseDataInner(payload, supraKey) {
    const boardCore = this.#host.boardCore;
    const points = Array.isArray(payload?.points) ? payload.points : [];
    const radius = Number.isFinite(payload?.radius) ? payload.radius : 0;
    const source = typeof payload?.source === "string" ? payload.source : "";

    const result = { modified: [], created: [], deleted: [] };
    if (points.length === 0 || radius <= 0) {
      return result;
    }

    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const margin = radius + ERASE_COARSE_MARGIN;
    const minX = Math.min(...xs) - margin;
    const minY = Math.min(...ys) - margin;
    const maxX = Math.max(...xs) + margin;
    const maxY = Math.max(...ys) + margin;
    const queryRange = new RectangleRange(
      minX,
      minY,
      maxX - minX,
      maxY - minY,
    );

    const candidateIds = await this.#host.collectHitObjects(boardCore, queryRange);

    const release = await boardCore.ensureObjectsResident(
      candidateIds,
      "route:eraseData",
    );
    try {
      const modifiedStaticObjects = [];
      const previousWorldRects = new Map();
      const splitRebuilds = [];
      const splitOriginById = new Map();
      const modifiedInfos = [];
      const plans = [];
      for (const objectId of candidateIds) {
        const obj = boardCore.getObjectById(objectId);
        if (!obj) continue;
        if (typeof obj.isErasable !== "function" || !obj.isErasable()) continue;
        if (typeof obj.eraseData !== "function") continue;
        // 已被选中的对象（本地或远程活动对象）不能被擦除
        if (
          boardCore.activeObjectManager.isActive(objectId) ||
          boardCore.activeObjectManager.isRemoteActive(objectId)
        ) {
          continue;
        }
        const eraseResult = obj.eraseData(points, radius);
        if (eraseResult == null) continue;
        if (
          eraseResult.kind !== "delete" &&
          eraseResult.kind !== "replace"
        ) {
          throw new Error(`对象 ${objectId} 的 eraseData 返回了非法结果`);
        }
        plans.push({ objectId, obj, eraseResult });
      }
      const logSizeBefore = boardCore.operationLog.size;
      const createdIds = [];
      const appliedModifyInfos = [];
      try {
        for (const { objectId, obj, eraseResult } of plans) {
          if (eraseResult.kind === "delete") {
            result.deleted.push(objectId);
            continue;
          }
          const patch =
            eraseResult.patch && typeof eraseResult.patch === "object"
              ? eraseResult.patch
              : {};
          const splits = Array.isArray(eraseResult.splits)
            ? eraseResult.splits
            : [];
          const zSnapshot = this.#host.captureZRelations(objectId);
          const previousWorldRect = getObjectWorldRect(obj);
          if (previousWorldRect) {
            previousWorldRects.set(objectId, previousWorldRect);
          }
          const beforeErase = obj.serialize();
          // 内核复合操作通道：擦除回写是切割效果的原子表达，非用户更改，不经活动对象准入
          this.#host.applyObjectPatch(obj, patch);
          const patchedProperties = Object.keys(patch).filter(
            (key) => patch[key] !== undefined,
          );
          // 记录延迟到层位边重建完毕后统一物化：modify 携带前后层位边，分裂段 add 携带重建后的实际边
          modifiedInfos.push({
            objectId,
            beforeErase,
            zSnapshot,
            properties:
              patchedProperties.length > 0 ? patchedProperties : ["data"],
          });
          appliedModifyInfos.push({ objectId, beforeErase });
          result.modified.push(objectId);
          modifiedStaticObjects.push(obj);

          if (splits.length > 0) {
            const serialized = obj.serialize();
            const splitIds = [];
            for (const splitDesc of splits) {
              let newObjectId = boardCore.allocateObjectId(source);
              while (
                boardCore.isObjectKnown(newObjectId) ||
                boardCore.trash.has(newObjectId)
              ) {
                newObjectId = boardCore.allocateObjectId(source);
              }
              const splitData =
                splitDesc?.data && typeof splitDesc.data === "object"
                  ? { ...serialized.data, ...splitDesc.data }
                  : { ...serialized.data };
              const splitObj = deserialize({
                type: splitDesc?.type ?? serialized.type,
                id: newObjectId,
                position: splitDesc?.position ?? serialized.position,
                transform: splitDesc?.transform ?? serialized.transform,
                property: splitDesc?.property
                  ? { ...serialized.property, ...splitDesc.property }
                  : { ...serialized.property },
                data: splitData,
              });
              this.#host.syncObjectCoverChunks(splitObj);
              boardCore.registerObjectInstance(splitObj);
              this.#host.pendingObjectCreations.add(newObjectId);
              createdIds.push(newObjectId);
              boardCore.trash.delete(newObjectId);
              // 原地写入覆盖区块静态图（不置顶、不经 AOM apply 绕路）
              const splitCovered = boardCore.getObjectCoverChunks(newObjectId) ?? new Set();
              for (const chunkId of splitCovered) {
                const chunk =
                  boardCore.chunkLoaded.get(chunkId)?.chunk ??
                  boardCore.getChunkById(chunkId);
                if (!chunk) continue;
                chunk.addObject(splitObj);
                if (!boardCore.chunkLoaded.has(chunk.id)) {
                  boardCore.chunkLoaded.set(chunk.id, {
                    chunk,
                    fullLoadedCount: 0,
                    tempLoadedCount: 0,
                  });
                }
              }
              splitIds.push(newObjectId);
              splitOriginById.set(newObjectId, objectId);
              result.created.push(newObjectId);
            }
            splitRebuilds.push({ originId: objectId, splitIds, zSnapshot });
          } else {
            splitRebuilds.push({ originId: objectId, splitIds: [], zSnapshot });
          }
        }

        const correctedChunks = new Set();
        for (const { originId, splitIds, zSnapshot } of splitRebuilds) {
          for (const chunk of this.#host.rebuildZRelationsAfterSplit(originId, splitIds, zSnapshot)) {
            correctedChunks.add(chunk);
          }
        }

        this.#host.runBatchedCommit(() => {
          if (result.deleted.length > 0) {
            this.#host.deleteObjects(result.deleted, { supraKey });
          }

          // 层位边重建完毕，先锁定分裂段层位边再物化记录：
          // 避免 commitModify 触发的投影调和把尚未 commitAdd 的分裂段提前洗掉
          const splitLayerEdges = new Map(
            result.created.map((splitId) => [splitId, this.#host.captureLayerEdges(splitId)]),
          );
          const committer = boardCore.hitCommitter;
          const modifyRecordByOrigin = new Map();
          for (const { objectId, beforeErase, zSnapshot, properties } of modifiedInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            const modifyRecord = committer.commitModify({
              chunkId: this.#host.resolveObjectChunkId(objectId),
              objectId,
              properties,
              before: beforeErase,
              after: obj.serialize(),
              chunks: {
                before: zSnapshot.chunks.map((entry) => ({
                  chunkId: String(entry.chunk.id),
                  below: [...entry.in],
                  above: [...entry.out],
                })),
                after: this.#host.captureLayerEdges(objectId),
              },
              supraKey,
            });
            modifyRecordByOrigin.set(objectId, modifyRecord);
          }
          for (const splitId of result.created) {
            const obj = boardCore.getObjectById(splitId);
            if (!obj) continue;
            const originId = splitOriginById.get(splitId);
            const originRecord = originId ? modifyRecordByOrigin.get(originId) : null;
            committer.commitAdd({
              chunkId: this.#host.resolveObjectChunkId(splitId),
              objectId: splitId,
              data: obj.serialize(),
              chunks: splitLayerEdges.get(splitId),
              ...(originId && originRecord
                ? { splitFrom: { objectId: originId, recordId: originRecord.id } }
                : {}),
              supraKey,
            });
            this.#host.pendingObjectCreations.delete(splitId);
          }
        });

        this.#host.refreshMaterializedProjection({
          objectIds: [...new Set([...result.modified, ...result.created, ...result.deleted])],
          chunkIds: [...boardCore.chunkLoaded.keys()],
        });

        if (correctedChunks.size > 0) {
          boardCore.aomRenderHooks.requestStaticRender([...correctedChunks]);
        }
        if (modifiedStaticObjects.length > 0) {
          boardCore.aomRenderHooks.requestStaticRenderForObjects(
            modifiedStaticObjects,
            [],
            previousWorldRects,
          );
        }
      } catch (error) {
        if (boardCore.operationLog.size === logSizeBefore) {
          for (const objectId of [...createdIds].reverse()) {
            const created = boardCore.getObjectById(objectId);
            if (created && boardCore.activeObjectManager.has(objectId)) {
              boardCore.activeObjectManager.discard(new Set([created]));
            }
            this.#host.removeObjectEffect(objectId, new Set());
          }
          for (const { objectId, beforeErase } of appliedModifyInfos) {
            const obj = boardCore.getObjectById(objectId);
            if (!obj) continue;
            this.#host.applyObjectPatch(obj, {
              position: beforeErase.position,
              transform: beforeErase.transform,
              property: beforeErase.property,
              data: beforeErase.data,
            });
          }
        }
        throw error;
      }
    } finally {
      release?.();
    }
    return result;
  }

}

export { BoardApiEraseService };
