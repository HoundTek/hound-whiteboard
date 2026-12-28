/**
 * @file 来源标识取色工具
 * @description 将协作来源标识稳定映射到 HSL 标识色，供光标、选择框与橡皮条纹预览共用。
 * @module utils/source-color
 * @author Zhou Chenyu
 */

/**
 * 根据来源标识计算稳定的用户标识色（哈希 → HSL 色相环）
 * @param {string} source - 来源标识
 * @returns {string} CSS 颜色字符串
 */
function resolveSourceColor(source) {
  const key = typeof source === "string" ? source : String(source ?? "");
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31 + key.charCodeAt(i)) | 0) >>> 0;
  }
  const hue = hash % 360;
  return `hsl(${hue}, 75%, 45%)`;
}

export { resolveSourceColor };
