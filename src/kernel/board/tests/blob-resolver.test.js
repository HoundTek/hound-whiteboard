/**
 * @file BoardCore 三级 BlobResolver 测试
 * @description 验证 BoardCore 按 L1 内存 → L2 本地盘 → L3 远端解析器顺序按需补齐不可变快照，含哈希防篡改、防回环与 TEMP → FULL 联动。
 * @module kernel/board/tests/blob-resolver.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { jest } from "@jest/globals";
import { BoardCore } from "../board-core.js";
import { createDefaultAomRenderHooks } from "../aom-render-hooks.js";
import { computeBlobHash } from "../../hit/blob-store.js";
import { createJournaler } from "../../store/journaler.js";
import { createMemorySessionFixture } from "./support/memory-session-fixture.js";

/**
 * 构造标准笔画快照
 * @param {string} id - 对象 id
 * @param {number} [x=100] - 横坐标
 * @returns {Object} 序列化对象快照
 */
function makeStrokeSnapshot(id, x = 100) {
  return {
    type: "StrokeObject",
    id,
    position: { x, y: 100 },
    transform: { a: 1, b: 0, c: 0, d: 1 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
  };
}

describe("BoardCore 三级 BlobResolver", () => {
  test("L1 内存命中跳过 L2 与 L3；L2 本地盘命中跳过 L3 且不标脏", async () => {
    const { store, adapter } = createMemorySessionFixture();
    await store.create();
    const s1 = makeStrokeSnapshot("a/1", 10);
    const s2 = makeStrokeSnapshot("a/2", 20);
    const h1 = computeBlobHash(s1);
    const h2 = computeBlobHash(s2);
    await store.writeBlob(h2, s2);

    const loadBlobsSpy = jest.spyOn(adapter, "loadBlobs");
    const remoteResolver = jest.fn(async () => new Map());

    const boardCore = new BoardCore({
      width: 1024,
      height: 1024,
      rootPath: "mem",
      persistenceAdapter: adapter,
      aomRenderHooks: createDefaultAomRenderHooks(),
      blobResolver: remoteResolver,
    });
    boardCore.blobStore.loadPersistedEntries([[h1, s1]]);

    // L1 命中：L2 与 L3 均不调用
    await boardCore.ensureBlobsLoaded([h1]);
    expect(loadBlobsSpy).not.toHaveBeenCalled();
    expect(remoteResolver).not.toHaveBeenCalled();

    // L2 命中：L3 不调用，且读入条目不计入待落盘脏集
    await boardCore.ensureBlobsLoaded([h2]);
    expect(loadBlobsSpy).toHaveBeenCalledWith([h2]);
    expect(remoteResolver).not.toHaveBeenCalled();
    expect(boardCore.blobStore.get(h2)).toEqual(s2);
    expect(boardCore.blobStore.dirtyEntries()).toEqual([]);
  });

  test("L3 远端命中校验内容哈希、丢弃篡改条目并经 Journaler 沉淀到本地盘", async () => {
    const { store, adapter } = createMemorySessionFixture();
    await store.create();
    const validSnap = makeStrokeSnapshot("a/valid", 50);
    const validHash = computeBlobHash(validSnap);
    const tamperedSnap = makeStrokeSnapshot("a/tampered", 99);
    const fakeHash = "a".repeat(64);

    const remoteResolver = jest.fn(async () => ({
      [validHash]: validSnap,
      [fakeHash]: tamperedSnap,
    }));

    const boardCore = new BoardCore({
      width: 1024,
      height: 1024,
      rootPath: "mem",
      persistenceAdapter: adapter,
      aomRenderHooks: createDefaultAomRenderHooks(),
      blobResolver: remoteResolver,
    });
    const journaler = createJournaler({ boardCore, store });
    journaler.attach();

    await boardCore.ensureBlobsLoaded([validHash, fakeHash]);
    expect(remoteResolver).toHaveBeenCalledWith([validHash, fakeHash]);
    expect(boardCore.blobStore.get(validHash)).toEqual(validSnap);
    // 哈希不匹配的篡改快照被 DATA-1 拒绝
    expect(boardCore.blobStore.has(fakeHash)).toBe(false);
    // 远端补齐的合法快照已标脏，flush 后沉淀到本地 hit/blobs/
    expect(boardCore.blobStore.dirtyEntries().map((e) => e.hash)).toEqual([validHash]);

    await journaler.flush();
    await journaler.detach();
    expect(await store.readBlob(validHash)).toEqual(validSnap);

    // 重开后命中 L2 本地盘，不再调用 L3 远端解析器
    const remoteResolver2 = jest.fn(async () => new Map());
    const boardCore2 = new BoardCore({
      width: 1024,
      height: 1024,
      rootPath: "mem",
      persistenceAdapter: adapter,
      aomRenderHooks: createDefaultAomRenderHooks(),
      blobResolver: remoteResolver2,
    });
    await boardCore2.ensureBlobsLoaded([validHash]);
    expect(boardCore2.blobStore.get(validHash)).toEqual(validSnap);
    expect(remoteResolver2).not.toHaveBeenCalled();
  });

  test("remote:false 禁止触发 L3 解析器（回答对端请求时防回环）", async () => {
    const remoteResolver = jest.fn(async () => new Map());
    const boardCore = new BoardCore({
      width: 1024,
      height: 1024,
      blobResolver: remoteResolver,
    });
    const missingHash = "b".repeat(64);

    await boardCore.ensureBlobsLoaded([missingHash], { remote: false });
    expect(remoteResolver).not.toHaveBeenCalled();
  });

  test("内存模式下 TEMP → FULL 区块加载经 L3 BlobResolver 水合对象实例", async () => {
    const snap = makeStrokeSnapshot("a/remote", 100);
    const hash = computeBlobHash(snap);
    const remoteResolver = jest.fn(async (hashes) => {
      const out = new Map();
      if (hashes.includes(hash)) out.set(hash, snap);
      return out;
    });

    const boardCore = new BoardCore({
      width: 1024,
      height: 1024,
      blobResolver: remoteResolver,
    });
    // 仅登记轻量元数据（零载荷）
    boardCore.setObjectBlobHash("a/remote", hash);
    boardCore.setObjectCoverChunks("a/remote", [1]);
    expect(boardCore.getObjectById("a/remote")).toBeUndefined();

    const chunk1 = boardCore.getChunkById(1);
    const loader = await boardCore.loadChunksAndWaitComplete([chunk1], "test-viewport");
    try {
      expect(remoteResolver).toHaveBeenCalledTimes(1);
      expect(remoteResolver).toHaveBeenCalledWith([hash]);
      const obj = boardCore.getObjectById("a/remote");
      expect(obj).toBeDefined();
      expect(obj.position).toEqual({ x: 100, y: 100 });
    } finally {
      loader.destroy(0);
    }
  });
});
