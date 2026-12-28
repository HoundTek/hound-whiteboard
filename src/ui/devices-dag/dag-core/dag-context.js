/**
 * @file 设备图处理器上下文工厂
 * @description 为真实 DAG 节点与 wrapper 槽位 shell 节点构造统一的 handler context。
 * @module ui/devices-dag/dag-core/dag-context
 * @author Zhou Chenyu
 */

import { isPlainObject } from "./dag-utils.js";
import { SignalPacket } from "./signal.js";
import { joinPath } from "../../../kernel/utils/path.js";
import { Logger } from "../../../kernel/utils/log/logger.js";
import { logBus } from "../../../kernel/utils/log/log-bus.js";

/**
 * 设备图节点日志
 * @type {Logger}
 */
const nodeLog = new Logger("DevicesDAGNode", "WARN", logBus);

/**
 * 共享空对象常量（冻结，避免空层重复分配）
 * @type {Readonly<Object>}
 */
const EMPTY_FROZEN_OBJECT = Object.freeze({});

/**
 * 判断纯对象是否包含至少一个自有可枚举键（零数组分配）
 * @param {Object|null|undefined} obj - 待检测对象
 * @returns {boolean} 包含至少一个键时返回 true
 */
function hasOwnKeys(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      return true;
    }
  }
  return false;
}

/**
 * 读取节点声明的服务上下文只读快照
 * @description
 * 若传入对象已是冻结对象，直接复用引用以消除热路径重复浅拷贝；
 * 非纯对象或空对象统一复用共享冻结空对象。
 * @param {Object} [services] - 节点声明的服务集合
 * @returns {Readonly<Object>} 只读服务快照
 */
function snapshotServices(services) {
  if (!services || typeof services !== "object") return EMPTY_FROZEN_OBJECT;
  if (Object.isFrozen(services) && isPlainObject(services)) {
    return services;
  }
  if (!isPlainObject(services) || !hasOwnKeys(services)) {
    return EMPTY_FROZEN_OBJECT;
  }
  return Object.freeze({ ...services });
}

/**
 * 设备图处理器上下文
 * @class
 * @description
 * 承载单次节点调用的只读元数据、静态服务上下文以及节点状态与路由辅助方法。
 * 方法定义在原型上，避免热路径每次分发重复创建闭包；
 * 自身状态读写直接操作 `node.state`，免去经 `dag.getNode(path)` 的全路径重查。
 * @author Zhou Chenyu
 */
class HandlerContext {
  /**
   * 当前正在处理的节点
   * @type {import("./dag-node-edge.js").DevicesDAGNode}
   */
  node;

  /**
   * 所属设备图实例；独立子图或槽位 shell 节点为 null
   * @type {import("./dag.js").DevicesDAG|null}
   */
  dag;

  /**
   * 当前节点活动路径
   * @type {string}
   */
  path;

  /**
   * 当前节点语义元数据快照
   * @type {Object}
   */
  semantics;

  /**
   * 当前节点声明的默认出边名
   * @type {string}
   */
  defaultRoute;

  /**
   * 默认出边解析后的绝对路径
   * @type {string}
   */
  resolvedDefaultRoutePath;

  /**
   * 当前分发深度
   * @type {number}
   */
  depth;

  /**
   * 内部执行选项
   * @type {{ strict: boolean, maxDepth: number, trace: Array|null }}
   */
  execution;

  /**
   * 当前已规整的输入信号包；生命周期直调或卸载钩子时为 null
   * @type {SignalPacket|null}
   */
  signalPacket;

  /**
   * 沿 DAG 路径静态累积的只读服务上下文
   * @type {Readonly<Object>}
   */
  services;

  /**
   * 当前节点状态的只读快照
   * @type {Object}
   */
  state;

