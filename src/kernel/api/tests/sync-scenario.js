/**
 * @file 声明式同步场景
 * @description 以 setup、timeline 与检查点描述多端同步场景，并提供常用动作工厂。
 * @module kernel/api/tests/sync-scenario
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { createVirtualSyncNetwork } from "./virtual-sync-network.js";

/**
 * 场景动作
 * @typedef {(peer: {source: string, boardCore: Object, api: Object}) => void|Promise<void>} SyncAction
 */

/**
 * 延迟定义
 * @typedef {number|Function|Object<string, number|Object<string, number>>} LatencySpec
 */

/**
 * 场景定义
 * @typedef {Object} SyncScenarioDefinition
 * @property {string[]} peers - 端标识
 * @property {LatencySpec} [latency] - 场景级延迟；省略为 0
 * @property {Array<[string, SyncAction]>} [setup] - 初始步骤，立即复制
 * @property {Array<{at: number, source: string, action: SyncAction, latency?: LatencySpec}>} [timeline] - 时间线事件
 * @property {Object<string, number>} [checkpoints] - 命名检查点
 */

/**
 * 场景定义句柄
 * @typedef {Object} SyncScenario
 * @property {(name: string) => number} checkpoint - 读取检查点时间
 * @property {() => Promise<SyncScenarioHandle>} start - 创建新的场景实例
 */

/**
 * 场景实例
 * @typedef {Object} SyncScenarioHandle
 * @property {(time: number) => Promise<Object<string, Object>>} runUntil - 推进到虚拟时间并返回全部快照
 * @property {(name: string) => Promise<Object<string, Object>>} runTo - 推进到检查点并返回全部快照
 * @property {(source: string) => Object} snapshot - 单个端快照
 * @property {() => Object<string, Object>} snapshotAll - 全部端快照
 * @property {(source: string) => Object} peer - 取端
 * @property {number} now - 当前虚拟时间
 */

/**
 * 场景默认延迟
 * @type {number}
 */
const DEFAULT_SCENARIO_LATENCY = 0;

/**
 * 延迟矩阵保留键
 * @type {string}
 */
const RESERVED_LATENCY_KEY = "default";

/**
 * 判断对象是否拥有自有属性
 * @param {Object} object - 对象
 * @param {string} key - 键
 * @returns {boolean} 是否为自有属性
 */
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * 校验非负有限延迟
 * @param {*} value - 待校验值
 * @param {string} label - 错误标签
 * @returns {void}
 */
