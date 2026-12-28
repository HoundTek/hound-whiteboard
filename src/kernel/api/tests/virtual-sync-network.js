/**
 * @file 虚拟同步网络
 * @description 以虚拟时钟和可控延迟的消息队列模拟多端板副本之间的操作记录传播，供确定性协作语义测试使用。
 * @module kernel/api/tests/virtual-sync-network
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { BoardApi } from "../board-api.js";
import { BoardCore } from "../../board/board-core.js";

/**
 * 虚拟端
 * @typedef {Object} VirtualPeer
 * @property {string} source - 端标识
 * @property {BoardCore} boardCore - 板核心
 * @property {BoardApi} api - 内核 API
 */

/**
 * 端视图快照
 * @typedef {Object} VirtualPeerSnapshot
 * @property {string} groupId - 当前跟随组
 * @property {boolean} previewing - 是否处于只读预览
 * @property {string} viewKey - 当前展示游标 key
 * @property {string[]} writeParentIds - 下一笔写入的父版本
 * @property {string[]} objectIds - 当前物化对象 id（升序）
 * @property {string[]} recordIds - 已接入日志的记录 id（升序）
 */

/**
 * 创建虚拟同步网络
 * @param {Object} options - 网络选项
 * @param {string[]} options.peers - 端标识列表
 * @param {number|((from: string, to: string, record: Object) => number)} [options.latency=1] - 一条记录从发送端到接收端的虚拟延迟
 * @returns {{
 *   at: (time: number, source: string, action: (peer: VirtualPeer) => Promise<void>|void, options?: {latency?: number|Function}) => void,
 *   runUntil: (time: number) => Promise<void>,
 *   seed: (steps: Array<[string, (peer: VirtualPeer) => Promise<void>|void]>) => Promise<void>,
 *   snapshot: (source: string) => VirtualPeerSnapshot,
 *   snapshotAll: () => Object<string, VirtualPeerSnapshot>,
 *   peer: (source: string) => VirtualPeer,
 *   now: number,
 * }} 虚拟网络句柄
 *
 * @description
 * 每个端是独立的 BoardCore/BoardApi，共享同一个虚拟时钟。本端提交的记录按 latency
 * 调度到其他端的 applyRemoteOperations；事件按 (时间, 入队序) 执行，同一来源的记录
 * 按发送顺序到达。该工具只模拟记录传播层，不模拟 relay 的 request-init、digest 与 awareness。
 */