  /**
   * @param {import("./dag-node-edge.js").DevicesDAGNode} node - 当前节点
   * @param {SignalPacket|null} packet - 当前信号包；生命周期直调时为 null
   * @param {Object} [options={}] - 上下文构建选项
   * @param {string} [options.path=""] - 节点路径
   * @param {Object} [options.services] - 静态服务上下文
   * @param {number} [options.depth=0] - 分发深度
   * @param {number} [options.maxDepth=32] - 最大分发深度
   * @param {Object|null} [options.dag=null] - 所属 DAG；槽位 shell 节点为 null
   * @param {boolean} [options.strict=false] - strict 模式下跨节点状态写入直接抛出
   * @param {Array|null} [options.trace=null] - 路由追踪收集器
   */
  constructor(
    node,
    packet,
    {
      path = "",
      services,
      depth = 0,
      maxDepth = 32,
      dag = null,
      strict = false,
      trace = null,
    } = {},
  ) {
    const defaultRoute = node.defaultRoute ?? "";
    this.node = node;
    this.dag = dag;
    this.path = path;
    this.semantics = hasOwnKeys(node.semantics) ? { ...node.semantics } : {};
    this.defaultRoute = defaultRoute;
    this.resolvedDefaultRoutePath = defaultRoute
      ? joinPath(path, defaultRoute)
      : path;
    this.depth = depth;
    this.execution = { strict, maxDepth, trace };
    this.signalPacket = packet;
    this.services = snapshotServices(services);
    this.state = hasOwnKeys(node.state) ? { ...node.state } : {};
  }

  /**
   * 判断路径或 id 是否指向当前节点自身
   * @param {string|number} pathOrId - 节点路径或节点 id
   * @returns {boolean}
   * @private
   */
  _isSelf(pathOrId) {
    return pathOrId === this.path || pathOrId === this.node.id;
  }

  /**
   * 跨节点写入检查：节点状态只能由拥有者发布到自己的节点
   * @param {string|number} pathOrId - 写入目标
   * @param {string} operation - 操作名（用于错误信息）
   * @returns {void}
   * @private
   */
  _guardCrossNodeWrite(pathOrId, operation) {
    if (this._isSelf(pathOrId)) return;
    const message = `[DevicesDAGNode] cross-node ${operation} from "${this.path}" to "${pathOrId}". Node state can only be published to the owning node.`;
    if (this.execution.strict) throw new Error(message);
    nodeLog.warn(message);
  }

  /**
   * 重读当前节点最新状态快照
   * @returns {Object}
   */
  getState() {
    return hasOwnKeys(this.node.state) ? { ...this.node.state } : {};
  }

  /**
   * 全量写入当前节点状态
   * @param {Object} nextState - 新状态对象
   * @returns {Object} 写入后的状态快照
   */
  setState(nextState) {
    const next = isPlainObject(nextState) ? { ...nextState } : {};
    this.node.state = next;
    const snap = { ...next };
    this.state = snap;
    return snap;
  }

  /**
   * 浅合并写入当前节点状态
   * @param {Object} [partial={}] - 增量状态字段
   * @returns {Object} 合并后的状态快照
   */
  patchState(partial = {}) {
    const current = isPlainObject(this.node.state) ? this.node.state : {};
    const next = isPlainObject(partial)
      ? { ...current, ...partial }
      : { ...current };
    this.node.state = next;
    const snap = { ...next };
    this.state = snap;
    return snap;
  }

  /**
   * 读取任意节点状态快照
   * @param {string|number} [pathOrId=this.path] - 节点路径或节点 id
   * @returns {Object}
   */
  getNodeState(pathOrId = this.path) {
    if (this._isSelf(pathOrId)) {
      return this.getState();
    }
    if (this.dag) {
      return this.dag.getNodeState(pathOrId);
    }
    return {};
  }

  /**
   * 写入节点状态（仅允许写入自身；跨节点写入在 strict 模式抛错）
   * @param {string|number} [pathOrId=this.path] - 目标节点路径或 id
   * @param {Object} state - 新状态对象
   * @returns {Object}
   */
  setNodeState(pathOrId = this.path, state) {
    this._guardCrossNodeWrite(pathOrId, "setNodeState");
    if (this._isSelf(pathOrId)) {
      return this.setState(state);
    }
    if (this.dag) {
      return this.dag.setNodeState(pathOrId, state);
    }
    return {};
  }

