/**
 * @file Board API 对象变更与 AOM 活动生命周期服务
 * @description
 * 封装对象的创建、修改、列表操作、删除、AOM 选择/提交/放弃以及远程活动事件处理。
 * @module kernel/api/board-api-mutation
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../objects/object-deserializer.js";
import {
  applyObjectPatchOperations,
  diffObjectPatchFields,
} from "../objects/object-patch.js";
import {
  ObjectValidationError,
  validateObjectProps,
} from "../objects/object-validation.js";
import { Matrix, Vector } from "../utils/math.js";
import { IncrementalIdPool } from "../utils/incremental-id-pool.js";
import {
  ANONYMOUS_CHOICE_NAME,
  isValidChoiceName,
} from "../board/active-object-manager.js";

/**
 * 判断对象是否已进入区块静态图
 * @param {import("../board/board-core.js").BoardCore} boardCore - BoardCore 实例
 * @param {string} objectId - 对象 id
 * @returns {boolean}
 */
function hasStaticBoardObject(boardCore, objectId) {
  for (const { chunk } of boardCore.chunkLoaded.values()) {
    if (chunk?.objectManager?.staticGraph?.hasNode(objectId)) {
      return true;
    }
  }
  return false;
}

/**
 * 深拷贝可 JSON 序列化的快照
 * @param {*} value - 快照值
 * @returns {*} 独立快照
 */
function cloneSnapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * BoardApi 对象变更与 AOM 活动生命周期服务
 * @class
 * @description 由 BoardApi 持有并委托执行对象 CRUD、AOM 生命周期及远程活动状态同步。
 * @author Zhou Chenyu
 */
class BoardApiMutationService {
  /**
   * 宿主 BoardApi 能力适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * 远程选择注册表变更脏标记
   * @description 远程 choose/unchoose 效果应用时置位（远程活动对象的修改效果亦置位，
   * 装饰需按新几何重绘），合批为一次 remote-activity 事件。
   * @type {boolean}
   * @private
   */
  #remoteChoicesDirty = false;

  /**
   * 远程选择变更涉及的对象 id 集合（随 remote-activity 事件携带）
   * @type {Set<string>}
   * @private
   */
  #remoteChoicesDirtyIds = new Set();

  /**
   * @param {Object} host - BoardApi 宿主原语适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 比较前后快照的顶层差异键
   * @param {Object} before - 修改前快照
   * @param {Object} after - 修改后快照
   * @returns {string[]} 涉及属性的集合
   */
  diffProperties(before, after) {
    return diffObjectPatchFields(before, after);
  }

  /**
   * 断言对象为活动对象
   * @description 非活动对象不允许更改：想更改一个对象，它必须先经选择进入动态图。
   * @param {string} objectId - 对象 id
   * @returns {import("../objects/basic-obj.js").BasicObject} 对象实例
   */
  requireActiveObject(objectId) {
    const boardCore = this.#host.boardCore;
    const obj = boardCore.getObjectById(objectId);
    if (!obj) {
      throw new Error(`Object ${objectId} not found.`);
    }
    if (!boardCore.activeObjectManager.isActive(objectId)) {
      throw new Error(`对象 ${objectId} 不是活动对象：更改前须先选择（进入动态图）`);
    }
    return obj;
  }

