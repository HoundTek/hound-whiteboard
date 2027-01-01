/**
 * @file 定向包围盒（OBB）与二维矩阵极分解数学
 * @description 提供 OBB 推导、斜切/翻转右手正交基归一化、坐标互转、命中判定与缩放光标量化函数。
 * @module ui/devices-dag/tools/modifier/handles/obb
 * @author Zhou Chenyu
 */

/**
 * 数值判定极小阈值
 * @type {number}
 */
const MATH_EPSILON = 1e-9;

/**
 * 斜切判定阈值（两列点积除以模长积）
 * @type {number}
 */
const SHEAR_EPSILON = 1e-4;

/**
 * 规整二维线性矩阵为纯对象
 * @param {{ a?: number, b?: number, c?: number, d?: number } | null | undefined} matrix - 原始矩阵
 * @returns {{ a: number, b: number, c: number, d: number }} 规整后矩阵
 */
function normalizeMatrix(matrix) {
  return {
    a: Number.isFinite(matrix?.a) ? matrix.a : 1,
    b: Number.isFinite(matrix?.b) ? matrix.b : 0,
    c: Number.isFinite(matrix?.c) ? matrix.c : 0,
    d: Number.isFinite(matrix?.d) ? matrix.d : 1,
  };
}

/**
 * 对二维矩阵求逆；奇异矩阵返回 null
 * @param {{ a: number, b: number, c: number, d: number }} matrix - 输入矩阵
 * @returns {{ a: number, b: number, c: number, d: number } | null} 逆矩阵
 */
function invertMatrix2x2(matrix) {
  const m = normalizeMatrix(matrix);
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) <= MATH_EPSILON) {
    return null;
  }
  const invDet = 1 / det;
  return {
    a: m.d * invDet,
    b: -m.b * invDet,
    c: -m.c * invDet,
    d: m.a * invDet,
  };
}

/**
 * 二维线性矩阵乘法（left * right）
 * @param {{ a: number, b: number, c: number, d: number }} left - 左矩阵
 * @param {{ a: number, b: number, c: number, d: number }} right - 右矩阵
 * @returns {{ a: number, b: number, c: number, d: number }} 乘积矩阵
 */
function mulMatrix2x2(left, right) {
  const l = normalizeMatrix(left);
  const r = normalizeMatrix(right);
  return {
    a: l.a * r.a + l.c * r.b,
    b: l.b * r.a + l.d * r.b,
    c: l.a * r.c + l.c * r.d,
    d: l.b * r.c + l.d * r.d,
  };
}

/**
 * 应用二维线性矩阵到局部点
 * @param {{ a: number, b: number, c: number, d: number }} matrix - 变换矩阵
 * @param {{ x: number, y: number }} point - 局部点
 * @returns {{ x: number, y: number }} 变换后向量
 */
function applyMatrix2x2(matrix, point) {
  const m = normalizeMatrix(matrix);
  return {
    x: m.a * point.x + m.c * point.y,
    y: m.b * point.x + m.d * point.y,
  };
}

/**
 * 从正交候选矩阵提取极分解旋转角
 * @param {number} a - m00
 * @param {number} b - m10
 * @param {number} c - m01
 * @param {number} d - m11
 * @returns {number} 旋转角（弧度）
 */
function extractRotationAngle(a, b, c, d) {
  const sumX = a + d;
  const sumY = b - c;
  if (Math.hypot(sumX, sumY) > MATH_EPSILON) {
    return Math.atan2(sumY, sumX);
  }
  if (Math.hypot(a, b) > MATH_EPSILON) {
    return Math.atan2(b, a);
  }
  return 0;
}

/**
 * 对二维线性矩阵执行极分解，提取右手正交旋转基底
 * @description
 * 翻转（det < 0）时统一按第一列镜像（`M * diag(-1, 1)`）提取正交旋转角，
 * 使 `polarDecompose2x2(R(θ) * M) = polarDecompose2x2(M) + θ (mod 2π)` 在 360° 全范围内连续无跳变，
 * 避免旋转跨过 ±90° 时旋转柄突然 180° 换边；其中 `FlipH` 为 0°、`FlipV = R(180°) * FlipH` 为 180°。
 * @param {{ a?: number, b?: number, c?: number, d?: number }} matrix - 2×2 线性矩阵
 * @returns {{ rotationAngle: number, axisX: { x: number, y: number }, axisY: { x: number, y: number }, det: number, isReflected: boolean, isSheared: boolean }} 极分解结果
 */
