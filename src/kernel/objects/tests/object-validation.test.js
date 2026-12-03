// SPDX-License-Identifier: MIT

/**
 * @file 对象创建参数校验测试
 * @description 验证 validateObjectProps 对四类对象的 data / property / position / transform 规则与错误码。
 * @author Zhou Chenyu
 */

import {
  ObjectValidationError,
  validateObjectProps,
} from "../object-validation.js";
import { registerDeserializer } from "../object-deserializer.js";

describe("validateObjectProps", () => {
  test("四类对象的合法参数通过", () => {
    const cases = [
      ["StrokeObject", { data: { points: [{ x: 0, y: 0 }] } }],
      [
        "PolygonObject",
        {
          data: {
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 0 },
              { x: 5, y: 10 },
            ],
          },
        },
      ],
      ["CircleObject", { data: { radius: 10 } }],
      [
        "EllipseObject",
        { data: { radiusX: 10, radiusY: 5 } },
      ],
    ];
    for (const [type, props] of cases) {
      expect(validateObjectProps(type, props)).toBeNull();
    }
  });

  test("通用字段与类型专属字段返回对应错误码", () => {
    const cases = [
      ["CircleObject", null, "props_not_object"],
      ["CircleObject", {}, "data_not_object"],
      ["CircleObject", { data: [] }, "data_not_object"],
      [
        "CircleObject",
        { data: { radius: 1 }, property: [] },
        "property_not_object",
      ],
      [
        "CircleObject",
        { data: { radius: 1 }, position: { x: 1 } },
        "position_invalid",
      ],
      [
        "CircleObject",
        { data: { radius: 1 }, transform: { a: 1, b: 0, c: 0 } },
        "transform_invalid",
      ],
      ["StrokeObject", { data: { points: [] } }, "points_invalid"],
      [
        "StrokeObject",
        { data: { points: [{ x: 1 }] } },
        "points_invalid",
      ],
      [
        "PolygonObject",
        { data: { points: [] } },
        "points_invalid",
      ],
      ["CircleObject", { data: { radius: 0 } }, "radius_invalid"],
      ["CircleObject", { data: { radius: -1 } }, "radius_invalid"],
      ["CircleObject", { data: { radius: "10" } }, "radius_invalid"],
      [
        "EllipseObject",
        { data: { radiusX: 10 } },
        "axes_invalid",
      ],
      [
        "EllipseObject",
        { data: { radiusX: 10, radiusY: 0 } },
        "axes_invalid",
      ],
    ];
    for (const [type, props, code] of cases) {
      expect(validateObjectProps(type, props)).toMatchObject({ code });
    }
  });

  test("未知类型返回 unknown_type，已注册自定义类型通过", () => {
    expect(validateObjectProps("NopeObject", { data: {} })).toMatchObject({
      code: "unknown_type",
      field: "type",
    });
    registerDeserializer("TestCustomObject", {
      parse: (serialized) => serialized,
    });
    expect(
      validateObjectProps("TestCustomObject", { data: {} }),
    ).toBeNull();
    expect(
      validateObjectProps("StrokeObject", {
        data: { points: [{ x: 0, y: 0 }], closed: false },
      }),
    ).toBeNull();
  });

  test("ObjectValidationError 携带机器可读错误码与 issue", () => {
    const issue = validateObjectProps("CircleObject", { data: { radius: 0 } });
    const error = new ObjectValidationError(issue);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ObjectValidationError");
    expect(error.code).toBe("invalid_object_data");
    expect(error.issue).toEqual(issue);
    expect(error.message).toBe(issue.message);
  });
});
