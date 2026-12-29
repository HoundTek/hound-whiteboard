import { jest } from "@jest/globals";
import { Vector } from "../../../../../kernel/utils/math.js";
import { RectangleRange } from "../../../../../kernel/range/rectangle.js";
import { CommonObjectModifierTool } from "../common-object-modifier.js";
import { DragGestureProcessor } from "../gesture/drag-processor.js";
import { SIGNAL_TYPES } from "../../../dag-core/signal-types.js";

/**
 * 构造包含 AOM 的测试上下文
 * @description
 * modifier 持有对象的唯一真相源是 `_overlayModifiedObjects`，
 * 因此上下文构造后通过 `receiveHandoffObjects` 把对象桥接给工具，
 * 模拟 handoff 流程中 first → second 的对象传递。
 * @param {CommonObjectModifierTool} tool - 被测修改工具
 * @param {Array|Object} objects - 测试对象（或对象数组）
 * @param {Object} [extra={}] - 额外的 services 属性（如 viewport、boardApi）
 * @returns {{ services: Object }} 可用于 tool.process 的 DAG 上下文
 */
function aomCtx(tool, objects, extra = {}) {
  const normalized = Array.isArray(objects) ? objects : [objects];
  const _nodeState = {};
  const context = {
    path: "/test",
    getNodeState: () => ({ ..._nodeState }),
    setNodeState: (_pathOrId, state) => {
      Object.assign(_nodeState, state);
      return { ..._nodeState };
    },
    state: _nodeState,
    services: {
      board: {
        activeObjectManager: {
          activeObjectIndex: new Map(
            normalized.filter((o) => o && o.id != null).map((o) => [o.id, o]),
          ),
        },
      },
      ...extra,
    },
  };
  tool.receiveHandoffObjects(normalized.filter(Boolean), context);
  return context;
}