function createVirtualSyncNetwork(options = {}) {
  const sourceList = options.peers ?? [];
  if (!Array.isArray(sourceList) || sourceList.length === 0) {
    throw new Error("至少需要一个端");
  }
  const latency = options.latency ?? 1;

  /**
   * 当前虚拟时间
   * @type {number}
   */
  let now = 0;

  /**
   * 事件入队序号
   * @type {number}
   */
  let sequence = 0;

  /**
   * 当前 action 的延迟覆盖；null 表示使用网络默认
   * @type {?number|Function}
   */
  let activeLatency = null;

  /**
   * 是否处于 seed 的即时复制阶段
   * @type {boolean}
   */
  let seeding = false;

  /**
   * seed 阶段待复制的本地记录
   * @type {Object[]}
   */
  const seedBuffer = [];

  /**
   * 待执行事件
   * @type {Array<{at: number, sequence: number, run: () => Promise<void>}>}
   */
  const events = [];

  /**
   * 端索引
   * @type {Map<string, VirtualPeer>}
   */
  const peerMap = new Map();

  /**
   * 解析并校验一条链路的延迟
   * @param {number|Function} spec - 延迟定义
   * @param {string} from - 发送端
   * @param {string} to - 接收端
   * @param {Object} record - 待投递记录
   * @returns {number} 非负有限延迟
   */
  const resolveDelay = (spec, from, to, record) => {
    const value = typeof spec === "function" ? spec(from, to, record) : spec;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`非法延迟：${String(value)}`);
    }
    return value;
  };

  /**
   * 校验并读取端
   * @param {string} source - 端标识
   * @returns {VirtualPeer} 端
   */
  const requirePeer = (source) => {
    const peer = peerMap.get(source);
    if (peer === undefined) {
      throw new Error(`未知端：${source}`);
    }
    return peer;
  };

  /**
   * 加入一条待执行事件
   * @param {number} at - 虚拟时间
   * @param {() => Promise<void>} run - 事件体
   * @returns {void}
   */
  const schedule = (at, run) => {
    events.push({ at, sequence: sequence++, run });
  };

  /**
   * 调度一条记录到指定端
   * @param {Object} record - 操作记录
   * @param {VirtualPeer} from - 发送端
   * @param {VirtualPeer} to - 接收端
   * @returns {void}
   */
  const scheduleDelivery = (record, from, to) => {
    const spec = activeLatency ?? latency;
    const delay = resolveDelay(spec, from.source, to.source, record);
    schedule(now + delay, async () => {
      if (to.boardCore.operationLog.has(record.id)) return;
      await to.api.applyRemoteOperations([record], {
        blobs: from.boardCore.blobStore.entries(),
      });
    });
  };

  for (const source of sourceList) {
    if (peerMap.has(source)) {
      throw new Error(`重复的端：${source}`);
    }
    const boardCore = new BoardCore({
      width: 1024,
      height: 1024,
      source,
      now: () => now,
    });
    const peer = { source, boardCore, api: new BoardApi(boardCore) };
    peerMap.set(source, peer);
    boardCore.operationLog.onAppend((record) => {
      if (record.source !== peer.source) return;
      if (seeding) {
        seedBuffer.push(record);
        return;
      }
      for (const target of peerMap.values()) {
        if (target === peer) continue;
        scheduleDelivery(record, peer, target);
      }
    });
  }

  /**
   * 运行到指定虚拟时间
   * @param {number} time - 目标虚拟时间
   * @returns {Promise<void>}
   */
  const runUntil = async (time) => {
    if (!Number.isFinite(time)) {
      throw new Error("时间必须是有限数值");
    }
    if (time < now) {
      throw new Error(`目标时间 ${time} 早于当前虚拟时间 ${now}`);
    }
    while (true) {
      events.sort(
        (left, right) => left.at - right.at || left.sequence - right.sequence,
      );
      const next = events[0];
      if (next === undefined || next.at > time) break;
      events.shift();
      now = next.at;
      await next.run();
    }
    now = time;
  };

  /**
   * 安排一个端的操作
   * @param {number} time - 虚拟时间
   * @param {string} source - 端标识
   * @param {(peer: VirtualPeer) => Promise<void>|void} action - 操作
   * @param {Object} [options] - 调度选项
   * @param {number|Function} [options.latency] - 本动作产生的记录的延迟覆盖
   * @returns {void}
   */
  const at = (time, source, action, options = {}) => {
    if (!Number.isFinite(time)) {
      throw new Error("时间必须是有限数值");
    }
    if (time < now) {
      throw new Error(`不能在 ${now} 之前安排 ${time} 的操作`);
    }
    const peer = requirePeer(source);
    const override = options.latency ?? null;
    schedule(time, async () => {
      const previous = activeLatency;
      activeLatency = override;
      try {
        await action(peer);
      } finally {
        activeLatency = previous;
      }
    });
  };

  /**
   * 建立初始同步状态：每一步立即复制到全部端
   * @param {Array<[string, (peer: VirtualPeer) => Promise<void>|void]>} steps - 步骤列表
   * @returns {Promise<void>}
   */
  const seed = async (steps) => {
    if (!Array.isArray(steps)) {
      throw new Error("seed 需要步骤数组");
    }
    seeding = true;
    try {
      for (const [source, action] of steps) {
        const sender = requirePeer(source);
        await action(sender);
        const records = seedBuffer.splice(0);
        for (const target of peerMap.values()) {
          const missing = records.filter(
            (record) => !target.boardCore.operationLog.has(record.id),
          );
          if (missing.length > 0) {
            await target.api.applyRemoteOperations(missing, {
              blobs: sender.boardCore.blobStore.entries(),
            });
          }
        }
      }
    } finally {
      seeding = false;
    }
  };

  /**
   * 读取端视图快照
   * @param {string} source - 端标识
   * @returns {VirtualPeerSnapshot} 视图快照
   */
  const snapshot = (source) => {
    const peer = requirePeer(source);
    const history = peer.api.queryHistory();
    return {
      groupId: history.groupId,
      previewing: history.previewing,
      viewKey: history.viewCursor.key,
      writeParentIds: [...history.writeParentIds],
      objectIds: peer.boardCore
        .getAllObjects()
        .map((object) => object.id)
        .sort(),
      recordIds: peer.boardCore.operationLog
        .toJSON()
        .map((record) => record.id)
        .sort(),
    };
  };

  /**
   * 读取全部端视图快照
   * @returns {Object<string, VirtualPeerSnapshot>} 端标识到快照的映射
   */
  const snapshotAll = () =>
    Object.fromEntries(
      [...peerMap.keys()].map((source) => [source, snapshot(source)]),
    );

  return {
    at,
    runUntil,
    seed,
    snapshot,
    snapshotAll,
    peer: requirePeer,
    get now() {
      return now;
    },
  };
}

export { createVirtualSyncNetwork };
