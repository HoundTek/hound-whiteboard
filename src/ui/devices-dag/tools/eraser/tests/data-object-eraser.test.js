import { jest } from "@jest/globals";
import { DataObjectEraserTool } from "../data-object-eraser.js";
import { Vector } from "../../../../../kernel/utils/math.js";
import { BoardApi } from "../../../../../kernel/api/board-api.js";
import { BoardCore } from "../../../../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../../../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../../../../kernel/board/persistence-adapter.js";
import { flushMicrotasks } from "../../../../../test-support/worker-mode-fixtures.js";

function createDeviceContext({ board, boardApi, viewport } = {}) {
  const _nodeState = {};
  return {
    path: "/test",
    getNodeState: () => ({ ..._nodeState }),
    setNodeState: (_pathOrId, state) => {
      Object.assign(_nodeState, state);
      return { ..._nodeState };
    },
    services: { board, boardApi, viewport },
  };
}

function positionSignal(x, y) {
  return {
    to: "/test",
    signals: [{ type: "position", context: { value: new Vector(x, y) } }],
  };
}

function createMockBoardApi() {
  let seq = 0;
  return {
    beginEraseSession: jest.fn(async () => ({ sessionId: `s-${++seq}` })),
    appendEraseTrail: jest.fn(async () => ({ affectedIds: [] })),
    commitEraseSession: jest.fn(async () => ({
      modified: [],
      created: [],
      deleted: [],
    })),
    cancelEraseSession: jest.fn(async () => ({ cancelled: true })),
  };
}

describe("DataObjectEraserTool", () => {
  test("拖动时开启原子橡皮会话并把增量轨迹段发往 appendEraseTrail，end 时一次 commitEraseSession", async () => {
    const boardApi = createMockBoardApi();
    const tool = new DataObjectEraserTool({ eraserSize: 20 });
    const context = createDeviceContext({
      board: { idSource: "zhouc_yu" },
      boardApi,
    });

    tool.process(positionSignal(0, 0), context);
    tool.process(positionSignal(10, 5), context);
    tool.process({ to: "/test", signals: [{ type: "end" }] }, context);
    await flushMicrotasks();

    expect(boardApi.beginEraseSession).toHaveBeenCalledTimes(1);
    expect(boardApi.beginEraseSession).toHaveBeenCalledWith({
      source: "zhouc_yu",
      radius: 10,
    });
    expect(boardApi.appendEraseTrail).toHaveBeenCalledTimes(2);
    expect(boardApi.appendEraseTrail).toHaveBeenNthCalledWith(1, {
      sessionId: "s-1",
      points: [{ x: 0, y: 0 }],
      radius: 10,
    });
    expect(boardApi.appendEraseTrail).toHaveBeenNthCalledWith(2, {
      sessionId: "s-1",
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 5 },
      ],
      radius: 10,
    });
    expect(boardApi.commitEraseSession).toHaveBeenCalledTimes(1);
    expect(boardApi.commitEraseSession).toHaveBeenCalledWith({
      sessionId: "s-1",
    });
  });

  test("单击（位置不变）只发送一次单点轨迹", async () => {
    const boardApi = createMockBoardApi();
    const tool = new DataObjectEraserTool();
    const context = createDeviceContext({
      board: { idSource: "test" },
      boardApi,
    });

    tool.process(positionSignal(7, 7), context);
    tool.process(positionSignal(7, 7), context);
    await flushMicrotasks();

    expect(boardApi.appendEraseTrail).toHaveBeenCalledTimes(1);
    expect(boardApi.appendEraseTrail).toHaveBeenCalledWith({
      sessionId: "s-1",
      points: [{ x: 7, y: 7 }],
      radius: 8,
    });
  });

  test("boardApi 缺少橡皮会话方法或缺省时不抛错", () => {
    const tool = new DataObjectEraserTool();

    expect(() => {
      tool.process(positionSignal(0, 0), createDeviceContext({ boardApi: {} }));
      tool.process(positionSignal(1, 1), createDeviceContext({}));
    }).not.toThrow();
  });

  test("cancelGesture 走 cancelEraseSession 回滚草稿，不提交", async () => {
    const boardApi = createMockBoardApi();
    const tool = new DataObjectEraserTool();
    const context = createDeviceContext({
      board: { idSource: "test" },
      boardApi,
    });

    tool.process(positionSignal(0, 0), context);
    tool.cancelGesture({ context });
    await flushMicrotasks();

    expect(boardApi.cancelEraseSession).toHaveBeenCalledTimes(1);
    expect(boardApi.cancelEraseSession).toHaveBeenCalledWith({
      sessionId: "s-1",
    });
    expect(boardApi.commitEraseSession).not.toHaveBeenCalled();
  });

  test("end 后新手势开启独立会话重新携带来源发送", async () => {
    const boardApi = createMockBoardApi();
    const tool = new DataObjectEraserTool();
    const context = createDeviceContext({
      board: { idSource: "test" },
      boardApi,
    });

    tool.process(positionSignal(0, 0), context);
    tool.process({ to: "/test", signals: [{ type: "end" }] }, context);
    tool.process(positionSignal(30, 30), context);
    await flushMicrotasks();

    expect(boardApi.beginEraseSession).toHaveBeenCalledTimes(2);
    expect(boardApi.appendEraseTrail).toHaveBeenCalledTimes(2);
    expect(boardApi.appendEraseTrail).toHaveBeenLastCalledWith({
      sessionId: "s-2",
      points: [{ x: 30, y: 30 }],
      radius: 8,
    });
  });

  test("端到端：手势轨迹经 kernel BoardApi 真实切割 Core 中的笔画", async () => {
    const boardCore = new BoardCore({
      width: 800,
      height: 600,
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const boardApi = new BoardApi(boardCore);

    boardApi.createObject("StrokeObject", {
      id: "s1",
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: {
        points: [
          { x: 0, y: 100 },
          { x: 10, y: 100 },
          { x: 20, y: 100 },
          { x: 30, y: 100 },
          { x: 40, y: 100 },
        ],
      },
    });
    boardApi.commitObjects(["s1"]);

    const tool = new DataObjectEraserTool({ eraserSize: 2 });
    const context = createDeviceContext({
      board: { idSource: "test" },
      boardApi,
    });

    // 轨迹在 x=20 处竖直穿越笔画：阈值 = 1 + 2/2 = 2
    tool.process(positionSignal(20, 95), context);
    tool.process(positionSignal(20, 105), context);
    tool.process({ to: "/test", signals: [{ type: "end" }] }, context);

    await flushMicrotasks();

    const original = boardCore.getObjectById("s1");
    expect(original.data.points).toEqual([
      { x: 0, y: 100 },
      { x: 10, y: 100 },
      { x: 18, y: 100 },
    ]);

    const split = boardCore.getObjectById("test/core/1");
    expect(split).toBeDefined();
    expect(split.data.points).toEqual([
      { x: 22, y: 100 },
      { x: 30, y: 100 },
      { x: 40, y: 100 },
    ]);
  });
});
