import { jest } from "@jest/globals";
import { ObjectModifierTool, GestureBasedObjectModifierTool } from "../object-modifier.js";
import { SIGNAL_TYPES, validateSignal } from "../../../dag-core/signal-types.js";
import { RectangleRange } from "../../../../../kernel/range/index.js";
import { Vector } from "../../../../../kernel/utils/math.js";

describe("ObjectModifierTool", () => {
  test("withGeometryMutation 应按快照再失效的顺序包装一次几何修改", () => {
    class TestModifierTool extends ObjectModifierTool {
      modify(modificationContext) {
        return this.withGeometryMutation(
          modificationContext,
          () => {
            modificationContext.object.changed = true;
            return "done";
          },
          [modificationContext.object],
        );
      }
    }

    const tool = new TestModifierTool();
    const object = { id: "1", changed: false };
    const calls = [];
    const modificationContext = {
      path: "/test",
      services: {
        viewport: {
          renderer: {
            captureObjectSnapshot(objects) {
              calls.push(["capture", objects]);
            },
            invalidateActiveObjects(objects) {
              calls.push(["invalidate", objects]);
            },
          },
          requestViewportUiRender() {
            calls.push(["ui", undefined]);
          },
        },
      },
      object,
    };

    const result = tool.modify(modificationContext);

    expect(result).toBe("done");
    expect(object.changed).toBe(true);
    expect(calls).toEqual([
      ["capture", [object]],
      ["invalidate", [object]],
      ["ui", undefined],
    ]);
  });

  test("beforeGeometryMutation 和 afterGeometryMutation 应支持 objects 集合上下文", () => {
    class TestModifierTool extends ObjectModifierTool {
      modify() {
        return undefined;
      }
    }

    const tool = new TestModifierTool();
    const objects = [{ id: "1" }, { id: "2" }];
    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
      requestViewportUiRender: jest.fn(),
    };
    const modificationContext = {
      path: "/test",
      services: { viewport },
    };

    tool.beforeGeometryMutation(modificationContext, objects);
    tool.afterGeometryMutation(modificationContext, objects);

    expect(viewport.renderer.captureObjectSnapshot).toHaveBeenCalledWith(
      objects,
    );
    expect(viewport.renderer.invalidateActiveObjects).toHaveBeenCalledWith(
      objects,
    );
    expect(viewport.requestViewportUiRender).toHaveBeenCalledTimes(1);
  });

  test("显式提供 boardApi 时 withGeometryMutation 应跳过 renderer 直刷并仅刷新 overlay", () => {
    class TestModifierTool extends ObjectModifierTool {
      modify(modificationContext) {
        return this.withGeometryMutation(modificationContext, () => {
          modificationContext.object.changed = true;
          return "done";
        }, [modificationContext.object]);
      }
    }

    const tool = new TestModifierTool();
    const object = { id: "21", changed: false };
    const viewport = {
      renderer: {
        captureObjectSnapshot: jest.fn(),
        invalidateActiveObjects: jest.fn(),
      },
      requestViewportUiRender: jest.fn(),
    };
    const modificationContext = {
      services: {
        boardApi: {},
        viewport,
      },
      object,
    };

    const result = tool.modify(modificationContext);

    expect(result).toBe("done");
    expect(object.changed).toBe(true);
    expect(viewport.renderer.captureObjectSnapshot).not.toHaveBeenCalled();
    expect(viewport.renderer.invalidateActiveObjects).not.toHaveBeenCalled();
    expect(viewport.requestViewportUiRender).toHaveBeenCalledTimes(1);
  });

  test("collectUiOverlayEntries 应读取 _overlayModifiedObjects 并委托 renderer", () => {
    class TestModifierTool extends ObjectModifierTool {
      modify() {
        return undefined;
      }
    }

    const tool = new TestModifierTool();
    const object = {
      id: "3",
      position: { x: 10, y: 20 },
      range: new RectangleRange(0, 0, 30, 40),
      property: {},
    };
    const viewport = {
      zoom: 1,
      worldRectToScreenRect(rect, padding = 0) {
        return RectangleRange.from(rect)?.inflate?.(padding);
      },
    };
    const drawRectEntry = jest.fn();

    tool._overlayModifiedObjects = [object];
    const entries = tool.collectUiOverlayEntries({
      viewport,
      renderer: { drawRectEntry },
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].objectId).toBe("3");
    expect(entries[0].type).toBe("rect");
  });

  describe("生命周期钩子", () => {
    test("applyModifiedObjects 成功后触发 action:complete 通知", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const actionComplete = jest.fn();
      tool.on("action:complete", actionComplete);

      const object = { id: "10" };
      const boardApi = {
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
      };

      tool.applyModifiedObjects(
        { services: { boardApi }, path: "/test" },
        [object],
      );

      expect(boardApi.commitObjects).toHaveBeenCalledWith(["10"], undefined);
      expect(actionComplete).toHaveBeenCalledTimes(1);
      expect(actionComplete).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/test" }),
        true,
      );
    });

    test("beforeApplyModifiedObjects 返回 false 时阻止 apply", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const actionComplete = jest.fn();
      tool.on("action:complete", actionComplete);
      tool.beforeApplyModifiedObjects = () => false;

      const object = { id: "11" };
      const commitObjects = jest.fn();
      const boardApi = {
        commitObjects,
        discardActiveObjects: jest.fn(),
      };

      const result = tool.applyModifiedObjects(
        { services: { boardApi }, path: "/test" },
        [object],
      );

      expect(result).toBe(false);
      expect(commitObjects).not.toHaveBeenCalled();
      expect(actionComplete).not.toHaveBeenCalled();
    });

    test("autoUmountOnApply 置为 false 时阻止自卸载", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      tool.autoUmountOnApply = false;
      const object = { id: "12" };
      const unmount = jest.fn();
      const boardApi = {
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
      };

      tool.applyModifiedObjects(
        {
          services: { boardApi },
          dag: { unmount },
          path: "/test",
        },
        [object],
      );

      // apply 正常执行
      expect(boardApi.commitObjects).toHaveBeenCalledWith(["12"], undefined);
      // 但 unmount 不应被调用
      expect(unmount).not.toHaveBeenCalled();
    });

    test("autoUmountOnApply 默认行为 → 提交后自卸载", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const object = { id: "13" };
      const unmount = jest.fn();
      const boardApi = {
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
      };

      tool.applyModifiedObjects(
        {
          services: { boardApi },
          dag: { unmount },
          path: "/test",
        },
        [object],
      );

      expect(boardApi.commitObjects).toHaveBeenCalledWith(["13"], undefined);
      expect(unmount).toHaveBeenCalledWith("/test");
    });

    test("显式提供 boardApi 时 applyModifiedObjects 和 umount 应走 BoardApi 生命周期", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const object = { id: "14" };
      const commitObjects = jest.fn();
      const discardActiveObjects = jest.fn();
      const boardApi = {
        commitObjects,
        discardActiveObjects,
      };
      const unmount = jest.fn();
      const _nodeState3 = {};
      const context = {
        path: "/test",
        getNodeState: () => ({ ..._nodeState3 }),
        setNodeState: (_pathOrId, state) => {
          Object.assign(_nodeState3, state);
          return { ..._nodeState3 };
        },
        services: { boardApi },
        dag: { unmount },
      };

      expect(tool.applyModifiedObjects(context, [object])).toBe(true);
      expect(commitObjects).toHaveBeenCalledWith([object.id], undefined);
      expect(unmount).toHaveBeenCalledWith("/test");

      tool.receiveHandoffObjects([object], context);
      tool.umount(context);
      expect(discardActiveObjects).toHaveBeenCalledWith([object.id]);
      expect(tool._overlayModifiedObjects).toEqual([]);
    });
  });

  describe("applyGesturePatch", () => {
    test("应规整 position、一次性提交补丁并同步更新本地条目", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const object = {
        id: "42",
        position: { x: 1, y: 2 },
        data: { radius: 5 },
        transform: { a: 1, b: 0, c: 0, d: 1 },
      };
      const boardApi = { modifyObject: jest.fn() };
      const patch = {
        position: { x: 10, y: 20 },
        data: { radius: 8 },
        transform: { a: 2, b: 0, c: 0, d: 0.5 },
      };

      tool.applyGesturePatch(object, patch, {
        context: { services: { boardApi } },
      });

      expect(boardApi.modifyObject).toHaveBeenCalledTimes(1);
      expect(boardApi.modifyObject).toHaveBeenCalledWith("42", patch);
      expect(object.position).toEqual(new Vector(10, 20));
      expect(object.data).toEqual({ radius: 8 });
      expect(object.transform).toEqual({ a: 2, b: 0, c: 0, d: 0.5 });
    });

    test("data 补丁应与本地已有数据合并而非整体替换", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const object = { id: "43", position: { x: 0, y: 0 }, data: { a: 1, b: 2 } };

      tool.applyGesturePatch(object, { data: { b: 3 } }, { context: {} });

      expect(object.data).toEqual({ a: 1, b: 3 });
    });

    test("objectId 无效或缺少 boardApi 时仅更新本地条目，不发起 RPC", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const noIdObject = { position: { x: 0, y: 0 } };
      const boardApi = { modifyObject: jest.fn() };

      tool.applyGesturePatch(noIdObject, { position: { x: 5, y: 6 } }, {
        context: { services: { boardApi } },
      });
      expect(boardApi.modifyObject).not.toHaveBeenCalled();
      expect(noIdObject.position).toEqual(new Vector(5, 6));

      const plainObject = { id: "44", position: { x: 0, y: 0 } };
      tool.applyGesturePatch(plainObject, { position: { x: 7, y: 8 } }, {
        context: {},
      });
      expect(plainObject.position).toEqual(new Vector(7, 8));
    });

    test("setModifiedObjectPosition 应委托 applyGesturePatch 写入位置", () => {
      class TestModifier extends ObjectModifierTool {
        modify() { }
      }

      const tool = new TestModifier();
      const object = { id: "45", position: { x: 1, y: 1 } };
      const boardApi = { modifyObject: jest.fn() };

      tool.setModifiedObjectPosition(
        { services: { boardApi } },
        object,
        { x: 13, y: 24 },
      );

      expect(object.position).toEqual(new Vector(13, 24));
      expect(boardApi.modifyObject).toHaveBeenCalledWith("45", {
        position: { x: 13, y: 24 },
      });
    });

    test("SIGNAL_TYPES.FLIP 仅接受 horizontal / vertical 轴参数", () => {
      expect(
        validateSignal({ type: SIGNAL_TYPES.FLIP, context: { axis: "horizontal" } }).valid,
      ).toBe(true);
      expect(
        validateSignal({ type: SIGNAL_TYPES.FLIP, context: { axis: "vertical" } }).valid,
      ).toBe(true);
      expect(
        validateSignal({ type: SIGNAL_TYPES.FLIP, context: { axis: "diagonal" } }).valid,
      ).toBe(false);
    });

    test("applyGesturePatch 支持 property.pivot 并同步更新本地条目与 RPC 补丁", () => {
      class TestModifier extends ObjectModifierTool {
        modify() {}
      }
      const tool = new TestModifier();
      const entry = {
        id: "c/10",
        type: "CircleObject",
        position: new Vector(0, 0),
        property: { color: "#000000" },
        pivot: null,
      };
      const boardApi = { modifyObject: jest.fn() };
      tool.applyGesturePatch(
        entry,
        { property: { pivot: { x: 4, y: -5 } } },
        { context: { services: { boardApi } } },
      );

      expect(entry.property.pivot).toEqual({ x: 4, y: -5 });
      expect(entry.pivot).toEqual({ x: 4, y: -5 });
      expect(boardApi.modifyObject).toHaveBeenCalledWith("c/10", {
        property: { pivot: { x: 4, y: -5 } },
      });
    });

    test("Worker beginMol 挂起期间收到 cancel 应回滚全部几何与属性字段（Review Focus #3）", async () => {
      let resolveBegin;
      const beginPromise = new Promise((resolve) => {
        resolveBegin = resolve;
      });
      const boardApi = {
        beginMol: jest.fn(() => beginPromise),
        amendMol: jest.fn(() => true),
        endMol: jest.fn(),
        abortMol: jest.fn(),
      };
      const processor = {
        begin: jest.fn(),
        update(modifier, interaction) {
          for (const obj of interaction.objects) {
            modifier.applyGesturePatch(
              obj,
              {
                position: { x: 99, y: 88 },
                transform: { a: 2, b: 0, c: 0, d: 3 },
                data: { radius: 80 },
                property: { pivot: { x: 5, y: 5 } },
              },
              interaction,
            );
          }
        },
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
      };
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      const entry = {
        id: "c/pending",
        type: "CircleObject",
        position: new Vector(10, 20),
        transform: { a: 1, b: 0, c: 0, d: 1 },
        data: { radius: 20 },
        property: { pivot: { x: 1, y: 2 } },
        pivot: { x: 1, y: 2 },
        geometryMetrics: { radius: 20 },
        localBounds: { left: -20, top: -20, width: 40, height: 40 },
        boundingBox: { left: -20, top: -20, width: 40, height: 40 },
        renderPadding: 1.5,
      };
      const context = { services: { boardApi } };
      tool.receiveHandoffObjects([entry], context);

      // 首帧启动 pending beginMol 并修改全部维度
      tool.process({ signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }] }, context);
      expect(entry.position).toEqual(new Vector(99, 88));
      expect(entry.transform).toEqual({ a: 2, b: 0, c: 0, d: 3 });
      expect(entry.data.radius).toBe(80);
      expect(entry.property.pivot).toEqual({ x: 5, y: 5 });

      // 分子确认前触发 cancel
      tool.process({ signals: [{ type: "cancel", context: {} }] }, context);
      expect(entry.position).toEqual(new Vector(10, 20));
      expect(entry.transform).toEqual({ a: 1, b: 0, c: 0, d: 1 });
      expect(entry.data.radius).toBe(20);
      expect(entry.property.pivot).toEqual({ x: 1, y: 2 });
      expect(entry.pivot).toEqual({ x: 1, y: 2 });
      expect(entry.geometryMetrics).toEqual({ radius: 20 });

      // 挂起 Promise 延迟兑现后必须走 abortMol 自决
      resolveBegin("mol/stale-1");
      await Promise.resolve();
      await Promise.resolve();
      expect(boardApi.abortMol).toHaveBeenCalledWith("mol/stale-1");
      expect(boardApi.amendMol).not.toHaveBeenCalled();
    });

    test("SIGNAL_TYPES.FLIP 走 beginMol→amendMol→endMol 且保持选中态", () => {
      const boardApi = {
        beginMol: jest.fn(() => "mol/flip-1"),
        amendMol: jest.fn(() => true),
        endMol: jest.fn(),
        abortMol: jest.fn(),
      };
      const processor = {
        begin: jest.fn(),
        update: jest.fn(),
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
        flip: jest.fn((modifier, interaction, axis) => {
          expect(axis).toBe("horizontal");
          for (const obj of interaction.objects) {
            modifier.applyGesturePatch(
              obj,
              { transform: { a: -1, b: 0, c: 0, d: 1 } },
              interaction,
            );
          }
        }),
      };
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      const entry = {
        id: "s/flip",
        type: "StrokeObject",
        position: new Vector(10, 20),
        transform: { a: 1, b: 0, c: 0, d: 1 },
      };
      const context = { services: { boardApi } };
      tool.receiveHandoffObjects([entry], context);

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.FLIP, context: { axis: "horizontal" } }] },
        context,
      );

      expect(processor.flip).toHaveBeenCalledTimes(1);
      expect(boardApi.beginMol).toHaveBeenCalledWith(["s/flip"], {});
      expect(boardApi.amendMol).toHaveBeenCalledWith("mol/flip-1", {
        "s/flip": { transform: { a: -1, b: 0, c: 0, d: 1 } },
      });
      expect(boardApi.endMol).toHaveBeenCalledWith("mol/flip-1");
      expect(tool._overlayModifiedObjects).toHaveLength(1);
    });

    test("摘要形态条目取消手势时清除新增的 data/property，hit:changed 同步清除残留 data", async () => {
      const boardApi = {
        beginMol: jest.fn(() => "mol/sum-1"),
        amendMol: jest.fn(() => true),
        endMol: jest.fn(),
        abortMol: jest.fn(),
        queryObjects: jest.fn(async () => [
          {
            id: "c/sum",
            type: "CircleObject",
            isActive: true,
            position: { x: 100, y: 100 },
            transform: { a: 1, b: 0, c: 0, d: 1 },
            localBounds: { left: -50, top: -50, width: 100, height: 100 },
            geometryMetrics: { radius: 50 },
            pivot: null,
          },
        ]),
      };
      const processor = {
        begin: jest.fn(),
        update: jest.fn((modifier, interaction) => {
          modifier.applyGesturePatch(
            interaction.objects[0],
            { data: { radius: 80 }, property: { pivot: { x: 5, y: 5 } } },
            interaction,
          );
        }),
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
      };
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      const entry = {
        id: "c/sum",
        type: "CircleObject",
        position: new Vector(100, 100),
        transform: { a: 1, b: 0, c: 0, d: 1 },
        localBounds: { left: -50, top: -50, width: 100, height: 100 },
        geometryMetrics: { radius: 50 },
        pivot: null,
      };
      const context = { services: { boardApi } };
      tool.receiveHandoffObjects([entry], context);

      tool.process(
        { signals: [{ type: SIGNAL_TYPES.POSITION, context: { value: { x: 120, y: 120 } } }] },
        context,
      );
      expect(entry.data).toEqual({ radius: 80 });
      expect(entry.property).toEqual({ pivot: { x: 5, y: 5 } });

      tool.process({ signals: [{ type: SIGNAL_TYPES.CANCEL, context: {} }] }, context);
      expect("data" in entry).toBe(false);
      expect("property" in entry).toBe(false);
      expect(entry.geometryMetrics.radius).toBe(50);
      expect(entry.pivot).toBeNull();

      // 手势外收到不含 data 的内核摘要，应清除残留 entry.data 并恢复 geometryMetrics
      entry.data = { radius: 80 };
      tool.process({ signals: [{ type: "hit:changed", context: {} }] }, context);
      await Promise.resolve();
      await Promise.resolve();
      expect("data" in entry).toBe(false);
      expect(entry.geometryMetrics.radius).toBe(50);
    });

    test("stale hit:changed 与 umount 均调用 processor.reset()", async () => {
      const processor = {
        begin: jest.fn(),
        update: jest.fn(),
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
      };
      const boardApi = {
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        queryObjects: jest.fn(async () => [
          { id: "s/a", isActive: false },
          { id: "s/b", isActive: false },
        ]),
      };
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      const context = { services: { boardApi } };
      tool.receiveHandoffObjects(
        [
          { id: "s/a", position: new Vector(0, 0) },
          { id: "s/b", position: new Vector(50, 0) },
        ],
        context,
      );

      tool.process({ signals: [{ type: "hit:changed", context: {} }] }, context);
      await Promise.resolve();
      await Promise.resolve();
      expect(processor.reset).toHaveBeenCalledTimes(1);

      processor.reset.mockClear();
      tool.receiveHandoffObjects([{ id: "s/c", position: new Vector(10, 10) }], context);
      tool.umount(context);
      expect(processor.reset).toHaveBeenCalledTimes(1);
    });

    test("hit:changed 同步活动多选对象后调用 processor.syncExternalState，使后续翻转不沿用旧组角度", async () => {
      const processor = {
        begin: jest.fn(),
        update: jest.fn(),
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
        syncExternalState: jest.fn(),
      };
      const boardApi = {
        queryObjects: jest.fn(async () => [
          {
            id: "s/a",
            isActive: true,
            position: { x: 0, y: 0 },
            transform: { a: 1, b: 0, c: 0, d: 1 },
          },
          {
            id: "s/b",
            isActive: true,
            position: { x: 100, y: 0 },
            transform: { a: 1, b: 0, c: 0, d: 1 },
          },
        ]),
      };
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      const context = { services: { boardApi } };
      tool.receiveHandoffObjects(
        [
          {
            id: "s/a",
            position: new Vector(10, 20),
            transform: { a: 0.866, b: 0.5, c: -0.5, d: 0.866 },
          },
          {
            id: "s/b",
            position: new Vector(90, 40),
            transform: { a: 0.866, b: 0.5, c: -0.5, d: 0.866 },
          },
        ],
        context,
      );

      tool.process({ signals: [{ type: "hit:changed", context: {} }] }, context);
      await Promise.resolve();
      await Promise.resolve();

      expect(processor.syncExternalState).toHaveBeenCalledTimes(1);
      expect(processor.syncExternalState).toHaveBeenCalledWith(tool, tool._overlayModifiedObjects);
    });

    test("stale hit:changed 退出动作时不分配 molId、不调 commitObjects，并发出 stale 标记", async () => {
      const processor = {
        begin: jest.fn(),
        update: jest.fn(),
        complete: jest.fn(),
        cancel: jest.fn(),
        displace: jest.fn(),
        reset: jest.fn(),
      };
      const boardApi = {
        commitObjects: jest.fn(),
        discardActiveObjects: jest.fn(),
        queryObjects: jest.fn(async () => [{ id: "s/a", isActive: false }]),
      };
      const board = {
        allocateMolId: jest.fn(() => "demo/mol-99"),
      };
      const undoGroupManager = {
        recordMol: jest.fn(),
      };
      const completed = [];
      class TestGestureModifier extends GestureBasedObjectModifierTool {}
      const tool = new TestGestureModifier({ processor });
      tool.on("action:complete", (_ctx, result) => completed.push(result));
      const context = {
        services: {
          boardApi,
          board,
          undoGroupKey: "handoff/1",
          undoGroupManager,
        },
      };
      tool.receiveHandoffObjects([{ id: "s/a", position: new Vector(0, 0) }], context);

      tool.process({ signals: [{ type: "hit:changed", context: {} }] }, context);
      await Promise.resolve();
      await Promise.resolve();

      expect(board.allocateMolId).not.toHaveBeenCalled();
      expect(undoGroupManager.recordMol).not.toHaveBeenCalled();
      expect(boardApi.commitObjects).not.toHaveBeenCalled();
      expect(completed).toEqual([{ stale: true }]);
      expect(tool._overlayModifiedObjects).toEqual([]);
    });
  });
});