function polarDecompose2x2(matrix) {
  const m = normalizeMatrix(matrix);
  const det = m.a * m.d - m.b * m.c;
  const isReflected = det < -MATH_EPSILON;

  const col1Len = Math.hypot(m.a, m.b);
  const col2Len = Math.hypot(m.c, m.d);
  let isSheared = false;
  if (col1Len > MATH_EPSILON && col2Len > MATH_EPSILON) {
    const cosAngle = Math.abs((m.a * m.c + m.b * m.d) / (col1Len * col2Len));
    isSheared = cosAngle > SHEAR_EPSILON;
  }

  let rotationAngle = 0;
  if (isReflected) {
    rotationAngle = extractRotationAngle(-m.a, -m.b, m.c, m.d);
  } else if (col1Len > MATH_EPSILON || col2Len > MATH_EPSILON) {
    rotationAngle = extractRotationAngle(m.a, m.b, m.c, m.d);
  }

  const cos = Math.cos(rotationAngle);
  const sin = Math.sin(rotationAngle);
  return {
    rotationAngle,
    axisX: { x: cos, y: sin },
    axisY: { x: -sin, y: cos },
    det,
    isReflected,
    isSheared,
  };
}

/**
 * 解析对象条目的未变换局部包围盒（兼容缺少 localBounds 的摘要）
 * @param {Object} entry - 对象条目或位姿快照
 * @returns {{ left: number, top: number, width: number, height: number }} 局部包围盒
 */
function resolveEntryLocalBounds(entry) {
  const direct = entry?.localBounds;
  if (
    direct &&
    Number.isFinite(direct.left) &&
    Number.isFinite(direct.top) &&
    Number.isFinite(direct.width) &&
    Number.isFinite(direct.height)
  ) {
    return {
      left: direct.left,
      top: direct.top,
      width: Math.max(0, direct.width),
      height: Math.max(0, direct.height),
    };
  }
  if (typeof entry?.getLocalBounds === "function") {
    const computed = entry.getLocalBounds();
    if (computed && Number.isFinite(computed.left) && Number.isFinite(computed.width)) {
      return {
        left: computed.left,
        top: computed.top,
        width: Math.max(0, computed.width),
        height: Math.max(0, computed.height),
      };
    }
  }
  const box = entry?.boundingBox ?? entry?.rich?.boundingBox;
  if (box && Number.isFinite(box.left) && Number.isFinite(box.width)) {
    return {
      left: box.left,
      top: box.top,
      width: Math.max(0, box.width),
      height: Math.max(0, box.height),
    };
  }
  return { left: 0, top: 0, width: 0, height: 0 };
}

/**
 * 将单个对象直接投影到指定正交基底上，按需与世界 AABB 取交集收紧斜切膨胀
 * @param {Object} entry - 对象条目或位姿快照
 * @param {{ x: number, y: number }} axisX - 基底 X 单位向量
 * @param {{ x: number, y: number }} axisY - 基底 Y 单位向量
 * @param {{ tightenWithBoundingBox?: boolean }} [options={}] - 投影选项
 * @returns {{ minU: number, maxU: number, minV: number, maxV: number }} 投影区间（含 renderPadding）
 */
