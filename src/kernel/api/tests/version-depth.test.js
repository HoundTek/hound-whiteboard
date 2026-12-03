/**
 * @file 历史版本深度测试
 * @description 验证深父链、汇合分支与缺失父版本的深度计算口径。
 * @module kernel/api/tests/version-depth.test
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { computeVersionDepths } from "../version-depth.js";

/**
 * 构造线性父链版本表
 * @param {number} length - 链长
 * @returns {Map<string, {id: string, parentIds: string[]}>} 版本表
 */
function createChain(length) {
  const versionById = new Map();
  for (let index = 1; index <= length; index += 1) {
    const id = `a/op-${index}`;
    versionById.set(id, {
      id,
      parentIds: index === 1 ? [] : [`a/op-${index - 1}`],
    });
  }
  return versionById;
}

describe("computeVersionDepths", () => {
  test("两万层父链不爆栈且深度等于链长", () => {
    const versionById = createChain(20000);

    const depths = computeVersionDepths(versionById);

    expect(depths.get("a/op-1")).toBe(1);
    expect(depths.get("a/op-20000")).toBe(20000);
  });

  test("汇合分支深度取最长父链", () => {
    const versionById = createChain(4);
    versionById.set("b/op-1", {
      id: "b/op-1",
      parentIds: ["a/op-2", "a/op-4"],
    });

    const depths = computeVersionDepths(versionById);

    expect(depths.get("b/op-1")).toBe(5);
  });

  test("父版本缺失按深度 1 处理", () => {
    const versionById = new Map([
      ["a/op-1", { id: "a/op-1", parentIds: [] }],
      ["b/op-1", { id: "b/op-1", parentIds: ["missing/op-1"] }],
    ]);

    const depths = computeVersionDepths(versionById);

    expect(depths.get("b/op-1")).toBe(2);
    expect(depths.has("missing/op-1")).toBe(false);
  });
});
