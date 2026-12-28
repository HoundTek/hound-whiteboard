/**
 * @file 会话存储
 * @description 类 Git 白板会话存储布局语义：板配置、不可变内容寻址 blobs、薄操作日志流、per-source 元数据、区块物化索引与轻量 trash 指针的读写编排，仅依赖注入的 SessionDriver。
 * @module kernel/store/session-store
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

/**
 * 会话驱动
 * @description
 * 内核会话存储的最小文件操作接口（结构化契约，kernel 不依赖具体实现）。
 * io 包的 bindRoot 输出天然满足该结构；memory/node/tauri 驱动经绑定后均可注入。
 * 所有方法不抛业务错误：失败返回 null/false/[]。
 * @typedef {Object} SessionDriver
 * @property {(relPath: string) => Promise<string|null>} read - 读取文件内容（utf8）
 * @property {(relPath: string, content: string) => Promise<boolean>} write - 写入文件内容
 * @property {(relPath: string) => Promise<Array<{name: string, isDir: boolean, isFile: boolean}>>} ls - 列出目录条目
 * @property {(relPath: string) => Promise<boolean>} exists - 检查路径是否存在
 * @property {(relPath: string) => Promise<boolean>} rm - 删除文件或目录
 * @property {(srcRel: string, destRel: string) => Promise<boolean>} mv - 移动文件或目录
 * @property {(relPath: string) => Promise<boolean>} mkdir - 创建目录
 */

import { parseOperationId } from "../hit/operation.js";
import { isValidBlobHash } from "../hit/blob-store.js";

/** 板元数据文件名 */
const BOARD_META_FILE = "board.json";

/** 仓库本体目录名 */
const HIT_DIR = "hit";

/** 内容寻址对象快照目录名 */
const HIT_BLOBS_DIR = "hit/blobs";

/** 薄操作日志流目录名 */
const HIT_LOGS_DIR = "hit/logs";

/** per-source 元数据目录名 */
const HIT_META_DIR = "hit/meta";

/** trash 轻量指针目录名 */
const TRASH_DIR = "trash";

/** 区块物化索引目录名 */
const CHUNKS_DIR = "chunks";

/** 日志段文件名前缀 */
const SEGMENT_PREFIX = "seg-";

/** 日志段文件名后缀 */
const SEGMENT_EXT = ".jsonl";

/** 日志段序号的十进制宽度 */
const SEGMENT_SEQ_WIDTH = 6;

/**
 * 对象 id 编码为文件名
 * @param {string} objectId - 对象 id
 * @returns {string} 文件名（含 .json 后缀）
 */
function encodeObjectFileName(objectId) {
  return `${encodeURIComponent(objectId)}.json`;
}

/**
 * 文件名解码为对象 id
 * @param {string} fileName - 文件名（含 .json 后缀）
 * @returns {string|null} 对象 id，文件名不合法时为 null
 */
function decodeObjectFileName(fileName) {
  if (typeof fileName !== "string" || !fileName.endsWith(".json")) return null;
  try {
    return decodeURIComponent(fileName.slice(0, -".json".length));
  } catch {
    return null;
  }
}

/**
 * 日志段序号编码为文件名
 * @param {number} seq - 段序号（非负整数）
 * @returns {string} 段文件名
 */
function segmentFileName(seq) {
  return `${SEGMENT_PREFIX}${String(seq).padStart(SEGMENT_SEQ_WIDTH, "0")}${SEGMENT_EXT}`;
}

/**
 * 日志段文件名解析为序号
 * @param {string} fileName - 文件名
 * @returns {number|null} 段序号，文件名不合法时为 null
 */
function parseSegmentSeq(fileName) {
  if (
    typeof fileName !== "string" ||
    !fileName.startsWith(SEGMENT_PREFIX) ||
    !fileName.endsWith(SEGMENT_EXT)
  ) {
    return null;
  }
  const body = fileName.slice(
    SEGMENT_PREFIX.length,
    fileName.length - SEGMENT_EXT.length,
  );
  if (!/^\d+$/.test(body)) return null;
  return Number(body);
}

