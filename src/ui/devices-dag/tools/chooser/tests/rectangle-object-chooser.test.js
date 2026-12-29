import { jest } from "@jest/globals";
import { RectangleObjectChooserTool } from "../rectangle-object-chooser.js";
import { Vector } from "../../../../../kernel/utils/math.js";
import { RectangleRange } from "../../../../../kernel/range/index.js";
import { createStateAccess } from "../../../../../test-support/state-fixtures.js";

describe("RectangleObjectChooserTool", () => {
  test("拖拽结束后应通过 RPC 选择与矩形相交的对象并清理拖拽状态", async () => {
    const tool = new RectangleObjectChooserTool();
    const stateAccess = createStateAccess();
    const selectedSummary = {
      id: "1",
      type: "CircleObject",
      position: { x: 10, y: 10 },
      range: new RectangleRange(0, 0, 20, 20),
      boundingBox: new RectangleRange(0, 0, 20, 20),
      property: {},
      data: { radius: 10 },
    };

    const boardApi = {
      hitTest: jest.fn(async () => ["1"]),
      queryObjects: jest.fn(async () => [selectedSummary]),
      addActiveObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };

    const deviceContext = {
      services: { boardApi, viewport: { requestViewportUiRender: jest.fn() } },
      path: "/main/mouse/secondary/tool",
      getNodeState: stateAccess.getState,
      setNodeState: stateAccess.setState,
    };

    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(5, 5) },
          },
        ],
      },
      deviceContext,
    );

    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(40, 40) },
          },
        ],
      },
      deviceContext,
    );

    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(40, 40) },
          },
          {
            type: "end",
            context: {},
          },
        ],
      },
      deviceContext,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(boardApi.hitTest).toHaveBeenCalledWith(
      new RectangleRange(5, 5, 35, 35),
      "intersect",
    );
    expect(boardApi.queryObjects).toHaveBeenCalledWith(["1"])
    expect(boardApi.addActiveObjects).toHaveBeenCalledWith(["1"], { supraKey: undefined });
    expect(stateAccess.getState().objects).toEqual([selectedSummary]);
    expect(stateAccess.getState()).toEqual({
      objects: [selectedSummary],
    });
  });

  test("空框选应通过 discardActiveObjects 清空上一轮选择", async () => {
    const tool = new RectangleObjectChooserTool();
    const previousSummary = {
      id: "1",
      type: "CircleObject",
      position: { x: 100, y: 100 },
      range: new RectangleRange(0, 0, 10, 10),
      boundingBox: new RectangleRange(0, 0, 10, 10),
      property: {},
      data: { radius: 5 },
    };
    const stateAccess = createStateAccess();
    const boardApi = {
      hitTest: jest
        .fn()
        .mockResolvedValueOnce(["1"])
        .mockResolvedValueOnce([]),
      queryObjects: jest.fn(async (ids) =>
        ids.length > 0 ? [previousSummary] : [],
      ),
      addActiveObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };
    const deviceContext = {
      services: {
        boardApi,
        viewport: { requestViewportUiRender: jest.fn() },
      },
      path: "/main/mouse/secondary/tool",
      getNodeState: stateAccess.getState,
      setNodeState: stateAccess.setState,
    };

    // 第一轮真实框选：建立上一轮选择（真相源 _selectedObjects + objects 投影）
    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(95, 95) },
          },
        ],
      },
      deviceContext,
    );
    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(115, 115) },
          },
          {
            type: "end",
            context: {},
          },
        ],
      },
      deviceContext,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tool._selectedObjects).toEqual([previousSummary]);
    expect(stateAccess.getState().objects).toEqual([previousSummary]);

    // 第二轮空框选：未命中任何对象
    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(0, 0) },
          },
        ],
      },
      deviceContext,
    );
    tool.process(
      {
        signals: [
          {
            type: "position",
            context: { value: new Vector(10, 10) },
          },
          {
            type: "end",
            context: {},
          },
        ],
      },
      deviceContext,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(boardApi.discardActiveObjects).toHaveBeenCalledWith(["1"], { supraKey: undefined });
    expect(boardApi.addActiveObjects).toHaveBeenCalledTimes(1);
    expect(tool._selectedObjects).toEqual([]);
    expect(stateAccess.getState().objects).toBeUndefined();
    expect(stateAccess.getState()).toEqual({});
  });

  test("collectUiOverlayEntries 应返回拖拽矩形，不返回选中对象高亮", () => {
    const tool = new RectangleObjectChooserTool();
    const viewport = {
      zoom: 1,
      worldRectToScreenRect(rect, padding = 0) {
        return RectangleRange.from(rect)?.inflate?.(padding);
      },
    };
    const drawRectEntry = jest.fn();

    tool._overlaySelectedObjects = [
      { id: "1", position: { x: 0, y: 0 }, property: {} },
    ];
    tool._overlayDragState = {
      isSelecting: true,
      worldRect: new RectangleRange(0, 0, 20, 30),
    };

    const entries = tool.collectUiOverlayEntries({
      viewport,
      renderer: { drawRectEntry },
    });

    // 只绘制拖拽过程中的选择矩形框，不绘制选中对象高亮（由 modifier 管理）
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual(
      expect.objectContaining({
        source: "rectangle-selection-drag",
        type: "rect",
        geometry: expect.objectContaining({
          worldRect: new RectangleRange(0, 0, 20, 30),
        }),
      }),
    );
  });

  test("异步框选应通过 hitTest/queryObjects 读取 summary-like 条目而不读取 stale board 对象", async () => {
    const tool = new RectangleObjectChooserTool();
    const stateAccess = createStateAccess();
    const selectedSummary = {
      id: "121",
      type: "CircleObject",
      position: { x: 12, y: 12 },
      range: new RectangleRange(-10, -10, 20, 20),
      boundingBox: new RectangleRange(-10, -10, 20, 20),
      property: {},
      data: { radius: 10 },
    };
    const boardApi = {
      hitTest: jest.fn(async () => ["121"]),
      queryObjects: jest.fn(async () => [selectedSummary]),
      addActiveObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };
    const staleBoardObject = {
      id: "121",
      stale: true,
      position: new Vector(999, 999),
      getRange() {
        return new RectangleRange(0, 0, 1, 1);
      },
    };
    const deviceContext = {
      services: {
        board: {
          getObjectById: jest.fn(() => staleBoardObject),
        },
        boardApi,
        viewport: { requestViewportUiRender: jest.fn() },
      },
      path: "/main/mouse/secondary/tool",
      getNodeState: stateAccess.getState,
      setNodeState: stateAccess.setState,
    };

    tool.process(
      {
        signals: [{ type: "position", context: { value: new Vector(0, 0) } }],
      },
      deviceContext,
    );
    tool.process(
      {
        signals: [{ type: "position", context: { value: new Vector(30, 30) } }],
      },
      deviceContext,
    );
    tool.process(
      {
        signals: [
          { type: "position", context: { value: new Vector(30, 30) } },
          { type: "end", context: {} },
        ],
      },
      deviceContext,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(boardApi.hitTest).toHaveBeenCalledWith(
      new RectangleRange(0, 0, 30, 30),
      "intersect",
    );
    expect(boardApi.queryObjects).toHaveBeenCalledWith(["121"])
    expect(boardApi.addActiveObjects).toHaveBeenCalledWith(["121"], { supraKey: undefined });
    expect(stateAccess.getState().objects).toEqual([selectedSummary]);
    expect(deviceContext.services.board.getObjectById).not.toHaveBeenCalled();
    expect(stateAccess.getState()).toEqual({ objects: [selectedSummary] });
  });

  test("拖拽框选广播 selection-region，结束时发送 null", async () => {
    const nowSpy = jest.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1000);
      const tool = new RectangleObjectChooserTool();
      const stateAccess = createStateAccess();
      const sendAwareness = jest.fn();
      const boardApi = {
        hitTest: jest.fn(async () => []),
        queryObjects: jest.fn(async () => []),
        addActiveObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
      };
      const deviceContext = {
        services: {
          boardApi,
          viewport: {
            requestViewportUiRender: jest.fn(),
            sendAwareness,
          },
        },
        path: "/main/mouse/secondary/tool",
        getNodeState: stateAccess.getState,
        setNodeState: stateAccess.setState,
      };

      tool.process(
        {
          signals: [
            { type: "position", context: { value: new Vector(0, 0) } },
          ],
        },
        deviceContext,
      );
      nowSpy.mockReturnValue(1100);
      tool.process(
        {
          signals: [
            { type: "position", context: { value: new Vector(30, 40) } },
          ],
        },
        deviceContext,
      );

      expect(sendAwareness).toHaveBeenLastCalledWith({
        kind: "selection-region",
        worldRect: { left: 0, top: 0, width: 30, height: 40 },
      });

      tool.process(
        {
          signals: [
            { type: "position", context: { value: new Vector(30, 40) } },
            { type: "end", context: {} },
          ],
        },
        deviceContext,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(sendAwareness).toHaveBeenLastCalledWith({
        kind: "selection-region",
        worldRect: null,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("取消框选发送 null 清除远端矩形", () => {
    const tool = new RectangleObjectChooserTool();
    const stateAccess = createStateAccess();
    const sendAwareness = jest.fn();
    const deviceContext = {
      services: {
        boardApi: {
          hitTest: jest.fn(async () => []),
          queryObjects: jest.fn(async () => []),
          addActiveObjects: jest.fn(),
          discardActiveObjects: jest.fn(),
        },
        viewport: {
          requestViewportUiRender: jest.fn(),
          sendAwareness,
        },
      },
      path: "/main/mouse/secondary/tool",
      getNodeState: stateAccess.getState,
      setNodeState: stateAccess.setState,
    };

    tool.process(
      {
        signals: [
          { type: "position", context: { value: new Vector(0, 0) } },
        ],
      },
      deviceContext,
    );
    tool.process(
      {
        signals: [{ type: "cancel", context: {} }],
      },
      deviceContext,
    );

    expect(sendAwareness).toHaveBeenLastCalledWith({
      kind: "selection-region",
      worldRect: null,
    });
  });

  test("未广播过框选矩形时清空不发多余消息", () => {
    const tool = new RectangleObjectChooserTool();
    const sendAwareness = jest.fn();
    const context = {
      services: {
        viewport: { sendAwareness },
      },
      getNodeState: () => ({}),
      setNodeState: jest.fn(),
    };

    tool.clearSelectionRegion(context);
    expect(sendAwareness).not.toHaveBeenCalled();
  });

  test("异步 RPC 模式下 createProcessor 在 end 信号时同步返回 undefined 不触发 DAG 异步校验报错", async () => {
    const tool = new RectangleObjectChooserTool();
    const stateAccess = createStateAccess();
    const selectedSummary = {
      id: "obj-async",
      type: "StrokeObject",
      position: { x: 10, y: 10 },
      range: new RectangleRange(0, 0, 20, 20),
      boundingBox: new RectangleRange(0, 0, 20, 20),
      property: {},
      data: { points: [{ x: 0, y: 0 }] },
    };
    const boardApi = {
      hitTest: jest.fn(async () => ["obj-async"]),
      queryObjects: jest.fn(async () => [selectedSummary]),
      addActiveObjects: jest.fn(async () => ["obj-async"]),
      discardActiveObjects: jest.fn(),
    };
    const context = {
      services: { boardApi, viewport: { requestViewportUiRender: jest.fn() } },
      path: "/viewport/mouse/primary/default/select/first",
      getNodeState: stateAccess.getState,
      setNodeState: stateAccess.setState,
    };

    const processor = tool.createProcessor();
    const completed = new Promise((resolve) => tool.on("action:complete", () => resolve()));

    expect(
      processor({ signals: [{ type: "position", context: { value: new Vector(0, 0) } }] }, context),
    ).toBeUndefined();
    const endReturn = processor(
      {
        signals: [
          { type: "position", context: { value: new Vector(50, 50) } },
          { type: "end", context: {} },
        ],
      },
      context,
    );
    expect(endReturn).toBeUndefined();

    await completed;
    expect(stateAccess.getState().objects).toEqual([selectedSummary]);
  });
});
