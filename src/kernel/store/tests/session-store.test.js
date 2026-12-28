/**
 * @file 会话存储测试
 * @description 验证类 Git 会话存储布局：骨架创建幂等、board.json 无格式版本、不可变 blob 读写、轻量 trash 指针、区块物化索引、per-source 日志段与元数据分片。
 * @module kernel/store/tests/session-store.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { computeBlobHash, summarizeSnapshotRef } from "../../hit/blob-store.js";
import { createMemorySessionFixture } from "../../board/tests/support/memory-session-fixture.js";

/**
 * 装配 memory 驱动绑定的会话存储
 * @returns {Object} 会话存储
 */
function setup() {
  const { store } = createMemorySessionFixture();
  return store;
}

describe("SessionStore", () => {
  test("create 建立类 Git 目录骨架与 board.json，重复创建不覆盖已有配置", async () => {
    const { store, driver } = createMemorySessionFixture();
    expect(await store.exists()).toBe(false);
    expect(await store.create({ boardName: "白板" })).toBe(true);
    expect(await store.exists()).toBe(true);
    const meta = await store.readMeta();
    expect(meta.boardName).toBe("白板");
    expect(meta.formatVersion).toBeUndefined();
    expect(await driver.exists("objects")).toBe(false);

    await store.writeMeta({ boardName: "改名", lastTime: 42 });
    expect(await store.create({ boardName: "覆盖" })).toBe(true);
    expect((await store.readMeta()).boardName).toBe("改名");
  });

  test("内容寻址 blob 写入、去重与全量读回（hit/blobs/{aa}/{hash}.json）", async () => {
    const { store, driver } = createMemorySessionFixture();
    await store.create();
    const s1 = { id: "demo/1", type: "StrokeObject", data: { points: [] } };
    const s2 = { id: "test/core/2", type: "CircleObject" };
    const h1 = computeBlobHash(s1);
    const h2 = computeBlobHash(s2);

    expect(await store.writeBlob(h1, s1)).toBe(true);
    expect(await store.writeBlob(h1, s1)).toBe(true);
    expect(await store.writeBlob(h2, s2)).toBe(true);
    expect(await driver.exists(`hit/blobs/${h1.slice(0, 2)}/${h1}.json`)).toBe(true);

    const blobs = new Map(await store.readAllBlobs());
    expect(blobs.size).toBe(2);
    expect(blobs.get(h1)).toEqual(s1);
    expect(blobs.get(h2)).toEqual(s2);
  });

  test("非法 blob 参数写入被拒绝", async () => {
    const store = setup();
    await store.create();
    expect(await store.writeBlob("not-a-hash", { id: "1" })).toBe(false);
    expect(await store.writeBlob("a".repeat(64), null)).toBe(false);
  });

  test("loadAll 通过 chunks#objectHashes 还原对象，includeObjects:false 跳过水合", async () => {
    const store = setup();
    await store.create();
    const s1 = {
      id: "demo/1",
      type: "StrokeObject",
      data: { points: [{ x: 0, y: 0 }] },
    };
    const s2 = { id: "demo/2", type: "CircleObject" };
    const h1 = computeBlobHash(s1);
    const h2 = computeBlobHash(s2);
    await store.writeBlob(h1, s1);
    await store.writeBlob(h2, s2);
    await store.writeChunkMetadata(1, {
      tierGraph: [["demo/1", []], ["demo/2", []]],
      objectCoverIndex: [["demo/1", [1]], ["demo/2", [1]]],
      objectTypes: [["demo/1", "StrokeObject"], ["demo/2", "CircleObject"]],
      objectHashes: [["demo/1", h1], ["demo/2", h2]],
    });

    const full = await store.loadAll();
    expect(full.blobs).toHaveLength(2);
    expect(full.objects.map((o) => o.id).sort()).toEqual(["demo/1", "demo/2"]);
    expect(full.objectIndex).toBeNull();

    const lazy = await store.loadAll({ includeObjects: false });
    expect(lazy.objects).toEqual([]);
    expect(lazy.blobs).toEqual([]);
    const index = await store.readObjectTypeIndex();
    expect(index).toHaveLength(2);
    expect(index.find((entry) => entry.id === "demo/1")).toEqual({
      id: "demo/1",
      type: "StrokeObject",
    });
  });

  test("轻量 trash 指针写入、读回与幂等移除", async () => {
    const store = setup();
    await store.create();
    const s2 = { id: "demo/2", type: "StrokeObject" };
    const ref2 = summarizeSnapshotRef(s2);
    await store.writeTrashEntry({
      id: "demo/2",
      ref: ref2,
      chunks: [{ chunkId: "1", below: ["demo/1"], above: [] }],
    });

    const trash = await store.readAllTrash();
    expect(trash).toHaveLength(1);
    expect(trash[0].id).toBe("demo/2");
    expect(trash[0].ref.hash).toBe(ref2.hash);
    expect(trash[0].data).toBeUndefined();
    expect(trash[0].chunks[0].below).toEqual(["demo/1"]);

    expect(await store.removeTrashObject("demo/2")).toBe(true);
    expect(await store.removeTrashObject("demo/404")).toBe(true);
    expect(await store.readAllTrash()).toHaveLength(0);
  });

  test("区块元数据写入与全量读回（含 objectHashes）", async () => {
    const store = setup();
    await store.create();
    const hash = computeBlobHash({ id: "a", type: "StrokeObject" });
    await store.writeChunkMetadata(1, {
      tierGraph: [["a", ["b"]]],
      objectCoverIndex: [["a", [1]]],
      objectTypes: [["a", "StrokeObject"]],
      objectHashes: [["a", hash]],
    });
    await store.writeChunkMetadata(2, { tierGraph: [], objectCoverIndex: [] });
    const list = await store.readAllChunkMetadata();
    expect(list).toHaveLength(2);
    const chunk1 = list.find((c) => c.chunkId === 1);
    expect(chunk1.tierGraph).toEqual([["a", ["b"]]]);
    expect(chunk1.objectCoverIndex).toEqual([["a", [1]]]);
    expect(chunk1.objectTypes).toEqual([["a", "StrokeObject"]]);
    expect(chunk1.objectHashes).toEqual([["a", hash]]);
    const chunk2 = list.find((c) => c.chunkId === 2);
    expect(chunk2.objectTypes).toEqual([]);
    expect(chunk2.objectHashes).toEqual([]);
  });

  test("日志段追加与全量读取（hit/logs/{source}/seg-NNNNNN.jsonl）", async () => {
    const store = setup();
    await store.create();

    const empty = await store.readAllRecords();
    expect(empty.records).toEqual([]);
    expect(empty.nextSegmentSeqBySource).toEqual({});

    await store.appendSegment("a", 0, [
      { id: "a/op-1", type: "add-object", source: "a" },
      { id: "a/op-2", type: "modify-object", source: "a" },
    ]);
    await store.appendSegment("a", 1, [
      { id: "a/op-3", type: "delete-object", source: "a" },
    ]);

    const { records, nextSegmentSeqBySource } = await store.readAllRecords();
    expect(records.map((r) => r.id)).toEqual(["a/op-1", "a/op-2", "a/op-3"]);
    expect(nextSegmentSeqBySource).toEqual({ a: 2 });
  });

  test("空段不落成文件；非法来源、段序号与记录被拒绝", async () => {
    const store = setup();
    await store.create();
    expect(await store.appendSegment("a", 0, [])).toBe(0);
    expect((await store.readAllRecords()).nextSegmentSeqBySource).toEqual({});
    expect(await store.appendSegment("", 0, [{ id: "x" }])).toBe(false);
    expect(await store.appendSegment("a", -1, [{ id: "x" }])).toBe(false);
    expect(await store.appendSegment("a", 0, null)).toBe(false);
  });

  test("段内损坏行被跳过，合法行保留", async () => {
    const { store, driver: d } = createMemorySessionFixture();
    await store.create();
    await d.write(
      "hit/logs/a/seg-000000.jsonl",
      '{"id":"a/op-1","source":"a"}\n{bad json\n{"id":"a/op-2","source":"a"}\n',
    );
    const { records } = await store.readAllRecords();
    expect(records.map((r) => r.id)).toEqual(["a/op-1", "a/op-2"]);
  });

  test("多流归并：按来源分组定序并按 id 去重", async () => {
    const { store, driver: d } = createMemorySessionFixture();
    await store.create();
    await store.appendSegment("a", 0, [
      { id: "a/op-1", source: "a", time: 1 },
      { id: "a/op-2", source: "a", time: 3 },
    ]);
    await store.appendSegment("a", 1, [
      { id: "a/op-2", source: "a", time: 3 },
      { id: "a/op-3", source: "a", time: 4 },
    ]);
    await store.appendSegment("c", 0, [{ id: "c/op-1", source: "c", time: 5 }]);
    // hit/logs/ 下的散文件（非流目录）一律不读
    await d.write("hit/logs/seg-000000.jsonl", '{"id":"x/op-1","source":"x"}\n');

    const { records, nextSegmentSeqBySource } = await store.readAllRecords();
    expect(records.map((r) => r.id)).toEqual([
      "a/op-1",
      "a/op-2",
      "a/op-3",
      "c/op-1",
    ]);
    expect(nextSegmentSeqBySource).toEqual({ a: 2, c: 1 });
  });

  test("段序号自愈：期望序号被占用时递增到空位并返回实际序号", async () => {
    const store = setup();
    await store.create();
    await store.appendSegment("a", 0, [{ id: "a/op-1", source: "a" }]);
    const used = await store.appendSegment("a", 0, [
      { id: "a/op-2", source: "a" },
    ]);
    expect(used).toBe(1);
    const { records } = await store.readAllRecords();
    expect(records.map((r) => r.id)).toEqual(["a/op-1", "a/op-2"]);
  });

  test("blob 与 trash 文件原子写：盘上无临时文件残留", async () => {
    const { store, driver: d } = createMemorySessionFixture();
    await store.create();
    const s1 = { id: "a/1", type: "StrokeObject" };
    const h1 = computeBlobHash(s1);
    await store.writeBlob(h1, s1);
    await store.writeTrashEntry({
      id: "a/2",
      ref: summarizeSnapshotRef({ id: "a/2", type: "StrokeObject" }),
      chunks: [],
    });
    for (const dir of [`hit/blobs/${h1.slice(0, 2)}`, "trash"]) {
      const names = (await d.ls(dir)).map((e) => e.name);
      expect(names.every((n) => !n.startsWith(".tmp-"))).toBe(true);
    }
    expect(new Map(await store.readAllBlobs()).has(h1)).toBe(true);
    expect((await store.readAllTrash()).map((e) => e.id)).toEqual(["a/2"]);
  });

  test("per-source 元数据分片：写入读回与 loadAll 归并（hit/meta/{source}.json）", async () => {
    const store = setup();
    await store.create();
    await store.writeSourceMeta("a", {
      lastTime: 10,
      coreIdCounters: { a: 3 },
    });
    await store.writeSourceMeta("b", {
      lastTime: 20,
      objectIdCounters: { b: 5 },
    });
    await store.writeMeta({
      boardConfig: { width: 800, height: 600 },
      lastTime: 5,
      coreIdCounters: { legacy: 1 },
    });

    const session = await store.loadAll();
    expect(session.sourceMeta.a.coreIdCounters).toEqual({ a: 3 });
    expect(session.meta.lastTime).toBe(20);
    expect(session.meta.coreIdCounters).toEqual({ legacy: 1, a: 3 });
    expect(session.meta.objectIdCounters).toEqual({ b: 5 });
    expect(session.meta.boardConfig).toEqual({ width: 800, height: 600 });
  });

  test("损坏的来源分片被跳过", async () => {
    const { store, driver: d } = createMemorySessionFixture();
    await store.create();
    await store.writeSourceMeta("a", { lastTime: 10 });
    await d.write("hit/meta/bad.json", "{oops");
    await d.write("hit/meta/.tmp-leftover", "{}");
    const sourceMeta = await store.readAllSourceMeta();
    expect(Object.keys(sourceMeta)).toEqual(["a"]);
  });
});
