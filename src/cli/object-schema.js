/**
 * @file CLI 对象数据契约
 * @description 四类白板对象的 position / data / property 字段、默认值与 add 示例，供 help objects 输出文本与结构化 JSON。
 * @module cli/object-schema
 * @author Zhou Chenyu
 */

import { t } from "./i18n.js";
import { DEFAULT_STROKE_PROPERTY } from "../kernel/objects/stroke/stroke.js";
import { DEFAULT_CIRCLE_PROPERTY } from "../kernel/objects/graph/circle.js";
import { DEFAULT_ELLIPSE_PROPERTY } from "../kernel/objects/graph/ellipse.js";
import { DEFAULT_POLYGON_PROPERTY } from "../kernel/objects/graph/polygon.js";

/**
 * property 字段的类型文本
 * @type {Object<string, string>}
 */
const PROPERTY_TYPES = {
  color: "string",
  width: "number",
  lineJoin: '"round"|"bevel"',
  lineCap: '"round"|"butt"',
  fillColor: "string|null",
  strokeColor: "string|null",
  strokeWidth: "number",
};

/**
 * property 字段的说明字典 key
 * @type {Object<string, string>}
 */
const PROPERTY_DESCRIPTIONS = {
  color: "help.objects.field.color",
  width: "help.objects.field.width",
  lineJoin: "help.objects.field.lineJoin",
  lineCap: "help.objects.field.lineCap",
  fillColor: "help.objects.field.fillColor",
  strokeColor: "help.objects.field.strokeColor",
  strokeWidth: "help.objects.field.strokeWidth",
};

/**
 * 四类对象共享字段
 * @type {Array<{field: string, type: string, description: string}>}
 */
const COMMON_FIELDS = [
  {
    field: "position",
    type: "{x:number,y:number}",
    description: "help.objects.field.position",
  },
  {
    field: "transform",
    type: "{a,b,c,d}",
    description: "help.objects.field.transform",
  },
  {
    field: "property",
    type: "object",
    description: "help.objects.field.property",
  },
  {
    field: "data",
    type: "object",
    description: "help.objects.field.data",
  },
];

/**
 * 对象契约相关命令（文本与 JSON 共用的 seeAlso）
 * @type {string[]}
 */
const OBJECT_SEE_ALSO = ["add", "batch", "modify", "show", "help"];

/**
 * 由 kernel 默认属性生成 property 条目
 * @param {Record<string, *>} defaults - kernel 导出的默认属性
 * @returns {Array<{name: string, type: string, default: *, description: string}>} property 条目
 */
function propertyEntries(defaults) {
  return Object.entries(defaults).map(([name, value]) => ({
    name,
    type: PROPERTY_TYPES[name],
    default: value,
    description: PROPERTY_DESCRIPTIONS[name],
  }));
}

/**
 * 四类对象的数据契约
 * @type {Array<{type: string, position: string, positionDescription: string, data: Array<Object>, property: Array<Object>, example: Object, cli: string}>}
 */
const OBJECT_SCHEMAS = [
  {
    type: "StrokeObject",
    position: "anchor",
    positionDescription: "help.objects.position.anchor",
    data: [
      {
        name: "points",
        type: "Array<{x:number,y:number}>",
        required: true,
        description: "help.objects.field.pointsStroke",
      },
    ],
    property: propertyEntries(DEFAULT_STROKE_PROPERTY),
    example: {
      type: "StrokeObject",
      position: { x: 100, y: 100 },
      data: {
        points: [
          { x: 0, y: 0 },
          { x: 80, y: 40 },
          { x: 160, y: 0 },
        ],
      },
    },
    cli: `hwb add --daemon board1 --type StrokeObject --position 100,100 --data '{"points":[{"x":0,"y":0},{"x":80,"y":40},{"x":160,"y":0}]}'`,
  },
  {
    type: "CircleObject",
    position: "center",
    positionDescription: "help.objects.position.center",
    data: [
      {
        name: "radius",
        type: "number",
        required: true,
        description: "help.objects.field.radius",
      },
    ],
    property: propertyEntries(DEFAULT_CIRCLE_PROPERTY),
    example: {
      type: "CircleObject",
      position: { x: 100, y: 100 },
      data: { radius: 20 },
    },
    cli: `hwb add --daemon board1 --type CircleObject --position 100,100 --data '{"radius":20}'`,
  },
  {
    type: "EllipseObject",
    position: "center",
    positionDescription: "help.objects.position.center",
    data: [
      {
        name: "radiusX",
        type: "number",
        required: true,
        description: "help.objects.field.radiusX",
      },
      {
        name: "radiusY",
        type: "number",
        required: true,
        description: "help.objects.field.radiusY",
      },
    ],
    property: propertyEntries(DEFAULT_ELLIPSE_PROPERTY),
    example: {
      type: "EllipseObject",
      position: { x: 100, y: 100 },
      data: { radiusX: 30, radiusY: 20 },
    },
    cli: `hwb add --daemon board1 --type EllipseObject --position 100,100 --data '{"radiusX":30,"radiusY":20}'`,
  },
  {
    type: "PolygonObject",
    position: "anchor",
    positionDescription: "help.objects.position.polygon",
    data: [
      {
        name: "points",
        type: "Array<{x:number,y:number}>",
        required: true,
        description: "help.objects.field.pointsPolygon",
      },
    ],
    property: propertyEntries(DEFAULT_POLYGON_PROPERTY),
    example: {
      type: "PolygonObject",
      position: { x: 100, y: 100 },
      data: {
        points: [
          { x: 0, y: 0 },
          { x: 80, y: 0 },
          { x: 40, y: 60 },
        ],
      },
    },
    cli: `hwb add --daemon board1 --type PolygonObject --position 100,100 --data '{"points":[{"x":0,"y":0},{"x":80,"y":0},{"x":40,"y":60}]}'`,
  },
];

