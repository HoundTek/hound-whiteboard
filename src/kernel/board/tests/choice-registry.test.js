/**
 * @file 命名选择与远端选择注册表测试
 * @description 验证 choice 名校验、引用解析以及 RemoteChoiceRegistry 双侧索引一致性。
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import {
  ANONYMOUS_CHOICE_NAME,
  isValidChoiceName,
  serializeChoiceRef,
  parseChoiceRef,
  RemoteChoiceRegistry,
} from "../choice-registry.js";

describe("choice-registry", () => {
  test("isValidChoiceName 应拒绝空串、含斜杠、~ 前缀与超长名", () => {
    expect(isValidChoiceName("sel-1")).toBe(true);
    expect(isValidChoiceName("")).toBe(false);
    expect(isValidChoiceName("a/b")).toBe(false);
    expect(isValidChoiceName("~")).toBe(false);
    expect(isValidChoiceName("~abc")).toBe(false);
    expect(isValidChoiceName("a".repeat(65))).toBe(false);
  });

  test("serializeChoiceRef 与 parseChoiceRef 应可逆且将匿名桶还原为 undefined", () => {
    expect(parseChoiceRef(serializeChoiceRef("peer-a", "box"))).toEqual({
      source: "peer-a",
      name: "box",
    });
    expect(
      parseChoiceRef(serializeChoiceRef("peer-a", ANONYMOUS_CHOICE_NAME)),
    ).toEqual({
      source: "peer-a",
      name: undefined,
    });
  });

  test("RemoteChoiceRegistry 应维护同源迁移、本地优先忽略、撤销与按来源清理", () => {
    const registry = new RemoteChoiceRegistry();
    const localActive = new Set(["local-1"]);

    registry.applyChoose(
      ["obj-1", "local-1"],
      "peer-a",
      "group-a",
      (id) => localActive.has(id),
    );
    expect(registry.isRemoteActive("obj-1")).toBe(true);
    expect(registry.isRemoteActive("local-1")).toBe(false);
    expect(registry.remoteChoicesOf("obj-1")).toEqual([
      { source: "peer-a", name: "group-a" },
    ]);

    // 同源重新选择应迁移而非叠加
    registry.applyChoose(["obj-1"], "peer-a", "group-b");
    expect(registry.remoteChoicesOf("obj-1")).toEqual([
      { source: "peer-a", name: "group-b" },
    ]);

    // 多来源共存
    registry.applyChoose(["obj-1"], "peer-b");
    expect(registry.remoteChoicesOf("obj-1")).toHaveLength(2);

    // 清理 peer-a 不影响 peer-b
    expect(registry.clearSource("peer-a")).toEqual(["obj-1"]);
    expect(registry.remoteChoicesOf("obj-1")).toEqual([
      { source: "peer-b", name: undefined },
    ]);

    // revoke 清空所有来源
    registry.revoke("obj-1");
    expect(registry.isRemoteActive("obj-1")).toBe(false);
    expect(registry.queryAll()).toEqual([]);
  });
});
