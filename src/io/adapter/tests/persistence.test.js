/**
 * @file 持久化适配器测试
 * @description 验证区块元数据与内容寻址 blob（hit/blobs/{aa}/{hash}.json）的读写、容错与边界校验。
 * @module io/adapter/tests/persistence.test
 * @author Zhou Chenyu
 */

import { createMemoryDriver } from "../../driver/memory.js";
import { createPersistenceAdapter } from "../persistence.js";
import { computeBlobHash } from "../../../kernel/hit/blob-store.js";

const ROOT_ID = "root-1";

function setup() {
  const driver = createMemoryDriver({ rootId: ROOT_ID });
  const adapter = createPersistenceAdapter({ driver, rootId: ROOT_ID });
  return { driver, adapter };
}

describe("createPersistenceAdapter", () => {
  test("save/load 区块元数据往返（含 objectHashes）", async () => {
    const { adapter } = setup();
    const hash = computeBlobHash({ id: "dev-x/core/1", type: "StrokeObject" });
    const metadata = {
      tierGraph: [{ id: 1, kind: "tier" }],
      objectCoverIndex: [{ id: 2 }],
      objectTypes: [["dev-x/core/1", "StrokeObject"]],
      objectHashes: [["dev-x/core/1", hash]],
    };

    expect(await adapter.saveChunkMetadata(0, metadata)).toBe(true);

    const loaded = await adapter.loadChunkMetadata(0);
    expect(loaded.tierGraph).toEqual(metadata.tierGraph);
    expect(loaded.objectCoverIndex).toEqual(metadata.objectCoverIndex);
    expect(loaded.objectTypes).toEqual(metadata.objectTypes);
    expect(loaded.objectHashes).toEqual(metadata.objectHashes);
  });

  test("缺失的区块元数据返回空结构", async () => {
    const { adapter } = setup();
    const loaded = await adapter.loadChunkMetadata(99);
    expect(loaded).toEqual({
      tierGraph: [],
      objectCoverIndex: [],
      objectTypes: [],
      objectHashes: [],
    });
  });

  test("非法 chunkId 被拒绝", async () => {
    const { adapter } = setup();
    expect(await adapter.loadChunkMetadata(1.5)).toEqual({
      tierGraph: [],
      objectCoverIndex: [],
      objectTypes: [],
      objectHashes: [],
    });
    expect(await adapter.saveChunkMetadata("0", { tierGraph: [] })).toBe(false);
  });

  test("损坏的元数据文件返回空结构", async () => {
    const { driver, adapter } = setup();
    await driver.write(ROOT_ID, "chunks/0.json", "{broken");
    const loaded = await adapter.loadChunkMetadata(0);
    expect(loaded).toEqual({
      tierGraph: [],
      objectCoverIndex: [],
      objectTypes: [],
      objectHashes: [],
    });
  });

  test("saveBlobs/loadBlobs 批量往返与二级分桶路径", async () => {
    const { driver, adapter } = setup();
    const s1 = { id: "dev-x/core/1", type: "StrokeObject", points: [1, 2, 3] };
    const s2 = { id: "dev-x/core/2", type: "Container", children: [] };
    const h1 = computeBlobHash(s1);
    const h2 = computeBlobHash(s2);

    expect(
      await adapter.saveBlobs([
        { hash: h1, data: s1 },
        { hash: h2, data: s2 },
      ]),
    ).toBe(true);

    const raw = await driver.read(
      ROOT_ID,
      `hit/blobs/${h1.slice(0, 2)}/${h1}.json`,
    );
    expect(JSON.parse(raw).points).toEqual([1, 2, 3]);

    const loaded = await adapter.loadBlobs([h1, h2]);
    expect(loaded.size).toBe(2);
    expect(loaded.get(h1).points).toEqual([1, 2, 3]);
    expect(loaded.get(h2).type).toBe("Container");
  });

  test("loadBlobs 跳过缺失与损坏的 blob 文件", async () => {
    const { driver, adapter } = setup();
    const s1 = { id: "dev-x/core/1", type: "X" };
    const h1 = computeBlobHash(s1);
    const missing = "0".repeat(64);
    const corrupt = "f".repeat(64);
    await adapter.saveBlobs([{ hash: h1, data: s1 }]);
    await driver.write(ROOT_ID, `hit/blobs/ff/${corrupt}.json`, "{oops");

    const loaded = await adapter.loadBlobs([h1, missing, corrupt]);
    expect([...loaded.keys()]).toEqual([h1]);
  });

  test("非法 blob 哈希显式抛错", async () => {
    const { adapter } = setup();
    await expect(adapter.loadBlobs(["not-a-hash"])).rejects.toThrow(TypeError);
    await expect(
      adapter.saveBlobs([{ hash: "bad", data: { id: "x" } }]),
    ).rejects.toThrow(TypeError);
  });

  test("非数组参数返回安全值", async () => {
    const { adapter } = setup();
    expect(await adapter.loadBlobs(null)).toEqual(new Map());
    expect(await adapter.saveBlobs("nope")).toBe(false);
  });
});
