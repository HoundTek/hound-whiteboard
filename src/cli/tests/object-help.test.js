/**
 * @file CLI 对象数据契约测试
 * @description 验证 help objects 的 property 默认值与 kernel 一致、示例可反序列化，以及 JSON/文本输出结构。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import {
  OBJECT_SCHEMAS,
  OBJECT_SEE_ALSO,
  formatObjectsHelp,
  objectsHelpJson,
} from "../object-schema.js";
import { validateObjectProps } from "../../kernel/objects/object-validation.js";
import { deserialize } from "../../kernel/objects/object-deserializer.js";
import {
  DEFAULT_STROKE_PROPERTY,
  StrokeObject,
} from "../../kernel/objects/stroke/stroke.js";
import {
  CircleObject,
  DEFAULT_CIRCLE_PROPERTY,
} from "../../kernel/objects/graph/circle.js";
import {
  DEFAULT_ELLIPSE_PROPERTY,
  EllipseObject,
} from "../../kernel/objects/graph/ellipse.js";
import {
  DEFAULT_POLYGON_PROPERTY,
  PolygonObject,
} from "../../kernel/objects/graph/polygon.js";

describe("对象数据契约", () => {
  jest.setTimeout(10000);

  /**
   * 各类型的 kernel 默认属性
   * @type {Object<string, Record<string, *>>}
   */
  const DEFAULTS = {
    StrokeObject: DEFAULT_STROKE_PROPERTY,
    CircleObject: DEFAULT_CIRCLE_PROPERTY,
    EllipseObject: DEFAULT_ELLIPSE_PROPERTY,
    PolygonObject: DEFAULT_POLYGON_PROPERTY,
  };

  /**
   * 各类型对应的对象类
   * @type {Object<string, Function>}
   */
  const CLASSES = {
    StrokeObject,
    CircleObject,
    EllipseObject,
    PolygonObject,
  };

  test("property 条目与 kernel 默认属性一致", () => {
    for (const schema of OBJECT_SCHEMAS) {
      const defaults = DEFAULTS[schema.type];
      expect(schema.property.map((field) => field.name)).toEqual(
        Object.keys(defaults),
      );
      for (const field of schema.property) {
        expect(field.default).toEqual(defaults[field.name]);
        expect(field.type).toEqual(expect.any(String));
        expect(field.description).toMatch(/^help\.objects\.field\./);
      }
    }
  });

  test("示例可反序列化为对应对象", () => {
    for (const schema of OBJECT_SCHEMAS) {
      const restored = deserialize({
        id: `schema/${schema.type}`,
        position: schema.example.position,
        transform: { a: 1, b: 0, c: 0, d: 1 },
        property: {},
        data: schema.example.data,
        type: schema.type,
      });
      expect(restored).toBeInstanceOf(CLASSES[schema.type]);
    }
  });

  test("JSON 含通用字段、四类对象与默认值", () => {
    const json = objectsHelpJson();
    expect(json.schemaVersion).toBe(1);
    expect(json.types.map((schema) => schema.type)).toEqual([
      "StrokeObject",
      "CircleObject",
      "EllipseObject",
      "PolygonObject",
    ]);
    expect(json.commonFields.map((field) => field.field)).toEqual([
      "position",
      "transform",
      "property",
      "data",
    ]);
    const circle = json.types.find((schema) => schema.type === "CircleObject");
    expect(circle.position).toBe("center");
    expect(circle.data).toEqual([
      expect.objectContaining({
        name: "radius",
        type: "number",
        required: true,
      }),
    ]);
    expect(circle.property).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fillColor", default: null }),
        expect.objectContaining({ name: "strokeWidth", default: 3 }),
      ]),
    );
    expect(circle.example).toEqual({
      type: "CircleObject",
      position: { x: 100, y: 100 },
      data: { radius: 20 },
    });
  });

  test("四个示例通过 kernel 契约校验", () => {
    for (const schema of OBJECT_SCHEMAS) {
      expect(
        validateObjectProps(schema.type, {
          position: schema.example.position,
          data: schema.example.data,
        }),
      ).toBeNull();
    }
  });

  test("文本与 JSON 的 seeAlso 对齐", () => {
    const json = objectsHelpJson();
    expect(json.seeAlso).toEqual(OBJECT_SEE_ALSO);
    const text = formatObjectsHelp();
    for (const topic of OBJECT_SEE_ALSO) {
      expect(text).toContain(`hwb ${topic}`);
    }
  });

  test("文本含四类对象、data/property 与示例", () => {
    const text = formatObjectsHelp();
    for (const type of [
      "StrokeObject",
      "CircleObject",
      "EllipseObject",
      "PolygonObject",
    ]) {
      expect(text).toContain(type);
    }
    expect(text).toContain("通用字段：");
    expect(text).toContain("data：");
    expect(text).toContain("property（默认值）：");
    expect(text).toContain("hwb add --daemon board1");
  });
});