describe("CommonObjectModifierTool", () => {
  test("缺少 processor 时构造应抛错", () => {
    expect(() => new CommonObjectModifierTool()).toThrow(
      "GestureBasedObjectModifierTool requires an explicit `processor` option.",
    );
  });

  test("首个 position 应启动手势，对象不动，第二个 position 才应用位移", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 首个 position (15, 23)：锚点 = 光标位置，dx=0 → 对象不动
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 15, y: 23 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(10, 20));

    // 第二个 position (17, 23)：dx = 17-15 = 2, dy = 23-23 = 0 → (12, 20)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 17, y: 23 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(12, 20));
    // 首次 position 抓快照，后续 position 不抓
    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);
    expect(viewport.renderer.invalidateActiveObjects).toHaveBeenCalledTimes(2);
  });

  test("后续 position 信号应继续以锚点为基准计算位移", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 首个 position (15, 23) → 启动，对象不动
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 15, y: 23 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(10, 20));

    // 第二个 position (17, 23) → dx=2, dy=0 → (12, 20)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 17, y: 23 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(12, 20));

    // 第三个 position (22, 28) → dx=22-15=7, dy=28-23=5 → (17, 25)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 22, y: 28 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(17, 25));
  });

  test("end 信号结束手势后新一轮手势应有新锚点", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 第一轮手势
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
      },
      aomCtx(tool, object),
    );
    // 锚点=(12,20)，dx=0 → (10, 20)
    expect(object.position).toEqual(new Vector(10, 20));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 16, y: 22 } } }],
      },
      aomCtx(tool, object),
    );
    // dx=16-12=4, dy=22-20=2 → (14, 22)
    expect(object.position).toEqual(new Vector(14, 22));

    // end 信号
    tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));
    expect(object.position).toEqual(new Vector(14, 22));

    // end 后新一轮手势：锚点从新光标位置开始
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 20, y: 22 } } }],
      },
      aomCtx(tool, object),
    );
    // 新锚点=(20,22)，新的 initPos={(14,22)}，dx=0 → (14, 22)
    expect(object.position).toEqual(new Vector(14, 22));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 25, y: 22 } } }],
      },
      aomCtx(tool, object),
    );
    // dx=25-20=5, dy=0 → (19, 22)
    expect(object.position).toEqual(new Vector(19, 22));
  });

  test("success 信号应通过 commitObjects 提交对象并卸载", () => {
    const object = {
      id: "7",
      position: new Vector(5, 5),
    };

    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };
    const mockDag = {
      unmount: jest.fn(),
    };
    let nodeState = {};
    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    function makeCtx() {
      return {
        path: "/viewport/mouse/primary/tool/tool",
        getNodeState: () => ({ ...nodeState }),
        setNodeState: (_path, nextState) => {
          nodeState = nextState ?? {};
          return nodeState;
        },
        services: { boardApi },
        dag: mockDag,
      };
    }

    tool.receiveHandoffObjects([object], makeCtx());

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 7, y: 5 } } }],
      },
      makeCtx(),
    );
    expect(object.position).toEqual(new Vector(5, 5));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 10, y: 6 } } }],
      },
      makeCtx(),
    );
    expect(object.position).toEqual(new Vector(8, 6));

    const result = tool.process(
      {
        signals: [{ type: SIGNAL_TYPES.SUCCESS, context: {} }],
      },
      makeCtx(),
    );

    expect(result).toBeUndefined();
    expect(object.position).toEqual(new Vector(8, 6));
    expect(boardApi.commitObjects).toHaveBeenCalledWith(["7"], { supraKey: undefined });
    expect(mockDag.unmount).toHaveBeenCalledWith(
      "/viewport/mouse/primary/tool/tool",
    );
    expect(nodeState.objects).toBeUndefined();
  });

  test("success 提交被拒绝时上报错误且不产生未处理拒绝", async () => {
    const object = {
      id: "8",
      position: new Vector(5, 5),
    };
    const commitError = new Error("commit failed");
    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(() => Promise.reject(commitError)),
      discardActiveObjects: jest.fn(),
    };
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => { });
    let nodeState = {};
    const context = {
      path: "/viewport/mouse/primary/tool/tool",
      getNodeState: () => ({ ...nodeState }),
      setNodeState: (_path, nextState) => {
        nodeState = nextState ?? {};
        return nodeState;
      },
      services: { boardApi },
      dag: { unmount: jest.fn() },
    };
    const tool = new CommonObjectModifierTool({
      processor: new DragGestureProcessor(),
    });

    try {
      tool.receiveHandoffObjects([object], context);
      tool.process(
        { signals: [{ type: SIGNAL_TYPES.SUCCESS, context: {} }] },
        context,
      );
      await Promise.resolve();
      expect(consoleError).toHaveBeenCalledWith(
        "[Modifier] Failed to commit objects:",
        commitError,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test("显式提供 boardApi 时应通过 modifyObject 更新位置并在 success 后提交", () => {
    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
    const object = {
      id: "501",
      position: new Vector(10, 20),
      data: { radius: 5 },
    };
    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };
    const modifySpy = boardApi.modifyObject;
    const commitSpy = boardApi.commitObjects;
    const mockDag = { unmount: jest.fn() };
    const viewport = { requestViewportUiRender: jest.fn() };
    let nodeState = {};
    const context = {
      services: { boardApi, viewport },
      dag: mockDag,
      path: "/viewport/mouse/primary/tool/tool",
      getNodeState() {
        return nodeState;
      },
      setNodeState(path, nextState) {
        nodeState = nextState ?? {};
        return nodeState;
      },
    };

    tool.receiveHandoffObjects([object], context);

    expect(object.position).toEqual(new Vector(10, 20));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }],
      },
      context,
    );
    expect(object.position).toEqual(new Vector(10, 20));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 13, y: 24 } } }],
      },
      context,
    );
    expect(object.position).toEqual(new Vector(13, 24));
    expect(modifySpy).toHaveBeenCalledWith("501", {
      position: { x: 13, y: 24 },
    });

    tool.process(
      {
        signals: [{ type: SIGNAL_TYPES.SUCCESS, context: {} }],
      },
      context,
    );

    expect(commitSpy).toHaveBeenCalledWith(["501"], { supraKey: undefined });
    expect(mockDag.unmount).toHaveBeenCalledWith(
      "/viewport/mouse/primary/tool/tool",
    );
    expect(nodeState.objects).toBeUndefined();
    expect(viewport.requestViewportUiRender).toHaveBeenCalled();
  });

  test("显式提供 boardApi 时应支持 summary-like 上下文对象完成准入与位移", () => {
    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(),
      discardActiveObjects: jest.fn(),
    };
    const summaryLikeObject = {
      id: "502",
      type: "CircleObject",
      position: { x: 30, y: 40 },
      range: new RectangleRange(-5, -5, 10, 10),
      boundingBox: new RectangleRange(-5, -5, 10, 10),
      property: {},
      data: { radius: 5 },
    };
    const _nodeState = {};
    const context = {
      path: "/test",
      getNodeState: () => ({ ..._nodeState }),
      setNodeState: (_pathOrId, state) => {
        Object.assign(_nodeState, state);
        return { ..._nodeState };
      },
      services: {
        boardApi,
        viewport: { requestViewportUiRender: jest.fn() },
      },
    };

    tool.receiveHandoffObjects([summaryLikeObject], context);

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 30, y: 40 } } }],
      },
      context,
    );
    expect(summaryLikeObject.position).toEqual(new Vector(30, 40));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 34, y: 43 } } }],
      },
      context,
    );

    expect(summaryLikeObject.position).toEqual(new Vector(34, 43));
    expect(boardApi.modifyObject).toHaveBeenCalledWith("502", {
      position: { x: 34, y: 43 },
    });
  });

  test("显式提供 RPC boardApi 时不应读取本地 stale activeObjectIndex", () => {
    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
    const summaryLikeObject = {
      id: "503",
      type: "CircleObject",
      position: { x: 30, y: 40 },
      range: new RectangleRange(-5, -5, 10, 10),
      boundingBox: new RectangleRange(-5, -5, 10, 10),
      property: {},
      data: { radius: 5 },
    };
    const _nodeState_inline = {};
    const modifyObject = jest.fn();
    const context = {
      path: "/test",
      getNodeState: () => ({ ..._nodeState_inline }),
      setNodeState: (_pathOrId, state) => {
        Object.assign(_nodeState_inline, state);
        return { ..._nodeState_inline };
      },
      services: {
        board: {
          activeObjectManager: {
            activeObjectIndex: new Map(),
          },
        },
        boardApi: {
          modifyObject,
          commitObjects: jest.fn(),
          discardActiveObjects: jest.fn(),
        },
        viewport: { requestViewportUiRender: jest.fn() },
      },
    };

    tool.receiveHandoffObjects([summaryLikeObject], context);

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 30, y: 40 } } }],
      },
      context,
    );
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 34, y: 43 } } }],
      },
      context,
    );

    expect(summaryLikeObject.position).toEqual(new Vector(34, 43));
    expect(modifyObject).toHaveBeenCalledWith("503", {
      position: { x: 34, y: 43 },
    });
  });

  test("不传 position 信号时应保持原状态", () => {
    const object = {
      id: "1",
      position: new Vector(5, 5),
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
    tool.process({ signals: [] }, aomCtx(tool, object, { viewport: {} }));

    expect(object.position).toEqual(new Vector(5, 5));
  });

  test("首个 position 在合矩形内应启动手势（对象暂不动），后续才应用位移", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
      getRange: () => new RectangleRange(0, 0, 50, 30),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 首个 position (35, 35) 在 world rect (10..60, 20..50) 内 → 启动手势
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 35, y: 35 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    // 锚点=(35,35)，initPos=(10,20)，dx=0 → 对象不动
    expect(object.position).toEqual(new Vector(10, 20));
    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);
    expect(viewport.renderer.invalidateActiveObjects).toHaveBeenCalledTimes(1);

    // 第二个 position (40, 40) → dx=5, dy=5 → (15, 25)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 40, y: 40 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(15, 25));
  });

  test("首个 position 不在合矩形内时应拒绝手势", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
      getRange: () => new RectangleRange(0, 0, 50, 30),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
    // position (100, 200) 远在合矩形外
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 100, y: 200 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );

    expect(object.position).toEqual(new Vector(10, 20));
    expect(viewport.renderer.captureObjectSnapshot).not.toHaveBeenCalled();
    expect(viewport.renderer.invalidateActiveObjects).not.toHaveBeenCalled();
  });

  test("多对象合矩形准入检测：应在所有对象合矩形内通过后方可启动", () => {
    const objectA = {
      id: "1",
      position: new Vector(10, 20),
      getRange: () => new RectangleRange(0, 0, 50, 30),
    };
    const objectB = {
      id: "2",
      position: new Vector(70, 80),
      getRange: () => new RectangleRange(0, 0, 40, 20),
    };
    // 合矩形: left=10, top=20, right=110, bottom=100

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 首个 position (80, 50) 在合矩形内 → 准入通过，锚点=(80,50)，对象不动
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 80, y: 50 } } }],
      },
      aomCtx(tool, [objectA, objectB], { viewport }),
    );
    expect(objectA.position).toEqual(new Vector(10, 20));
    expect(objectB.position).toEqual(new Vector(70, 80));
    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);

    // 第二个 position (90, 60) → dx=10, dy=10
    // objectA: (20, 30), objectB: (80, 90)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 90, y: 60 } } }],
      },
      aomCtx(tool, [objectA, objectB], { viewport }),
    );
    expect(objectA.position).toEqual(new Vector(20, 30));
    expect(objectB.position).toEqual(new Vector(80, 90));
  });

  test("多对象合矩形准入检测：position 在合矩形外应拒绝", () => {
    const objectA = {
      id: "1",
      position: new Vector(10, 20),
      getRange: () => new RectangleRange(0, 0, 50, 30),
    };
    const objectB = {
      id: "2",
      position: new Vector(70, 80),
      getRange: () => new RectangleRange(0, 0, 40, 20),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // position (5, 5) 在合矩形外
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 5, y: 5 } } }],
      },
      aomCtx(tool, [objectA, objectB], { viewport }),
    );

    expect(objectA.position).toEqual(new Vector(10, 20));
    expect(objectB.position).toEqual(new Vector(70, 80));
    expect(viewport.renderer.captureObjectSnapshot).not.toHaveBeenCalled();
  });

  test("对象无 getRange 时跳过准入检测（兼容旧版对象）", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // combinedRect 为 null → 跳过检测，锚点=(100,200)，对象不动
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 100, y: 200 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(10, 20));
    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);

    // 第二个 position → dx=110-100=10, dy=210-200=10 → (20, 30)
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 110, y: 210 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(20, 30));
  });

  test("reset 应清空手势状态，新一轮手势从新光标位置开始", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 第一轮手势
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
      },
      aomCtx(tool, object),
    );
    // 锚点=(12,20)，dx=0 → (10, 20)
    expect(object.position).toEqual(new Vector(10, 20));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 16, y: 20 } } }],
      },
      aomCtx(tool, object),
    );
    // dx=16-12=4, dy=0 → (14, 20)
    expect(object.position).toEqual(new Vector(14, 20));

    tool.reset();

    // reset 后新一轮手势：锚点从新光标 (17, 20) 开始
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 17, y: 20 } } }],
      },
      aomCtx(tool, object),
    );
    // 新锚点=(17,20)，新 initPos(14,20)，dx=0 → (14,20)
    expect(object.position).toEqual(new Vector(14, 20));

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 20, y: 20 } } }],
      },
      aomCtx(tool, object),
    );
    // dx=20-17=3, dy=0 → (17, 20)
    expect(object.position).toEqual(new Vector(17, 20));
  });

  test("同一信号包中 position + end：应启动并立即结束手势，且不触发多余的快照", () => {
    const object = {
      id: "1",
      position: new Vector(10, 20),
      getRange: () => new RectangleRange(0, 0, 50, 30),
    };

    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
    };

    const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

    // 同一信号包中包含 position + end
    tool.process(
      {
        signals: [
          { type: "position", context: { value: { x: 15, y: 23 } } },
          { type: "end" },
        ],
      },
      aomCtx(tool, object, { viewport }),
    );

    // 手势启动后立即结束，对象未移动
    expect(object.position).toEqual(new Vector(10, 20));
    // begin+update 触发一次 withGeometryMutation
    // end 不包裹 withGeometryMutation（completeModifyGesture 仅做状态清理）
    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);
    expect(viewport.renderer.invalidateActiveObjects).toHaveBeenCalledTimes(1);

    // 新一轮手势应以新锚点正常启动
    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 20, y: 25 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    expect(object.position).toEqual(new Vector(10, 20)); // 新锚点=(20,25)，dx=0

    tool.process(
      {
        signals: [{ type: "position", context: { value: { x: 25, y: 30 } } }],
      },
      aomCtx(tool, object, { viewport }),
    );
    // dx=25-20=5, dy=30-25=5 → (15, 25)
    expect(object.position).toEqual(new Vector(15, 25));
  });

  describe("cancel 多手势回退", () => {
    test("多轮手势后 cancel 应回退到第一轮手势开始前的初始位置", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 第一轮手势：锚点 (12, 20)，对象从 (10, 20) 移到 (14, 22)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
        },
        aomCtx(tool, object),
      );
      // 锚点=(12,20)，dx=0 → (10, 20)
      expect(object.position).toEqual(new Vector(10, 20));

      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 16, y: 22 } } }],
        },
        aomCtx(tool, object),
      );
      // dx=4, dy=2 → (14, 22)
      expect(object.position).toEqual(new Vector(14, 22));

      // end 结束第一轮手势
      tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));

      // 第二轮手势：锚点 (18, 24)，对象从 (14, 22) 移到 (20, 26)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 18, y: 24 } } }],
        },
        aomCtx(tool, object),
      );
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 24, y: 28 } } }],
        },
        aomCtx(tool, object),
      );
      // dx=24-18=6, dy=28-24=4 → (20, 26)
      expect(object.position).toEqual(new Vector(20, 26));

      // end 结束第二轮手势
      tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));

      // cancel → 应回退到第一轮手势开始前的初始位置 (10, 20)，不是 (14, 22)
      tool.process({ signals: [{ type: "cancel" }] }, aomCtx(tool, object));
      expect(object.position).toEqual(new Vector(10, 20));
    });

    test("cancel 后新一轮手势应重新记录初始位置", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 第一轮：移动并 cancel
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 15, y: 25 } } }],
        },
        aomCtx(tool, object),
      );
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 20, y: 30 } } }],
        },
        aomCtx(tool, object),
      );
      // dx=5, dy=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));

      tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));
      tool.process({ signals: [{ type: "cancel" }] }, aomCtx(tool, object));
      // cancel 回退到初始位置
      expect(object.position).toEqual(new Vector(10, 20));

      // 第二轮：cancel 后新的手势应能以新的当前位置为基准
      // （_initialPositions 已在 cancelModifyGesture 中被清空）
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 22 } } }],
        },
        aomCtx(tool, object),
      );
      // 新锚点=(12,22)，新 initPos=(10,20)，dx=0 → (10,20)
      expect(object.position).toEqual(new Vector(10, 20));

      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 17, y: 27 } } }],
        },
        aomCtx(tool, object),
      );
      // dx=17-12=5, dy=27-22=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));
    });

    test("success 后 _initialPositions 应被清空，新一组对象不以旧位置为 baseline", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };
      const board = {
        activeObjectManager: {
          activeObjectIndex: new Map([[1, object]]),
          apply: jest.fn(),
        },
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 移动并 success
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 15, y: 25 } } }],
        },
        aomCtx(tool, object, { board }),
      );
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 20, y: 30 } } }],
        },
        aomCtx(tool, object, { board }),
      );
      // dx=5, dy=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));

      tool.process(
        { signals: [{ type: "success", context: {} }] },
        aomCtx(tool, object, { board }),
      );

      // 模拟新对象（id=2）进入 modifier
      const object2 = {
        id: "2",
        position: new Vector(50, 60),
      };
      const board2 = {
        activeObjectManager: {
          activeObjectIndex: new Map([[2, object2]]),
          apply: jest.fn(),
        },
      };

      // 新的手势：应从 object2 的位置开始记录
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 55, y: 65 } } }],
        },
        aomCtx(tool, object2, { board: board2 }),
      );
      // 锚点=(55,65)，新 initPos=(50,60)，dx=0 → (50,60)
      expect(object2.position).toEqual(new Vector(50, 60));

      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 60, y: 70 } } }],
        },
        aomCtx(tool, object2, { board: board2 }),
      );
      // dx=60-55=5, dy=70-65=5 → (55, 65)
      expect(object2.position).toEqual(new Vector(55, 65));
    });
  });

  describe("手势准入检测——边缘场景", () => {
    function makeAomCtx(tool, opts = {}) {
      const { objects, board, viewport } = opts;
      const normalized = objects
        ? Array.isArray(objects)
          ? objects
          : [objects]
        : [];
      const _nodeState = {};
      const context = {
        path: "/test",
        getNodeState: () => ({ ..._nodeState }),
        setNodeState: (_pathOrId, state) => {
          Object.assign(_nodeState, state);
          return { ..._nodeState };
        },
        services: {
          board: {
            activeObjectManager: {
              activeObjectIndex: new Map(
                normalized
                  .filter((o) => o && o.id != null)
                  .map((o) => [o.id, o]),
              ),
            },
            ...(board || {}),
          },
          ...(viewport ? { viewport } : {}),
        },
      };
      tool.receiveHandoffObjects(normalized.filter(Boolean), context);
      return context;
    }

    test("position 恰好在合矩形边界上应通过准入检测", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
        getRange: () => new RectangleRange(0, 0, 50, 30),
      };
      // world rect: (10, 20, 50, 30) → left=10, top=20, right=60, bottom=50

      const viewport = {
        renderer: {
          captureObjectSnapshot: jest.fn(),
          invalidateActiveObjects: jest.fn(),
        },
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 左上角边界 (10, 20) → 锚点=(10,20)，dx=0 → 对象不动
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      expect(object.position).toEqual(new Vector(10, 20));
      // 第二个 position → 确认手势确实激活并能移动
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 15, y: 25 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // dx=5, dy=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));
      tool.reset();

      // 右下角边界 (60, 50) → 锚点=(60,50)，initPos=(15,25)，dx=0
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 60, y: 50 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      expect(object.position).toEqual(new Vector(15, 25));
      // containsPoint 使用 1e-8 容差，边界点应命中
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 65, y: 55 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // dx=5, dy=5 → (20, 30)
      expect(object.position).toEqual(new Vector(20, 30));
    });

    test("准入检测拒绝后新一轮 position 可以重新启动手势", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
        getRange: () => new RectangleRange(0, 0, 50, 30),
      };

      const viewport = {
        renderer: {
          captureObjectSnapshot: jest.fn(),
          invalidateActiveObjects: jest.fn(),
        },
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 第一次：position (100, 200) 在外部 → 拒绝
      tool.process(
        {
          signals: [
            { type: "position", context: { value: { x: 100, y: 200 } } },
          ],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      expect(object.position).toEqual(new Vector(10, 20));
      expect(viewport.renderer.captureObjectSnapshot).not.toHaveBeenCalled();

      // 第二次：position (30, 35) 在内部 → 新锚点，正常启动
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 30, y: 35 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // 锚点=(30,35)，dx=0 → (10, 20)
      expect(object.position).toEqual(new Vector(10, 20));
      expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);

      // 第三个 position → 确认位移生效
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 35, y: 40 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // dx=5, dy=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));
    });

    test("准入检测只发生在手势开始时，手势激活后不再检测", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
        getRange: () => new RectangleRange(0, 0, 50, 30),
      };

      const viewport = {
        renderer: {
          captureObjectSnapshot: jest.fn(),
          invalidateActiveObjects: jest.fn(),
        },
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 首个 position (30, 35)：在内部，启动手势，对象不动
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 30, y: 35 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // 锚点=(30,35)，dx=0 → (10, 20)
      expect(object.position).toEqual(new Vector(10, 20));

      // 第二个 position (100, 200)：在合矩形外，但手势已激活不检测准入
      tool.process(
        {
          signals: [
            { type: "position", context: { value: { x: 100, y: 200 } } },
          ],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // 锚点仍为(30,35)，dx=70, dy=165 → (80, 185)
      expect(object.position).toEqual(new Vector(80, 185));
      // 首次 position 抓快照，后续 position 不重复抓取
      expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);
    });

    test("未持有任何对象时不应触发手势", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 15, y: 23 } } }],
        },
        makeAomCtx(tool, { objects: [] }),
      );

      expect(tool.isGestureActive).toBe(false);
      expect(object.position).toEqual(new Vector(10, 20));
    });

    test("end 信号后新一轮手势应重新执行准入检测", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
        getRange: () => new RectangleRange(0, 0, 50, 30),
      };

      const viewport = {
        renderer: {
          captureObjectSnapshot: jest.fn(),
          invalidateActiveObjects: jest.fn(),
        },
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 第一轮：启动并移动
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 30, y: 35 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // 锚点=(30,35)，dx=0 → (10, 20)
      expect(object.position).toEqual(new Vector(10, 20));

      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 35, y: 40 } } }],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // dx=5, dy=5 → (15, 25)
      expect(object.position).toEqual(new Vector(15, 25));

      // end 结束手势
      tool.process(
        { signals: [{ type: "end" }] },
        makeAomCtx(tool, { objects: [object], viewport }),
      );

      // 新一轮：position (100, 200) 在外部 → 应拒绝
      tool.process(
        {
          signals: [
            { type: "position", context: { value: { x: 100, y: 200 } } },
          ],
        },
        makeAomCtx(tool, { objects: [object], viewport }),
      );
      // 准入拒绝，对象位置保持在 end 时刻
      expect(object.position).toEqual(new Vector(15, 25));
      // 仅在首次 position 抓了快照，后续 update 和拒绝的准入都不抓
      expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(1);
    });
  });

  describe("displacement 信号支持", () => {
    test("位移信号单独到达时应直接移动对象，不启动手势状态机", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const viewport = {
        renderer: {
          captureObjectSnapshot: jest.fn(),
          invalidateActiveObjects: jest.fn(),
        },
        requestViewportUiRender: jest.fn(),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
      // displacement (3, 5)：直接累加
      const context = aomCtx(tool, object, { viewport });
      // receiveHandoffObjects 自身会触发一次 overlay 刷新，清零后只统计 displacement 引起的刷新
      viewport.requestViewportUiRender.mockClear();
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 3, y: 5 } } },
          ],
        },
        context,
      );
      expect(object.position).toEqual(new Vector(13, 25));
      // 手势不应激活
      expect(tool.isGestureActive).toBe(false);
      // withGeometryMutation 带 captureSnapshot: false → 仅触发 after
      expect(viewport.requestViewportUiRender).toHaveBeenCalledTimes(1);
      expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledTimes(0);
      expect(viewport.renderer.invalidateActiveObjects).toHaveBeenCalledTimes(
        1,
      );
    });

    test("手势激活期间位移到达：对象位置叠加、锚点跟随同步", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 启动手势：锚点=(12, 20)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
        },
        aomCtx(tool, object),
      );
      // dx=0 → (10, 20)
      expect(object.position).toEqual(new Vector(10, 20));

      // 第二个 position (16, 22)：dx=4, dy=2 → (14, 22)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 16, y: 22 } } }],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(14, 22));

      // displacement (3, -1) 到达：对象叠到 (17, 21)，锚点不动，basePos 同步
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 3, y: -1 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(17, 21));

      // 后续 position (22, 25)：锚点(12, 20)不动，基准偏移 = (13, 19)
      // dx = 22 - 12 = 10, dy = 25 - 20 = 5 → basePos (13, 19) + (10, 5) = (23, 24)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 22, y: 25 } } }],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(23, 24));
    });

    test("同一信号包中 position + displacement 应先 position 再位移叠加", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 启动手势：锚点=(12, 20)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(10, 20));

      // 同一帧：position (16, 22) + displacement (3, -1)
      // Step 1 position: dx = 16 - 12 = 4, dy = 22 - 20 = 2 → basePos (10, 20) + (4, 2) = (14, 22)
      // Step 2 displacement: (14, 22) + (3, -1) = (17, 21)，basePos 同步为 (13, 19)
      tool.process(
        {
          signals: [
            { type: "position", context: { value: { x: 16, y: 22 } } },
            { type: "displacement", context: { value: { x: 3, y: -1 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(17, 21));

      // 后续 position (20, 26)：锚点(12, 20)不动，基准偏移 (13, 19)
      // dx = 20 - 12 = 8, dy = 26 - 20 = 6 → basePos (13, 19) + (8, 6) = (21, 25)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 20, y: 26 } } }],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(21, 25));
    });

    test("end 之后 displacement 应直接累加，无需锚点", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 启动并移动：锚点(12, 20) → 位置(10, 20)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
        },
        aomCtx(tool, object),
      );
      // position (16, 22)：dx = 4, dy = 2 → (14, 22)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 16, y: 22 } } }],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(14, 22));

      // end 结束手势
      tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));
      expect(tool.isGestureActive).toBe(false);

      // displacement 在 end 后到达：直接累加
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 5, y: 3 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(19, 25));

      // 没有锚点可调，手势仍不活跃
      expect(tool.isGestureActive).toBe(false);
    });

    test("cancel 应回退到手势开始时的初始位置（含 displacement 修正）", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 启动手势：锚点(12, 20)，initialPos=(10, 20)
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }],
        },
        aomCtx(tool, object),
      );

      // 移动 + displacement
      // position (16, 22)：dx = 16 - 12 = 4, dy = 22 - 20 = 2 → basePos (10, 20) + (4, 2) = (14, 22)
      // displacement (2, 0)：→ (16, 22)
      tool.process(
        {
          signals: [
            { type: "position", context: { value: { x: 16, y: 22 } } },
            { type: "displacement", context: { value: { x: 2, y: 0 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(16, 22));

      // end 结束手势
      tool.process({ signals: [{ type: "end" }] }, aomCtx(tool, object));

      // cancel → 回退到 initialPos = (10, 20)
      tool.process({ signals: [{ type: "cancel" }] }, aomCtx(tool, object));
      expect(object.position).toEqual(new Vector(10, 20));
    });

    test("纯 displacement 多次累加后 cancel 应回退到首次 displacement 前的位置", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // 位移 1：对象 → (13, 25)，processor.displace 补记 _initialPositions
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 3, y: 5 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(13, 25));

      // 位移 2：对象 → (15, 28)
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 2, y: 3 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(15, 28));

      // cancel → 回退到 (10, 20)
      tool.process({ signals: [{ type: "cancel" }] }, aomCtx(tool, object));
      expect(object.position).toEqual(new Vector(10, 20));
    });

    test("displacement 不应触发准入检测（即使 position 在合矩形外）", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
        getRange: () => new RectangleRange(0, 0, 50, 30),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      // displacement 直接移动，不经过 canBeginModifyGesture
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 100, y: 200 } } },
          ],
        },
        aomCtx(tool, object),
      );
      expect(object.position).toEqual(new Vector(110, 220));
    });

    test("多对象 displacement 应移动所有对象", () => {
      const objectA = { id: "1", position: new Vector(10, 20) };
      const objectB = { id: "2", position: new Vector(30, 40) };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 5, y: -2 } } },
          ],
        },
        aomCtx(tool, [objectA, objectB]),
      );

      expect(objectA.position).toEqual(new Vector(15, 18));
      expect(objectB.position).toEqual(new Vector(35, 38));
    });

    test("success 应提交纯 displacement 修改后的对象", () => {
      const object = {
        id: "1",
        position: new Vector(10, 20),
      };
      const boardApi = {
        modifyObject: jest.fn(),
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
      };

      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });

      tool.process(
        {
          signals: [
            { type: "displacement", context: { value: { x: 7, y: 3 } } },
          ],
        },
        aomCtx(tool, object, { boardApi }),
      );
      expect(object.position).toEqual(new Vector(17, 23));

      tool.process(
        { signals: [{ type: "success", context: {} }] },
        aomCtx(tool, object, { boardApi }),
      );
      expect(boardApi.commitObjects).toHaveBeenCalledWith(["1"], { supraKey: undefined });
    });

    test("Worker mode 下 summary-like 对象应能基于 plain boundingBox 启动 modifier 手势", () => {
      const object = {
        id: "1",
        position: { x: 30, y: 40 },
        boundingBox: { left: 0, top: 0, width: 20, height: 10 },
      };
      const boardApi = {
        modifyObject: jest.fn(),
      };
      const tool = new CommonObjectModifierTool({ processor: new DragGestureProcessor() });
      const _nodeState_inline2 = {};
      const context = {
        path: "/test",
        getNodeState: () => ({ ..._nodeState_inline2 }),
        setNodeState: (_pathOrId, state) => {
          Object.assign(_nodeState_inline2, state);
          return { ..._nodeState_inline2 };
        },
        services: {
          boardApi,
        },
      };

      tool.receiveHandoffObjects([object], context);

      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 35, y: 45 } } }],
        },
        context,
      );
      tool.process(
        {
          signals: [{ type: "position", context: { value: { x: 45, y: 50 } } }],
        },
        context,
      );

      expect(boardApi.modifyObject).toHaveBeenLastCalledWith("1", {
        position: { x: 40, y: 45 },
      });
      expect(object.position).toEqual(new Vector(40, 45));
    });
  });

  test("hit:changed 后持有对象已非活动：结束动作并触发 complete（相位复位）", async () => {
    const object = { id: "1", position: new Vector(10, 20) };
    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(async () => ["1"]),
      queryObjects: jest.fn(async () => [
        { id: "1", isActive: false }, // 对象存在但已被撤销选择
      ]),
    };
    const completed = [];
    const tool = new CommonObjectModifierTool({
      processor: new DragGestureProcessor(),
    });
    tool.on("action:complete", (context, result) => completed.push(result));
    const context = aomCtx(tool, object, { boardApi });

    await tool.process(
      { signals: [{ type: "hit:changed", context: {} }] },
      context,
    );

    // 结束动作：提交（对失效对象幂等）并触发 action:complete（wrapper 据此复位相位）
    expect(boardApi.commitObjects).toHaveBeenCalledWith(["1"], {
      supraKey: undefined,
    });
    expect(completed).toHaveLength(1);
    expect(tool._overlayModifiedObjects).toEqual([]);
  });

  test("hit:changed 后持有对象仍活动：不结束动作", async () => {
    const object = { id: "1", position: new Vector(10, 20) };
    const boardApi = {
      modifyObject: jest.fn(),
      commitObjects: jest.fn(async () => ["1"]),
      queryObjects: jest.fn(async () => [{ id: "1", isActive: true }]),
    };
    const tool = new CommonObjectModifierTool({
      processor: new DragGestureProcessor(),
    });
    const context = aomCtx(tool, object, { boardApi });

    await tool.process(
      { signals: [{ type: "hit:changed", context: {} }] },
      context,
    );

    expect(boardApi.commitObjects).not.toHaveBeenCalled();
    expect(tool._overlayModifiedObjects).toHaveLength(1);
  });

  describe("分子管线（beginMol/amendMol/endMol/abortMol）", () => {
    /**
     * 构造具备分子能力的 boardApi mock
     * @param {Object} [overrides={}] - 覆盖方法
     * @returns {Object} boardApi mock
     */
    function createMolBoardApi(overrides = {}) {
      return {
        beginMol: jest.fn(() => "demo/mol-1"),
        amendMol: jest.fn(() => true),
        endMol: jest.fn(() => true),
        abortMol: jest.fn(() => true),
        modifyObject: jest.fn(),
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        queryObjects: jest.fn(async () => []),
        ...overrides,
      };
    }

    test("手势驱动分子管线：begin → amend×N → end（松手物化），不再逐帧 modifyObject", () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const boardApi = createMolBoardApi();
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi, supraKey: "S" });

      // 首帧：开启分子（begin+update 同帧，dx=0 的同值补丁同样入 amend 流）
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      expect(boardApi.beginMol).toHaveBeenCalledWith(["1"], { supraKey: "S" });
      expect(boardApi.amendMol).toHaveBeenCalledTimes(1);
      expect(object.position).toEqual(new Vector(10, 20));

      // 第二帧：补丁入 amend 流（dx=2, dy=2 → (12,22)）
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(boardApi.amendMol).toHaveBeenLastCalledWith("demo/mol-1", {
        "1": { position: { x: 12, y: 22 } },
      });
      expect(boardApi.modifyObject).not.toHaveBeenCalled();
      expect(object.position).toEqual(new Vector(12, 22));

      // 松手：分子物化
      tool.process({ signals: [{ type: "end", context: {} }] }, context);
      expect(boardApi.endMol).toHaveBeenCalledWith("demo/mol-1");

      // success：endMol 不重复（幂等兜底），commitObjects 提交
      tool.process({ signals: [{ type: "success", context: {} }] }, context);
      expect(boardApi.endMol).toHaveBeenCalledTimes(1);
      expect(boardApi.commitObjects).toHaveBeenCalledWith(["1"], {
        supraKey: "S",
      });
    });

    test("两次拖动手势各成一个分子：第二次手势重新 beginMol", () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const molIds = ["demo/mol-1", "demo/mol-2"];
      const boardApi = createMolBoardApi({
        beginMol: jest.fn(() => molIds.shift()),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      // 第一轮：(10,20) → (12,22)，松手物化 mol-1
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      tool.process({ signals: [{ type: "end", context: {} }] }, context);

      // 第二轮：(12,22) → (14,24)，松手物化 mol-2
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 16, y: 24 } } }] },
        context,
      );
      tool.process({ signals: [{ type: "end", context: {} }] }, context);

      expect(boardApi.beginMol).toHaveBeenCalledTimes(2);
      expect(boardApi.endMol).toHaveBeenNthCalledWith(1, "demo/mol-1");
      expect(boardApi.endMol).toHaveBeenNthCalledWith(2, "demo/mol-2");
      expect(object.position).toEqual(new Vector(14, 24));
    });

    test("手势进行中 cancel：abortMol 丢弃分子，本地条目回手势起点，不回写内核", () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const boardApi = createMolBoardApi();
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(object.position).toEqual(new Vector(12, 22));

      tool.process({ signals: [{ type: "cancel", context: {} }] }, context);

      expect(boardApi.abortMol).toHaveBeenCalledWith("demo/mol-1");
      expect(boardApi.endMol).not.toHaveBeenCalled();
      // amend 流已随 abort 丢弃，cancel 不新增 amend（begin 帧同值 + 移动帧共两次）
      expect(boardApi.amendMol).toHaveBeenCalledTimes(2);
      expect(boardApi.modifyObject).not.toHaveBeenCalled();
      // 本地条目同步回手势起点（内核实例由 abortMol 还原）
      expect(object.position).toEqual(new Vector(10, 20));
    });

    test("拖动中撤销（forcedEndMolIds 命中）：手势复位、位置同步内核、对象保持选中", async () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const boardApi = createMolBoardApi({
        queryObjects: jest.fn(async () => [
          { id: "1", position: { x: 10, y: 20 }, isActive: true },
        ]),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(tool.isGestureActive).toBe(true);
      expect(object.position).toEqual(new Vector(12, 22));

      // 内核 undo 强制闭合 mol-1 并撤销（实例回 (10,20)）→ hit:changed
      tool.process(
        {
          signals: [
            {
              type: "hit:changed",
              context: { forcedEndMolIds: ["demo/mol-1"] },
            },
          ],
        },
        context,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      // 手势复位，分子句柄清除（内核已闭合，工具不再重复 endMol）
      expect(tool.isGestureActive).toBe(false);
      expect(tool._molId).toBeNull();
      // 本地条目按内核位置同步
      expect(object.position).toEqual(new Vector(10, 20));
      // 对象仍活跃：不丢弃、不提交（保持选中）
      expect(boardApi.discardActiveObjects).not.toHaveBeenCalled();
      expect(boardApi.commitObjects).not.toHaveBeenCalled();

      // 继续拖动：从 begin 开启新分子
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 15, y: 21 } } }] },
        context,
      );
      expect(boardApi.beginMol).toHaveBeenCalledTimes(2);
      expect(tool.isGestureActive).toBe(true);
    });

    test("松手后 undo（forcedEndMolIds 为空）：本地条目按内核位置对齐（选中框跟随对象）", async () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const boardApi = createMolBoardApi({
        queryObjects: jest.fn(async () => [
          { id: "1", position: { x: 10, y: 20 }, isActive: true },
        ]),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      // 拖动并松手（分子已闭合）
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      tool.process({ signals: [{ type: "end", context: {} }] }, context);
      expect(object.position).toEqual(new Vector(12, 22));

      // 松手后 undo：forcedEndMolIds 为空（分子松手时已闭合），内核实例回 (10,20)
      tool.process(
        {
          signals: [
            { type: "hit:changed", context: { forcedEndMolIds: [] } },
          ],
        },
        context,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      // 本地条目按内核对齐（选中框跟随对象）；手势状态不受影响、不丢弃不提交
      expect(object.position).toEqual(new Vector(10, 20));
      expect(tool._overlayModifiedObjects).toHaveLength(1);
      expect(boardApi.discardActiveObjects).not.toHaveBeenCalled();
      expect(boardApi.commitObjects).not.toHaveBeenCalled();
    });

    test("Worker 挂起：molId 确认前补丁只落本地，确认后补发最新位置并执行延迟闭合", async () => {
      const object = { id: "1", position: new Vector(10, 20) };
      let resolveBegin;
      const beginPromise = new Promise((resolve) => {
        resolveBegin = resolve;
      });
      const boardApi = createMolBoardApi({
        beginMol: jest.fn(() => beginPromise),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      // begin 帧：molId 未确认（Worker 模式 RPC 往返中）
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      expect(boardApi.beginMol).toHaveBeenCalledTimes(1);
      expect(tool._molId).toBeNull();
      expect(boardApi.amendMol).not.toHaveBeenCalled();

      // 确认前拖动两帧：只落本地条目（渲染不等内核），不发 amend/modifyObject
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 16, y: 24 } } }] },
        context,
      );
      expect(object.position).toEqual(new Vector(14, 24));
      expect(boardApi.amendMol).not.toHaveBeenCalled();
      expect(boardApi.modifyObject).not.toHaveBeenCalled();

      // 松手（molId 仍未确认）：标记延迟闭合
      tool.process({ signals: [{ type: "end", context: {} }] }, context);
      expect(boardApi.endMol).not.toHaveBeenCalled();

      // molId 到达：补发最新位置一条 amend（绝对坐标幂等覆盖），随后执行延迟 endMol
      resolveBegin("demo/mol-1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(boardApi.amendMol).toHaveBeenCalledTimes(1);
      expect(boardApi.amendMol).toHaveBeenCalledWith("demo/mol-1", {
        "1": { position: { x: 14, y: 24 } },
      });
      expect(boardApi.endMol).toHaveBeenCalledWith("demo/mol-1");
    });

    test("Worker 挂起期间 cancel：molId 到达后执行延迟中止，本地条目立即回手势起点", async () => {
      const object = { id: "1", position: new Vector(10, 20) };
      let resolveBegin;
      const beginPromise = new Promise((resolve) => {
        resolveBegin = resolve;
      });
      const boardApi = createMolBoardApi({
        beginMol: jest.fn(() => beginPromise),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(object.position).toEqual(new Vector(12, 22));

      // cancel（molId 未确认）：标记延迟中止，本地条目立即回滚
      tool.process({ signals: [{ type: "cancel", context: {} }] }, context);
      expect(object.position).toEqual(new Vector(10, 20));

      // molId 到达：执行延迟中止；挂起期间无补丁到达内核，不补发、不闭合
      resolveBegin("demo/mol-1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(boardApi.abortMol).toHaveBeenCalledWith("demo/mol-1");
      expect(boardApi.amendMol).not.toHaveBeenCalled();
      expect(boardApi.modifyObject).not.toHaveBeenCalled();
      expect(boardApi.endMol).not.toHaveBeenCalled();
    });

    test("Worker 挂起期 cancel 后新手势不被 stale pending 阻塞：B 的分子独立成立", async () => {
      const object = { id: "1", position: new Vector(10, 20) };
      const beginDeferreds = [];
      const boardApi = createMolBoardApi({
        beginMol: jest.fn(
          () =>
            new Promise((resolve) => {
              beginDeferreds.push(resolve);
            }),
        ),
      });
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi });

      // 手势 A：beginMol RPC 悬起，拖一帧后 cancel（本地回滚，挂起状态随即解绑）
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(beginDeferreds).toHaveLength(1);
      expect(object.position).toEqual(new Vector(12, 22));
      tool.process({ signals: [{ type: "cancel", context: {} }] }, context);
      expect(object.position).toEqual(new Vector(10, 20));
      expect(tool._molPending).toBeNull();

      // 手势 B：stale pending 已解绑，beginMol 不被阻塞
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 12, y: 20 } } }] },
        context,
      );
      expect(boardApi.beginMol).toHaveBeenCalledTimes(2);
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 16, y: 24 } } }] },
        context,
      );
      expect(object.position).toEqual(new Vector(14, 24));
      tool.process({ signals: [{ type: "end", context: {} }] }, context);

      // A 的 RPC 落定：stale pending 走 abort 分支自决，不触碰 B 的分子
      beginDeferreds[0]("demo/mol-a");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(boardApi.abortMol).toHaveBeenCalledWith("demo/mol-a");
      expect(boardApi.amendMol).not.toHaveBeenCalled();
      expect(boardApi.endMol).not.toHaveBeenCalled();

      // B 的 RPC 落定：补发最新位置并延迟闭合，拖动数据不丢失
      beginDeferreds[1]("demo/mol-b");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(boardApi.amendMol).toHaveBeenCalledTimes(1);
      expect(boardApi.amendMol).toHaveBeenCalledWith("demo/mol-b", {
        "1": { position: { x: 14, y: 24 } },
      });
      expect(boardApi.endMol).toHaveBeenCalledWith("demo/mol-b");
      expect(boardApi.abortMol).toHaveBeenCalledTimes(1);
    });

    test("集成：真实内核拖动松手后 undo 回退位置且选择保留", async () => {
      const { BoardApi } = await import(
        "../../../../../kernel/api/board-api.js"
      );
      const { BoardCore } = await import(
        "../../../../../kernel/board/board-core.js"
      );
      const { createDefaultAomRenderHooks } = await import(
        "../../../../../kernel/board/aom-render-hooks.js"
      );
      const { createDefaultPersistenceAdapter } = await import(
        "../../../../../kernel/board/persistence-adapter.js"
      );
      const boardCore = new BoardCore({
        width: 800,
        height: 600,
        source: "demo",
        aomRenderHooks: createDefaultAomRenderHooks(),
        persistenceAdapter: createDefaultPersistenceAdapter(),
      });
      const api = new BoardApi(boardCore);

      api.createObject("StrokeObject", {
        id: "demo/1",
        position: { x: 0, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
      });
      await api.commitObjects(["demo/1"]);
      api.beginSupra("S");
      await api.addActiveObjects(["demo/1"], { supraKey: "S" });

      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const summary = api.queryObjects(["demo/1"])[0];
      const context = aomCtx(tool, summary, {
        boardApi: api,
        supraKey: "S",
      });

      // 拖动手势（首帧须落在对象矩形内通过准入）：(0,0) → (30,0)，松手物化分子
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 5, y: 0 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 35, y: 0 } } }] },
        context,
      );
      tool.process({ signals: [{ type: "end", context: {} }] }, context);

      expect(api.queryObject("demo/1").position).toEqual({ x: 30, y: 0 });
      // 分子记录已物化上链（带 molId 与 supraId）
      const modify = boardCore.operationLog
        .toArray()
        .find((r) => r.type === "modify-object");
      expect(modify.molId).not.toBeNull();
      expect(modify.supraId).not.toBeNull();

      // Ctrl+Z：撤分子（松手时已闭合，无强制闭合），位置回退、选择保留
      const result = api.undo();
      expect(result.forcedEndMolIds).toEqual([]);
      expect(api.queryObject("demo/1").position).toEqual({ x: 0, y: 0 });
      expect(boardCore.activeObjectManager.has("demo/1")).toBe(true);
    });
  });

  describe("delete 信号", () => {
    test("持有对象时收到 delete 应经 deleteObjects 删除并结束动作", () => {
      const object = {
        id: "7",
        position: new Vector(5, 5),
      };
      const boardApi = {
        modifyObject: jest.fn(),
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        deleteObjects: jest.fn(),
      };
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi, supraKey: "S" });
      const onComplete = jest.fn();
      tool.on("action:complete", onComplete);

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }] },
        context,
      );

      // 删除走 deleteObjects（记录进入会话 supra），commitObjects 对已删除对象为幂等空操作
      expect(boardApi.deleteObjects).toHaveBeenCalledWith(["7"], {
        supraKey: "S",
      });
      expect(boardApi.commitObjects).toHaveBeenCalledWith(["7"], {
        supraKey: "S",
      });
      // 持有对象清空，action:complete 发出（wrapper 据此复位相位）
      expect(tool._overlayModifiedObjects).toEqual([]);
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    test("拖拽手势进行中收到 delete 应中止在途分子后删除对象", () => {
      const object = {
        id: "8",
        position: new Vector(10, 20),
      };
      const boardApi = {
        modifyObject: jest.fn(),
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        deleteObjects: jest.fn(),
        beginMol: jest.fn(() => "mol-1"),
        amendMol: jest.fn(),
        abortMol: jest.fn(),
        endMol: jest.fn(),
      };
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi, supraKey: "S" });

      // 拖动手势：首帧锚点，次帧位移，分子在途
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 14, y: 22 } } }] },
        context,
      );
      expect(tool._molId).toBe("mol-1");
      expect(object.position).toEqual(new Vector(14, 22));

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }] },
        context,
      );

      // 在途分子被中止（不物化），对象仍被删除，手势状态复位
      expect(boardApi.abortMol).toHaveBeenCalledWith("mol-1");
      expect(boardApi.endMol).not.toHaveBeenCalled();
      expect(boardApi.deleteObjects).toHaveBeenCalledWith(["8"], {
        supraKey: "S",
      });
      expect(tool.isGestureActive).toBe(false);
      expect(tool._molId).toBeNull();
      expect(tool._overlayModifiedObjects).toEqual([]);
    });

    test("未持有对象时收到 delete 应为空操作", () => {
      const boardApi = {
        deleteObjects: jest.fn(),
        commitObjects: jest.fn(),
      };
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const onComplete = jest.fn();
      tool.on("action:complete", onComplete);

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }] },
        { path: "/test", services: { boardApi } },
      );

      expect(boardApi.deleteObjects).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
    });

    test("集成：真实内核 delete 删除选中对象且 undo 可恢复", async () => {
      const { BoardApi } = await import(
        "../../../../../kernel/api/board-api.js"
      );
      const { BoardCore } = await import(
        "../../../../../kernel/board/board-core.js"
      );
      const { createDefaultAomRenderHooks } = await import(
        "../../../../../kernel/board/aom-render-hooks.js"
      );
      const { createDefaultPersistenceAdapter } = await import(
        "../../../../../kernel/board/persistence-adapter.js"
      );
      const boardCore = new BoardCore({
        width: 800,
        height: 600,
        source: "demo",
        aomRenderHooks: createDefaultAomRenderHooks(),
        persistenceAdapter: createDefaultPersistenceAdapter(),
      });
      const api = new BoardApi(boardCore);

      api.createObject("StrokeObject", {
        id: "demo/1",
        position: { x: 0, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
      });
      await api.commitObjects(["demo/1"]);
      api.beginSupra("S");
      await api.addActiveObjects(["demo/1"], { supraKey: "S" });

      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const summary = api.queryObjects(["demo/1"])[0];
      const context = aomCtx(tool, summary, {
        boardApi: api,
        supraKey: "S",
      });

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.DELETE, context: {} }] },
        context,
      );

      // 对象被删除，持有引用清空
      expect(api.queryObject("demo/1")).toBeNull();
      expect(tool._overlayModifiedObjects).toEqual([]);

      // 删除记录在会话 supra 内，undo 一次整体恢复对象
      api.endSupra("S");
      api.undo();
      expect(api.queryObject("demo/1")).not.toBeNull();
      expect(api.queryObject("demo/1").position).toEqual({ x: 0, y: 0 });
    });

    test("0-RTT 分子预分配：board 提供 allocateMolId 时，beginMol 悬起期间首帧拖拽立即发 amendMol", () => {
      const object = {
        id: "demo/1",
        position: new Vector(10, 20),
      };
      const boardApi = {
        modifyObject: jest.fn(),
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        beginMol: jest.fn(() => new Promise(() => {})),
        amendMol: jest.fn(),
        endMol: jest.fn(),
        abortMol: jest.fn(),
      };
      const tool = new CommonObjectModifierTool({
        processor: new DragGestureProcessor(),
      });
      const context = aomCtx(tool, object, { boardApi, supraKey: "S" });
      context.services.board = {
        allocateMolId: jest.fn(() => "demo/mol-3"),
      };

      tool.process(
        { signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }] },
        context,
      );
      tool.process(
        { signals: [{ type: "position", context: { value: { x: 25, y: 35 } } }] },
        context,
      );

      expect(boardApi.beginMol).toHaveBeenCalledWith(["demo/1"], {
        supraKey: "S",
        molId: "demo/mol-3",
      });
      expect(boardApi.amendMol).toHaveBeenCalledWith("demo/mol-3", {
        "demo/1": { position: { x: 25, y: 35 } },
      });
    });
  });
});
