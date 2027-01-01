/**
 * @file AOM 层结构与纯几何辅助单元测试
 * @description 验证 Layer 模型及世界范围、相交判定、覆盖区块与层成员集合的纯计算语义。
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { deserialize } from "../../objects/object-deserializer.js";
import {
  Layer,
  getObjectWorldRange,
  intersectsObjects,
  calculateCoveredChunkIds,
  collectLayerSemanticInactiveObjectIds,
  collectLayerRelationObjectIds,
} from "../aom-layer.js";

function makeCircle(id, x, y, radius) {
  return deserialize({
    type: "CircleObject",
    id,
    position: { x, y },
    transform: { a: 1, b: 0, c: 0, d: 1 },
    property: {},
    data: { radius },
  });
}

describe("aom-layer 纯几何与层成员计算", () => {
  test("getObjectWorldRange 与 intersectsObjects 准确判定相交与分离", () => {
    const a = makeCircle("obj/a", 0, 0, 20);
    const b = makeCircle("obj/b", 25, 0, 20);
    const c = makeCircle("obj/c", 200, 0, 10);

    expect(getObjectWorldRange(null)).toBeUndefined();
    expect(getObjectWorldRange(a)).toBeDefined();
    expect(intersectsObjects(a, b)).toBe(true);
    expect(intersectsObjects(a, c)).toBe(false);
  });

  test("intersectsObjects 计入粗笔画线宽留白，中心线不相交但着墨重叠时返回 true", () => {
    const thickHorizontal = deserialize({
      type: "StrokeObject",
      id: "stroke/thick",
      position: { x: 140, y: 368 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { color: "#007aff", width: 14 },
      data: { points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
    });
    const thinTouching = deserialize({
      type: "StrokeObject",
      id: "stroke/thin-hit",
      position: { x: 150, y: 372 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { color: "#ff0000", width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 0, y: 20 }] },
    });
    const thinSeparate = deserialize({
      type: "StrokeObject",
      id: "stroke/thin-miss",
      position: { x: 150, y: 383 },
      transform: { a: 1, b: 0, c: 0, d: 1 },
      property: { color: "#ff0000", width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 0, y: 20 }] },
    });

    expect(intersectsObjects(thickHorizontal, thinTouching)).toBe(true);
    expect(intersectsObjects(thickHorizontal, thinSeparate)).toBe(false);
  });

  test("calculateCoveredChunkIds 覆盖跨区块对象且非对象返回空集", () => {
    const spanning = makeCircle("obj/span", 1020, 100, 30);
    const chunks = calculateCoveredChunkIds(spanning, 1024, 1024);
    expect(chunks.size).toBeGreaterThanOrEqual(2);
    expect(calculateCoveredChunkIds(null, 1024, 1024).size).toBe(0);
  });

  test("Layer 活动与非活动语义下成员集合收集与 clear 重置", () => {
    const layer = new Layer(7);
    layer.activeObjects.add("a");
    layer.inactiveGraph.addNode("b");

    expect([...collectLayerSemanticInactiveObjectIds(layer)]).toEqual(["b"]);
    expect([...collectLayerRelationObjectIds(layer)].sort()).toEqual(["a", "b"]);

    layer.active = false;
    expect([...collectLayerSemanticInactiveObjectIds(layer)].sort()).toEqual(["a", "b"]);

    layer.clear();
    expect(layer.active).toBe(true);
    expect(layer.sealed).toBe(false);
    expect(layer.activeObjects.size).toBe(0);
    expect(layer.inactiveGraph.getNodes()).toEqual([]);
  });
});
