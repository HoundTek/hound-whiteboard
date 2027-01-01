/**
 * @file 统一控制点变换手势处理器测试
 * @description 覆盖平移、8 缩放（无翻转/Shift 锁比例/Alt 对称）、旋转与 15° 吸附、自定义 pivot 与双击归中、多选非等比缩放、圆/椭圆专属几何点与世界轴镜像翻转。
 * @module ui/devices-dag/tools/modifier/gesture/tests/transform-processor
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { TransformGestureProcessor } from "../transform-processor.js";
import { CommonObjectModifierTool } from "../../common-object-modifier.js";
import { Vector } from "../../../../../../kernel/utils/math.js";
import { computeObjectObb, obbLocalToWorld } from "../../handles/obb.js";

function createTestModifier() {
  const processor = new TransformGestureProcessor();
  const modifier = new CommonObjectModifierTool({ processor });
  return { modifier, processor };
}

function makeInteraction(objects, position, extra = {}) {
  return {
    objects,
    position: position ? new Vector(position.x, position.y) : null,
    context: {
      services: {
        viewport: { zoom: extra.zoom ?? 1 },
        boardApi: extra.boardApi ?? null,
      },
    },
    signals: [
      {
        type: "position",
        context: {
          value: position,
          shiftKey: Boolean(extra.shiftKey),
          altKey: Boolean(extra.altKey),
          ctrlKey: Boolean(extra.ctrlKey),
        },
      },
    ],
    displacement: extra.displacement ?? null,
    hasEndSignal: Boolean(extra.hasEndSignal),
  };
}

function makeCircleEntry(id = "c/1", position = { x: 100, y: 100 }, radius = 40) {
  return {
    id,
    type: "CircleObject",
    position: new Vector(position.x, position.y),
    transform: { a: 1, b: 0, c: 0, d: 1 },
    localBounds: { left: -radius, top: -radius, width: radius * 2, height: radius * 2 },
    boundingBox: { left: -radius, top: -radius, width: radius * 2, height: radius * 2 },
    renderPadding: 0,
    pivot: null,
    property: {},
    data: { radius },
    geometryMetrics: { radius },
  };
}

function makeEllipseEntry(id = "e/1", position = { x: 100, y: 100 }, rx = 60, ry = 30, angle = 0) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const entry = {
    id,
    type: "EllipseObject",
    position: new Vector(position.x, position.y),
    transform: { a: c, b: s, c: s === 0 ? 0 : -s, d: c },
    localBounds: { left: -rx, top: -ry, width: rx * 2, height: ry * 2 },
    renderPadding: 0,
    pivot: null,
    property: {},
    data: { radiusX: rx, radiusY: ry },
    geometryMetrics: { radiusX: rx, radiusY: ry },
  };
  if (angle === 0) {
    entry.boundingBox = { left: -rx, top: -ry, width: rx * 2, height: ry * 2 };
  }
  return entry;
}

describe("TransformGestureProcessor", () => {
  test("单对象右边缩放点拖过对边时夹紧最小正尺寸且不镜像翻转，西边锚点保持固定", () => {
    const { modifier, processor } = createTestModifier();
    const entry = makeEllipseEntry("e/scale", { x: 100, y: 100 }, 50, 25, 0);
    // 左边 x=50，右边 x=150
    processor.begin(modifier, makeInteraction([entry], { x: 150, y: 100 }));
    processor.update(modifier, makeInteraction([entry], { x: 200, y: 100 }));
    // 宽度 100 → 150 => scaleX = 1.5
    expect(entry.transform.a).toBeCloseTo(1.5, 4);
    expect(entry.position.x - 50 * entry.transform.a).toBeCloseTo(50, 4);

    // 越过左边界拖到 x = -100 => 不翻转，夹紧正最小尺寸 4px
    processor.update(modifier, makeInteraction([entry], { x: -100, y: 100 }));
    expect(entry.transform.a).toBeGreaterThan(0);
    expect(entry.transform.a * 100).toBeCloseTo(4, 3);
    expect(entry.position.x - 50 * entry.transform.a).toBeCloseTo(50, 3);
  });

  test("角点缩放按住 Shift 锁定宽高比，按住 Alt 绕旋转中心对称缩放", () => {
    const { modifier, processor } = createTestModifier();
    const entry = makeEllipseEntry("e/shift", { x: 100, y: 100 }, 50, 25, 0);
    processor.begin(modifier, makeInteraction([entry], { x: 150, y: 125 }));
    processor.update(
      modifier,
      makeInteraction([entry], { x: 250, y: 130 }, { shiftKey: true }),
    );
    // x 方向拉伸 2x，Shift 锁定宽高比 => y 方向同样 ~2x
    expect(entry.transform.a).toBeCloseTo(entry.transform.d, 3);
    expect(entry.transform.a).toBeGreaterThan(1.8);

    // Alt 对称缩放：中心保持不动
    const { modifier: m2, processor: p2 } = createTestModifier();
    const e2 = makeEllipseEntry("e/alt", { x: 100, y: 100 }, 50, 25, 0);
    p2.begin(m2, makeInteraction([e2], { x: 150, y: 100 }));
    p2.update(m2, makeInteraction([e2], { x: 200, y: 100 }, { altKey: true }));
    expect(e2.position.x).toBeCloseTo(100, 4);
    expect(e2.transform.a).toBeCloseTo(2, 4);
  });

  test("旋转手柄支持绕自定义 pivot 旋转并按 Shift 吸附 15° 倍数", () => {
    const { modifier, processor } = createTestModifier();
    const entry = makeEllipseEntry("e/rot", { x: 100, y: 100 }, 40, 20, 0);
    entry.pivot = { x: -40, y: 0 };
    entry.property = { pivot: { x: -40, y: 0 } };
    const obb = computeObjectObb(entry);
    const rotStart = obbLocalToWorld(obb, { x: 0, y: -(obb.halfH + 26) });
    const pivotWorld = { x: 60, y: 100 };

    processor.begin(modifier, makeInteraction([entry], rotStart));
    // 绕 pivotWorld 旋转约 18° → Shift 吸附为 15°
    const dx = rotStart.x - pivotWorld.x;
    const dy = rotStart.y - pivotWorld.y;
    const rawAngle = (18 * Math.PI) / 180;
    const targetPos = {
      x: pivotWorld.x + dx * Math.cos(rawAngle) - dy * Math.sin(rawAngle),
      y: pivotWorld.y + dx * Math.sin(rawAngle) + dy * Math.cos(rawAngle),
    };
    processor.update(modifier, makeInteraction([entry], targetPos, { shiftKey: true }));

    const expectedRad = (15 * Math.PI) / 180;
    expect(entry.transform.a).toBeCloseTo(Math.cos(expectedRad), 3);
    expect(entry.transform.b).toBeCloseTo(Math.sin(expectedRad), 3);
    // 旋转中心在世界坐标保持不动
    const newPivotWorldX = entry.position.x + entry.transform.a * -40 + entry.transform.c * 0;
    const newPivotWorldY = entry.position.y + entry.transform.b * -40 + entry.transform.d * 0;
    expect(newPivotWorldX).toBeCloseTo(pivotWorld.x, 3);
    expect(newPivotWorldY).toBeCloseTo(pivotWorld.y, 3);
  });

  test("自定义 pivot 拖动夹紧在 OBB 内，双击归中重置为 null", () => {
    const { modifier, processor } = createTestModifier();
    const entry = makeCircleEntry("c/pivot", { x: 100, y: 100 }, 40);
    const boardApi = { modifyObject: jest.fn() };

    processor.begin(modifier, makeInteraction([entry], { x: 100, y: 100 }, { boardApi }));
    // 拖到 OBB 右上方外侧，应夹紧到 [40, -40]
    processor.update(modifier, makeInteraction([entry], { x: 300, y: -200 }, { boardApi }));
    expect(entry.property.pivot).toEqual({ x: 40, y: -40 });
    processor.complete(modifier, makeInteraction([entry], { x: 300, y: -200 }, { boardApi }));

    // 双击旋转中心归中
    const origNow = Date.now;
    let t = 1000;
    Date.now = () => t;
    try {
      processor.begin(modifier, makeInteraction([entry], { x: 140, y: 60 }, { boardApi }));
      processor.complete(modifier, makeInteraction([entry], { x: 140, y: 60 }, { boardApi }));
      t = 1150;
      processor.begin(modifier, makeInteraction([entry], { x: 140, y: 60 }, { boardApi }));
      expect(entry.property.pivot).toBeNull();
    } finally {
      Date.now = origNow;
    }
  });

  test("多选支持自由非等比组缩放且会话内保持组 OBB 朝向", () => {
    const { modifier, processor } = createTestModifier();
    const circle = makeCircleEntry("c/g1", { x: 50, y: 50 }, 20);
    const ellipse = makeEllipseEntry("e/g2", { x: 150, y: 50 }, 30, 15, Math.PI / 4);
    const objects = [circle, ellipse];

    // 组 X 范围约 [30, 180] 宽 150
    const obbBefore = processor.getActiveObb(objects);
    const eastHandle = obbLocalToWorld(obbBefore, { x: obbBefore.halfW, y: 0 });
    const dragTarget = { x: eastHandle.x + obbBefore.halfW * 2, y: eastHandle.y };

    processor.begin(modifier, makeInteraction(objects, eastHandle));
    processor.update(modifier, makeInteraction(objects, dragTarget));
    processor.complete(modifier, makeInteraction(objects, dragTarget));

    // 组 X 缩放约 2x，Y 保持 1x => 圆变宽椭圆，斜椭圆允许产生斜切矩阵
    expect(circle.transform.a).toBeCloseTo(2, 2);
    expect(circle.transform.d).toBeCloseTo(1, 2);
    expect(Math.abs(ellipse.transform.b)).toBeGreaterThan(0.1);
  });

  test("CircleObject 与 EllipseObject 专属几何点直接修改 data 且不拉伸 transform", () => {
    const { modifier, processor } = createTestModifier();
    const circle = makeCircleEntry("c/geom", { x: 0, y: 0 }, 40);
    const startCircle = { x: 40 * Math.SQRT1_2, y: 40 * Math.SQRT1_2 };
    processor.begin(modifier, makeInteraction([circle], startCircle));
    processor.update(
      modifier,
      makeInteraction([circle], { x: 60 * Math.SQRT1_2, y: 60 * Math.SQRT1_2 }),
    );
    expect(circle.data.radius).toBeCloseTo(60, 3);
    expect(circle.transform).toEqual({ a: 1, b: 0, c: 0, d: 1 });

    const { modifier: m2, processor: p2 } = createTestModifier();
    const ellipse = makeEllipseEntry("e/geom", { x: 0, y: 0 }, 60, 30, 0);
    // X 轴内缩手柄位置在 x = 60 - 20 = 40
    p2.begin(m2, makeInteraction([ellipse], { x: 40, y: 0 }));
    p2.update(m2, makeInteraction([ellipse], { x: 65, y: 0 }));
    expect(ellipse.data.radiusX).toBeCloseTo(85, 3);
    expect(ellipse.data.radiusY).toBeCloseTo(30, 3);
    expect(ellipse.transform).toEqual({ a: 1, b: 0, c: 0, d: 1 });
  });

  test("flip 按屏幕水平/垂直轴绕选区中心镜像对象", () => {
    const { modifier, processor } = createTestModifier();
    const a = makeCircleEntry("c/fa", { x: 80, y: 100 }, 20);
    const b = makeCircleEntry("c/fb", { x: 160, y: 100 }, 20);
    processor.flip(modifier, makeInteraction([a, b], null), "horizontal");

    // 选区中心 x=120，两者互换水平位置且 transform.a = -1
    expect(a.position.x).toBeCloseTo(160, 4);
    expect(b.position.x).toBeCloseTo(80, 4);
    expect(a.transform.a).toBeCloseTo(-1, 4);
    expect(b.transform.a).toBeCloseTo(-1, 4);

    processor.flip(modifier, makeInteraction([a, b], null), "vertical");
    expect(a.transform.d).toBeCloseTo(-1, 4);
  });

  test("CommonObjectModifierTool.canBeginGesture 对外延旋转柄放行且 hitTestHoverHandle 返回正确光标", () => {
    const { modifier } = createTestModifier();
    const entry = makeEllipseEntry("e/hit", { x: 100, y: 100 }, 50, 25, 0);
    modifier._overlayModifiedObjects = [entry];
    const obb = computeObjectObb(entry);
    const rotateWorld = obbLocalToWorld(obb, { x: 0, y: -(obb.halfH + 26) });

    expect(
      modifier.canBeginGesture(makeInteraction([entry], rotateWorld)),
    ).toBe(true);
    expect(
      modifier.hitTestHoverHandle(rotateWorld, { zoom: 1 })?.cursor,
    ).toBe("grab");
    expect(
      modifier.hitTestHoverHandle({ x: 75, y: 100 }, { zoom: 1 })?.cursor,
    ).toBe("move");
    expect(
      modifier.hitTestHoverHandle({ x: 500, y: 500 }, { zoom: 1 }),
    ).toBeNull();
  });

  test("零尺寸或单轴退化对象缩放时保持有限且退化轴为 1，不爆炸为 4e9", () => {
    const { modifier, processor } = createTestModifier();
    const dot = {
      id: "s/dot",
      type: "StrokeObject",
      position: new Vector(50, 50),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: 0, top: 0, width: 0, height: 0 },
      boundingBox: { left: 0, top: 0, width: 0, height: 0 },
      renderPadding: 0,
      pivot: null,
      property: {},
    };
    const obbDot = computeObjectObb(dot);
    // 稍微偏离中心 (5, 5)：落在 0×0 OBB 外但仍在 scale-se 手柄命中半径内，真正进入 scale 分支
    const seHandle = obbLocalToWorld(obbDot, { x: obbDot.halfW + 5, y: obbDot.halfH + 5 });
    processor.begin(modifier, makeInteraction([dot], seHandle));
    processor.update(modifier, makeInteraction([dot], { x: 150, y: 150 }));
    expect(Number.isFinite(dot.transform.a)).toBe(true);
    expect(Number.isFinite(dot.transform.d)).toBe(true);
    expect(Math.abs(dot.transform.a)).toBeLessThanOrEqual(10);
    expect(Math.abs(dot.transform.d)).toBeLessThanOrEqual(10);
    expect(dot.transform.a).toBeCloseTo(1, 4);
    expect(dot.transform.d).toBeCloseTo(1, 4);

    // 水平线段（height = 0）角点按 Shift 锁比例：仅用非退化 X 轴驱动 uniform
    const { modifier: m2, processor: p2 } = createTestModifier();
    const line = {
      id: "s/hline",
      type: "StrokeObject",
      position: new Vector(0, 0),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: 0, top: 0, width: 100, height: 0 },
      boundingBox: { left: 0, top: 0, width: 100, height: 0 },
      renderPadding: 0,
      pivot: null,
      property: {},
    };
    p2.begin(m2, makeInteraction([line], { x: 100, y: 5 }));
    p2.update(m2, makeInteraction([line], { x: 200, y: 20 }, { shiftKey: true }));
    expect(line.transform.a).toBeCloseTo(2, 3);
    expect(line.transform.d).toBeCloseTo(1, 3);
    expect(Number.isFinite(line.position.x)).toBe(true);
    expect(Number.isFinite(line.position.y)).toBe(true);

    // 零尺寸对象按 Alt 缩放
    const { modifier: m3, processor: p3 } = createTestModifier();
    const dotAlt = {
      id: "s/dot-alt",
      type: "StrokeObject",
      position: new Vector(50, 50),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: 0, top: 0, width: 0, height: 0 },
      boundingBox: { left: 0, top: 0, width: 0, height: 0 },
      renderPadding: 0,
      pivot: null,
      property: {},
    };
    p3.begin(m3, makeInteraction([dotAlt], { x: 55, y: 55 }, { altKey: true }));
    p3.update(m3, makeInteraction([dotAlt], { x: 120, y: 120 }, { altKey: true }));
    expect(dotAlt.transform.a).toBeCloseTo(1, 4);
    expect(dotAlt.transform.d).toBeCloseTo(1, 4);
    expect(Number.isFinite(dotAlt.position.x)).toBe(true);
  });

  test("无分子路径下取消 CircleObject 摘要条目几何缩放恢复 geometryMetrics 且清除临时 data", () => {
    const { modifier, processor } = createTestModifier();
    const circle = {
      id: "c/sum-geom",
      type: "CircleObject",
      position: new Vector(0, 0),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: -50, top: -50, width: 100, height: 100 },
      boundingBox: { left: -50, top: -50, width: 100, height: 100 },
      renderPadding: 0,
      pivot: null,
      geometryMetrics: { radius: 50 },
    };
    const spy = jest.spyOn(modifier, "applyGesturePatch");
    const startHandle = { x: 50 * Math.SQRT1_2, y: 50 * Math.SQRT1_2 };
    processor.begin(modifier, makeInteraction([circle], startHandle));
    processor.update(
      modifier,
      makeInteraction([circle], { x: 90 * Math.SQRT1_2, y: 90 * Math.SQRT1_2 }),
    );
    expect(circle.geometryMetrics.radius).toBeCloseTo(90, 2);

    spy.mockClear();
    processor.cancel(modifier, makeInteraction([circle], null));
    expect(spy).toHaveBeenCalledWith(
      circle,
      expect.objectContaining({ data: { radius: 50 } }),
      expect.anything(),
    );
    expect(circle.geometryMetrics.radius).toBe(50);
    expect("data" in circle).toBe(false);
  });

  test("过小的 CircleObject 与 EllipseObject 内部点击优先拖拽而非触发专属几何手柄", () => {
    const { modifier, processor } = createTestModifier();
    const tinyCircle = {
      id: "c/tiny",
      type: "CircleObject",
      position: new Vector(100, 100),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: -10, top: -10, width: 20, height: 20 },
      boundingBox: { left: -10, top: -10, width: 20, height: 20 },
      renderPadding: 1.5,
      pivot: null,
      geometryMetrics: { radius: 10 },
    };
    const circleHandlePos = { x: 100 + 10 * Math.SQRT1_2, y: 100 + 10 * Math.SQRT1_2 };
    expect(processor.hitTestHandle(modifier, [tinyCircle], circleHandlePos, 1)).toBeNull();
    processor.begin(modifier, makeInteraction([tinyCircle], circleHandlePos, { zoom: 1 }));
    processor.update(modifier, makeInteraction([tinyCircle], { x: 120, y: 120 }, { zoom: 1 }));
    expect(tinyCircle.position.x).toBeGreaterThan(100);
    expect(tinyCircle.geometryMetrics.radius).toBe(10);

    const { modifier: m2, processor: p2 } = createTestModifier();
    const tinyEllipse = {
      id: "e/tiny",
      type: "EllipseObject",
      position: new Vector(100, 100),
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: -12, top: -8, width: 24, height: 16 },
      boundingBox: { left: -12, top: -8, width: 24, height: 16 },
      renderPadding: 1.5,
      pivot: null,
      geometryMetrics: { radiusX: 12, radiusY: 8 },
    };
    const ellipseCenter = { x: 100, y: 100 };
    expect(p2.hitTestHandle(m2, [tinyEllipse], ellipseCenter, 1)).toBeNull();
    p2.begin(m2, makeInteraction([tinyEllipse], ellipseCenter, { zoom: 1 }));
    p2.update(m2, makeInteraction([tinyEllipse], { x: 130, y: 110 }, { zoom: 1 }));
    expect(tinyEllipse.position.x).toBeCloseTo(130, 2);
    expect(tinyEllipse.geometryMetrics.radiusX).toBe(12);
  });

  test("Worker 模式多选旋转时 collectOverlayEntries 按已上屏成员位姿匹配对应帧的组角度", () => {
    const { modifier, processor } = createTestModifier();
    const a = makeCircleEntry("c/rot-a", { x: 60, y: 100 }, 20);
    const b = makeCircleEntry("c/rot-b", { x: 140, y: 100 }, 20);
    const objects = [a, b];

    const obb0 = processor.getActiveObb(objects);
    const rotStart = obbLocalToWorld(obb0, { x: 0, y: -(obb0.halfH + 26) });
    const pivot = obb0.center;

    const pointAtDeg = (deg) => {
      const rad = (deg * Math.PI) / 180;
      const dx = rotStart.x - pivot.x;
      const dy = rotStart.y - pivot.y;
      return {
        x: pivot.x + dx * Math.cos(rad) - dy * Math.sin(rad),
        y: pivot.y + dx * Math.sin(rad) + dy * Math.cos(rad),
      };
    };

    processor.begin(modifier, makeInteraction(objects, rotStart));
    processor.update(modifier, makeInteraction(objects, pointAtDeg(30)));
    // 快照第 1 帧（30°）作为 Worker 已上屏位姿
    const step1Poses = objects.map((obj) => ({
      ...obj,
      position: new Vector(obj.position.x, obj.position.y),
      transform: { ...obj.transform },
    }));

    // 主线程继续推进到第 2 帧（60°）
    processor.update(modifier, makeInteraction(objects, pointAtDeg(60)));

    const overlays = processor.collectOverlayEntries(modifier, step1Poses, { zoom: 1 });
    const frame = overlays.find((e) => e.source === "transform-obb-frame");
    expect(frame).toBeDefined();
    const pts = frame.geometry.worldPoints;
    const edgeAngle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
    expect(edgeAngle).toBeCloseTo((30 * Math.PI) / 180, 2);
  });

  test("多选旋转后经外部撤销同步回退位姿，再次水平翻转保持组 OBB 角度为 0°", () => {
    const { modifier, processor } = createTestModifier();
    const a = makeCircleEntry("c/undo-a", { x: 60, y: 100 }, 20);
    const b = makeCircleEntry("c/undo-b", { x: 140, y: 100 }, 20);
    const objects = [a, b];

    // 记录初始位姿（0°）
    const initPoses = objects.map((obj) => ({
      position: new Vector(obj.position.x, obj.position.y),
      transform: { ...obj.transform },
    }));

    const obb0 = processor.getActiveObb(objects);
    const rotStart = obbLocalToWorld(obb0, { x: 0, y: -(obb0.halfH + 26) });
    const pivot = obb0.center;
    const rad = (30 * Math.PI) / 180;
    const dx = rotStart.x - pivot.x;
    const dy = rotStart.y - pivot.y;
    const rotEnd = {
      x: pivot.x + dx * Math.cos(rad) - dy * Math.sin(rad),
      y: pivot.y + dx * Math.sin(rad) + dy * Math.cos(rad),
    };

    processor.begin(modifier, makeInteraction(objects, rotStart));
    processor.update(modifier, makeInteraction(objects, rotEnd));
    processor.complete(modifier, makeInteraction(objects, rotEnd, { hasEndSignal: true }));
    expect(processor.getActiveObb(objects).angle).toBeCloseTo(rad, 3);

    // 模拟外部 undo 恢复旋转前位姿并通知处理器同步
    objects.forEach((obj, i) => {
      obj.position = new Vector(initPoses[i].position.x, initPoses[i].position.y);
      obj.transform = { ...initPoses[i].transform };
    });
    processor.syncExternalState(modifier, objects);
    expect(processor.getActiveObb(objects).angle).toBeCloseTo(0, 4);

    // 水平翻转后组角度应保持 0°，而不是变成 -30°
    processor.flip(modifier, makeInteraction(objects, null), "horizontal");
    expect(processor.getActiveObb(objects).angle).toBeCloseTo(0, 4);
  });

  test("多选旋转后平移再经外部撤销同步回退到旋转后位姿，保留 30° 且翻转变为 -30°", () => {
    const { modifier, processor } = createTestModifier();
    const a = makeCircleEntry("c/undo-mv-a", { x: 60, y: 100 }, 20);
    const b = makeCircleEntry("c/undo-mv-b", { x: 140, y: 100 }, 20);
    const objects = [a, b];

    const obb0 = processor.getActiveObb(objects);
    const rotStart = obbLocalToWorld(obb0, { x: 0, y: -(obb0.halfH + 26) });
    const pivot = obb0.center;
    const rad = (30 * Math.PI) / 180;
    const dx = rotStart.x - pivot.x;
    const dy = rotStart.y - pivot.y;
    const rotEnd = {
      x: pivot.x + dx * Math.cos(rad) - dy * Math.sin(rad),
      y: pivot.y + dx * Math.sin(rad) + dy * Math.cos(rad),
    };

    // 旋转 +30°
    processor.begin(modifier, makeInteraction(objects, rotStart));
    processor.update(modifier, makeInteraction(objects, rotEnd));
    processor.complete(modifier, makeInteraction(objects, rotEnd, { hasEndSignal: true }));
    const rotatedPoses = objects.map((obj) => ({
      position: new Vector(obj.position.x, obj.position.y),
      transform: { ...obj.transform },
    }));

    // 再平移
    const centerAfterRot = processor.getActiveObb(objects).center;
    processor.begin(modifier, makeInteraction(objects, centerAfterRot));
    processor.update(
      modifier,
      makeInteraction(objects, { x: centerAfterRot.x + 40, y: centerAfterRot.y + 20 }),
    );
    processor.complete(
      modifier,
      makeInteraction(objects, { x: centerAfterRot.x + 40, y: centerAfterRot.y + 20 }, { hasEndSignal: true }),
    );

    // 模拟外部 undo 回到旋转后位姿
    objects.forEach((obj, i) => {
      obj.position = new Vector(rotatedPoses[i].position.x, rotatedPoses[i].position.y);
      obj.transform = { ...rotatedPoses[i].transform };
    });
    processor.syncExternalState(modifier, objects);
    expect(processor.getActiveObb(objects).angle).toBeCloseTo(rad, 3);

    processor.flip(modifier, makeInteraction(objects, null), "horizontal");
    expect(processor.getActiveObb(objects).angle).toBeCloseTo(-rad, 3);
  });
});