function projectEntryOntoBasis(entry, axisX, axisY, options = {}) {
  const { tightenWithBoundingBox = false } = options;
  const posX = Number.isFinite(entry?.position?.x) ? entry.position.x : 0;
  const posY = Number.isFinite(entry?.position?.y) ? entry.position.y : 0;
  const transform = normalizeMatrix(entry?.transform);
  const localBounds = resolveEntryLocalBounds(entry);
  const padding =
    Number.isFinite(entry?.renderPadding) && entry.renderPadding > 0
      ? entry.renderPadding
      : 0;
  const hasExplicitLocalBounds =
    Boolean(entry?.localBounds) || typeof entry?.getLocalBounds === "function";

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  const localCorners = [
    { x: localBounds.left, y: localBounds.top },
    { x: localBounds.left + localBounds.width, y: localBounds.top },
    { x: localBounds.left + localBounds.width, y: localBounds.top + localBounds.height },
    { x: localBounds.left, y: localBounds.top + localBounds.height },
  ];

  for (const lc of localCorners) {
    const transformed = hasExplicitLocalBounds
      ? applyMatrix2x2(transform, lc)
      : lc;
    const wx = posX + transformed.x;
    const wy = posY + transformed.y;
    const u = wx * axisX.x + wy * axisX.y;
    const v = wx * axisY.x + wy * axisY.y;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const box = entry?.boundingBox ?? entry?.rich?.boundingBox;
  if (
    tightenWithBoundingBox &&
    hasExplicitLocalBounds &&
    box &&
    Number.isFinite(box.left) &&
    Number.isFinite(box.top) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height)
  ) {
    const w = Math.max(0, box.width);
    const h = Math.max(0, box.height);
    const boxCorners = [
      { x: posX + box.left, y: posY + box.top },
      { x: posX + box.left + w, y: posY + box.top },
      { x: posX + box.left + w, y: posY + box.top + h },
      { x: posX + box.left, y: posY + box.top + h },
    ];
    let uBoxMin = Infinity;
    let uBoxMax = -Infinity;
    let vBoxMin = Infinity;
    let vBoxMax = -Infinity;
    for (const bc of boxCorners) {
      const u = bc.x * axisX.x + bc.y * axisX.y;
      const v = bc.x * axisY.x + bc.y * axisY.y;
      if (u < uBoxMin) uBoxMin = u;
      if (u > uBoxMax) uBoxMax = u;
      if (v < vBoxMin) vBoxMin = v;
      if (v > vBoxMax) vBoxMax = v;
    }
    const nextUMin = Math.max(minU, uBoxMin);
    const nextUMax = Math.min(maxU, uBoxMax);
    if (nextUMax >= nextUMin - MATH_EPSILON) {
      minU = nextUMin;
      maxU = Math.max(nextUMin, nextUMax);
    }
    const nextVMin = Math.max(minV, vBoxMin);
    const nextVMax = Math.min(maxV, vBoxMax);
    if (nextVMax >= nextVMin - MATH_EPSILON) {
      minV = nextVMin;
      maxV = Math.max(nextVMin, nextVMax);
    }
  }

  return {
    minU: minU - padding,
    maxU: maxU + padding,
    minV: minV - padding,
    maxV: maxV + padding,
  };
}

/**
 * 计算单个对象的右手正交定向包围盒（OBB）
 * @param {Object} entry - 对象条目或位姿快照
 * @returns {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number }, halfW: number, halfH: number, angle: number }} OBB
 */
function computeObjectObb(entry) {
  const transform = normalizeMatrix(entry?.transform);
  const { rotationAngle, axisX, axisY } = polarDecompose2x2(transform);
  const { minU, maxU, minV, maxV } = projectEntryOntoBasis(entry, axisX, axisY, {
    tightenWithBoundingBox: false,
  });

  const centerU = (minU + maxU) / 2;
  const centerV = (minV + maxV) / 2;

  return {
    center: {
      x: centerU * axisX.x + centerV * axisY.x,
      y: centerU * axisX.y + centerV * axisY.y,
    },
    axisX,
    axisY,
    halfW: Math.max(0, (maxU - minU) / 2),
    halfH: Math.max(0, (maxV - minV) / 2),
    angle: rotationAngle,
  };
}

/**
 * 计算多个对象在指定基底角下的紧致组 OBB
 * @param {Array<Object>} entries - 对象条目或位姿快照集合
 * @param {number} [basisAngle=0] - 组 OBB 基底旋转角（弧度）
 * @returns {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number }, halfW: number, halfH: number, angle: number } | null} 组 OBB
 */
function computeGroupObb(entries, basisAngle = 0) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }
  const angle = Number.isFinite(basisAngle) ? basisAngle : 0;
  const axisX = { x: Math.cos(angle), y: Math.sin(angle) };
  const axisY = { x: -Math.sin(angle), y: Math.cos(angle) };

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  for (const entry of entries) {
    const bounds = projectEntryOntoBasis(entry, axisX, axisY, {
      tightenWithBoundingBox: true,
    });
    if (bounds.minU < minU) minU = bounds.minU;
    if (bounds.maxU > maxU) maxU = bounds.maxU;
    if (bounds.minV < minV) minV = bounds.minV;
    if (bounds.maxV > maxV) maxV = bounds.maxV;
  }

  if (!Number.isFinite(minU)) {
    return null;
  }

  const centerU = (minU + maxU) / 2;
  const centerV = (minV + maxV) / 2;

  return {
    center: {
      x: centerU * axisX.x + centerV * axisY.x,
      y: centerU * axisX.y + centerV * axisY.y,
    },
    axisX,
    axisY,
    halfW: Math.max(0, (maxU - minU) / 2),
    halfH: Math.max(0, (maxV - minV) / 2),
    angle,
  };
}

/**
 * 获取 OBB 四个世界顶点（顺时针：NW、NE、SE、SW）
 * @param {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number }, halfW: number, halfH: number }} obb - OBB
 * @returns {Array<{ x: number, y: number }>} 四个顶点
 */
