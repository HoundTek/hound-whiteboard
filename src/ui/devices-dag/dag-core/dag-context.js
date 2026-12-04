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
 * 读取节点声明的服务上下文快照
 * @param {Object} services - 节点声明的服务集合
 * @returns {Object}
 */
function snapshotServices(services = {}) {
  return isPlainObject(services) ? { ...services } : {};
}

/**
 * 构造设备图处理器上下文
 * @description
 * 真实 DAG 节点与 wrapper 槽位 shell 节点共用同一套字段与状态访问语义：
 * `dag` 为 null 时状态读写降级到节点自身 `state`，跨节点写入仍受单写者约束。
 * 生命周期直调场景没有信号包，`signalPacket` 为 null，`depth` 为 0。
 * @param {import("./dag-node-edge.js").DevicesDAGNode} node - 当前节点
 * @param {SignalPacket|null} packet - 当前信号包；生命周期直调时为 null
 * @param {Object} options - 上下文构建选项
 * @param {string} options.path - 节点路径
 * @param {Object} [options.services] - 静态服务上下文
 * @param {number} [options.depth=0] - 分发深度
 * @param {number} [options.maxDepth=32] - 最大分发深度
 * @param {Object|null} [options.dag=null] - 所属 DAG；槽位 shell 节点为 null
 * @param {boolean} [options.strict=false] - strict 模式下跨节点状态写入直接抛出
 * @param {Array|null} [options.trace=null] - 路由追踪收集器
 * @returns {import("../dag-type.js").DevicesDAGHandlerContext}
 */
function createHandlerContext(
  node,
  packet,
  {
    path,
    services,
    depth = 0,
    maxDepth = 32,
    dag = null,
    strict = false,
    trace = null,
  } = {},
) {
  const defaultRoute = node.defaultRoute ?? "";
  const resolvedDefaultRoutePath = defaultRoute
    ? joinPath(path, defaultRoute)
    : path;

  const isSelf = (pathOrId) => pathOrId === path || pathOrId === node.id;

  const readNodeState = () => {
    if (dag) return dag.getNodeState(path);
    return { ...node.state };
  };

  /**
   * 跨节点写入检查：节点状态只能由拥有者发布到自己的节点
   * @param {string|number} pathOrId - 写入目标
   * @param {string} operation - 操作名（用于错误信息）
   * @returns {void}
   */
  const guardCrossNodeWrite = (pathOrId, operation) => {
    if (isSelf(pathOrId)) return;
    const message = `[DevicesDAGNode] cross-node ${operation} from "${path}" to "${pathOrId}". Node state can only be published to the owning node.`;
    if (strict) throw new Error(message);
    nodeLog.warn(message);
  };

  return {
    node,
    dag,
    path,
    semantics: { ...(node.semantics ?? {}) },
    defaultRoute,
    resolvedDefaultRoutePath,
    depth,
    execution: { strict, maxDepth, trace },
    signalPacket: packet,
    services: snapshotServices(services),
    state: readNodeState(),
    getState: readNodeState,
    setState: (nextState) => {
      if (dag) return dag.setNodeState(path, nextState);
      node.state = isPlainObject(nextState) ? { ...nextState } : {};
      return { ...node.state };
    },
    patchState(partial = {}) {
      const current = readNodeState();
      const next = isPlainObject(partial)
        ? { ...current, ...partial }
        : current;
      if (dag) return dag.setNodeState(path, next);
      node.state = next;
      return { ...node.state };
    },
    getNodeState: (pathOrId = path) => {
      if (dag) return dag.getNodeState(pathOrId);
      return isSelf(pathOrId) ? { ...node.state } : {};
    },
    setNodeState: (pathOrId = path, state) => {
      guardCrossNodeWrite(pathOrId, "setNodeState");
      if (dag) return dag.setNodeState(pathOrId, state);
      if (isSelf(pathOrId)) {
        node.state = isPlainObject(state) ? { ...state } : {};
        return { ...node.state };
      }
      return {};
    },
    delNodeState(pathOrId = path, ...keys) {
      guardCrossNodeWrite(pathOrId, "delNodeState");
      if (dag) {
        const current = dag.getNodeState(pathOrId);
        for (const key of keys) delete current[key];
        dag.setNodeState(pathOrId, current);
      } else if (isSelf(pathOrId)) {
        for (const key of keys) delete node.state[key];
      }
    },
    routeToChild(to, signals = packet?.signals) {
      return { packets: [new SignalPacket(to, signals)] };
    },
    stop() {
      return { packets: [] };
    },
    signal(type, value, extra) {
      const base = isPlainObject(extra) ? { ...extra } : {};
      if (value !== undefined) base.value = value;
      return { type, context: base };
    },
  };
}

export { createHandlerContext, snapshotServices };
