/**
 * @file OBB 几何与极分解数学测试
 * @description 覆盖 polarDecompose2x2、退化零尺寸包围盒、斜切+翻转归一化、组 OBB 与 8 方向缩放光标量化。
 * @module ui/devices-dag/tools/modifier/handles/tests/obb
 * @author Zhou Chenyu
 */

import {
  polarDecompose2x2,
  computeObjectObb,
  computeGroupObb,
  getObbCorners,
  worldToObbLocal,
  obbLocalToWorld,
  containsPointInObb,
  quantizeResizeCursor,
} from "../obb.js";

describe("OBB math & polar decomposition", () => {
  test("polarDecompose2x2 对单位阵、45° 旋转、垂直翻转与斜切阵返回右手正交基", () => {
    const id = polarDecompose2x2({ a: 1, b: 0, c: 0, d: 1 });
    expect(id.rotationAngle).toBeCloseTo(0, 6);
    expect(id.isReflected).toBe(false);
    expect(id.isSheared).toBe(false);

    const cos = Math.SQRT1_2;
    const sin = Math.SQRT1_2;
    const rot = polarDecompose2x2({ a: cos, b: sin, c: -sin, d: cos });
    expect(rot.rotationAngle).toBeCloseTo(Math.PI / 4, 6);
    expect(rot.axisX.x * rot.axisY.y - rot.axisX.y * rot.axisY.x).toBeCloseTo(1, 6);

    const flipY = polarDecompose2x2({ a: 1, b: 0, c: 0, d: -1 });
    expect(flipY.isReflected).toBe(true);
    // 统一按第一列镜像连续分解：FlipV = R(180°) * FlipH，角度为 ±π
    expect(Math.abs(flipY.rotationAngle)).toBeCloseTo(Math.PI, 6);
    expect(flipY.axisX.x * flipY.axisY.y - flipY.axisX.y * flipY.axisY.x).toBeCloseTo(1, 6);

    const flipX = polarDecompose2x2({ a: -1, b: 0, c: 0, d: 1 });
    expect(flipX.isReflected).toBe(true);
    expect(flipX.rotationAngle).toBeCloseTo(0, 6);
    expect(flipX.axisX.x * flipX.axisY.y - flipX.axisX.y * flipX.axisY.x).toBeCloseTo(1, 6);

    const sheared = polarDecompose2x2({ a: 1.5, b: 0.4, c: 0.2, d: 0.8 });
    expect(sheared.isSheared).toBe(true);
    expect(
      sheared.axisX.x * sheared.axisY.y - sheared.axisX.y * sheared.axisY.x,
    ).toBeCloseTo(1, 6);
    expect(
      sheared.axisX.x * sheared.axisY.x + sheared.axisX.y * sheared.axisY.y,
    ).toBeCloseTo(0, 6);
  });

  test("退化零尺寸 localBounds（单点笔画或零半径圆）不产生 NaN/Infinity（Review Focus #1）", () => {
    const strokeObb = computeObjectObb({
      id: "s/1",
      type: "StrokeObject",
      position: { x: 10, y: 20 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: 0, top: 0, width: 0, height: 0 },
      renderPadding: 0,
    });
    expect(Number.isFinite(strokeObb.center.x)).toBe(true);
    expect(Number.isFinite(strokeObb.center.y)).toBe(true);
    expect(Number.isFinite(strokeObb.halfW)).toBe(true);
    expect(Number.isFinite(strokeObb.halfH)).toBe(true);
    expect(strokeObb.halfW).toBe(0);
    expect(strokeObb.halfH).toBe(0);

    const circleObb = computeObjectObb({
      id: "c/0",
      type: "CircleObject",
      position: { x: 0, y: 0 },
      transform: { a: 0, b: 0, c: 0, d: 0 },
      localBounds: { left: 0, top: 0, width: 0, height: 0 },
      renderPadding: 0,
    });
    expect(Number.isFinite(circleObb.angle)).toBe(true);
    expect(circleObb.axisX.x * circleObb.axisY.y - circleObb.axisX.y * circleObb.axisY.x).toBeCloseTo(1, 6);
  });

  test("斜切且翻转（det < 0）对象输出右手正交 OBB 且沿第一列镜像连续分解", () => {
    const obb = computeObjectObb({
      id: "e/1",
      type: "EllipseObject",
      position: { x: 50, y: 60 },
      transform: { a: 1.4, b: 0.25, c: 0.15, d: -0.9 },
      localBounds: { left: -30, top: -15, width: 60, height: 30 },
      renderPadding: 2,
    });
    expect(obb.axisX.x * obb.axisY.y - obb.axisX.y * obb.axisY.x).toBeCloseTo(1, 6);
    expect(obb.axisX.x * obb.axisY.x + obb.axisX.y * obb.axisY.y).toBeCloseTo(0, 6);
    // 垂直翻转（d < 0）等价于 R(≈180°) * FlipH，局部上边向量 -axisY 朝下（y > 0）
    expect(-obb.axisY.y).toBeGreaterThan(0);
    expect(obb.halfW).toBeGreaterThan(30);
    expect(obb.halfH).toBeGreaterThan(10);
  });

  test("worldToObbLocal 与 obbLocalToWorld 互逆，containsPointInObb 支持旋转框命中", () => {
    const obb = computeObjectObb({
      id: "r/1",
      position: { x: 100, y: 100 },
      transform: {
        a: Math.cos(Math.PI / 4),
        b: Math.sin(Math.PI / 4),
        c: -Math.sin(Math.PI / 4),
        d: Math.cos(Math.PI / 4),
      },
      localBounds: { left: -40, top: -10, width: 80, height: 20 },
      renderPadding: 0,
    });

    const corners = getObbCorners(obb);
    expect(corners).toHaveLength(4);
    for (const c of corners) {
      const local = worldToObbLocal(obb, c);
      const back = obbLocalToWorld(obb, local);
      expect(back.x).toBeCloseTo(c.x, 5);
      expect(back.y).toBeCloseTo(c.y, 5);
    }

    const inside = obbLocalToWorld(obb, { x: 35, y: 0 });
    expect(containsPointInObb(obb, inside)).toBe(true);
    const outside = obbLocalToWorld(obb, { x: 0, y: 20 });
    expect(containsPointInObb(obb, outside)).toBe(false);
  });

  test("computeGroupObb 按指定基底角包住全部成员角点", () => {
    const group = computeGroupObb(
      [
        {
          id: "a",
          position: { x: 0, y: 0 },
          transform: { a: 1, b: 0, c: 0, d: 1 },
          localBounds: { left: -10, top: -10, width: 20, height: 20 },
          renderPadding: 0,
        },
        {
          id: "b",
          position: { x: 100, y: 0 },
          transform: { a: 1, b: 0, c: 0, d: 1 },
          localBounds: { left: -20, top: -30, width: 40, height: 60 },
          renderPadding: 0,
        },
      ],
      0,
    );
    expect(group.center.x).toBeCloseTo(55, 5);
    expect(group.center.y).toBeCloseTo(0, 5);
    expect(group.halfW).toBeCloseTo(65, 5);
    expect(group.halfH).toBeCloseTo(30, 5);
  });

  test("quantizeResizeCursor 随旋转角量化到正确 CSS 缩放光标", () => {
    expect(quantizeResizeCursor("scale-n", 0)).toBe("ns-resize");
    expect(quantizeResizeCursor("scale-n", Math.PI / 2)).toBe("ew-resize");
    expect(quantizeResizeCursor("scale-nw", 0)).toBe("nwse-resize");
    expect(quantizeResizeCursor("scale-ne", 0)).toBe("nesw-resize");
    expect(quantizeResizeCursor("scale-e", Math.PI / 4)).toBe("nwse-resize");
  });

  test("computeGroupObb 对斜切笔画避免双重外框膨胀并与真实世界 boundingBox 紧贴", () => {
    // 复现 Castle/141 经多选非等比缩放后的斜切矩阵
    const baseT = {
      a: -0.08490238479184034,
      b: 1.4429875452306062,
      c: 63.037395705386686,
      d: 3.7089892037834247,
    };
    const scaledT = {
      a: 0.6 * baseT.a,
      b: 1.8 * baseT.b,
      c: 0.6 * baseT.c,
      d: 1.8 * baseT.d,
    };
    const entry = {
      id: "Castle/141",
      position: { x: 191.1608, y: 761.8261 },
      transform: scaledT,
      localBounds: { left: 0, top: -5.875, width: 147.8711, height: 5.875 },
      boundingBox: {
        left: -229.74,
        top: 0,
        width: 229.74,
        height: 344.85,
      },
      renderPadding: 2,
    };

    const group = computeGroupObb([entry], 0);
    expect(group.halfW * 2).toBeCloseTo(229.74 + 4, 0);
    expect(group.halfH * 2).toBeCloseTo(344.85 + 4, 0);
  });

  test("computeObjectObb 与世界 boundingBox 求交时保持 45° 旋转矩形的紧致尺寸", () => {
    const cos = Math.SQRT1_2;
    const sin = Math.SQRT1_2;
    const hw = 60;
    const hh = 30;
    // 45° 旋转后的真实轴对齐世界包围盒半宽/半高
    const aabbHalf = hw * cos + hh * sin;
    const entry = {
      id: "rot/45",
      position: { x: 100, y: 100 },
      transform: { a: cos, b: sin, c: -sin, d: cos },
      localBounds: { left: -hw, top: -hh, width: hw * 2, height: hh * 2 },
      boundingBox: {
        left: -aabbHalf,
        top: -aabbHalf,
        width: aabbHalf * 2,
        height: aabbHalf * 2,
      },
      renderPadding: 0,
    };

    const obb = computeObjectObb(entry);
    expect(obb.halfW * 2).toBeCloseTo(120, 4);
    expect(obb.halfH * 2).toBeCloseTo(60, 4);
  });

  test("单对象纯旋转 360° 时 computeObjectObb 尺寸恒定无呼吸", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 0.109, y: 0 },
      { x: 1.797, y: 0 },
      { x: 10.855, y: -0.969 },
      { x: 31.738, y: -3.688 },
      { x: 59.582, y: -5.656 },
      { x: 91.457, y: -5.875 },
      { x: 147.871, y: -5.875 },
    ];
    const baseT = {
      a: 0.928128263187194,
      b: 0.6379382924527073,
      c: 21.723610296075037,
      d: -29.29510545467241,
    };
    const buildRotatedEntry = (deg) => {
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const t = {
        a: cos * baseT.a - sin * baseT.b,
        b: sin * baseT.a + cos * baseT.b,
        c: cos * baseT.c - sin * baseT.d,
        d: sin * baseT.c + cos * baseT.d,
      };
      const wpts = pts.map((p) => ({
        x: t.a * p.x + t.c * p.y,
        y: t.b * p.x + t.d * p.y,
      }));
      const minX = Math.min(...wpts.map((p) => p.x));
      const maxX = Math.max(...wpts.map((p) => p.x));
      const minY = Math.min(...wpts.map((p) => p.y));
      const maxY = Math.max(...wpts.map((p) => p.y));
      return {
        id: "Castle/141",
        position: { x: 0, y: 0 },
        transform: t,
        localBounds: { left: 0, top: -5.875, width: 147.871, height: 5.875 },
        boundingBox: { left: minX, top: minY, width: maxX - minX, height: maxY - minY },
        renderPadding: 2,
      };
    };

    const obb0 = computeObjectObb(buildRotatedEntry(0));
    for (let deg = 15; deg < 360; deg += 15) {
      const obb = computeObjectObb(buildRotatedEntry(deg));
      expect(obb.halfW).toBeCloseTo(obb0.halfW, 6);
      expect(obb.halfH).toBeCloseTo(obb0.halfH, 6);
    }
  });

  test("镜像翻转态（det < 0）绕 360° 连续旋转时 polarDecompose2x2 角度单调连续无 180° 跳变", () => {
    const matrices = [
      { a: -1, b: 0, c: 0, d: 1 },
      {
        a: 0.928128263187194,
        b: 0.6379382924527073,
        c: 21.723610296075037,
        d: -29.29510545467241,
      },
    ];
    const stepRad = Math.PI / 12;
    for (const baseT of matrices) {
      let prevAngle = polarDecompose2x2(baseT).rotationAngle;
      for (let deg = 15; deg <= 360; deg += 15) {
        const rad = (deg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const t = {
          a: cos * baseT.a - sin * baseT.b,
          b: sin * baseT.a + cos * baseT.b,
          c: cos * baseT.c - sin * baseT.d,
          d: sin * baseT.c + cos * baseT.d,
        };
        const nextAngle = polarDecompose2x2(t).rotationAngle;
        const diff = Math.atan2(
          Math.sin(nextAngle - prevAngle),
          Math.cos(nextAngle - prevAngle),
        );
        expect(diff).toBeCloseTo(stepRad, 5);
        prevAngle = nextAngle;
      }
    }
  });
});
