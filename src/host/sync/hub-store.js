/**
 * @file 同步中心裸仓库存储
 * @description 类 git bare 仓库：仅按 boardId 维护薄操作日志流与内容寻址 blob 字典（不运行 BoardCore、AOM 或几何），默认内存模式，传入 dataDir 时原子持久化到磁盘。
 * @module host/sync/hub-store
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";

import {
  collectRecordBlobHashes,
  compareRecords,
  parseOperationId,
} from "../../kernel/hit/operation.js";
import {
  computeBlobHash,
  isValidBlobHash,
} from "../../kernel/hit/blob-store.js";

/**
 * 编码目录或文件名段（支持含斜杠与特殊字符的 boardId / source）
 * @param {string} value - 原始标识
 * @returns {string} 编码后的单段文件名
 */
function encodeSegment(value) {
  return encodeURIComponent(value);
}

/**
 * 解码目录或文件名段
 * @param {string} value - 编码名
 * @returns {string|null} 原始标识；非法编码返回 null
 */
function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * 原子写入文件（同目录临时文件 + rename，崩溃不留撕裂内容）
 * @param {string} filePath - 目标文件路径
 * @param {string} content - 文件内容
 * @returns {Promise<void>}
 */
async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.writeFile(tmp, content, "utf-8");
  await fs.rename(tmp, filePath);
}

/**
 * 创建同步中心裸仓库存储
 * @param {{ dataDir?: string|null }} [options={}] - 存储选项；dataDir 非空时启用类 Git 磁盘持久化
 * @returns {Object} HubStore 实例
 */
