/**
 * @file 橡皮擦除预览状态仓测试
 * @description 验证 ErasePreviewStore 的本机优先读取、远端按来源隔离与差集失效计算。
 * @author Zhou Chenyu
 */

import { ErasePreviewStore } from "../erase-preview-store.js";

describe("ErasePreviewStore", () => {
  test("本机预览优先于远端预览且 setLocal 返回前后并集", () => {
    const store = new ErasePreviewStore();
    store.setRemote("peer-a", ["obj-1", "obj-2"], "#00aa00");

    const surviving = [{ id: "part-1" }];
    const affected1 = store.setLocal(
      new Map([["obj-1", { surviving }]]),
      "#ff0000",
    );
    expect([...affected1]).toEqual(["obj-1"]);
    expect(store.get("obj-1")).toEqual({ surviving, color: "#ff0000" });
    expect(store.get("obj-2")).toEqual({ surviving: null, color: "#00aa00" });

    // 清空本机预览后回退到远端预览，且 affected 包含已移除的 obj-1
    const affected2 = store.setLocal(new Map());
    expect([...affected2]).toEqual(["obj-1"]);
    expect(store.get("obj-1")).toEqual({ surviving: null, color: "#00aa00" });
  });

  test("setRemote 与 clearRemote 应按来源隔离并返回全部受影响 id", () => {
    const store = new ErasePreviewStore();
    expect([...store.setRemote("peer-a", ["a1", "a2"])].sort()).toEqual([
      "a1",
      "a2",
    ]);
    expect([...store.setRemote("peer-b", ["b1"], "#123456")]).toEqual(["b1"]);

    // 更新 peer-a 为空集合仅清理 peer-a，不影响 peer-b
    expect([...store.setRemote("peer-a", [])].sort()).toEqual(["a1", "a2"]);
    expect(store.get("a1")).toBeUndefined();
    expect(store.get("b1")).toEqual({ surviving: null, color: "#123456" });

    // clearRemote 清空剩余远端预览
    expect([...store.clearRemote()]).toEqual(["b1"]);
    expect(store.get("b1")).toBeUndefined();
    expect(store.clearRemote().size).toBe(0);
  });
});
