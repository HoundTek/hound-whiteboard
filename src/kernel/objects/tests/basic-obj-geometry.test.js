// SPDX-License-Identifier: MIT

/**
 * @file 对象局部包围盒、几何摘要标量、变换版本号与 pivot 序列化测试
 * @description 覆盖 BasicObject 及子类 getLocalBounds / getGeometryMetrics / setTransform / property.pivot 与 isDirected 移除。
 * @module kernel/objects/tests/basic-obj-geometry
 * @author Zhou Chenyu
 */

import { CircleObject } from "../graph/circle.js";
import { EllipseObject } from "../graph/ellipse.js";
import { PolygonObject } from "../graph/polygon.js";
import { StrokeObject } from "../stroke/stroke.js";
import { Matrix, Vector } from "../../utils/math.js";

describe("BasicObject geometry foundations", () => {
  test("CircleObject 旋转后 getLocalBounds 仍返回未变换局部包围盒且 getGeometryMetrics 返回 radius", () => {
    const circle = new CircleObject("c/1", new Vector(10, 20), {}, { radius: 20 });
    const prevVersion = circle.geometryVersion;
    circle.setTransform(Matrix.identity().rotate(Math.PI / 4));

    expect(circle.geometryVersion).toBe(prevVersion + 1);
    const localBounds = circle.getLocalBounds();
    expect(localBounds.left).toBe(-20);
    expect(localBounds.top).toBe(-20);
    expect(localBounds.width).toBe(40);
    expect(localBounds.height).toBe(40);
    expect(circle.getGeometryMetrics()).toEqual({ radius: 20 });
  });

  test("EllipseObject getLocalBounds 与 getGeometryMetrics 返回双轴未变换值", () => {
    const ellipse = new EllipseObject(
      "e/1",
      new Vector(0, 0),
      {},
      { radiusX: 30, radiusY: 12 },
    );
    ellipse.setTransform(Matrix.identity().rotate(Math.PI / 6));

    const localBounds = ellipse.getLocalBounds();
    expect(localBounds.left).toBe(-30);
    expect(localBounds.top).toBe(-12);
    expect(localBounds.width).toBe(60);
    expect(localBounds.height).toBe(24);
    expect(ellipse.getGeometryMetrics()).toEqual({ radiusX: 30, radiusY: 12 });
  });

  test("StrokeObject 缩放后 getLocalBounds 保持局部点包围盒且 getGeometryMetrics 为 null", () => {
    const stroke = new StrokeObject(
      "s/1",
      new Vector(5, 5),
      {},
      {
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 5 },
        ],
      },
    );
    stroke.setTransform(Matrix.identity().scale(2));

    const localBounds = stroke.getLocalBounds();
    expect(localBounds.left).toBe(0);
    expect(localBounds.top).toBe(0);
    expect(localBounds.width).toBe(10);
    expect(localBounds.height).toBe(5);
    expect(stroke.getGeometryMetrics()).toBeNull();
  });

  test("PolygonObject getLocalBounds 返回局部包围盒且 setTransform 递增 geometryVersion", () => {
    const polygon = new PolygonObject(
      "p/1",
      new Vector(0, 0),
      {},
      {
        points: [
          { x: -5, y: 0 },
          { x: 15, y: 0 },
          { x: 15, y: 20 },
        ],
      },
    );
    const prevVersion = polygon.geometryVersion;
    polygon.setTransform(Matrix.identity().rotate(Math.PI / 3));

    expect(polygon.geometryVersion).toBe(prevVersion + 1);
    const localBounds = polygon.getLocalBounds();
    expect(localBounds.left).toBe(-5);
    expect(localBounds.top).toBe(0);
    expect(localBounds.width).toBe(20);
    expect(localBounds.height).toBe(20);
    expect(polygon.getGeometryMetrics()).toBeNull();
  });

  test("StrokeObject 与 CircleObject 的 property.pivot 可完整往返序列化", () => {
    const stroke = new StrokeObject(
      "s/2",
      new Vector(10, 20),
      { pivot: { x: 3, y: -4 } },
      { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    );
    const parsedStroke = StrokeObject.parse(stroke.serialize());
    expect(parsedStroke.property.pivot).toEqual({ x: 3, y: -4 });

    const circle = new CircleObject(
      "c/2",
      new Vector(10, 20),
      { pivot: { x: -5, y: 8 } },
      { radius: 15 },
    );
    const parsedCircle = CircleObject.parse(circle.serialize());
    expect(parsedCircle.property.pivot).toEqual({ x: -5, y: 8 });
  });

  test("isDirected 已从 StrokeObject 与 CircleObject 移除", () => {
    const stroke = new StrokeObject("s/3", new Vector(0, 0), {}, { points: [] });
    const circle = new CircleObject("c/3", new Vector(0, 0), {}, { radius: 5 });
    expect(typeof stroke.isDirected).toBe("undefined");
    expect(typeof circle.isDirected).toBe("undefined");
  });

  test("StrokeObject.getRenderPadding() 返回未缩放半线宽，不随 transform 放大", () => {
    const stroke = new StrokeObject(
      "s/4",
      new Vector(0, 0),
      { width: 4 },
      {
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 5 },
        ],
      },
    );
    expect(stroke.getRenderPadding()).toBe(2);

    stroke.setTransform(new Matrix(15, 0, 0, 15));
    expect(stroke.getRenderPadding()).toBe(2);

    stroke.setTransform(new Matrix(10, 0, 0, 2));
    expect(stroke.getRenderPadding()).toBe(2);
  });
});
