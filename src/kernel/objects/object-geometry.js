/**
 * @file 序列化对象几何
 * @description 从不实例化 BasicObject 的快照计算范围与世界包围矩形。
 * @module kernel/objects/object-geometry
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { getSerializedObjectRange } from "./object-deserializer.js";
import { RectangleRange } from "../range/index.js";
import { Vector } from "../utils/math.js";

/**
 * 计算序列化快照或轻量引用（ObjectBlobRef）的世界包围矩形
 * @param {Object} snapshotOrRef - 序列化对象快照或含 bounds 的轻量引用
 * @returns {RectangleRange|null} 世界包围矩形；缺少几何时为 null
 */
function getSerializedObjectWorldRect(snapshotOrRef) {
  if (!snapshotOrRef || typeof snapshotOrRef !== "object") return null;
  if (snapshotOrRef.bounds && typeof snapshotOrRef.bounds === "object") {
    const { left, top, width, height } = snapshotOrRef.bounds;
    if (
      Number.isFinite(left) &&
      Number.isFinite(top) &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    ) {
      return new RectangleRange(left, top, width, height);
    }
  }
  if (!snapshotOrRef.position) return null;
  const range = getSerializedObjectRange(snapshotOrRef);
  if (!range) return null;
  if (Array.isArray(range.points) && range.points.length === 0) {
    return new RectangleRange(0, 0, 0, 0);
  }
  return RectangleRange.from(
    range.withPosition(Vector.parse(snapshotOrRef.position)),
  );
}

export { getSerializedObjectRange, getSerializedObjectWorldRect };
