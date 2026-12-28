/**
 * @file 同步中心裸仓库存储测试
 * @description 验证 HubStore 纯内存与磁盘持久化模式：薄日志去重与水位、缺口过滤、内容寻址防篡改、命中/缺失分流与重启恢复。
 * @module host/sync/tests/hub-store.test
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createAddObjectOperation } from "../../../kernel/hit/operation.js";
import { computeBlobHash } from "../../../kernel/hit/blob-store.js";
import { createHubStore } from "../hub-store.js";

/**
 * 构造测试用薄记录与对应快照
 * @param {string} source - 来源标识
 * @param {number} n - 序号
 * @param {number} time - 时间戳
 * @returns {{record: Object, data: Object, hash: string}}
 */
function makeRecordAndBlob(source, n, time) {
  const data = {
    type: "StrokeObject",
    id: `${source}/${n}`,
    position: { x: n * 10, y: 0 },
    transform: { a: 1, b: 0, c: 0, d: 1 },
    property: { width: 2 },
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  };
  const record = createAddObjectOperation({
    id: `${source}/op-${n}`,
    source,
    time,
    parentId: n > 1 ? `${source}/op-${n - 1}` : null,
    chunkId: "1",
    objectId: data.id,
    data,
  });
  return { record, data, hash: record.payload.ref.hash };
}

describe("HubStore 裸仓库存储", () => {
  test("内存模式：薄日志去重、水位统计、缺口过滤与内容寻址防篡改", () => {
    const store = createHubStore();
    const r1 = makeRecordAndBlob("a", 1, 100);
    const r2 = makeRecordAndBlob("a", 2, 200);
    const r3 = makeRecordAndBlob("b", 1, 150);

    const res1 = store.ingestRecords("board-1", [r1.record, r2.record, r1.record]);
    expect(res1.added).toHaveLength(2);
    expect(res1.missingHashes.sort()).toEqual([r1.hash, r2.hash].sort());
    expect(store.getLastSeen("board-1")).toEqual({ a: 2 });

    // 写入合法 blob 与篡改 blob：篡改项按 DATA-1 静默丢弃
    const tamperedHash = "f".repeat(64);
    expect(
      store.ingestBlobs("board-1", {
        [r1.hash]: r1.data,
        [tamperedHash]: r2.data,
      }),
    ).toBe(1);

    const lookup = store.getBlobs("board-1", [r1.hash, r2.hash, "not-a-hash"]);
    expect(lookup.foundCount).toBe(1);
    expect(lookup.found[r1.hash]).toEqual(r1.data);
    expect(lookup.missing).toEqual([r2.hash]);

    // 补写 b 流后按 lastSeen 过滤缺口
    store.ingestRecords("board-1", [r3.record]);
    expect(store.filterGapRecords("board-1", { a: 1 }).map((r) => r.id)).toEqual([
      "b/op-1",
      "a/op-2",
    ]);
    expect(store.filterGapRecords("board-1").map((r) => r.id)).toEqual([
      "a/op-1",
      "b/op-1",
      "a/op-2",
    ]);
    expect(store.stats("board-1")).toEqual({
      records: 3,
      blobs: 1,
      lastSeen: { a: 2, b: 1 },
    });
  });

  test("磁盘模式（dataDir）：原子落盘类 Git 结构，重启后完整恢复并跳过损坏文件", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hwb-hub-store-"));
    try {
      const r1 = makeRecordAndBlob("dev/a", 1, 100);
      const r2 = makeRecordAndBlob("dev/a", 2, 200);

      const store1 = createHubStore({ dataDir });
      await store1.ensureLoaded("team/board-1");
      store1.ingestRecords("team/board-1", [r1.record, r2.record]);
      store1.ingestBlobs("team/board-1", {
        [r1.hash]: r1.data,
        [r2.hash]: r2.data,
      });
      await store1.close();

      // 注入坏日志行与篡改 blob 文件，验证重启恢复容错
      const boardDir = path.join(dataDir, encodeURIComponent("team/board-1"));
      const logFile = path.join(
        boardDir,
        "hit",
        "logs",
        encodeURIComponent("dev/a"),
        "seg-000000.jsonl",
      );
      await fs.appendFile(logFile, "{broken json line\n", "utf-8");
      const badHash = "e".repeat(64);
      const badBlobDir = path.join(boardDir, "hit", "blobs", "ee");
      await fs.mkdir(badBlobDir, { recursive: true });
      await fs.writeFile(
        path.join(badBlobDir, `${badHash}.json`),
        JSON.stringify({ id: "tampered" }),
        "utf-8",
      );

      // 新建 HubStore 实例重载验证
      const store2 = createHubStore({ dataDir });
      await store2.ensureLoaded("team/board-1");
      expect(store2.stats("team/board-1")).toEqual({
        records: 2,
        blobs: 2,
        lastSeen: { "dev/a": 2 },
      });
      const blobs = store2.getBlobs("team/board-1", [r1.hash, r2.hash, badHash]);
      expect(blobs.foundCount).toBe(2);
      expect(computeBlobHash(blobs.found[r1.hash])).toBe(r1.hash);
      expect(blobs.missing).toEqual([badHash]);
      await store2.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
