/**
 * @file 统一控制点描述符、命中优先级与专属几何点注册表测试
 * @description 覆盖通用 10 手柄布局、极值缩放下尺寸恒定、圆/椭圆专属几何点与缩放点错位共存。
 * @module ui/devices-dag/tools/modifier/handles/tests/handles
 * @author Zhou Chenyu
 */

import {
  computeObjectObb,
  buildTransformHandles,
  getGeometryHandleProvider,
  hitTestHandles,
  HANDLE_PRIORITIES,
} from "../index.js";

describe("ControlHandle providers & hit testing", () => {
  test("buildTransformHandles 生成 8 缩放 + 1 旋转 + 1 旋转中心且屏幕尺寸不随缩放改变", () => {
    const entry = {
      id: "c/1",
      type: "CircleObject",
      position: { x: 100, y: 100 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      localBounds: { left: -40, top: -40, width: 80, height: 80 },
      renderPadding: 2,
      geometryMetrics: { radius: 40 },
    };
    const obb = computeObjectObb(entry);
    const hZoom1 = buildTransformHandles(obb, obb.center, 1);
    const hZoom01 = buildTransformHandles(obb, obb.center, 0.1);
    const hZoom10 = buildTransformHandles(obb, obb.center, 10);

    expect(hZoom1).toHaveLength(10);
    expect(hZoom1.filter((h) => h.role === "scale")).toHaveLength(8);
    expect(hZoom1.filter((h) => h.role === "rotate")).toHaveLength(1);
    expect(hZoom1.filter((h) => h.role === "pivot")).toHaveLength(1);

    const rot1 = hZoom1.find((h) => h.id === "rotate");
    const rot01 = hZoom01.find((h) => h.id === "rotate");
    const rot10 = hZoom10.find((h) => h.id === "rotate");
    expect(rot1.radiusPx).toBe(rot01.radiusPx);
    expect(rot1.radiusPx).toBe(rot10.radiusPx);
    expect(rot1.hitRadiusPx).toBeGreaterThanOrEqual(10);
    // 旋转柄应位于视觉上方
    expect(rot1.worldPos.y).toBeLessThan(obb.center.y - obb.halfH);
  });

  test("CircleObject 与 EllipseObject 专属几何点与 8 个缩放点错位共存（Review Focus #4）", () => {
    for (const zoom of [1, 10]) {
      const circleEntry = {
        id: "c/1",
        type: "CircleObject",
        position: { x: 0, y: 0 },
        transform: { a: 1, b: 0, c: 0, d: 1 },
        localBounds: { left: -40, top: -40, width: 80, height: 80 },
        renderPadding: 1.5,
        geometryMetrics: { radius: 40 },
      };
      const cObb = computeObjectObb(circleEntry);
      const cScale = buildTransformHandles(cObb, cObb.center, zoom).filter(
        (h) => h.role === "scale",
      );
      const cGeom = getGeometryHandleProvider("CircleObject").getHandles(
        circleEntry,
        zoom,
        cObb,
      );
      expect(cGeom).toHaveLength(1);
      expect(cGeom[0].group).toBe("geometry");
      for (const s of cScale) {
        const dist = Math.hypot(
          cGeom[0].worldPos.x - s.worldPos.x,
          cGeom[0].worldPos.y - s.worldPos.y,
        );
        expect(dist).toBeGreaterThan(12 / zoom);
      }

      const ellipseEntry = {
        id: "e/1",
        type: "EllipseObject",
        position: { x: 0, y: 0 },
        transform: { a: 1, b: 0, c: 0, d: 1 },
        localBounds: { left: -60, top: -30, width: 120, height: 60 },
        renderPadding: 1.5,
        geometryMetrics: { radiusX: 60, radiusY: 30 },
      };
      const eObb = computeObjectObb(ellipseEntry);
      const eScale = buildTransformHandles(eObb, eObb.center, zoom).filter(
        (h) => h.role === "scale",
      );
      const eGeom = getGeometryHandleProvider("EllipseObject").getHandles(
        ellipseEntry,
        zoom,
        eObb,
      );
      expect(eGeom).toHaveLength(2);
      for (const g of eGeom) {
        for (const s of eScale) {
          const dist = Math.hypot(
            g.worldPos.x - s.worldPos.x,
            g.worldPos.y - s.worldPos.y,
          );
          expect(dist).toBeGreaterThan(12 / zoom);
        }
      }
    }
  });

  test("hitTestHandles 按 priority 优先命中专属点与旋转中心", () => {
    const handles = [
      {
        id: "scale-e",
        priority: HANDLE_PRIORITIES.SCALE,
        worldPos: { x: 10, y: 0 },
        hitRadiusPx: 12,
      },
      {
        id: "geom:radius",
        priority: HANDLE_PRIORITIES.GEOMETRY,
        worldPos: { x: 12, y: 0 },
        hitRadiusPx: 12,
      },
    ];
    const hit = hitTestHandles(handles, { x: 10.5, y: 0 }, 1);
    expect(hit.id).toBe("geom:radius");
  });

  test("CircleObject 与 EllipseObject 专属几何点 computePatch 输出正值 data 补丁", () => {
    const circleProvider = getGeometryHandleProvider("CircleObject");
    const cPatch = circleProvider.computePatch(
      { id: "geom:radius", meta: { initialRadius: 40, dirLocal: { x: Math.SQRT1_2, y: Math.SQRT1_2 } } },
      { x: 60 * Math.SQRT1_2, y: 60 * Math.SQRT1_2 },
      {
        entry: { position: { x: 0, y: 0 }, transform: { a: 1, b: 0, c: 0, d: 1 } },
        startWorldPos: { x: 40 * Math.SQRT1_2, y: 40 * Math.SQRT1_2 },
      },
    );
    expect(cPatch.data.radius).toBeCloseTo(60, 4);

    // 拖到中心以里仍夹紧为正最小值
    const cMin = circleProvider.computePatch(
      { id: "geom:radius", meta: { initialRadius: 40, dirLocal: { x: Math.SQRT1_2, y: Math.SQRT1_2 } } },
      { x: -100, y: -100 },
      {
        entry: { position: { x: 0, y: 0 }, transform: { a: 1, b: 0, c: 0, d: 1 } },
        startWorldPos: { x: 40 * Math.SQRT1_2, y: 40 * Math.SQRT1_2 },
      },
    );
    expect(cMin.data.radius).toBeGreaterThan(0);

    const ellipseProvider = getGeometryHandleProvider("EllipseObject");
    const ePatch = ellipseProvider.computePatch(
      { id: "geom:radiusX", meta: { axis: "x", initialRadius: 60 } },
      { x: 80, y: 0 },
      {
        entry: { position: { x: 0, y: 0 }, transform: { a: 1, b: 0, c: 0, d: 1 } },
        startWorldPos: { x: 42, y: 0 },
      },
    );
    expect(ePatch.data.radiusX).toBeCloseTo(98, 4);
  });
});