  /**
   * 删除节点状态中的指定键（仅允许操作自身；跨节点写入在 strict 模式抛错）
   * @param {string|number} [pathOrId=this.path] - 目标节点路径或 id
   * @param {...string} keys - 要删除的键名
   * @returns {void}
   */
  delNodeState(pathOrId = this.path, ...keys) {
    this._guardCrossNodeWrite(pathOrId, "delNodeState");
    if (this._isSelf(pathOrId)) {
      for (const key of keys) delete this.node.state[key];
      return;
    }
    if (this.dag) {
      const current = this.dag.getNodeState(pathOrId);
      for (const key of keys) delete current[key];
      this.dag.setNodeState(pathOrId, current);
    }
  }

  /**
   * 构造路由到指定子节点的返回值
   * @param {string} to - 相对子路径
   * @param {Array<Object>} [signals=this.signalPacket?.signals] - 下传信号列表
   * @returns {import("../dag-type.js").DevicesDAGHandlerResult}
   */
  routeToChild(to, signals = this.signalPacket?.signals) {
    return { packets: [new SignalPacket(to, signals)] };
  }

  /**
   * 将信号沿默认出边或当前剩余路径继续下传
   * @description
   * 节点声明了 `defaultRoute` 时走默认出边，否则保留原包路由信息沿剩余路径继续下传。
   * 适用于绝大多数“转换信号并继续传递”的 prefix 与 device 节点。
   * @param {Array<Object>} [signals=this.signalPacket?.signals] - 下传信号列表
   * @returns {import("../dag-type.js").DevicesDAGHandlerResult}
   */
  forward(signals = this.signalPacket?.signals) {
    return { packets: [new SignalPacket(this.defaultRoute || "", signals)] };
  }

  /**
   * 构造终止当前链路的返回值
   * @returns {import("../dag-type.js").DevicesDAGHandlerResult}
   */
  stop() {
    return { packets: [] };
  }

  /**
   * 构造标准信号对象 `{ type, context: { value, ...extra } }`
   * @param {string} type - 信号类型
   * @param {*} value - 主值（undefined 时不写入 value 字段）
   * @param {Object} [extra] - 附加 context 字段
   * @returns {{ type: string, context: Object }}
   */
  signal(type, value, extra) {
    const base = isPlainObject(extra) ? { ...extra } : {};
    if (value !== undefined) base.value = value;
    return { type, context: base };
  }
}

/**
 * 构造设备图处理器上下文
 * @description
 * 真实 DAG 节点、卸载钩子与 wrapper 槽位 shell 节点共用同一套字段与状态访问语义：
 * `dag` 为 null 时状态读写降级到节点自身 `state`，跨节点写入仍受单写者约束。
 * 生命周期直调场景没有信号包，`signalPacket` 为 null，`depth` 为 0。
 * @param {import("./dag-node-edge.js").DevicesDAGNode} node - 当前节点
 * @param {SignalPacket|null} packet - 当前信号包；生命周期直调时为 null
 * @param {Object} [options={}] - 上下文构建选项
 * @param {string} [options.path=""] - 节点路径
 * @param {Object} [options.services] - 静态服务上下文
 * @param {number} [options.depth=0] - 分发深度
 * @param {number} [options.maxDepth=32] - 最大分发深度
 * @param {Object|null} [options.dag=null] - 所属 DAG；槽位 shell 节点为 null
 * @param {boolean} [options.strict=false] - strict 模式下跨节点状态写入直接抛出
 * @param {Array|null} [options.trace=null] - 路由追踪收集器
 * @returns {HandlerContext}
 */
function createHandlerContext(node, packet, options = {}) {
  return new HandlerContext(node, packet, options);
}

export {
  HandlerContext,
  createHandlerContext,
  snapshotServices,
  hasOwnKeys,
  EMPTY_FROZEN_OBJECT,
};