function getObbCorners(obb) {
  return [
    obbLocalToWorld(obb, { x: -obb.halfW, y: -obb.halfH }),
    obbLocalToWorld(obb, { x: obb.halfW, y: -obb.halfH }),
    obbLocalToWorld(obb, { x: obb.halfW, y: obb.halfH }),
    obbLocalToWorld(obb, { x: -obb.halfW, y: obb.halfH }),
  ];
}

/**
 * 将世界坐标投影到 OBB 局部坐标
 * @param {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number } }} obb - OBB
 * @param {{ x: number, y: number }} worldPos - 世界坐标点
 * @returns {{ x: number, y: number }} OBB 局部坐标
 */
function worldToObbLocal(obb, worldPos) {
  const dx = worldPos.x - obb.center.x;
  const dy = worldPos.y - obb.center.y;
  return {
    x: dx * obb.axisX.x + dy * obb.axisX.y,
    y: dx * obb.axisY.x + dy * obb.axisY.y,
  };
}

/**
 * 将 OBB 局部坐标还原为世界坐标
 * @param {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number } }} obb - OBB
 * @param {{ x: number, y: number }} localPos - OBB 局部坐标
 * @returns {{ x: number, y: number }} 世界坐标点
 */
function obbLocalToWorld(obb, localPos) {
  return {
    x: obb.center.x + localPos.x * obb.axisX.x + localPos.y * obb.axisY.x,
    y: obb.center.y + localPos.x * obb.axisX.y + localPos.y * obb.axisY.y,
  };
}

/**
 * 判断世界坐标点是否落在 OBB 内部
 * @param {{ center: { x: number, y: number }, axisX: { x: number, y: number }, axisY: { x: number, y: number }, halfW: number, halfH: number }} obb - OBB
 * @param {{ x: number, y: number }} worldPos - 世界坐标点
 * @param {number} [marginWorld=0] - 额外世界空间外扩余量
 * @returns {boolean} 是否命中
 */
function containsPointInObb(obb, worldPos, marginWorld = 0) {
  if (!obb || !worldPos) return false;
  const local = worldToObbLocal(obb, worldPos);
  const margin = Number.isFinite(marginWorld) && marginWorld > 0 ? marginWorld : 0;
  return (
    Math.abs(local.x) <= obb.halfW + margin &&
    Math.abs(local.y) <= obb.halfH + margin
  );
}

/**
 * 各缩放手柄在 0° 朝向下的基础方向角（弧度）
 * @type {Readonly<Record<string, number>>}
 */
const SCALE_HANDLE_BASE_ANGLES = Object.freeze({
  "scale-e": 0,
  "scale-se": Math.PI / 4,
  "scale-s": Math.PI / 2,
  "scale-sw": (3 * Math.PI) / 4,
  "scale-w": Math.PI,
  "scale-nw": (-3 * Math.PI) / 4,
  "scale-n": -Math.PI / 2,
  "scale-ne": -Math.PI / 4,
});

/**
 * 量化到 4 档对称缩放光标表（按 0°、45°、90°、135° 循环）
 * @type {ReadonlyArray<string>}
 */
const QUANTIZED_RESIZE_CURSORS = Object.freeze([
  "ew-resize",
  "nwse-resize",
  "ns-resize",
  "nesw-resize",
]);

/**
 * 将缩放手柄与 OBB 旋转角量化映射到 CSS 8 方向缩放光标
 * @param {string} handleId - 手柄 id（如 "scale-n"）
 * @param {number} [angleRad=0] - OBB 旋转角（弧度）
 * @returns {string} CSS cursor 名称
 */
function quantizeResizeCursor(handleId, angleRad = 0) {
  const baseAngle = SCALE_HANDLE_BASE_ANGLES[handleId];
  if (baseAngle === undefined) {
    return "default";
  }
  const total = baseAngle + (Number.isFinite(angleRad) ? angleRad : 0);
  const step = Math.round(total / (Math.PI / 4));
  const index = ((step % 4) + 4) % 4;
  return QUANTIZED_RESIZE_CURSORS[index];
}

export {
  MATH_EPSILON,
  normalizeMatrix,
  invertMatrix2x2,
  mulMatrix2x2,
  applyMatrix2x2,
  polarDecompose2x2,
  resolveEntryLocalBounds,
  computeObjectObb,
  computeGroupObb,
  getObbCorners,
  worldToObbLocal,
  obbLocalToWorld,
  containsPointInObb,
  quantizeResizeCursor,
};
