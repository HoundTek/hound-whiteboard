/**
 * @file 信号类型注册表与 strict 契约校验测试
 * @description 锁定 SIGNAL_TYPES 协议键值并验证 strict 模式下的 payload 契约校验行为。
 * @author Zhou Chenyu
 */

import {
  DevicesDAG,
  SIGNAL_TYPES,
  validateSignal,
} from "../../index.js";

describe("SIGNAL_TYPES 与 payload 契约校验", () => {
  test("SIGNAL_TYPES 应锁定全部框架级协议值", () => {
    expect(SIGNAL_TYPES).toEqual({
      POSITION: "position",
      DISPLACEMENT: "displacement",
      END: "end",
      CANCEL: "cancel",
      OBJECT_END: "object-end",
      OBJECT_CANCEL: "object-cancel",
      SUCCESS: "success",
      DELETE: "delete",
      FLIP: "flip",
      END_ACTION: "end-action",
      PROPERTY: "property",
      TOOL_SWITCH: "tool-switch",
      BUTTON_PRESS: "button-press",
      TOUCH_CONTACTS: "touch-contacts",
      TRIGGER: "trigger",
      TRIGGER_REPEAT: "trigger-repeat",
      RELEASE: "release",
    });
    expect(Object.isFrozen(SIGNAL_TYPES)).toBe(true);
  });

  test("validateSignal 应放行合法框架信号与自定义应用信号", () => {
    expect(
      validateSignal({ type: "position", context: { value: { x: 1, y: 2 } } }),
    ).toEqual({ valid: true });
    expect(
      validateSignal({
        type: "displacement",
        context: { value: { x: -3, y: 4 } },
      }),
    ).toEqual({ valid: true });
    expect(
      validateSignal({
        type: "property",
        context: { value: { color: "#000" } },
      }),
    ).toEqual({ valid: true });
    expect(
      validateSignal({
        type: "tool-switch",
        context: { activeTool: "stroke" },
      }),
    ).toEqual({ valid: true });
    expect(
      validateSignal({
        type: "button-press",
        context: { toolName: "eraser" },
      }),
    ).toEqual({ valid: true });
    expect(
      validateSignal({
        type: "touch-contacts",
        context: { contacts: [] },
      }),
    ).toEqual({ valid: true });
    expect(validateSignal({ type: "end" })).toEqual({ valid: true });
    expect(validateSignal({ type: "debug:custom", context: { k: 1 } })).toEqual(
      { valid: true },
    );
  });

  test("validateSignal 应拒绝缺字段或类型错误的框架信号", () => {
    expect(validateSignal(null).valid).toBe(false);
    expect(validateSignal({ type: "" }).valid).toBe(false);
    expect(
      validateSignal({ type: "position", context: { value: { x: NaN, y: 0 } } })
        .valid,
    ).toBe(false);
    expect(validateSignal({ type: "displacement", context: {} }).valid).toBe(
      false,
    );
    expect(
      validateSignal({ type: "property", context: { value: ["not-plain"] } })
        .valid,
    ).toBe(false);
    expect(
      validateSignal({ type: "tool-switch", context: { activeTool: "" } })
        .valid,
    ).toBe(false);
    expect(
      validateSignal({ type: "button-press", context: {} }).valid,
    ).toBe(false);
    expect(
      validateSignal({ type: "touch-contacts", context: { contacts: "bad" } })
        .valid,
    ).toBe(false);
  });

  test("strict 模式下违背框架信号契约应抛错，非 strict 模式不阻塞分发", () => {
    const strictDag = new DevicesDAG({ strict: true });
    strictDag.configureNode("/sink", {
      handler(_pkt, ctx) {
        return ctx.stop();
      },
    });

    expect(() =>
      strictDag.dispatch({
        to: "/sink",
        signals: [{ type: "position", context: { value: "bad" } }],
      }),
    ).toThrow(/Invalid signal at "\/sink".*position/);

    expect(() =>
      strictDag.dispatch({
        to: "/sink",
        signals: [{ type: "position", context: { value: { x: 10, y: 20 } } }],
      }),
    ).not.toThrow();

    const relaxedDag = new DevicesDAG({ strict: false });
    const received = [];
    relaxedDag.configureNode("/sink", {
      handler(pkt, ctx) {
        received.push(pkt.signals);
        return ctx.stop();
      },
    });

    expect(() =>
      relaxedDag.dispatch({
        to: "/sink",
        signals: [{ type: "position", context: { value: "bad" } }],
      }),
    ).not.toThrow();
    expect(received).toHaveLength(1);
  });
});
