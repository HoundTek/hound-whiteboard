/**
 * @file 内容寻址对象快照仓库测试
 * @description 验证 SHA-256 内容哈希确定性、键序无关性、篡改拒绝、bounds 摘要与脏集追踪。
 * @module kernel/hit/blob-store-test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  BlobStore,
  sha256Hex,
  isValidBlobHash,
  isValidBlobRef,
  computeBlobHash,
  summarizeSnapshotRef,
  computeStateLeafHash,
} from "../blob-store.js";

describe("BlobStore 与内容寻址原语", () => {
  test("sha256Hex 对标准测试向量产出正确摘要", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("computeBlobHash 与对象键顺序无关（DATA-3）", () => {
    const a = {
      id: "s1",
      type: "StrokeObject",
      position: { x: 10, y: 20 },
      property: { width: 2, color: "#000000" },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 5 }] },
    };
    const b = {
      data: { points: [{ y: 0, x: 0 }, { y: 5, x: 10 }] },
      property: { color: "#000000", width: 2 },
      position: { y: 20, x: 10 },
      type: "StrokeObject",
      id: "s1",
    };

    const hashA = computeBlobHash(a);
    const hashB = computeBlobHash(b);
    expect(isValidBlobHash(hashA)).toBe(true);
    expect(hashA).toBe(hashB);
  });

  test("summarizeSnapshotRef 提取类型与 4 数字世界外包盒", () => {
    const snapshot = {
      id: "s1",
      type: "StrokeObject",
      position: { x: 100, y: 50 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { width: 2, color: "#000000" },
      data: {
        points: [
          { x: 0, y: 0 },
          { x: 30, y: 40 },
        ],
      },
    };

    const ref = summarizeSnapshotRef(snapshot);
    expect(isValidBlobRef(ref)).toBe(true);
    expect(ref.type).toBe("StrokeObject");
    expect(ref.bounds).toEqual({ left: 100, top: 50, width: 30, height: 40 });
  });

  test("BlobStore.put 去重并追踪未落盘脏集，隔离外部突变", () => {
    const store = new BlobStore();
    const snapshot = {
      id: "s1",
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    };

    const ref1 = store.put(snapshot);
    snapshot.position.x = 999;
    const ref2 = store.put({
      id: "s1",
      type: "StrokeObject",
      position: { x: 0, y: 0 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });

    expect(ref2.hash).toBe(ref1.hash);
    expect(store.size).toBe(1);
    expect(store.get(ref1.hash).position.x).toBe(0);
    expect(store.dirtyEntries().map((e) => e.hash)).toEqual([ref1.hash]);

    store.markPersisted([ref1.hash]);
    expect(store.dirtyEntries()).toEqual([]);
  });

  test("putWithHash 拒绝非法或被篡改的快照（DATA-1）", () => {
    const store = new BlobStore();
    const snapshot = { id: "s1", type: "StrokeObject", data: { points: [] } };
    const validHash = computeBlobHash(snapshot);

    expect(() => store.putWithHash("not-a-hash", snapshot)).toThrow();
    expect(() =>
      store.putWithHash(validHash, { ...snapshot, id: "tampered" }),
    ).toThrow();
    expect(store.size).toBe(0);

    expect(store.putWithHash(validHash, snapshot)).toBe(true);
    expect(store.putWithHash(validHash, snapshot)).toBe(false);
    expect(store.size).toBe(1);
  });

  test("loadPersistedEntries 载入有效已落盘快照且不标脏", () => {
    const store = new BlobStore();
    const snapshot = { id: "s1", type: "StrokeObject", data: { points: [] } };
    const hash = computeBlobHash(snapshot);

    const loaded = store.loadPersistedEntries([
      [hash, snapshot],
      ["bad-hash", snapshot],
      [hash, { id: "mismatch" }],
    ]);

    expect(loaded).toBe(1);
    expect(store.has(hash)).toBe(true);
    expect(store.dirtyEntries()).toEqual([]);
  });

  test("computeStateLeafHash 对 objects 与 trash 产出确定性摘要", () => {
    const h = computeBlobHash({ id: "s1" });
    expect(computeStateLeafHash("objects", h)).toBe(
      computeStateLeafHash("objects", h),
    );
    expect(
      computeStateLeafHash("trash", h, [{ chunkId: 1, below: new Set(["a"]), above: [] }]),
    ).toBe(
      computeStateLeafHash("trash", h, [{ chunkId: "1", below: ["a"], above: [] }]),
    );
    expect(computeStateLeafHash("objects", h)).not.toBe(
      computeStateLeafHash("trash", h, []),
    );
  });
});
