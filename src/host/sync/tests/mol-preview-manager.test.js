/**
 * @file 远端分子预览管理器测试
 * @description 验证 MolPreviewManager 的视图兼容过滤、水位去重、墓碑防重放、超时兜底与按来源清理。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import { MolPreviewManager } from "../mol-preview-manager.js";

/**
 * 构造测试用宿主替身
 * @param {Object} [options={}]
 * @returns {Object}
 */
function createMockHost(options = {}) {
  const previewPositions = new Map();
  let renderCount = 0;
  const knownOps = new Set(options.knownOps ?? ["op-1"]);
  const groupId = options.groupId ?? "main";

  return {
    previewPositions,
    get renderCount() {
      return renderCount;
    },
    getBoardApi: () => ({
      queryViewDigest: () => ({ groupId }),
      hasOperationInView: (opId) => knownOps.has(opId),
    }),
    hasViewports: () => options.hasViewports ?? true,
    setPreviewPosition: (id, pos) => previewPositions.set(id, pos),
    clearPreviewPosition: (id) => previewPositions.delete(id),
    requestStaticRender: () => {
      renderCount += 1;
    },
    timeoutMs: options.timeoutMs ?? 50,
  };
}

describe("MolPreviewManager", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("mol-begin 与 mol-amend 应按 seq 单调更新预览并忽略乱序旧包", () => {
    const host = createMockHost();
    const manager = new MolPreviewManager(host);

    manager.applyMessage("peer-a", {
      kind: "mol-begin",
      molId: "m1",
      groupId: "main",
      baseParentIds: ["op-1"],
      entries: [{ objectId: "obj-1", before: { position: { x: 10, y: 20 } } }],
    });
    expect(host.previewPositions.get("obj-1")).toEqual({ x: 10, y: 20 });
    expect(host.renderCount).toBe(1);

    manager.applyMessage("peer-a", {
      kind: "mol-amend",
      mols: [
        {
          molId: "m1",
          seq: 2,
          groupId: "main",
          baseParentIds: ["op-1"],
          entries: [{ objectId: "obj-1", patch: { position: { x: 30, y: 40 } } }],
        },
      ],
    });
    expect(host.previewPositions.get("obj-1")).toEqual({ x: 30, y: 40 });
    expect(host.renderCount).toBe(2);

    // 乱序旧包 seq=1 应被忽略
    manager.applyMessage("peer-a", {
      kind: "mol-amend",
      mols: [
        {
          molId: "m1",
          seq: 1,
          groupId: "main",
          baseParentIds: ["op-1"],
          entries: [{ objectId: "obj-1", patch: { position: { x: 99, y: 99 } } }],
        },
      ],
    });
    expect(host.previewPositions.get("obj-1")).toEqual({ x: 30, y: 40 });
    expect(host.renderCount).toBe(2);

    manager.clearAll();
  });

  test("正式记录到达后应清除预览并写入结束墓碑阻止后续 amend 重放", () => {
    const host = createMockHost();
    const manager = new MolPreviewManager(host);

    manager.applyMessage("peer-a", {
      kind: "mol-begin",
      molId: "m1",
      groupId: "main",
      baseParentIds: ["op-1"],
      entries: [{ objectId: "obj-1", before: { position: { x: 1, y: 2 } } }],
    });
    expect(host.previewPositions.has("obj-1")).toBe(true);

    manager.applyFormalRecords([{ source: "peer-a", molId: "m1" }]);
    expect(host.previewPositions.has("obj-1")).toBe(false);

    // 墓碑存在，后续迟到的 amend 不应复活预览
    manager.applyMessage("peer-a", {
      kind: "mol-amend",
      mols: [
        {
          molId: "m1",
          seq: 5,
          groupId: "main",
          baseParentIds: ["op-1"],
          entries: [{ objectId: "obj-1", patch: { position: { x: 50, y: 60 } } }],
        },
      ],
    });
    expect(host.previewPositions.has("obj-1")).toBe(false);
  });

  test("filterAwareness 应过滤跨组或未知基线版本的分子消息", () => {
    const host = createMockHost({ groupId: "main", knownOps: ["op-1"] });
    const manager = new MolPreviewManager(host);

    expect(
      manager.filterAwareness({
        kind: "mol-begin",
        molId: "m1",
        groupId: "other-group",
        baseParentIds: ["op-1"],
      }),
    ).toBeNull();

    const filtered = manager.filterAwareness({
      kind: "mol-amend",
      mols: [
        { molId: "m1", groupId: "main", baseParentIds: ["op-1"], entries: [] },
        { molId: "m2", groupId: "main", baseParentIds: ["op-missing"], entries: [] },
      ],
    });
    expect(filtered.mols.map((m) => m.molId)).toEqual(["m1"]);
  });

  test("超时未收到后续消息时应自动清除预览并触发刷新", () => {
    jest.useFakeTimers();
    const host = createMockHost({ timeoutMs: 100 });
    const manager = new MolPreviewManager(host);

    manager.applyMessage("peer-a", {
      kind: "mol-begin",
      molId: "m1",
      groupId: "main",
      baseParentIds: ["op-1"],
      entries: [{ objectId: "obj-1", before: { position: { x: 5, y: 5 } } }],
    });
    expect(host.previewPositions.has("obj-1")).toBe(true);
    expect(host.renderCount).toBe(1);

    jest.advanceTimersByTime(100);
    expect(host.previewPositions.has("obj-1")).toBe(false);
    expect(host.renderCount).toBe(2);
  });

  test("clearForSource 仅清理目标来源的预览且不影响其他来源", () => {
    const host = createMockHost();
    const manager = new MolPreviewManager(host);

    manager.applyMessage("peer-a", {
      kind: "mol-begin",
      molId: "m1",
      groupId: "main",
      baseParentIds: ["op-1"],
      entries: [{ objectId: "obj-a", before: { position: { x: 1, y: 1 } } }],
    });
    manager.applyMessage("peer-b", {
      kind: "mol-begin",
      molId: "m2",
      groupId: "main",
      baseParentIds: ["op-1"],
      entries: [{ objectId: "obj-b", before: { position: { x: 2, y: 2 } } }],
    });

    expect(manager.clearForSource("peer-a")).toBe(true);
    expect(host.previewPositions.has("obj-a")).toBe(false);
    expect(host.previewPositions.has("obj-b")).toBe(true);

    manager.clearAll();
  });
});