  /**
   * 把 patch 应用到对象实例
   * @description 内核复合操作通道：不做活动对象准入，供擦除回写等切割效果的原子表达使用。
   * @param {import("../objects/basic-obj.js").BasicObject} obj - 对象实例
   * @param {import("../types/board-api-types.js").ObjectPatch} patch - 修改 patch
   * @returns {void}
   */
  applyObjectPatch(obj, patch) {
    const boardCore = this.#host.boardCore;
    applyObjectPatchOperations(patch, {
      setPosition(position) {
        obj.position = new Vector(position.x, position.y);
      },
      setTransform(transform) {
        const { a, b, c, d } = transform;
        obj.setTransform(new Matrix(a, b, c, d));
      },
      mergeProperty(property) {
        obj.setProperty(property);
      },
      mergeData(data) {
        obj.setData(data);
      },
      appendList(key, items) {
        // 列表增量追加（创建手势逐点追点走 amend 的载体）
        obj.appendListItem(key, ...items);
      },
    });
    this.#host.effectsService.syncObjectCoverChunks(obj);
    boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 在 kernel 侧创建对象实例，注册到 AOM 动态图
   * @param {string} type - 对象类型名
   * @param {import("../types/board-api-types.js").CreateObjectProps} props - 创建属性
   * @returns {string} 新对象的 objectId
   */
  createObject(type, props) {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const objectId = props?.id;
    if (objectId == null) {
      throw new Error("createObject requires an explicit object id.");
    }
    if (boardCore.isObjectKnown(objectId)) {
      throw new Error(
        `Duplicate object id ${objectId}: an object with this id already exists.`,
      );
    }

    const obj = deserialize({
      type,
      id: objectId,
      position: props?.position ?? { x: 0, y: 0 },
      transform: props?.transform ?? { a: 1, b: 0, c: 0, d: 1 },
      property: { ...(props?.property ?? {}) },
      data: { ...(props?.data ?? {}) },
    });

    this.#host.effectsService.syncObjectCoverChunks(obj);
    boardCore.registerObjectInstance(obj);
    boardCore.activeObjectManager.add(new Set([obj]));
    this.#host.pendingObjectCreations.add(objectId);

    return objectId;
  }

  /**
   * 修改单个对象的几何/样式属性
   * @description 仅活动对象可更改：对象须先经选择进入动态图。
   * @param {string} objectId - 对象 id
   * @param {import("../types/board-api-types.js").ObjectPatch} patch - 修改 patch
   * @returns {void}
   */
  modifyObject(objectId, patch) {
    this.#host.assertWriteAllowed();
    this.applyObjectPatch(this.requireActiveObject(objectId), patch);
    this.#host.materializedMarks.delete(objectId);
  }

  /**
   * 批量修改多个对象
   * @description 仅活动对象可更改：对象须先经选择进入动态图。
   * @param {import("../types/board-api-types.js").ObjectPatchEntry[]} patches - 批量 patch
   * @returns {void}
   */
  modifyObjects(patches) {
    this.#host.assertWriteAllowed();
    const items = Array.isArray(patches) ? patches : [];
    for (const { objectId, patch } of items) {
      if (objectId == null || !patch) continue;
      this.applyObjectPatch(this.requireActiveObject(objectId), patch);
      this.#host.materializedMarks.delete(objectId);
    }
  }

  /**
   * 向对象的列表属性追加元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {any[]} items - 追加的元素集合
   * @returns {void}
   */
  appendListItem(objectId, key, items) {
    this.#host.assertWriteAllowed();
    const obj = this.requireActiveObject(objectId);
    obj.appendListItem(key, ...(items ?? []));
    this.#host.materializedMarks.delete(objectId);
    this.#host.boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 替换对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @param {any} item - 新元素
   * @returns {void}
   */
  replaceListItem(objectId, key, index, item) {
    this.#host.assertWriteAllowed();
    const obj = this.requireActiveObject(objectId);
    obj.replaceListItem(key, index, item);
    this.#host.materializedMarks.delete(objectId);
    this.#host.boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 删除对象列表属性中指定索引的元素
   * @param {string} objectId - 对象 id
   * @param {string} key - 列表属性名
   * @param {number} index - 目标索引
   * @returns {void}
   */
  removeListItem(objectId, key, index) {
    this.#host.assertWriteAllowed();
    const obj = this.requireActiveObject(objectId);
    obj.removeListItem(key, index);
    this.#host.boardCore.aomRenderHooks.requestActiveRender([obj]);
  }

  /**
   * 永久删除对象集合
   * @description 删除静态对象即删除对象分子操作；指定 supraKey 时进入该超分子，否则同一次删除自成一个超分子。
   * @param {string[]} objectIds - 要删除的对象 id 列表
   * @param {Object} [options] - 删除选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {void}
   */
  deleteObjects(objectIds, options = {}) {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const effectsService = this.#host.effectsService;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const aom = boardCore.activeObjectManager;
    const activeToDiscard = [];
    const affectedChunks = new Set();
    const deletePayloads = new Map();
    const chunkIds = new Map(
      ids.map((objectId) => [objectId, effectsService.resolveObjectChunkId(objectId)]),
    );

    for (const objectId of ids) {
      const obj = boardCore.getObjectById(objectId);
      if (!obj) continue;
      // 远程活动对象被来源锁定，本地不可删除
      if (boardCore.activeObjectManager.isRemoteActive(objectId)) continue;

      if (aom.isActive(objectId)) {
        activeToDiscard.push(obj);
      }

      // 删除记录与 trash 条目携带删除时刻的层位边：接收端与跨会话撤销凭以恢复
      const trashChunks = effectsService.captureLayerEdges(objectId) ?? [];
      for (const { chunk } of boardCore.chunkLoaded.values()) {
        if (!chunk?.objectManager?.staticGraph?.hasNode(objectId)) continue;
        chunk.removeObject(objectId);
        affectedChunks.add(chunk);
      }
      const snapshot = obj.serialize();
      const ref = boardCore.blobStore.put(snapshot);
      boardCore.deleteObjectBlobHash(objectId);
      boardCore.trash.set(objectId, { ref, data: snapshot, chunks: trashChunks });
      // 删除记录携带薄引用与层位边：接收端凭以重建 trash 条目
      deletePayloads.set(objectId, { ref, data: snapshot, chunks: trashChunks });

      boardCore.objectLoaded.delete(objectId);
      this.#host.pendingObjectCreations.delete(objectId);
      boardCore.unsetObjectCoverChunks(objectId);
      this.#host.chooseSnapshots.delete(objectId);
    }

    if (activeToDiscard.length > 0) {
      aom.discard(new Set(activeToDiscard));
      this.#emitActivity(
        "unchoose",
        activeToDiscard.map((obj) => obj.id),
      );
    }

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#host.moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    this.#host.runBatchedCommit(() => {
      try {
        for (const objectId of ids) {
          const chunkId = chunkIds.get(objectId);
          const payload = deletePayloads.get(objectId);
          if (chunkId && payload) {
            committer.commitDelete({
              chunkId,
              objectId,
              data: payload.data,
              chunks: payload.chunks,
              supraKey,
            });
          }
        }
      } finally {
        if (internalKey !== null) {
          committer.endSupra(internalKey);
        }
      }
    });

    if (
      affectedChunks.size > 0 &&
      boardCore.aomRenderHooks.requestStaticRender
    ) {
      boardCore.aomRenderHooks.requestStaticRender([...affectedChunks]);
    }
  }