function createHubStore(options = {}) {
  /** @type {string|null} 持久化根目录（null 为纯内存模式） */
  const dataDir =
    typeof options.dataDir === "string" && options.dataDir.trim() !== ""
      ? path.resolve(options.dataDir)
      : null;

  /**
   * 按 boardId 索引的裸仓库表
   * @type {Map<string, {records: Map<string, Object>, maxSeqBySource: Map<string, number>, blobs: Map<string, Object>, loaded: boolean, loadPromise: Promise<void>|null}>}
   */
  const boards = new Map();

  /**
   * 待排空的串行写盘队列（CONC-1：close() 等待全部挂起落盘完成）
   * @type {Promise<void>}
   */
  let writeChain = Promise.resolve();

  /**
   * 向串行写盘链追加一个落盘任务
   * @param {() => Promise<void>} task - 异步写盘函数
   * @returns {Promise<void>}
   */
  const enqueueWrite = (task) => {
    const next = writeChain.then(task, task);
    writeChain = next.catch(() => {});
    return next;
  };

  /**
   * 计算指定 boardId 的磁盘根目录
   * @param {string} boardId - 板房间 id
   * @returns {string|null}
   */
  const boardDirOf = (boardId) =>
    dataDir === null ? null : path.join(dataDir, encodeSegment(boardId));

  /**
   * 获取或创建内存中的板裸仓结构
   * @param {string} boardId - 板房间 id
   * @returns {Object} 裸仓结构
   */
  const getOrCreateBoard = (boardId) => {
    let repo = boards.get(boardId);
    if (!repo) {
      repo = {
        records: new Map(),
        maxSeqBySource: new Map(),
        blobs: new Map(),
        loaded: dataDir === null,
        loadPromise: null,
      };
      boards.set(boardId, repo);
    }
    return repo;
  };

  /**
   * 将单条已校验薄记录并入内存裸仓
   * @param {Object} repo - 裸仓结构
   * @param {Object} record - 薄操作记录
   * @returns {boolean} 是否为新增记录
   */
  const acceptRecordInMemory = (repo, record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return false;
    }
    if (typeof record.id !== "string" || typeof record.source !== "string") {
      return false;
    }
    const parsed = parseOperationId(record.id);
    if (parsed === null || parsed.source !== record.source) return false;
    if (repo.records.has(record.id)) return false;
    repo.records.set(record.id, record);
    const prev = repo.maxSeqBySource.get(parsed.source) ?? 0;
    if (parsed.n > prev) repo.maxSeqBySource.set(parsed.source, parsed.n);
    return true;
  };

  /**
   * 从磁盘加载指定板的既有薄日志与不可变 blob（幂等，并发去重）
   * @param {string} boardId - 板房间 id
   * @returns {Promise<void>}
   */
  const ensureLoaded = async (boardId) => {
    const repo = getOrCreateBoard(boardId);
    if (repo.loaded) return;
    if (repo.loadPromise !== null) return repo.loadPromise;
    const root = boardDirOf(boardId);
    repo.loadPromise = (async () => {
      try {
        // 1. 加载薄日志流：hit/logs/{source}/seg-*.jsonl
        const logsDir = path.join(root, "hit", "logs");
        const sourceEntries = await fs
          .readdir(logsDir, { withFileTypes: true })
          .catch(() => []);
        for (const sourceEntry of sourceEntries) {
          if (!sourceEntry.isDirectory()) continue;
          if (decodeSegment(sourceEntry.name) === null) continue;
          const sourceDir = path.join(logsDir, sourceEntry.name);
          const files = (await fs.readdir(sourceDir).catch(() => []))
            .filter((name) => /^seg-\d+\.jsonl$/.test(name))
            .sort();
          for (const file of files) {
            const raw = await fs
              .readFile(path.join(sourceDir, file), "utf-8")
              .catch(() => "");
            for (const line of raw.split("\n")) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                acceptRecordInMemory(repo, JSON.parse(trimmed));
              } catch {
                // 跳过损坏行
              }
            }
          }
        }

        // 2. 加载不可变内容寻址快照：hit/blobs/{aa}/{hash}.json
        const blobsDir = path.join(root, "hit", "blobs");
        const bucketEntries = await fs
          .readdir(blobsDir, { withFileTypes: true })
          .catch(() => []);
        for (const bucket of bucketEntries) {
          if (!bucket.isDirectory() || !/^[0-9a-f]{2}$/.test(bucket.name)) continue;
          const bucketDir = path.join(blobsDir, bucket.name);
          const files = await fs.readdir(bucketDir).catch(() => []);
          for (const file of files) {
            if (!file.endsWith(".json")) continue;
            const hash = file.slice(0, -".json".length);
            if (!isValidBlobHash(hash) || !hash.startsWith(bucket.name)) continue;
            if (repo.blobs.has(hash)) continue;
            const raw = await fs
              .readFile(path.join(bucketDir, file), "utf-8")
              .catch(() => null);
            if (raw === null) continue;
            try {
              const parsed = JSON.parse(raw);
              if (
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed) &&
                computeBlobHash(parsed) === hash
              ) {
                repo.blobs.set(hash, parsed);
              }
            } catch {
              // 跳过损坏或哈希不匹配的 blob 文件
            }
          }
        }
      } finally {
        repo.loaded = true;
        repo.loadPromise = null;
      }
    })();
    return repo.loadPromise;
  };

  /**
   * 追加薄日志到磁盘 per-source 日志文件
   * @param {string} boardId - 板房间 id
   * @param {Object[]} addedRecords - 新增薄记录
   * @returns {void}
   */
  const persistRecords = (boardId, addedRecords) => {
    const root = boardDirOf(boardId);
    if (root === null || addedRecords.length === 0) return;
    const bySource = new Map();
    for (const record of addedRecords) {
      let list = bySource.get(record.source);
      if (!list) {
        list = [];
        bySource.set(record.source, list);
      }
      list.push(record);
    }
    void enqueueWrite(async () => {
      for (const [source, list] of bySource) {
        const dir = path.join(root, "hit", "logs", encodeSegment(source));
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, "seg-000000.jsonl");
        const chunk = `${list.map((r) => JSON.stringify(r)).join("\n")}\n`;
        await fs.appendFile(file, chunk, "utf-8");
      }
    });
  };

  /**
   * 原子持久化新增的不可变 blob
   * @param {string} boardId - 板房间 id
   * @param {Array<[string, Object]>} addedBlobs - 新增 [hash, data] 条目
   * @returns {void}
   */
  const persistBlobs = (boardId, addedBlobs) => {
    const root = boardDirOf(boardId);
    if (root === null || addedBlobs.length === 0) return;
    void enqueueWrite(async () => {
      for (const [hash, data] of addedBlobs) {
        const file = path.join(root, "hit", "blobs", hash.slice(0, 2), `${hash}.json`);
        try {
          await fs.access(file);
          continue;
        } catch {
          // 尚不存在，原子写入
        }
        await atomicWriteFile(file, JSON.stringify(data));
      }
    });
  };

  return {
    /**
     * 确保指定板的磁盘数据已加载到内存
     * @param {string} boardId - 板房间 id
     * @returns {Promise<void>}
     */
    ensureLoaded,

    /**
     * 查询指定板当前已存储的各源最大序号水位
     * @param {string} boardId - 板房间 id
     * @returns {Object<string, number>} 来源到最大序号映射
     */
    getLastSeen(boardId) {
      const repo = boards.get(boardId);
      if (!repo) return {};
      return Object.fromEntries(repo.maxSeqBySource);
    },

    /**
     * 判断指定板是否已有缓存记录
     * @param {string} boardId - 板房间 id
     * @returns {boolean}
     */
    hasRecords(boardId) {
      const repo = boards.get(boardId);
      return Boolean(repo && repo.records.size > 0);
    },

    /**
     * 写入一批薄操作记录并返回新增记录与缺失的 blob 哈希清单
     * @param {string} boardId - 板房间 id
     * @param {Object[]} records - 操作记录数组
     * @returns {{added: Object[], missingHashes: string[]}}
     */
    ingestRecords(boardId, records) {
      const repo = getOrCreateBoard(boardId);
      const added = [];
      const missingSet = new Set();
      for (const record of Array.isArray(records) ? records : []) {
        if (!acceptRecordInMemory(repo, record)) continue;
        added.push(record);
        for (const hash of collectRecordBlobHashes(record)) {
          if (!repo.blobs.has(hash)) missingSet.add(hash);
        }
      }
      if (added.length > 0) {
        persistRecords(boardId, added);
      }
      return { added, missingHashes: [...missingSet] };
    },

    /**
     * 按客户端 lastSeen 过滤缺失的薄记录（无 lastSeen 返回全量，按确定性记录序排列）
     * @param {string} boardId - 板房间 id
     * @param {Object<string, number>} [lastSeen] - 客户端各来源最大序号
     * @returns {Object[]} 缺口薄记录
     */
    filterGapRecords(boardId, lastSeen) {
      const repo = boards.get(boardId);
      if (!repo || repo.records.size === 0) return [];
      const all = [...repo.records.values()].sort(compareRecords);
      if (!lastSeen || typeof lastSeen !== "object") return all;
      return all.filter((record) => {
        const parsed = parseOperationId(record.id);
        if (parsed === null) return false;
        return parsed.n > (lastSeen[parsed.source] ?? 0);
      });
    },

    /**
     * 校验并写入一批不可变对象快照（DATA-1：拒绝哈希不匹配条目）
     * @param {string} boardId - 板房间 id
     * @param {Record<string, Object>|undefined} blobs - 哈希到快照映射
     * @returns {number} 新增写入条数
     */
    ingestBlobs(boardId, blobs) {
      if (!blobs || typeof blobs !== "object" || Array.isArray(blobs)) return 0;
      const repo = getOrCreateBoard(boardId);
      const added = [];
      for (const [hash, data] of Object.entries(blobs)) {
        if (!isValidBlobHash(hash)) continue;
        if (repo.blobs.has(hash)) continue;
        if (data === null || typeof data !== "object" || Array.isArray(data)) continue;
        try {
          if (computeBlobHash(data) !== hash) continue;
        } catch {
          continue;
        }
        repo.blobs.set(hash, data);
        added.push([hash, data]);
      }
      if (added.length > 0) {
        persistBlobs(boardId, added);
      }
      return added.length;
    },

    /**
     * 按哈希批量查询命中与缺失清单
     * @param {string} boardId - 板房间 id
     * @param {string[]} hashes - 请求的 64 位十六进制哈希
     * @returns {{found: Record<string, Object>, foundCount: number, missing: string[]}}
     */
    getBlobs(boardId, hashes) {
      const repo = boards.get(boardId);
      const found = {};
      const missing = [];
      let foundCount = 0;
      const seen = new Set();
      for (const hash of Array.isArray(hashes) ? hashes : []) {
        if (!isValidBlobHash(hash) || seen.has(hash)) continue;
        seen.add(hash);
        const data = repo?.blobs.get(hash);
        if (data !== undefined) {
          found[hash] = data;
          foundCount += 1;
        } else {
          missing.push(hash);
        }
      }
      return { found, foundCount, missing };
    },

    /**
     * 查询指定板的裸仓统计（诊断与测试用）
     * @param {string} boardId - 板房间 id
     * @returns {{records: number, blobs: number, lastSeen: Object<string, number>}}
     */
    stats(boardId) {
      const repo = boards.get(boardId);
      if (!repo) return { records: 0, blobs: 0, lastSeen: {} };
      return {
        records: repo.records.size,
        blobs: repo.blobs.size,
        lastSeen: Object.fromEntries(repo.maxSeqBySource),
      };
    },

    /**
     * 排空全部挂起落盘任务（CONC-1：服务器关闭前调用）
     * @returns {Promise<void>}
     */
    async flush() {
      await writeChain;
    },

    /**
     * 关闭存储并排空落盘队列
     * @returns {Promise<void>}
     */
    async close() {
      await writeChain;
    },
  };
}

export { createHubStore };