/**
 * 来源标识编码为流目录名
 * @param {string} source - 记录来源
 * @returns {string} 目录名
 */
function encodeSourceDirName(source) {
  return encodeURIComponent(source);
}

/**
 * 流目录名解码为来源标识
 * @param {string} dirName - 目录名
 * @returns {string|null} 来源标识，目录名不合法时为 null
 */
function decodeSourceDirName(dirName) {
  if (typeof dirName !== "string" || dirName === "") return null;
  try {
    return decodeURIComponent(dirName);
  } catch {
    return null;
  }
}

/**
 * 安全解析 JSON 文本
 * @param {string|null} content - JSON 文本
 * @returns {*} 解析结果，失败为 null
 */
function parseJson(content) {
  if (typeof content !== "string" || content.length === 0) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * 归并板级元数据与 per-source 元数据分片
 * @param {Object|null} boardMeta - board.json 内容
 * @param {Object<string, Object>} sourceMeta - 来源到分片的映射
 * @returns {Object|null} 归并后的板元数据
 */
function mergeSourceMeta(boardMeta, sourceMeta) {
  if (boardMeta === null && Object.keys(sourceMeta).length === 0) return null;
  const merged = { ...(boardMeta ?? {}) };
  let lastTime = typeof merged.lastTime === "number" ? merged.lastTime : 0;
  const coreIdCounters = { ...(merged.coreIdCounters ?? {}) };
  const objectIdCounters = { ...(merged.objectIdCounters ?? {}) };
  for (const meta of Object.values(sourceMeta)) {
    if (typeof meta.lastTime === "number" && meta.lastTime > lastTime) {
      lastTime = meta.lastTime;
    }
    Object.assign(coreIdCounters, meta.coreIdCounters ?? {});
    Object.assign(objectIdCounters, meta.objectIdCounters ?? {});
  }
  if (boardMeta !== null || lastTime > 0) merged.lastTime = lastTime;
  if (Object.keys(coreIdCounters).length > 0) merged.coreIdCounters = coreIdCounters;
  if (Object.keys(objectIdCounters).length > 0) {
    merged.objectIdCounters = objectIdCounters;
  }
  return merged;
}

/**
 * 创建会话存储
 * @param {SessionDriver} driver - 注入的会话驱动（已绑定白板根目录）
 * @returns {Object} 会话存储操作面
 *
 * @description
 * 类 Git 布局：
 * - board.json：板级配置（boardConfig），创建后只读，不带版本号包袱
 * - hit/blobs/{aa}/{hash}.json：不可变内容寻址对象快照（唯一数据源）
 * - hit/logs/{source}/seg-{NNNNNN}.jsonl：per-source 薄操作日志流
 * - hit/meta/{source}.json：per-source 计数与时间水位
 * - chunks/{chunkId}.json：区块物化索引（tierGraph / objectCoverIndex / objectTypes / objectHashes）
 * - trash/{id}.json：轻量 trash 指针（{ id, ref, chunks }）
 */
function createSessionStore(driver) {
  /** @type {Set<string>} 已建好的目录（本实例内避免重复 mkdir） */
  const knownDirs = new Set();

  /**
   * 确保相对目录已创建
   * @param {string} dir - 相对目录路径
   * @returns {Promise<void>}
   */
  const ensureDir = async (dir) => {
    if (knownDirs.has(dir)) return;
    await driver.mkdir(dir);
    knownDirs.add(dir);
  };

  /**
   * 读取目录下全部段文件的记录
   * @param {string} dir - 段目录相对路径
   * @returns {Promise<{records: Object[], nextSeq: number}>} 按段序拼接的记录与下一段序号
   */
  const readSegmentsIn = async (dir) => {
    const entries = await driver.ls(dir);
    const segments = entries
      .filter((entry) => entry.isFile)
      .map((entry) => ({ name: entry.name, seq: parseSegmentSeq(entry.name) }))
      .filter((seg) => seg.seq !== null)
      .sort((a, b) => a.seq - b.seq);
    const records = [];
    for (const seg of segments) {
      const content = await driver.read(`${dir}/${seg.name}`);
      if (typeof content !== "string") continue;
      for (const line of content.split("\n")) {
        const record = parseJson(line);
        if (record && typeof record === "object") records.push(record);
      }
    }
    const nextSeq =
      segments.length === 0 ? 0 : segments[segments.length - 1].seq + 1;
    return { records, nextSeq };
  };

  /**
   * 读取目录下全部 JSON 文件
   * @param {string} dir - 目录相对路径
   * @returns {Promise<Object[]>}
   */
  const readAllJsonIn = async (dir) => {
    const entries = await driver.ls(dir);
    const files = entries
      .filter((entry) => entry.isFile)
      .map((entry) => entry.name)
      .filter((name) => decodeObjectFileName(name) !== null);
    const items = await Promise.all(
      files.map(async (name) => {
        const data = parseJson(await driver.read(`${dir}/${name}`));
        return data && typeof data === "object" ? data : null;
      }),
    );
    return items.filter((data) => data !== null);
  };

  /**
   * 原子写入文件（临时文件 + rename，崩溃不留撕裂内容）
   * @param {string} rel - 目标相对路径
   * @param {string} content - 文件内容
   * @returns {Promise<boolean>} 是否成功
   */
  const atomicWrite = async (rel, content) => {
    const slash = rel.lastIndexOf("/");
    const dir = slash === -1 ? "." : rel.slice(0, slash);
    const tmp = `${dir}/.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (!(await driver.write(tmp, content))) return false;
    return driver.mv(tmp, rel);
  };

  return {
    /**
     * 检查白板文件是否存在
     * @returns {Promise<boolean>} board.json 是否存在
     */
    async exists() {
      return driver.exists(BOARD_META_FILE);
    },

    /**
     * 创建白板目录骨架
     * @param {Object} [meta={}] - 初始板配置（并入 board.json）
     * @returns {Promise<boolean>} 是否成功
     */
    async create(meta = {}) {
      if (await driver.exists(BOARD_META_FILE)) return true;
      const dirsReady = await Promise.all([
        driver.mkdir(HIT_DIR),
        driver.mkdir(HIT_BLOBS_DIR),
        driver.mkdir(HIT_LOGS_DIR),
        driver.mkdir(HIT_META_DIR),
        driver.mkdir(TRASH_DIR),
        driver.mkdir(CHUNKS_DIR),
      ]);
      if (!dirsReady.every(Boolean)) return false;
      return driver.write(BOARD_META_FILE, JSON.stringify({ ...meta }));
    },

    /**
     * 读取板配置
     * @returns {Promise<Object|null>} 板配置，缺失或损坏时为 null
     */
    async readMeta() {
      const meta = parseJson(await driver.read(BOARD_META_FILE));
      return meta && typeof meta === "object" ? meta : null;
    },

    /**
     * 重写板配置
     * @param {Object} meta - 板配置
     * @returns {Promise<boolean>} 是否成功
     */
    async writeMeta(meta) {
      if (!meta || typeof meta !== "object") return false;
      return driver.write(BOARD_META_FILE, JSON.stringify({ ...meta }));
    },

    /**
     * 写入某来源的元数据分片（hit/meta/{source}.json，原子写）
     * @param {string} source - 来源标识
     * @param {Object} meta - 元数据分片（lastTime 与本端 id 计数）
     * @returns {Promise<boolean>} 是否成功
     */
    async writeSourceMeta(source, meta) {
      if (typeof source !== "string" || source === "") return false;
      if (!meta || typeof meta !== "object") return false;
      await ensureDir(HIT_META_DIR);
      return atomicWrite(
        `${HIT_META_DIR}/${encodeSourceDirName(source)}.json`,
        JSON.stringify(meta),
      );
    },

    /**
     * 读取全部来源的元数据分片
     * @returns {Promise<Object<string, Object>>} 来源到分片的映射（损坏文件跳过）
     */
    async readAllSourceMeta() {
      const entries = await driver.ls(HIT_META_DIR);
      const out = {};
      for (const entry of entries) {
        if (!entry.isFile || !entry.name.endsWith(".json")) continue;
        const source = decodeSourceDirName(entry.name.slice(0, -".json".length));
        if (source === null) continue;
        const meta = parseJson(await driver.read(`${HIT_META_DIR}/${entry.name}`));
        if (meta && typeof meta === "object") out[source] = meta;
      }
      return out;
    },

    /**
     * 写入不可变内容寻址对象快照（hit/blobs/{aa}/{hash}.json，幂等原子写）
     * @param {string} hash - 64 位小写十六进制哈希
     * @param {Object} data - 对象序列化快照
     * @returns {Promise<boolean>} 是否成功
     */
    async writeBlob(hash, data) {
      if (!isValidBlobHash(hash) || !data || typeof data !== "object") {
        return false;
      }
      const bucketDir = `${HIT_BLOBS_DIR}/${hash.slice(0, 2)}`;
      const rel = `${bucketDir}/${hash}.json`;
      if (await driver.exists(rel)) return true;
      await ensureDir(bucketDir);
      return atomicWrite(rel, JSON.stringify(data));
    },

    /**
     * 按内容哈希读取单个不可变对象快照
     * @param {string} hash - 64 位小写十六进制哈希
     * @returns {Promise<Object|null>}
     */
    async readBlob(hash) {
      if (!isValidBlobHash(hash)) return null;
      const rel = `${HIT_BLOBS_DIR}/${hash.slice(0, 2)}/${hash}.json`;
      const data = parseJson(await driver.read(rel));
      return data && typeof data === "object" ? data : null;
    },

    /**
     * 读取 hit/blobs/ 下全部已落盘的内容寻址快照
     * @returns {Promise<Array<[string, Object]>>} [hash, snapshot] 条目列表
     */
    async readAllBlobs() {
      const buckets = await driver.ls(HIT_BLOBS_DIR);
      const out = [];
      for (const bucket of buckets) {
        if (!bucket.isDir || !/^[0-9a-f]{2}$/.test(bucket.name)) continue;
        const bucketPath = `${HIT_BLOBS_DIR}/${bucket.name}`;
        const files = await driver.ls(bucketPath);
        const batch = await Promise.all(
          files
            .filter((entry) => entry.isFile && entry.name.endsWith(".json"))
            .map(async (entry) => {
              const hash = entry.name.slice(0, -".json".length);
              if (!isValidBlobHash(hash)) return null;
              const data = parseJson(await driver.read(`${bucketPath}/${entry.name}`));
              return data && typeof data === "object" ? [hash, data] : null;
            }),
        );
        for (const item of batch) {
          if (item !== null) out.push(item);
        }
      }
      return out;
    },

    /**
     * 追加一段薄操作日志段（hit/logs/{source}/seg-{NNNNNN}.jsonl）
     * @param {string} source - 记录来源
     * @param {number} seq - 期望的流内段序号
     * @param {Object[]} records - 操作记录数组
     * @returns {Promise<number|boolean>} 实际使用的段序号；失败为 false
     */
    async appendSegment(source, seq, records) {
      if (typeof source !== "string" || source === "") return false;
      if (!Number.isInteger(seq) || seq < 0 || !Array.isArray(records)) {
        return false;
      }
      if (records.length === 0) return seq;
      const dir = `${HIT_LOGS_DIR}/${encodeSourceDirName(source)}`;
      await ensureDir(dir);
      let actual = seq;
      let rel = `${dir}/${segmentFileName(actual)}`;
      while (await driver.exists(rel)) {
        actual += 1;
        rel = `${dir}/${segmentFileName(actual)}`;
      }
      const tmp = `${dir}/.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const content = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
      if (!(await driver.write(tmp, content))) return false;
      if (!(await driver.mv(tmp, rel))) return false;
      return actual;
    },

    /**
     * 读取全部操作记录（per-source 流归并）
     * @returns {Promise<{records: Object[], nextSegmentSeqBySource: Object<string, number>}>}
     */
    async readAllRecords() {
      const entries = await driver.ls(HIT_LOGS_DIR);
      const streamDirs = entries
        .filter((entry) => entry.isDir)
        .map((entry) => decodeSourceDirName(entry.name))
        .filter((source) => source !== null)
        .sort();
      const streams = [];
      const nextSegmentSeqBySource = {};
      for (const source of streamDirs) {
        const { records, nextSeq } = await readSegmentsIn(
          `${HIT_LOGS_DIR}/${encodeSourceDirName(source)}`,
        );
        streams.push({ source, records });
        nextSegmentSeqBySource[source] = nextSeq;
      }
      const seen = new Set();
      const bySource = new Map();
      const ingest = (record) => {
        if (typeof record.id === "string") {
          if (seen.has(record.id)) return;
          seen.add(record.id);
        }
        const source = typeof record.source === "string" ? record.source : "";
        let group = bySource.get(source);
        if (group === undefined) {
          group = [];
          bySource.set(source, group);
        }
        group.push(record);
      };
      for (const stream of streams) {
        for (const record of stream.records) ingest(record);
      }
      const records = [];
      for (const source of [...bySource.keys()].sort()) {
        const group = bySource.get(source);
        group.sort((a, b) => {
          const na = parseOperationId(a.id)?.n ?? Number.MAX_SAFE_INTEGER;
          const nb = parseOperationId(b.id)?.n ?? Number.MAX_SAFE_INTEGER;
          return na - nb;
        });
        records.push(...group);
      }
      return { records, nextSegmentSeqBySource };
    },

    /**
     * 读取对象类型索引（直接汇总 chunks/*.json，无需扫描对象文件）
     * @returns {Promise<Array<{id: string, type: string|null}>>}
     */
    async readObjectTypeIndex() {
      const chunks = await this.readAllChunkMetadata();
      const map = new Map();
      for (const chunk of chunks) {
        for (const [id, type] of chunk.objectTypes ?? []) {
          if (typeof id === "string" && id !== "") {
            map.set(id, typeof type === "string" ? type : null);
          }
        }
      }
      return [...map.entries()].map(([id, type]) => ({ id, type }));
    },

    /**
     * 读取全部轻量 trash 指针
     * @returns {Promise<Object[]>}
     */
    async readAllTrash() {
      return readAllJsonIn(TRASH_DIR);
    },

    /**
     * 写入轻量 trash 指针（{ id, ref, chunks }）
     * @param {Object} entry - trash 指针条目
     * @returns {Promise<boolean>} 是否成功
     */
    async writeTrashEntry(entry) {
      const id = entry?.id ?? entry?.data?.id;
      if (typeof id !== "string" || id === "") return false;
      await ensureDir(TRASH_DIR);
      return atomicWrite(
        `${TRASH_DIR}/${encodeObjectFileName(id)}`,
        JSON.stringify(entry),
      );
    },

    /**
     * 移除 trash 指针文件（已不存在视为成功）
     * @param {string} objectId - 对象 id
     * @returns {Promise<boolean>} 是否成功
     */
    async removeTrashObject(objectId) {
      const rel = `${TRASH_DIR}/${encodeObjectFileName(objectId)}`;
      if (!(await driver.exists(rel))) return true;
      return driver.rm(rel);
    },

    /**
     * 写入区块物化索引（含 objectHashes）
     * @param {number} chunkId - 区块 id
     * @param {{tierGraph: any[], objectCoverIndex: any[], objectTypes?: Array<[string, string|null]>, objectHashes?: Array<[string, string]>}} metadata - 区块元数据
     * @returns {Promise<boolean>} 是否成功
     */
    async writeChunkMetadata(chunkId, metadata) {
      if (!Number.isInteger(chunkId) || !metadata) return false;
      await ensureDir(CHUNKS_DIR);
      return driver.write(
        `${CHUNKS_DIR}/${chunkId}.json`,
        JSON.stringify({
          tierGraph: Array.isArray(metadata.tierGraph) ? metadata.tierGraph : [],
          objectCoverIndex: Array.isArray(metadata.objectCoverIndex)
            ? metadata.objectCoverIndex
            : [],
          objectTypes: Array.isArray(metadata.objectTypes)
            ? metadata.objectTypes
            : [],
          objectHashes: Array.isArray(metadata.objectHashes)
            ? metadata.objectHashes
            : [],
        }),
      );
    },

    /**
     * 读取全部区块物化索引
     * @returns {Promise<Array<{chunkId: number, tierGraph: any[], objectCoverIndex: any[], objectTypes: Array<[string, string|null]>, objectHashes: Array<[string, string]>}>>}
     */
    async readAllChunkMetadata() {
      const entries = await driver.ls(CHUNKS_DIR);
      const files = entries
        .filter((entry) => entry.isFile)
        .map((entry) => entry.name)
        .filter((name) => /^\d+\.json$/.test(name));
      const list = await Promise.all(
        files.map(async (name) => {
          const data = parseJson(await driver.read(`${CHUNKS_DIR}/${name}`));
          if (!data || typeof data !== "object") return null;
          return {
            chunkId: Number(name.slice(0, -".json".length)),
            tierGraph: Array.isArray(data.tierGraph) ? data.tierGraph : [],
            objectCoverIndex: Array.isArray(data.objectCoverIndex)
              ? data.objectCoverIndex
              : [],
            objectTypes: Array.isArray(data.objectTypes)
              ? data.objectTypes
              : [],
            objectHashes: Array.isArray(data.objectHashes)
              ? data.objectHashes
              : [],
          };
        }),
      );
      return list.filter((item) => item !== null);
    },

    /**
     * 聚合读取全部会话数据（打开既有板）
     * @param {{ includeObjects?: boolean }} [options={}] - 读取选项
     * @param {boolean} [options.includeObjects=true] - 是否按 chunks objectHashes 水合活对象实例
     * @returns {Promise<Object>}
     */
    async loadAll({ includeObjects = true } = {}) {
      const [
        meta,
        sourceMeta,
        { records, nextSegmentSeqBySource },
        chunkMetadataList,
        trash,
        blobs,
      ] = await Promise.all([
        this.readMeta(),
        this.readAllSourceMeta(),
        this.readAllRecords(),
        this.readAllChunkMetadata(),
        this.readAllTrash(),
        includeObjects ? this.readAllBlobs() : Promise.resolve([]),
      ]);
      const objects = [];
      if (includeObjects) {
        const blobMap = new Map(blobs);
        const seenIds = new Set();
        for (const chunk of chunkMetadataList) {
          for (const [objectId, hash] of chunk.objectHashes ?? []) {
            if (seenIds.has(objectId)) continue;
            seenIds.add(objectId);
            const data = blobMap.get(hash);
            if (data) objects.push(data);
          }
        }
      }
      const merged = mergeSourceMeta(meta, sourceMeta);
      return {
        meta: merged,
        sourceMeta,
        records,
        nextSegmentSeqBySource,
        chunkMetadataList,
        objects,
        blobs,
        objectIndex: null,
        trash,
      };
    },
  };
}

export { createSessionStore };