  /**
   * 将 AOM 动态图中的对象写回静态图
   * @description commit 边界：首次进入静态图的对象凝聚为增加对象分子，被选择过的静态对象凝聚为
   * 修改对象分子（前快照取自选择时刻）并配对取消选择分子；指定 supraKey 时进入该超分子，否则同一次提交自成一个超分子。
   * @param {string[]} objectIds - 要提交的对象 id 列表
   * @param {Object} [options] - 提交选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {Promise<string[]>} 实际提交的对象 id（缺失的 id 被跳过，供调用方对账）
   */
  async commitObjects(objectIds, options = {}) {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const effectsService = this.#host.effectsService;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);
    if (objects.length === 0) {
      return [];
    }
    const wasStatic = new Map(
      objects.map((obj) => [obj.id, hasStaticBoardObject(boardCore, obj.id)]),
    );
    const committable = objects.filter((obj) => {
      if (!wasStatic.get(obj.id)) return true;
      // 仅活动对象属于本次提交：pickup 带入的非活动层成员与已回静态层的残留选择
      // 都是幂等空操作，不产生取消选择分子，避免与会话超分子闭合竞态
      if (!boardCore.activeObjectManager.isActive(obj.id)) return false;
      if (this.#host.chooseSnapshots.has(obj.id)) return true;
      throw new Error(`对象 ${obj.id} 缺选择前快照`);
    });
    if (committable.length === 0) {
      return objects.map((obj) => obj.id);
    }
    // 提交前快照各对象的命名选择（apply 后成员关系即解除，取消选择分子凭以留名）
    const choiceOfObject = new Map(
      committable.map((obj) => [
        obj.id,
        boardCore.activeObjectManager.choiceOf(obj.id),
      ]),
    );
    // 选择前快照在 apply 前取定：apply 等待区块加载期间可能接入远端记录
    // 并清理快照，此时提交语义仍以本端选择时刻的状态为准，避免副作用已发生后再抛错
    const beforeSnapshots = new Map(
      committable
        .filter((obj) => wasStatic.get(obj.id))
        .map((obj) => [obj.id, this.#host.chooseSnapshots.get(obj.id)]),
    );
    const touchedChunks = new Set();
    for (const obj of committable) effectsService.collectObjectChunks(obj, touchedChunks);
    await boardCore.activeObjectManager.apply(new Set(committable));
    for (const obj of committable) {
      effectsService.collectObjectChunks(obj, touchedChunks);
    }

    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#host.moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    this.#host.runBatchedCommit(() => {
      try {
        for (const obj of committable) {
          const chunkId = effectsService.resolveObjectChunkId(obj.id);
          const after = obj.serialize();
          // apply 已把全部提交对象的层位边写入静态图：逐对象捕获提交后的实际边
          //（同批对象的相互关系已就位），重放/远端凭记录边应用，不经本地重算
          const chunks = effectsService.captureLayerEdges(obj.id);
          if (wasStatic.get(obj.id)) {
            const before = beforeSnapshots.get(obj.id);
            if (before === undefined) {
              throw new Error(`对象 ${obj.id} 缺选择前快照`);
            }
            const properties = this.diffProperties(before, after);
            // 无实际差异时不产生修改分子；层位变化由 choose/unchoose 记录的层位边承载
            // 已被 endMol 物化覆盖（已物化水位）的对象不重复产生修改分子，只产取消选择分子
            if (properties.length > 0 && !this.#host.materializedMarks.has(obj.id)) {
              committer.commitModify({
                chunkId,
                objectId: obj.id,
                properties,
                before,
                after,
                supraKey,
              });
            }
            committer.commitUnchoose({
              chunkId,
              objectId: obj.id,
              supraKey,
              choice: choiceOfObject.get(obj.id),
              chunks,
            });
            this.#host.chooseSnapshots.delete(obj.id);
            this.#host.materializedMarks.delete(obj.id);
          } else {
            // 已被 endMol 物化覆盖（已物化水位）的创建不重复产生增加对象分子
            if (this.#host.materializedMarks.has(obj.id)) continue;
            committer.commitAdd({
              chunkId,
              objectId: obj.id,
              data: after,
              chunks,
              supraKey,
            });
            this.#host.pendingObjectCreations.delete(obj.id);
          }
        }
      } finally {
        if (internalKey !== null) {
          committer.endSupra(internalKey);
        }
      }
    });
    this.#host.refreshMaterializedProjection({
      objectIds: committable.map((obj) => obj.id),
      chunkIds: [...touchedChunks].map((chunk) => chunk.id),
    });
    this.#emitActivity(
      "commit",
      committable.map((obj) => obj.id),
    );
    return objects.map((obj) => obj.id);
  }

  /**
   * 将对象加入 AOM 动态图
   * @description 静态对象进入 AOM 即选择对象分子操作：捕获选择前快照（修改分子的前快照）并提交记录。
   * 返回的 Promise 在 pickup 完成（对象成为活动对象）后兑现。
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选择选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @param {string} [options.choice] - 命名选择（choice）；缺省落匿名选择
   * @returns {Promise<string[]>} 实际接受的对象 id（缺失对象与远程活动对象被跳过）
   */
  async addActiveObjects(objectIds, options = {}) {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const effectsService = this.#host.effectsService;
    if (
      options.choice !== undefined &&
      !isValidChoiceName(options.choice)
    ) {
      throw new Error(`非法 choice 名：${options.choice}`);
    }
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean)
      // 远程活动对象被来源锁定，本地不可选择
      .filter((obj) => !boardCore.activeObjectManager.isRemoteActive(obj.id));
    if (objects.length === 0) {
      return [];
    }
    // 已在活动层的对象不再进入 choose：重复 choose 会把同一对象登记进新层，
    // 旧层条目残留，层序与提交边随之失真
    const newlyChosen = objects.filter(
      (obj) => !boardCore.activeObjectManager.isActive(obj.id),
    );
    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#host.moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    const coveredBeforeChoose = new Map(objects.map((obj) => [
      obj.id,
      new Set((effectsService.captureLayerEdges(obj.id) ?? []).map((entry) => Number(entry.chunkId))),
    ]));
    try {
      for (const obj of newlyChosen) {
        if (!hasStaticBoardObject(boardCore, obj.id)) continue;
        // 重新选择已退出的对象（如 choose 被撤销后）需重新捕获选择前快照并
        // 产生选择分子，不能以残留快照为由跳过
        this.#host.chooseSnapshots.set(obj.id, cloneSnapshot(obj.serialize()));
        committer.commitChoose({
          chunkId: effectsService.resolveObjectChunkId(obj.id),
          objectId: obj.id,
          supraKey,
          choice: options.choice,
          // 提取边：选择不改变静态图，选择时刻的层位边是撤销会话时的恢复依据
          chunks: effectsService.captureLayerEdges(obj.id),
        });
      }
      if (newlyChosen.length > 0) {
        await boardCore.activeObjectManager.choose(new Set(newlyChosen));
      }
      for (const obj of objects) {
        const covered = coveredBeforeChoose.get(obj.id);
        if (covered?.size > 0) boardCore.setObjectCoverChunks(obj.id, covered);
      }
    } finally {
      if (internalKey !== null) {
        committer.endSupra(internalKey);
      }
    }
    boardCore.activeObjectManager.assignLocalChoice(
      objects.map((obj) => obj.id),
      options.choice ?? ANONYMOUS_CHOICE_NAME,
    );
    // 按当前命名选择分组广播 choose 活动：命名选择各自带名，匿名合并为一条
    const chooseIdsByChoice = new Map();
    for (const obj of objects) {
      const name = boardCore.activeObjectManager.choiceOf(obj.id);
      const key = name ?? "";
      if (!chooseIdsByChoice.has(key)) chooseIdsByChoice.set(key, []);
      chooseIdsByChoice.get(key).push(obj.id);
    }
    for (const [key, groupIds] of chooseIdsByChoice) {
      this.#emitActivity("choose", groupIds, key === "" ? undefined : key);
    }
    return objects.map((obj) => obj.id);
  }

  /**
   * 将对象从 AOM 动态图移除
   * @description 静态对象被放弃更改即取消选择分子操作；生于 AOM 的暂存对象不产生记录。
   * 已退出活动层的对象（如 choose 被撤销后的残留选择）丢弃为幂等空操作，不产生记录。
   * @param {string[]} objectIds - 对象 id 列表
   * @param {Object} [options] - 选项
   * @param {string} [options.supraKey] - 指定进入的超分子 key
   * @returns {void}
   */
  discardActiveObjects(objectIds, options = {}) {
    this.#host.assertWriteAllowed();
    const boardCore = this.#host.boardCore;
    const effectsService = this.#host.effectsService;
    const ids = Array.isArray(objectIds) ? objectIds : [];
    const objects = ids
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);

    const transientObjectIds = objects.filter(
      (obj) => !hasStaticBoardObject(boardCore, obj.id),
    );

    // 不在 AOM 的对象（choose 被撤销后快照仍在）跳过：不还原快照、不产取消选择分子，
    // 否则残留选择的延迟丢弃会把 unchoose(discard) 泄漏进后续会话的超分子
    const discardable = objects.filter((obj) =>
      boardCore.activeObjectManager.has(obj.id),
    );

    // 放弃前快照各对象的命名选择（discard 后成员关系即解除，取消选择分子凭以留名）
    const choiceOfObject = new Map(
      discardable.map((obj) => [
        obj.id,
        boardCore.activeObjectManager.choiceOf(obj.id),
      ]),
    );
    boardCore.activeObjectManager.discard(new Set(discardable));

    const touchedChunks = new Set();
    const committer = boardCore.hitCommitter;
    const internalKey =
      options.supraKey === undefined
        ? this.#host.moleculeService.beginInternalSupra()
        : null;
    const supraKey = options.supraKey ?? internalKey;
    this.#host.runBatchedCommit(() => {
      try {
        for (const obj of discardable) {
          // 放弃更改仅在对象确经选择时产生取消选择分子
          if (this.#host.chooseSnapshots.has(obj.id)) {
            // 用选择前快照还原实例（choose→modify→discard 链的整体回滚），
            // 否则实例已携带的修改会随失活回到静态层，污染静态图
            const snapshot = this.#host.chooseSnapshots.get(obj.id);
            const previousCoverChunks = new Set(
              boardCore.getObjectCoverChunks(obj.id) ?? [],
            );
            effectsService.collectObjectChunks(obj, touchedChunks);
            if (
              snapshot.property &&
              typeof snapshot.property === "object" &&
              obj.property &&
              typeof obj.property === "object"
            ) {
              for (const key of Object.keys(obj.property)) {
                if (!(key in snapshot.property)) {
                  delete obj.property[key];
                }
              }
            }
            if (
              snapshot.data &&
              typeof snapshot.data === "object" &&
              obj.data &&
              typeof obj.data === "object"
            ) {
              for (const key of Object.keys(obj.data)) {
                if (!(key in snapshot.data)) {
                  delete obj.data[key];
                }
              }
            }
            this.applyObjectPatch(obj, {
              position: snapshot.position,
              transform: snapshot.transform,
              property: snapshot.property,
              data: snapshot.data,
            });
            effectsService.syncObjectChunkMembership(
              obj,
              touchedChunks,
              previousCoverChunks,
            );
            effectsService.collectObjectChunks(obj, touchedChunks);
            committer.commitUnchoose({
              chunkId: effectsService.resolveObjectChunkId(obj.id),
              objectId: obj.id,
              supraKey,
              choice: choiceOfObject.get(obj.id),
              // 放弃型闭合标志：对象退出活动层且状态回选择前快照；
              // restore 快照供重放/重做/远端还原（实例的本地还原本路径上方已完成）
              discard: true,
              restore: cloneSnapshot(snapshot),
              // 提交边：discard 写回静态图后的实际层位边（实况如何，记录即如何）
              chunks: effectsService.captureLayerEdges(obj.id),
            });
            this.#host.chooseSnapshots.delete(obj.id);
            this.#host.materializedMarks.delete(obj.id);
          }
        }
      } finally {
        if (internalKey !== null) {
          committer.endSupra(internalKey);
        }
      }
    });
    if (touchedChunks.size > 0) {
      boardCore.aomRenderHooks.requestStaticRender([...touchedChunks]);
    }

    for (const objectId of transientObjectIds) {
      boardCore.objectLoaded.delete(objectId);
      this.#host.pendingObjectCreations.delete(objectId);
      boardCore.unsetObjectCoverChunks(objectId);
      boardCore.markObjectRemoved(objectId);
    }
    this.#emitActivity(
      "unchoose",
      objects.map((obj) => obj.id),
    );
  }

  /**
   * 创建并提交一个对象（持板侧原子完成 id 分配、创建、提交与计数上报）
   * @param {string} type - 对象类型名
   * @param {Object} [props={}] - 创建属性（position / transform / property / data，不含 id）
   * @returns {Promise<string>} 新对象的 objectId
   * @throws {ObjectValidationError} 创建参数不符合对象契约时抛出
   */
  async addObject(type, props = {}) {
    const validationIssue = validateObjectProps(type, props);
    if (validationIssue !== null) {
      throw new ObjectValidationError(validationIssue);
    }
    const boardCore = this.#host.boardCore;
    const source = boardCore.hitCommitter.source;
    const counters = boardCore.getObjectIdCounters();
    const pool = new IncrementalIdPool(source, counters[source] ?? 0);
    // 防撞循环：计数可能滞后（远端 ingest 未推进/重开后盘上计数表滞后），
    // 分配后检查对象是否已存在，撞号则续到下一个空位
    let id = pool.allocate();
    while (boardCore.getObjectById(id)) {
      id = pool.allocate();
    }
    this.createObject(type, { ...props, id });
    try {
      // 计数在 commit 的异步让出前上报：并发调用分配时读到已上报的最新计数，避免撞号
      boardCore.reportObjectIdCounter(source, pool.counter);
      await this.#host.commitObjects([id]);
    } catch (error) {
      this.#host.effectsService.removeObjectEffect(id, new Set());
      throw error;
    }
    return id;
  }

  /**
   * 发射本地 AOM 活动事件（ephemeral）
   * @param {"choose"|"unchoose"|"commit"} kind - 事件种类
   * @param {string[]} ids - 对象 id 列表
   * @param {string} [choice] - 命名选择名（choose 事件携带；匿名缺省）
   * @returns {void}
   * @private
   */
  #emitActivity(kind, ids, choice) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    this.#host.boardCore.activityEventBus.emit("activity", {
      kind,
      ids: [...ids],
      source: this.#host.boardCore.hitCommitter.source,
      time: Date.now(),
      ...(choice !== undefined ? { choice } : {}),
    });
  }

  /**
   * 应用远程 AOM 活动事件（ephemeral 通道入口）
   * @param {Object|Object[]} events - 远程活动事件（{kind, ids}）
   * @param {string} source - 来源标识
   * @returns {void}
   */
  applyRemoteActivity(events, source) {
    if (typeof source !== "string" || source === "") return;
    const boardCore = this.#host.boardCore;
    const aom = boardCore.activeObjectManager;
    const list = Array.isArray(events) ? events : [events];
    const changedIds = new Set();
    for (const event of list) {
      const ids = Array.isArray(event?.ids) ? event.ids : [];
      if (ids.length === 0) continue;
      if (event.kind === "choose") {
        aom.applyRemoteChoose(ids, source, event.choice);
      } else if (event.kind === "unchoose" || event.kind === "commit") {
        aom.applyRemoteUnchoose(ids, source);
      }
      for (const id of ids) changedIds.add(id);
    }
    const instances = [...changedIds]
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);
    if (instances.length > 0) {
      aom.requestActiveRender(instances);
    }
    if (changedIds.size > 0) {
      for (const id of changedIds) this.#remoteChoicesDirtyIds.add(id);
      this.#remoteChoicesDirty = true;
      this.flushRemoteChoicesNotification();
    }
  }

  /**
   * 清理某来源的全部远程活动登记（断线清理入口）
   * @param {string} source - 来源标识
   * @returns {string[]} 被清理的对象 id 列表
   */
  clearRemoteActivity(source) {
    const boardCore = this.#host.boardCore;
    const removed = boardCore.activeObjectManager.clearRemoteActive(source);
    const instances = removed
      .map((id) => boardCore.getObjectById(id))
      .filter(Boolean);
    if (instances.length > 0) {
      boardCore.activeObjectManager.requestActiveRender(instances);
    }
    if (removed.length > 0) {
      for (const id of removed) this.#remoteChoicesDirtyIds.add(id);
      this.#remoteChoicesDirty = true;
      this.flushRemoteChoicesNotification();
    }
    return removed;
  }

  /**
   * 标记远程选择装饰待刷新
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  markRemoteChoicesDirty(objectId) {
    this.#remoteChoicesDirty = true;
    this.#remoteChoicesDirtyIds.add(objectId);
  }

  /**
   * 远程活动对象几何变化时标记选择装饰待刷新
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  markRemoteChoicesDirtyIfRemoteActive(objectId) {
    if (!this.#host.boardCore.activeObjectManager.isRemoteActive(objectId)) return;
    this.#remoteChoicesDirty = true;
    this.#remoteChoicesDirtyIds.add(objectId);
  }

  /**
   * 冲刷远程选择变更通知（awareness 缝）
   * @returns {void}
   */
  flushRemoteChoicesNotification() {
    if (!this.#remoteChoicesDirty) return;
    this.#remoteChoicesDirty = false;
    const ids = [...this.#remoteChoicesDirtyIds];
    this.#remoteChoicesDirtyIds.clear();
    this.#host.boardCore.activityEventBus.emit("remote-activity", {
      time: Date.now(),
      ids,
    });
  }
}

export { BoardApiMutationService };
