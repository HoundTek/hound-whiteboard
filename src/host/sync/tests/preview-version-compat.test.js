// SPDX-License-Identifier: MIT

import { PersistentOperationSet } from "../../../kernel/history/operation-set.js";
import { canApplyPreview, shouldAdvanceView } from "../preview-version-compat.js";

describe("预览版本兼容", () => {
  test("同组且全部真实父版本属于当前视图时才可叠加", () => {
    const view = new PersistentOperationSet().add("a/op-2").add("a/op-1");

    expect(canApplyPreview(view, "main", "main", ["a/op-1"])).toBe(true);
    expect(canApplyPreview(view, "main", "main", ["a/op-1", "a/op-2"])).toBe(true);
    expect(canApplyPreview(view, "main", "main", ["a/op-1", "a/op-3"])).toBe(false);
    expect(canApplyPreview(undefined, "main", "main", ["a/op-1"])).toBe(false);
  });

  test("根预览保留根兼容规则，组与显式 null 必须严格一致", () => {
    const view = new PersistentOperationSet().add("a/op-1");

    expect(canApplyPreview(undefined, "main", "main", [])).toBe(true);
    expect(canApplyPreview(view, "main", "group:a/op-2", ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, "main", null, ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, null, "main", ["a/op-1"])).toBe(false);
    expect(canApplyPreview(view, null, null, ["a/op-1"])).toBe(true);
  });

  test("view 只在 parent 命中时跟随", () => {
    expect(shouldAdvanceView("a/op-2", ["a/op-2", "b/op-1"])).toBe(true);
    expect(shouldAdvanceView("a/op-1", ["a/op-2"])).toBe(false);
  });
});
