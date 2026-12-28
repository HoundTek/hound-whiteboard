/**
 * @file 日志跟随者
 * @description 订阅操作日志增长，合批按「先不可变 blob → 再薄日志段 → 再区块物化索引与轻量 trash 指针 → 元数据分片」顺序落盘。
 * @module kernel/store/journaler
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { summarizeSnapshotRef } from "../hit/blob-store.js";

/**
 * 按键排序的 JSON 序列化（键序无关的内容指纹）
 * @param {*} value - 任意可序列化值
 * @returns {string} 排序后的 JSON 文本
 */
function stringifySorted(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stringifySorted).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stringifySorted(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 创建日志跟随者
 * @param {Object} params - 参数
 * @param {import("../board/board-core.js").BoardCore} params.boardCore - 白板核心
 * @param {ReturnType<import("./session-store.js").createSessionStore>} params.store - 会话存储
 * @param {() => Object} [params.collectMeta] - 附加板元数据收集器
 * @param {(source: string) => boolean} [params.persistStream] - 日志流落盘判定（默认全落）
 * @param {boolean} [params.writeMeta=true] - 是否写本端元数据分片 hit/meta/<source>.json
 * @returns {Object} 跟随者操作面
 *
 * @description
 * 类 Git 落盘顺序：
 * 1. 先落不可变内容寻址快照（hit/blobs/{aa}/{hash}.json），防止崩溃后日志出现悬空引用；
 * 2. 再追加薄操作日志段（hit/logs/{source}/seg-NNNNNN.jsonl）；
 * 3. 再调和区块物化索引（chunks/{chunkId}.json，含 objectHashes）与轻量 trash 指针（trash/{id}.json）；
 * 4. 最后更新 per-source 元数据分片（hit/meta/{source}.json）。
 */
function createJournaler({
  boardCore,
  store,
  collectMeta,
  persistStream,
  writeMeta = true,
}) {
  /** @type {(() => void)|null} 追加事件退订函数 */
  let unsubscribe = null;

  /** @type {Object[]} 待落盘记录队列 */
  let pendingRecords = [];

  /** @type {boolean} 是否已排定微任务 flush */
  let flushScheduled = false;

  /** @type {Promise<void>} flush 串行链 */
  let flushing = Promise.resolve();

  /** @type {{nextSegmentSeqBySource: Map<string, number>, lastTime: number, flushedSources: Set<string>}} */
  let state = {
    nextSegmentSeqBySource: new Map(),
    lastTime: 0,
    flushedSources: new Set(),
  };

  /** @type {Map<string, string>} 已落盘元数据分片的排序指纹 */
  const lastMetaJson = new Map();

  /** @type {Map<string, string>} 已落盘轻量 trash 指针指纹（objectId -> json） */
  const lastTrashSync = new Map();

  /** @type {Map<number, string>} 已落盘区块物化索引指纹 */
  const lastChunkSync = new Map();

  /**
   * 归一化轻量 trash 指针条目（仅含 id、ref 与层位边，不重复存大快照）
   * @param {string} id - 对象 id
   * @param {Object} entry - 内存 trash 条目
   * @returns {{id: string, ref: import("../hit/blob-store.js").ObjectBlobRef, chunks: Array}}
   */
  const normalizeTrashPointer = (id, entry) => {
    const ref =
      entry?.ref ??
      (entry?.data ? boardCore.blobStore.put(entry.data) : null);
    return {
      id,
      ref,
      chunks: (entry?.chunks ?? []).map((c) => ({
        chunkId: String(c.chunkId),
        below: [...(c.below ?? [])],
        above: [...(c.above ?? [])],
      })),
    };
  };

  /**
   * 先落盘所有未持久化的不可变内容寻址快照（hit/blobs/）
   * @returns {Promise<void>}
   * @throws {Error} 任一 blob 写盘失败时抛出
   */
  const reconcileBlobs = async () => {
    const aom = boardCore.activeObjectManager;
    // 确保驻留活对象与 trash 对象的快照均已进入 BlobStore 并登记 objectBlobHashes
    for (const obj of boardCore.getAllObjects()) {
      if (aom?.isRemoteActive?.(obj.id)) continue;
      const data = obj.serialize();
      const ref = boardCore.blobStore.put(data);
      boardCore.setObjectBlobHash(obj.id, ref.hash);
    }
    for (const [, entry] of boardCore.trash) {
      if (entry?.data && !boardCore.blobStore.has(entry.ref?.hash)) {
        const ref = boardCore.blobStore.put(entry.data);
        if (!entry.ref) entry.ref = ref;
      }
    }

    const dirty = boardCore.blobStore.dirtyEntries();
    if (dirty.length === 0) return;

    const persisted = [];
    for (const { hash, data } of dirty) {
      if ((await store.writeBlob(hash, data)) === false) {
        if (persisted.length > 0) boardCore.blobStore.markPersisted(persisted);
        throw new Error(`存储驱动写 blob 失败：${hash}`);
      }
      persisted.push(hash);
    }
    boardCore.blobStore.markPersisted(persisted);
  };

  /**
   * 调和轻量 trash 指针文件（trash/{id}.json）
   * @returns {Promise<void>}
   * @throws {Error} 写入或移除失败时抛出
   */
  const reconcileTrash = async () => {
    const aom = boardCore.activeObjectManager;
    for (const [id, entry] of boardCore.trash) {
      if (aom?.isRemoteActive?.(id)) continue;
      const pointer = normalizeTrashPointer(id, entry);
      if (!pointer.ref) continue;
      const json = JSON.stringify(pointer);
      if (lastTrashSync.get(id) === json) continue;
      if ((await store.writeTrashEntry(pointer)) === false) {
        throw new Error("存储驱动写 trash 条目失败");
      }
      lastTrashSync.set(id, json);
    }

    const removedIds = boardCore.getRemovedObjectIds?.() ?? [];
    const clearedRemovedIds = [];
    for (const id of removedIds) {
      if (aom?.isRemoteActive?.(id)) continue;
      clearedRemovedIds.push(id);
      if (boardCore.trash.has(id)) continue;
      if (lastTrashSync.has(id)) {
        if ((await store.removeTrashObject(id)) === false) {
          throw new Error("存储驱动移除 trash 对象失败");
        }
        lastTrashSync.delete(id);
      }
    }
    boardCore.clearRemovedObjectIds?.(clearedRemovedIds);

    for (const id of [...lastTrashSync.keys()]) {
      if (boardCore.trash.has(id)) continue;
      if (aom?.isRemoteActive?.(id)) continue;
      if ((await store.removeTrashObject(id)) === false) {
        throw new Error("存储驱动移除 trash 对象失败");
      }
      lastTrashSync.delete(id);
    }
  };

  /**
   * 将区块物化索引文件对齐到当前层叠图、覆盖索引、类型与内容哈希状态
   * @returns {Promise<void>}
   * @throws {Error} 区块元数据写入失败时抛出
   */
  const reconcileChunks = async () => {
    for (const { chunk } of boardCore.chunkLoaded.values()) {
      if (!chunk?.objectManager) continue;
      const objectTypes = [];
      const objectCoverIndex = [];
      const objectHashes = [];
      const seenInChunk = new Set();
      const appendObjectIndex = (objectId) => {
        if (seenInChunk.has(objectId)) return;
        seenInChunk.add(objectId);
        const type = boardCore.getObjectType?.(objectId);
        if (typeof type === "string" && type !== "") {
          objectTypes.push([String(objectId), type]);
        }
        const covered = boardCore.getObjectCoverChunks(objectId);
        if (covered?.has(chunk.id)) {
          objectCoverIndex.push([objectId, [...covered].sort((a, b) => a - b)]);
        }
        const hash = boardCore.getObjectBlobHash?.(objectId);
        if (typeof hash === "string" && hash.length > 0) {
          objectHashes.push([String(objectId), hash]);
        }
      };
      for (const objectId of chunk.objectManager.staticGraph.getNodes()) {
        appendObjectIndex(objectId);
      }
      for (const objectId of boardCore.activeObjectManager.queryMemberIds()) {
        if (!chunk.objectManager.staticGraph.hasNode(objectId)) {
          const covered = boardCore.getObjectCoverChunks(objectId);
          if (covered?.has(chunk.id)) {
            appendObjectIndex(objectId);
          }
        }
      }
      const sortPair = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);
      objectTypes.sort(sortPair);
      objectCoverIndex.sort(sortPair);
      objectHashes.sort(sortPair);
      const metadata = {
        tierGraph: chunk.objectManager.staticGraph.toArray(),
        objectCoverIndex,
        objectTypes,
        objectHashes,
      };
      const json = JSON.stringify(metadata);
      if (lastChunkSync.get(chunk.id) === json) continue;
      if ((await store.writeChunkMetadata(chunk.id, metadata)) === false) {
        throw new Error("存储驱动写区块元数据失败");
      }
      lastChunkSync.set(chunk.id, json);
    }
  };

  /** @type {Set<string>} 处于连续写失败状态的日志流来源 */
  const failedSources = new Set();

  /**
   * 元数据分片落盘（hit/meta/<source>.json）
   * @returns {Promise<void>}
   * @throws {Error} 元数据分片写入失败时抛出
   */
  const writeSourceMetas = async () => {
    if (!writeMeta) return;
    const own = boardCore.source;
    const all = collectMeta?.() ?? {};
    for (const source of new Set([own, ...state.flushedSources])) {
      const meta = { lastTime: state.lastTime };
      const coreCounter = all.coreIdCounters?.[source];
      if (Number.isInteger(coreCounter)) {
        meta.coreIdCounters = { [source]: coreCounter };
      }
      const objectCounter = all.objectIdCounters?.[source];
      if (Number.isInteger(objectCounter)) {
        meta.objectIdCounters = { [source]: objectCounter };
      }
      const metaJson = stringifySorted(meta);
      if (metaJson !== lastMetaJson.get(source)) {
        if ((await store.writeSourceMeta(source, meta)) === false) {
          throw new Error("存储驱动写元数据分片失败");
        }
        lastMetaJson.set(source, metaJson);
      }
    }
  };

  /**
   * 执行一轮落盘：先 blobs → 再薄日志段 → 再轻量 trash / 区块物化索引 / 元数据分片
   * @returns {Promise<void>}
   * @throws {Error} 任一阶段写失败时抛出（失败项保留下轮重试）
   */
  const doFlush = async () => {
    /** @type {Error[]} 本轮写失败的明细 */
    const failures = [];

    // 1. 先落不可变 blobs，防止日志段指向磁盘上不存在的哈希
    let blobsReady = true;
    try {
      await reconcileBlobs();
    } catch (error) {
      blobsReady = false;
      failures.push(error instanceof Error ? error : new Error(String(error)));
      console.error(`[journaler] blob 落盘失败，本轮暂缓日志段下轮重试：${error?.message ?? error}`);
    }

    // 2. blobs 就绪后追加薄日志段
    if (blobsReady && pendingRecords.length > 0) {
      const records = pendingRecords;
      pendingRecords = [];
      const bySource = new Map();
      for (const record of records) {
        let group = bySource.get(record.source);
        if (group === undefined) {
          group = [];
          bySource.set(record.source, group);
        }
        group.push(record);
      }
      const retry = [];
      for (const [source, group] of bySource) {
        if (persistStream && !persistStream(source)) continue;
        const seq = state.nextSegmentSeqBySource.get(source) ?? 0;
        try {
          const used = await store.appendSegment(source, seq, group);
          if (used === false) {
            throw new Error("存储驱动写段失败");
          }
          state.nextSegmentSeqBySource.set(source, used + 1);
          state.flushedSources.add(source);
          if (failedSources.delete(source)) {
            console.error(`[journaler] 日志流 ${source} 落盘恢复`);
          }
        } catch (error) {
          retry.push(...group);
          failures.push(error instanceof Error ? error : new Error(String(error)));
          if (!failedSources.has(source)) {
            failedSources.add(source);
            console.error(
              `[journaler] 日志流 ${source} 写段失败，${group.length} 条记录保留下轮重试：${error?.message ?? error}`,
            );
          }
        }
      }
      if (retry.length > 0) {
        pendingRecords = retry.concat(pendingRecords);
      }
      for (const record of records) {
        if (typeof record.time === "number" && record.time > state.lastTime) {
          state.lastTime = record.time;
        }
      }
    }

    // 3. 轻量 trash、区块物化索引与元数据分片各自独立容错
    for (const [label, stage] of [
      ["trash 调和", reconcileTrash],
      ["区块调和", reconcileChunks],
      ["元数据", writeSourceMetas],
    ]) {
      try {
        await stage();
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
        console.error(`[journaler] ${label}失败，下轮重试：${error?.message ?? error}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(failures.map((error) => error.message).join("；"));
    }
  };

  /**
   * 显式排空：等待已排队的落盘完成
   * @returns {Promise<void>}
   */
  const flush = () => {
    const round = flushing.then(doFlush);
    flushing = round.catch(() => {});
    return round;
  };

  /**
   * 微任务合批调度
   * @returns {void}
   */
  const scheduleFlush = () => {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      void flush().catch((error) => {
        console.error(`[journaler] 自动落盘失败：${error?.message ?? error}`);
      });
    });
  };

  return {
    /**
     * 挂接到白板核心
     * @param {Object} [options] - 挂接选项
     * @param {Object<string, number>} [options.nextSegmentSeqBySource={}] - 各源流的下一个可用段序号
     * @param {number} [options.lastTime=0] - 已落盘的最晚时间标记
     * @param {Object[]} [options.knownTrash=[]] - 盘上已有 trash 指针条目
     * @param {Object<string, Object>} [options.knownSourceMeta=null] - 盘上各来源的元数据分片
     * @param {Array<{chunkId: number, tierGraph: Array, objectCoverIndex: Array, objectTypes?: Array, objectHashes?: Array}>} [options.knownChunkMetadata=[]] - 盘上区块物化索引
     * @returns {void}
     */
    attach({
      nextSegmentSeqBySource = {},
      lastTime = 0,
      knownTrash = [],
      knownSourceMeta = null,
      knownChunkMetadata = [],
    } = {}) {
      if (unsubscribe !== null) {
        throw new Error("journaler 已挂接");
      }
      state = {
        nextSegmentSeqBySource: new Map(Object.entries(nextSegmentSeqBySource)),
        lastTime,
        flushedSources: new Set(),
      };
      for (const entry of knownTrash) {
        const id = entry?.id ?? entry?.data?.id;
        if (typeof id !== "string") continue;
        const ref = entry.ref ?? (entry.data ? summarizeSnapshotRef(entry.data) : null);
        if (!ref) continue;
        lastTrashSync.set(
          id,
          JSON.stringify({
            id,
            ref,
            chunks: (entry.chunks ?? []).map((c) => ({
              chunkId: String(c.chunkId),
              below: [...(c.below ?? [])],
              above: [...(c.above ?? [])],
            })),
          }),
        );
      }
      if (knownSourceMeta !== null && typeof knownSourceMeta === "object") {
        lastMetaJson.clear();
        for (const [source, meta] of Object.entries(knownSourceMeta)) {
          lastMetaJson.set(source, stringifySorted(meta));
        }
      }
      for (const metadata of knownChunkMetadata) {
        lastChunkSync.set(
          metadata.chunkId,
          JSON.stringify({
            tierGraph: metadata.tierGraph ?? [],
            objectCoverIndex: metadata.objectCoverIndex ?? [],
            objectTypes: metadata.objectTypes ?? [],
            objectHashes: metadata.objectHashes ?? [],
          }),
        );
      }
      unsubscribe = boardCore.operationLog.onAppend((record) => {
        pendingRecords.push(record);
        scheduleFlush();
      });
    },

    flush,

    async detach() {
      unsubscribe?.();
      unsubscribe = null;
      await flush();
    },

    get pendingCount() {
      return pendingRecords.length;
    },
  };
}

export { createJournaler };
