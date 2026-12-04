/**
 * @file 预览版本兼容判断测试
 * @description 覆盖预览叠加、远端光标分组与视图跟随的兼容规则。
 * @module kernel/hit/tests/preview-version-compat.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { PersistentOperationSet } from "../operation-set.js";
import { canApplyPreview, canShowCursor, shouldAdvanceView } from "../preview-version-compat.js";

describe("预览版本兼容", () => {
  test("同组且全部真实父版本属于当前视图时才可叠加", () => {
    const view = new PersistentOperationSet().add("a/op-2").add("a/op-1");

    expect(canApplyPreview(view, "main", "main", ["a/op-1"])).toBe(true);
    expect(canApplyPreview(view, "main", "main", ["a/op-1", "a/op-2"])).toBe(true);
    expect(canApplyPreview(view, "main", "main", ["a/op-1", "a/op-3"])).toBe(false);
    expect(canApplyPreview(undefined, "main", "main", ["a/op-1"])).toBe(false);
  });

  test("根预览保留根兼容规则，远端 null 组预览保持本端私有", () => {
    const view = new PersistentOperationSet().add("a/op-1");

    expect(canApplyPreview(undefined, "main", "main", [])).toBe(true);
    expect(canApplyPreview(view, "main", "group:a/op-2", ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, "main", null, ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, null, "main", ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, null, null, ["a/op-1"])).toBe(false);
    expect(canApplyPreview(undefined, null, null, [])).toBe(false);
  });

  test("光标只在同组显示，缺省按 main 兼容，null 保持私有", () => {
    expect(canShowCursor("main", "main")).toBe(true);
    expect(canShowCursor("main", undefined)).toBe(true);
    expect(canShowCursor("main", "group:a/op-1")).toBe(false);
    expect(canShowCursor(null, "main")).toBe(false);
    expect(canShowCursor(null, null)).toBe(false);
    expect(canShowCursor("main", null)).toBe(false);
  });

  test("view 只在 parent 命中时跟随", () => {
    expect(shouldAdvanceView("a/op-2", ["a/op-2", "b/op-1"])).toBe(true);
    expect(shouldAdvanceView("a/op-1", ["a/op-2"])).toBe(false);
  });
});
