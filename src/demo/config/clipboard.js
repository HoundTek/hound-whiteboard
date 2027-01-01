/**
 * @file demo 对象剪贴板（复制 / 粘贴 / 复制一份）
 * @description 封装选中对象的快照复制与偏移粘贴，支持在单一超分子内批量提交以便一步撤销。
 * @module demo/config/clipboard
 * @author Zhou Chenyu
 */

/**
 * 深拷贝可 JSON 序列化的对象快照
 * @param {*} value - 待拷贝值
 * @returns {*} 独立深拷贝
 */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 从 queryChoices 返回值中提取去重后的本地选中对象 id 列表
 * @param {Array<{ name?: string, ids?: string[] }>} choices - queryChoices 返回结果
 * @returns {string[]} 对象 id 列表
 */
function collectLocalSelectedIds(choices) {
  const ids = new Set();
  for (const entry of Array.isArray(choices) ? choices : []) {
    for (const id of Array.isArray(entry?.ids) ? entry.ids : []) {
      if (typeof id === "string" && id !== "") ids.add(id);
    }
  }
  return [...ids];
}

/**
 * 白板对象内存剪贴板
 * @class
 * @description 保存复制的对象序列化快照，支持连续偏移粘贴与一步撤销。
 * @author Zhou Chenyu
 */
class BoardClipboard {
  /**
   * 已复制的对象序列化快照列表
   * @type {Object[]}
   * @private
   */
  #items = [];

  /**
   * 同一批复制后的连续粘贴次数（用于递增位置偏移）
   * @type {number}
   * @private
   */
  #pasteCount = 0;

  /**
   * 超分子序号计数器
   * @type {number}
   * @private
   */
  #supraSeq = 0;

  /**
   * 当前剪贴板中的对象数量
   * @type {number}
   */
  get size() {
    return this.#items.length;
  }

  /**
   * 剪贴板是否非空
   * @returns {boolean}
   */
  hasItems() {
    return this.#items.length > 0;
  }

  /**
   * 复制当前本地选中的对象快照到剪贴板
   * @param {Object} boardApi - BoardApi 或 RPC 代理
   * @returns {Promise<number>} 实际复制的对象数量
   */
  async copy(boardApi) {
    if (!boardApi) return 0;
    const ids =
      typeof boardApi.queryActiveObjectIds === "function"
        ? await Promise.resolve(boardApi.queryActiveObjectIds())
        : collectLocalSelectedIds(await Promise.resolve(boardApi.queryChoices()));
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const snapshots = [];
    for (const id of ids) {
      const data = await Promise.resolve(boardApi.queryObject(id));
      if (data && typeof data.type === "string") {
        snapshots.push(cloneJson(data));
      }
    }
    if (snapshots.length === 0) return 0;
    this.#items = snapshots;
    this.#pasteCount = 0;
    return snapshots.length;
  }

  /**
   * 将剪贴板中的对象按偏移量粘贴到画布并选中新副本
   * @param {Object} boardApi - BoardApi 或 RPC 代理
   * @param {Object} [options={}] - 粘贴选项
   * @param {() => string} [options.allocateId] - 可选本地 id 分配器（提供时整批粘贴合入单一超分子）
   * @param {number} [options.offsetStep=20] - 每次连续粘贴的位移增量（世界像素）
   * @returns {Promise<string[]>} 新粘贴对象的 id 列表
   */
  async paste(boardApi, options = {}) {
    if (!boardApi || this.#items.length === 0) return [];
    const offsetStep = options.offsetStep ?? 20;
    const offset = ++this.#pasteCount * offsetStep;
    const allocateId =
      typeof options.allocateId === "function" ? options.allocateId : null;
    const createdIds = [];

    // 先提交并退出当前仍在 AOM 里的活动对象，避免新粘贴对象落入下层 active 之上的 sealed 层
    if (options.commitExistingActive === true && typeof boardApi.queryActiveObjectIds === "function") {
      const existingActive = await Promise.resolve(boardApi.queryActiveObjectIds());
      if (Array.isArray(existingActive) && existingActive.length > 0) {
        await boardApi.commitObjects(existingActive);
      }
    }

    if (allocateId) {
      const supraKey = `clipboard-paste-${Date.now().toString(36)}-${++this.#supraSeq}`;
      await Promise.resolve(boardApi.beginSupra(supraKey));
      try {
        for (const item of this.#items) {
          const id = allocateId();
          const basePos = item.position ?? { x: 0, y: 0 };
          await Promise.resolve(
            boardApi.createObject(item.type, {
              id,
              position: { x: basePos.x + offset, y: basePos.y + offset },
              transform: item.transform ? cloneJson(item.transform) : undefined,
              property: item.property ? cloneJson(item.property) : {},
              data: item.data ? cloneJson(item.data) : {},
            }),
          );
          createdIds.push(id);
        }
        await boardApi.commitObjects(createdIds, { supraKey });
      } finally {
        await Promise.resolve(boardApi.endSupra(supraKey));
      }
    } else {
      for (const item of this.#items) {
        const basePos = item.position ?? { x: 0, y: 0 };
        const id = await boardApi.addObject(item.type, {
          position: { x: basePos.x + offset, y: basePos.y + offset },
          transform: item.transform ? cloneJson(item.transform) : undefined,
          property: item.property ? cloneJson(item.property) : {},
          data: item.data ? cloneJson(item.data) : {},
        });
        createdIds.push(id);
      }
    }

    return createdIds;
  }

  /**
   * 复制一份当前选中对象（等价于 copy 后立即 paste）
   * @param {Object} boardApi - BoardApi 或 RPC 代理
   * @param {Object} [options={}] - 粘贴选项
   * @returns {Promise<string[]>} 新副本 id 列表
   */
  async duplicate(boardApi, options = {}) {
    const copied = await this.copy(boardApi);
    if (copied === 0) return [];
    return this.paste(boardApi, options);
  }
}

export { BoardClipboard, collectLocalSelectedIds };