/**
 * 格式化 property 默认值
 * @param {*} value - 默认值
 * @returns {string} 文本形式
 */
function formatDefault(value) {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/**
 * 渲染对象数据契约的文本帮助
 * @returns {string} 帮助文本
 */
function formatObjectsHelp() {
  const lines = [
    `${t("help.label.usage")}hwb help objects`,
    "",
    t("help.objects.title"),
    "",
    t("help.objects.intro"),
    "",
    t("help.objects.commonTitle"),
  ];
  for (const field of COMMON_FIELDS) {
    lines.push(`  ${field.field} ${field.type}  ${t(field.description)}`);
  }
  for (const schema of OBJECT_SCHEMAS) {
    lines.push("", schema.type);
    lines.push(
      `  ${t("help.objects.positionLabel")}${t(schema.positionDescription)}`,
    );
    lines.push(`  ${t("help.objects.dataTitle")}`);
    for (const field of schema.data) {
      const required = field.required
        ? t("help.objects.requiredSuffix", {
            label: t("help.objects.requiredLabel"),
          })
        : "";
      lines.push(
        `    ${field.name} ${field.type}  ${t(field.description)}${required}`,
      );
    }
    lines.push(`  ${t("help.objects.propertyTitle")}`);
    for (const field of schema.property) {
      const defaultText = t("help.objects.defaultSuffix", {
        label: t("help.objects.defaultLabel"),
        value: formatDefault(field.default),
      });
      lines.push(
        `    ${field.name} ${field.type}  ${t(field.description)}${defaultText}`,
      );
    }
    lines.push(`  ${t("help.objects.exampleTitle")}`);
    lines.push(`    ${schema.cli}`);
  }
  lines.push("", t("help.label.seeAlso"));
  for (const topic of OBJECT_SEE_ALSO) {
    lines.push(`  hwb ${topic}`);
  }
  return lines.join("\n");
}

/**
 * 渲染对象数据契约的结构化 JSON
 * @returns {Object} 帮助结构
 */
function objectsHelpJson() {
  return {
    schemaVersion: 1,
    title: t("help.objects.title"),
    summary: t("help.objects.summary"),
    commonFields: COMMON_FIELDS.map(({ field, type, description }) => ({
      field,
      type,
      description: t(description),
    })),
    types: OBJECT_SCHEMAS.map((schema) => ({
      type: schema.type,
      position: schema.position,
      positionDescription: t(schema.positionDescription),
      data: schema.data.map(({ name, type, required, description }) => ({
        name,
        type,
        required,
        description: t(description),
      })),
      property: schema.property.map(
        ({ name, type, default: value, description }) => ({
          name,
          type,
          default: value,
          description: t(description),
        }),
      ),
      example: schema.example,
      cli: schema.cli,
    })),
    seeAlso: [...OBJECT_SEE_ALSO],
  };
}

export {
  OBJECT_SCHEMAS,
  OBJECT_SEE_ALSO,
  formatObjectsHelp,
  objectsHelpJson,
};
