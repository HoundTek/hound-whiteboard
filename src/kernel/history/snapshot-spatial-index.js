/**
 * @file 对象快照空间索引
 * @description 以区块和固定网格索引对象包围矩形，支持局部相交候选查询与增量替换。
 * @module kernel/history/snapshot-spatial-index
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { PersistentMap } from "../utils/persistent-map.js";
import { intersectsRanges } from "../range/index.js";

/**
 * 对象快照空间索引
 * @class
 * @description 查询只覆盖矩形经过的网格，返回候选 id；调用方负责精确相交复核。
 */
class SnapshotSpatialIndex {
  /**
   * 网格边长
   * @type {number}
   * @private
   */
  #cellSize;

  /**
   * 区块 id 到网格索引
   * @type {PersistentMap}
   * @private
   */
  #cells = new PersistentMap();

  /**
   * 对象 id 到其网格位置
   * @type {PersistentMap}
   * @private
   */
  #locations = new PersistentMap();

  /**
   * 对象 id 到当前包围矩形
   * @type {PersistentMap}
   * @private
   */
  #rects = new PersistentMap();

  /**
   * @param {{cellSize?: number}} [options] - 网格边长选项
   */
  constructor({ cellSize = 128 } = {}) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new TypeError("SnapshotSpatialIndex cellSize 必须是正数");
    }
    this.#cellSize = cellSize;
  }

  /**
   * 替换对象的包围矩形
   * @param {string} objectId - 对象 id
   * @param {number} chunkId - 所属区块 id
   * @param {{left: number, top: number, width: number, height: number}} rect - 包围矩形
   * @returns {void}
   */
  replace(objectId, chunkId, rect) {
    this.delete(objectId);
    const minX = Math.floor(rect.left / this.#cellSize);
    const minY = Math.floor(rect.top / this.#cellSize);
    const maxX = Math.floor((rect.left + rect.width) / this.#cellSize);
    const maxY = Math.floor((rect.top + rect.height) / this.#cellSize);
    const locations = [];
    let cells = this.#cells.get(chunkId) ?? new PersistentMap();
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        const key = `${x},${y}`;
        const ids = new Set(cells.get(key) ?? []);
        ids.add(objectId);
        cells = cells.set(key, ids);
        locations.push({ chunkId, key });
      }
    }
    this.#cells = this.#cells.set(chunkId, cells);
    this.#locations = this.#locations.set(objectId, locations);
    this.#rects = this.#rects.set(objectId, rect);
  }

  /**
   * 删除对象索引
   * @param {string} objectId - 对象 id
   * @returns {void}
   */
  delete(objectId) {
    const locations = this.#locations.get(objectId);
    if (locations === undefined) return;
    for (const { chunkId, key } of locations) {
      let cells = this.#cells.get(chunkId) ?? new PersistentMap();
      const ids = new Set(cells.get(key) ?? []);
      ids.delete(objectId);
      cells = ids.size === 0 ? cells.delete(key) : cells.set(key, ids);
      this.#cells = cells.size === 0
        ? this.#cells.delete(chunkId)
        : this.#cells.set(chunkId, cells);
    }
    this.#locations = this.#locations.delete(objectId);
    this.#rects = this.#rects.delete(objectId);
  }

  /**
   * 创建共享网格结构的独立可写副本
   * @returns {SnapshotSpatialIndex} 独立可写副本
   */
  clone() {
    const clone = new SnapshotSpatialIndex({ cellSize: this.#cellSize });
    clone.#cells = this.#cells;
    clone.#locations = this.#locations;
    clone.#rects = this.#rects;
    return clone;
  }

  /**
   * 查询区块内可能相交的对象 id
   * @param {number} chunkId - 区块 id
   * @param {{left: number, top: number, width: number, height: number}} rect - 查询矩形
   * @returns {Set<string>} 候选对象 id 集合
   */
  query(chunkId, rect) {
    const output = new Set();
    const cells = this.#cells.get(chunkId);
    if (!cells) return output;
    const minX = Math.floor(rect.left / this.#cellSize);
    const minY = Math.floor(rect.top / this.#cellSize);
    const maxX = Math.floor((rect.left + rect.width) / this.#cellSize);
    const maxY = Math.floor((rect.top + rect.height) / this.#cellSize);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        for (const id of cells.get(`${x},${y}`) ?? []) {
          const candidate = this.#rects.get(id);
          if (candidate && intersectsRanges(rect, candidate)) output.add(id);
        }
      }
    }
    return output;
  }

}

export { SnapshotSpatialIndex };
