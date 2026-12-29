import { jest } from "@jest/globals";

import { handleDebugQuery } from "../debug-helper.js";
import { BoardApi } from "../../kernel/api/board-api.js";
import { BoardCore } from "../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../kernel/board/persistence-adapter.js";
import { logBus } from "../../kernel/utils/log/log-bus.js";

function createBoardCore() {
  return new BoardCore({
    width: 800,
    height: 600,
    aomRenderHooks: createDefaultAomRenderHooks(),
    persistenceAdapter: createDefaultPersistenceAdapter(),
  });
}

function captureDebugEntries() {
  const entries = [];
  const handler = (entry) => {
    if (entry?.logger === "DebugHelper") entries.push(entry);
  };
  logBus.on("DEBUG", handler);
  return {
    entries,
    stop: () => logBus.off("DEBUG", handler),
  };
}

describe("debug-helper", () => {
  test("objectsDetail 应按字符串 id 查到对象而不是报 not found", () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);

    api.createObject("StrokeObject", {
      id: "1",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    api.commitObjects(["1"]);

    const capture = captureDebugEntries();
    try {
      handleDebugQuery(boardCore, "objectsDetail", { objectIds: ["1"] });
    } finally {
      capture.stop();
    }

    const detailEntry = capture.entries.find((entry) =>
      entry.args?.some(
        (arg) => Array.isArray(arg) && arg.length > 0 && arg[0]?.id === "1",
      ),
    );
    expect(detailEntry).toBeDefined();

    const details = detailEntry.args.find(Array.isArray);
    expect(details[0].error).toBeUndefined();
    expect(details[0].type).toBe("StrokeObject");
  });

  test("chunkLoadState 应区分 FULL / TEMP / 写缓冲与空壳", () => {
    const boardCore = createBoardCore();
    const fullChunk = boardCore.getChunkById(1);
    fullChunk.isLoad = true;
    fullChunk.isTempLoad = false;
    boardCore.chunkLoaded.set(1, {
      chunk: fullChunk,
      tempLoadedCount: 0,
      fullLoadedCount: 1,
      loaderStrategy: new Map([["viewer", "full"]]),
    });

    const tempChunk = boardCore.getChunkById(2);
    tempChunk.isLoad = true;
    tempChunk.isTempLoad = true;
    boardCore.chunkLoaded.set(2, {
      chunk: tempChunk,
      tempLoadedCount: 1,
      fullLoadedCount: 0,
      loaderStrategy: new Map([["aom", "temp"]]),
    });

    const writeChunk = boardCore.getChunkById(3);
    writeChunk.isLoad = false;
    writeChunk.isTempLoad = false;
    writeChunk.objectManager = {
      staticGraph: { getNodes: () => ["a/1", "a/2"] },
    };
    boardCore.chunkLoaded.set(3, {
      chunk: writeChunk,
      tempLoadedCount: 0,
      fullLoadedCount: 0,
      loaderStrategy: new Map(),
    });

    const emptyChunk = boardCore.getChunkById(4);
    emptyChunk.isLoad = false;
    emptyChunk.isTempLoad = false;
    boardCore.chunkLoaded.set(4, {
      chunk: emptyChunk,
      tempLoadedCount: 0,
      fullLoadedCount: 0,
      loaderStrategy: new Map(),
    });

    const capture = captureDebugEntries();
    try {
      handleDebugQuery(boardCore, "chunkLoadState");
    } finally {
      capture.stop();
    }

    const chunkEntry = capture.entries.find((entry) =>
      entry.args?.some((arg) => Array.isArray(arg) && arg[0]?.kind),
    );
    expect(chunkEntry).toBeDefined();
    const rows = chunkEntry.args.find(Array.isArray);
    const byId = new Map(rows.map((row) => [row.chunkId, row]));

    expect(byId.get(1)).toMatchObject({
      kind: "FULL",
      isLoad: true,
      isTempLoad: false,
      loaderCount: 1,
    });
    expect(byId.get(2)).toMatchObject({
      kind: "TEMP",
      isLoad: true,
      isTempLoad: true,
      loaderCount: 1,
    });
    expect(byId.get(3)).toMatchObject({
      kind: "WRITE_BUFFER",
      isLoad: false,
      hasGraph: true,
      graphNodes: 2,
    });
    expect(byId.get(4)).toMatchObject({
      kind: "EMPTY",
      isLoad: false,
      hasGraph: false,
      graphNodes: 0,
    });
  });

  test("hitGraph 应输出类 lazygit 字符图", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);

    api.createObject("StrokeObject", {
      id: "1",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    await api.commitObjects(["1"]);

    const capture = captureDebugEntries();
    try {
      handleDebugQuery(boardCore, "hitGraph", {}, api);
    } finally {
      capture.stop();
    }

    const graphEntry = capture.entries.find((entry) =>
      entry.args?.some(
        (arg) => typeof arg === "string" && arg.includes("hitGraph #"),
      ),
    );
    expect(graphEntry).toBeDefined();

    const text = graphEntry.args.find((arg) => typeof arg === "string");
    expect(text).toContain("○ ");
    expect(text).toContain("add-object");
    expect(text).toContain("组：main");
    expect(text).toContain("[组：main（头）, 成员：core, 视图, 写入]");
  });

  test("hitGraph 在缺 BoardApi 时只告警不抛错", () => {
    const boardCore = createBoardCore();
    expect(() => handleDebugQuery(boardCore, "hitGraph")).not.toThrow();
  });

  test("同毫秒内连续多次调试查询不得被 DEBUG 降采样器吞掉", async () => {
    const boardCore = createBoardCore();
    const api = new BoardApi(boardCore);
    api.createObject("StrokeObject", {
      id: "1",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    });
    await api.commitObjects(["1"]);

    const capture = captureDebugEntries();
    try {
      for (let i = 0; i < 10; i++) {
        handleDebugQuery(boardCore, "hitGraph", {}, api);
      }
    } finally {
      capture.stop();
    }

    const graphEntries = capture.entries.filter((entry) =>
      entry.args?.some(
        (arg) => typeof arg === "string" && arg.includes("hitGraph #"),
      ),
    );
    expect(graphEntries).toHaveLength(10);
  });
});