function assertLatencyValue(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负有限数：${String(value)}`);
  }
}

/**
 * 解析数字或函数形式的延迟
 * @param {number|Function} spec - 延迟定义
 * @param {string} from - 发送端
 * @param {string} to - 接收端
 * @param {Object} record - 操作记录
 * @param {string} label - 错误标签
 * @returns {number} 延迟
 */
function resolveLeaf(spec, from, to, record, label) {
  const value = typeof spec === "function" ? spec(from, to, record) : spec;
  assertLatencyValue(value, label);
  return value;
}

/**
 * 解析场景级延迟
 * @param {LatencySpec|undefined} spec - 场景延迟
 * @param {string} from - 发送端
 * @param {string} to - 接收端
 * @param {Object} record - 操作记录
 * @returns {number} 延迟
 */
function resolveScenarioLatency(spec, from, to, record) {
  if (spec === undefined) return DEFAULT_SCENARIO_LATENCY;
  if (typeof spec === "number" || typeof spec === "function") {
    return resolveLeaf(spec, from, to, record, "场景延迟");
  }
  const sourceSpec = hasOwn(spec, from) ? spec[from] : undefined;
  if (typeof sourceSpec === "number") {
    return resolveLeaf(sourceSpec, from, to, record, "场景延迟");
  }
  if (sourceSpec !== null && typeof sourceSpec === "object") {
    if (hasOwn(sourceSpec, to)) {
      return resolveLeaf(sourceSpec[to], from, to, record, "场景延迟");
    }
    if (hasOwn(sourceSpec, RESERVED_LATENCY_KEY)) {
      return resolveLeaf(
        sourceSpec[RESERVED_LATENCY_KEY],
        from,
        to,
        record,
        "场景延迟",
      );
    }
  }
  if (hasOwn(spec, RESERVED_LATENCY_KEY)) {
    return resolveLeaf(
      spec[RESERVED_LATENCY_KEY],
      from,
      to,
      record,
      "场景延迟",
    );
  }
  return DEFAULT_SCENARIO_LATENCY;
}

/**
 * 解析事件级延迟
 * @param {LatencySpec|undefined} spec - 事件延迟
 * @param {(from: string, to: string, record: Object) => number} fallback - 场景延迟解析器
 * @param {string} from - 发送端
 * @param {string} to - 接收端
 * @param {Object} record - 操作记录
 * @returns {number} 延迟
 */
function resolveEventLatency(spec, fallback, from, to, record) {
  if (spec === undefined) return fallback(from, to, record);
  if (typeof spec === "number" || typeof spec === "function") {
    return resolveLeaf(spec, from, to, record, "事件延迟");
  }
  if (hasOwn(spec, to)) {
    return resolveLeaf(spec[to], from, to, record, "事件延迟");
  }
  if (hasOwn(spec, RESERVED_LATENCY_KEY)) {
    return resolveLeaf(
      spec[RESERVED_LATENCY_KEY],
      from,
      to,
      record,
      "事件延迟",
    );
  }
  return fallback(from, to, record);
}

/**
 * 校验端标识
 * @param {string[]} peers - 端标识列表
 * @returns {Set<string>} 端集合
 */
function validatePeers(peers) {
  if (!Array.isArray(peers) || peers.length === 0) {
    throw new Error("peers 至少需要一个端");
  }
  const peerSet = new Set();
  for (const peer of peers) {
    if (typeof peer !== "string" || peer === "") {
      throw new Error(`非法端标识：${String(peer)}`);
    }
    if (peer === RESERVED_LATENCY_KEY) {
      throw new Error(`端标识不能使用保留名：${RESERVED_LATENCY_KEY}`);
    }
    if (peerSet.has(peer)) {
      throw new Error(`重复的端：${peer}`);
    }
    peerSet.add(peer);
  }
  return peerSet;
}

/**
 * 校验场景延迟矩阵
 * @param {LatencySpec|undefined} spec - 场景延迟
 * @param {Set<string>} peerSet - 端集合
 * @returns {void}
 */
function validateLatencyMatrix(spec, peerSet) {
  if (spec === undefined) return;
  if (typeof spec === "number") {
    assertLatencyValue(spec, "场景延迟");
    return;
  }
  if (typeof spec === "function") return;
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("场景延迟必须是数字、函数或矩阵");
  }
  for (const [source, value] of Object.entries(spec)) {
    if (source === RESERVED_LATENCY_KEY) {
      assertLatencyValue(value, "场景延迟 default");
      continue;
    }
    if (!peerSet.has(source)) {
      throw new Error(`场景延迟包含未知端：${source}`);
    }
    if (typeof value === "number") {
      assertLatencyValue(value, `场景延迟 ${source}`);
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`场景延迟 ${source} 必须是数字或目的端映射`);
    }
    for (const [dest, delay] of Object.entries(value)) {
      if (dest === RESERVED_LATENCY_KEY) {
        assertLatencyValue(delay, `场景延迟 ${source}.default`);
        continue;
      }
      if (!peerSet.has(dest)) {
        throw new Error(`场景延迟 ${source} 包含未知目的端：${dest}`);
      }
      assertLatencyValue(delay, `场景延迟 ${source}->${dest}`);
    }
  }
}

/**
 * 校验事件级延迟
 * @param {LatencySpec|undefined} spec - 事件延迟
 * @param {Set<string>} peerSet - 端集合
 * @param {string} source - 事件发送端
 * @param {number} index - 事件下标
 * @returns {void}
 */
function validateEventLatency(spec, peerSet, source, index) {
  if (spec === undefined) return;
  if (typeof spec === "number") {
    assertLatencyValue(spec, `事件 ${index} 延迟`);
    return;
  }
  if (typeof spec === "function") return;
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error(`事件 ${index} 延迟必须是数字、函数或目的端映射`);
  }
  for (const [dest, delay] of Object.entries(spec)) {
    if (dest === RESERVED_LATENCY_KEY) {
      assertLatencyValue(delay, `事件 ${index} 延迟 default`);
      continue;
    }
    if (!peerSet.has(dest)) {
      throw new Error(`事件 ${index} 延迟包含未知目的端：${dest}`);
    }
    if (dest === source) {
      throw new Error(`事件 ${index} 延迟不能指向发送端自身：${source}`);
    }
    assertLatencyValue(delay, `事件 ${index} 延迟 ${dest}`);
  }
}

/**
 * 校验初始步骤
 * @param {Array<[string, SyncAction]>} setup - 初始步骤
 * @param {Set<string>} peerSet - 端集合
 * @returns {void}
 */
function validateSetup(setup, peerSet) {
  if (!Array.isArray(setup)) {
    throw new Error("setup 必须是步骤数组");
  }
  setup.forEach((step, index) => {
    if (!Array.isArray(step) || step.length !== 2) {
      throw new Error(`setup[${index}] 必须是 [source, action]`);
    }
    const [source, action] = step;
    if (!peerSet.has(source)) {
      throw new Error(`setup[${index}] 包含未知端：${source}`);
    }
    if (typeof action !== "function") {
      throw new Error(`setup[${index}] 的 action 必须是函数`);
    }
  });
}

/**
 * 校验时间线
 * @param {Array<Object>} timeline - 时间线事件
 * @param {Set<string>} peerSet - 端集合
 * @returns {void}
 */
function validateTimeline(timeline, peerSet) {
  if (!Array.isArray(timeline)) {
    throw new Error("timeline 必须是事件数组");
  }
  let previous = -Infinity;
  timeline.forEach((event, index) => {
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
      throw new Error(`timeline[${index}] 必须是事件对象`);
    }
    const { at, source, action, latency } = event;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
      throw new Error(`timeline[${index}].at 必须是非负有限数`);
    }
    if (at < previous) {
      throw new Error(`timeline 的 at 必须非递减：timeline[${index}]`);
    }
    previous = at;
    if (!peerSet.has(source)) {
      throw new Error(`timeline[${index}] 包含未知端：${source}`);
    }
    if (typeof action !== "function") {
      throw new Error(`timeline[${index}].action 必须是函数`);
    }
    validateEventLatency(latency, peerSet, source, index);
  });
}

/**
 * 校验检查点
 * @param {Object<string, number>|undefined} checkpoints - 检查点
 * @returns {Object<string, number>} 检查点副本
 */
function validateCheckpoints(checkpoints) {
  if (checkpoints === undefined) return {};
  if (
    checkpoints === null ||
    typeof checkpoints !== "object" ||
    Array.isArray(checkpoints)
  ) {
    throw new Error("checkpoints 必须是名字到时间的映射");
  }
  for (const [name, at] of Object.entries(checkpoints)) {
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
      throw new Error(`检查点 ${name} 的时间必须是非负有限数`);
    }
  }
  return { ...checkpoints };
}

/**
 * 定义可复用的同步场景
 * @param {SyncScenarioDefinition} definition - 场景定义
 * @returns {SyncScenario} 场景句柄
 */
function defineSyncScenario(definition) {
  if (
    definition === null ||
    typeof definition !== "object" ||
    Array.isArray(definition)
  ) {
    throw new Error("场景定义必须是对象");
  }
  const peers = [...(definition.peers ?? [])];
  const peerSet = validatePeers(peers);
  const setup = (definition.setup ?? []).map(([source, action]) => [
    source,
    action,
  ]);
  const timeline = (definition.timeline ?? []).map((event) => ({ ...event }));
  const checkpoints = validateCheckpoints(definition.checkpoints);
  validateLatencyMatrix(definition.latency, peerSet);
  validateSetup(setup, peerSet);
  validateTimeline(timeline, peerSet);

  /**
   * 场景级延迟解析器
   * @param {string} from - 发送端
   * @param {string} to - 接收端
   * @param {Object} record - 操作记录
   * @returns {number} 延迟
   */
  const scenarioLatency = (from, to, record) =>
    resolveScenarioLatency(definition.latency, from, to, record);

  /**
   * 读取检查点时间
   * @param {string} name - 检查点名
   * @returns {number} 虚拟时间
   */
  const checkpoint = (name) => {
    if (!hasOwn(checkpoints, name)) {
      throw new Error(`未知检查点：${name}`);
    }
    return checkpoints[name];
  };

  /**
   * 创建新的场景实例
   * @returns {Promise<SyncScenarioHandle>} 场景实例
   */
  const start = async () => {
    const network = createVirtualSyncNetwork({
      peers,
      latency: scenarioLatency,
    });
    await network.seed(setup);
    for (const event of timeline) {
      const { at, source, action, latency: eventLatency } = event;
      if (eventLatency === undefined) {
        network.at(at, source, action);
        continue;
      }
      network.at(at, source, action, {
        latency: (from, to, record) =>
          resolveEventLatency(eventLatency, scenarioLatency, from, to, record),
      });
    }
    return {
      /**
       * 推进到指定虚拟时间
       * @param {number} time - 目标时间
       * @returns {Promise<Object<string, Object>>} 全部端快照
       */
      async runUntil(time) {
        await network.runUntil(time);
        return network.snapshotAll();
      },

      /**
       * 推进到命名检查点
       * @param {string} name - 检查点名
       * @returns {Promise<Object<string, Object>>} 全部端快照
       */
      async runTo(name) {
        await network.runUntil(checkpoint(name));
        return network.snapshotAll();
      },

      snapshot: network.snapshot,
      snapshotAll: network.snapshotAll,
      peer: network.peer,

      /**
       * 当前虚拟时间
       * @type {number}
       */
      get now() {
        return network.now;
      },
    };
  };

  return { checkpoint, checkpoints: { ...checkpoints }, start };
}

/**
 * 创建并提交静态笔画
 * @param {string} id - 对象 id
 * @param {{x?: number, y?: number, data?: Object, property?: Object}} [options] - 笔画选项
 * @returns {SyncAction} 动作
 */
function draw(id, options = {}) {
  const { x = 0, y = 0, data, property } = options;
  return async ({ api }) => {
    api.createObject("StrokeObject", {
      id,
      position: { x, y },
      property: property ?? { width: 2 },
      data: data ?? {
        points: [
          { x, y },
          { x: x + 10, y },
        ],
      },
    });
    await api.commitObjects([id]);
  };
}

/**
 * 创建并提交任意对象
 * @param {string} type - 对象类型
 * @param {string} id - 对象 id
 * @param {Object} [props] - 对象属性
 * @returns {SyncAction} 动作
 */
function add(type, id, props = {}) {
  return async ({ api }) => {
    api.createObject(type, { ...props, id });
    await api.commitObjects([id]);
  };
}

/**
 * 从版本创建并加入新协作组
 * @param {string} versionId - 目标版本 id
 * @param {Object} [options] - branchFromVersion 选项
 * @returns {SyncAction} 动作
 */
function branch(versionId, options = {}) {
  return ({ api }) => api.branchFromVersion(versionId, options);
}

/**
 * 显式合并版本
 * @param {string[]} versionIds - 版本 id 列表
 * @returns {SyncAction} 动作
 */
function merge(versionIds) {
  return ({ api }) => api.mergeVersions(versionIds);
}

/**
 * 原样使用自定义动作
 * @param {SyncAction} action - 动作
 * @returns {SyncAction} 动作
 */
function custom(action) {
  if (typeof action !== "function") {
    throw new Error("custom 需要动作函数");
  }
  return action;
}

/**
 * 依次执行多个动作
 * @param {...SyncAction} actions - 动作列表
 * @returns {SyncAction} 组合动作
 */
function sequence(...actions) {
  for (const action of actions) {
    if (typeof action !== "function") {
      throw new Error("sequence 需要动作函数");
    }
  }
  return async (peer) => {
    for (const action of actions) {
      await action(peer);
    }
  };
}

export { defineSyncScenario, draw, add, branch, merge, custom, sequence };
