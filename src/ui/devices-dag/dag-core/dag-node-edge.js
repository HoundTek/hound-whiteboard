/**
 * @file DAG 节点与有向边
 * @description
 * 设备图中的基础数据结构：处理节点（DevicesDAGNode）和有向边（DevicesDAGEdge）。
 *
 * DevicesDAGNode 是图中的信号处理单元，持有处理器、语义元数据、
 * 可变状态和入边/出边集合。节点自带递归路由能力（{@link DevicesDAGNode#dispatch}），
 * 可独立于 {@link DevicesDAG} 完成信号分发。
 *
 * DevicesDAGEdge 连接两个节点，边名在源节点下唯一。
 * @module ui/devices-dag/dag-core/dag-node-edge
 * @author Zhou Chenyu
 */

import { isPlainObject, normalizeHandlerResult } from "./dag-utils.js";
import { applyNodeDefinitionToNode } from "./dag-utils.js";
import { validateSubDAGDefinition } from "./dag-validator.js";
import {
  createHandlerContext,
  snapshotServices,
  hasOwnKeys,
  EMPTY_FROZEN_OBJECT,
} from "./dag-context.js";
import { SignalPacket } from "./signal.js";
import { assertValidSignalPacket } from "./signal-types.js";
import { normalizePath, joinPath } from "../../../kernel/utils/path.js";
import { Logger } from "../../../kernel/utils/log/logger.js";
import { logBus } from "../../../kernel/utils/log/log-bus.js";

/**
 * 设备图节点日志
 * @type {Logger}
 */
const nodeLog = new Logger("DevicesDAGNode", "WARN", logBus);

/**
 * 合并上下文层并禁止覆盖已有键
 * @description
 * 当本节点未声明任何键时直接复用父层冻结引用（零拷贝）；
 * 仅在存在新增键时执行冲突检查与一次浅合并，并冻结结果供下游无拷贝复用。
 * @param {Readonly<Object>} baseLayer - 既有上下文层（已冻结快照）
 * @param {Object|null|undefined} patchLayer - 待合并上下文层
 * @param {Object} [options={}] - 合并选项
 * @param {Object} [options.forbidden={}] - 不允许冲突的其它上下文层
 * @param {string} [options.label="Context"] - 错误信息标签
 * @returns {{ layer: Readonly<Object>, changed: boolean }} 合并结果与是否发生变更
 */
function mergeContextLayer(baseLayer = EMPTY_FROZEN_OBJECT, patchLayer, options = {}) {
  if (!isPlainObject(patchLayer) || !hasOwnKeys(patchLayer)) {
    return { layer: baseLayer, changed: false };
  }

  const forbidden = isPlainObject(options.forbidden) ? options.forbidden : EMPTY_FROZEN_OBJECT;
  const label = typeof options.label === "string" ? options.label : "Context";
  const nextLayer = { ...baseLayer };

  for (const key in patchLayer) {
    if (!Object.prototype.hasOwnProperty.call(patchLayer, key)) continue;
    if (Object.prototype.hasOwnProperty.call(nextLayer, key)) {
      throw new Error(
        `[DevicesDAG] ${label} key "${key}" already exists. Cannot override. This should have been caught at assembly time.`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(forbidden, key)) {
      throw new Error(
        `[DevicesDAG] ${label} key "${key}" conflicts with an existing context layer. This should have been caught at assembly time.`,
      );
    }
    nextLayer[key] = patchLayer[key];
  }

  return { layer: Object.freeze(nextLayer), changed: true };
}

/**
 * 提取信号包中的信号类型名列表（仅在 trace 启用时调用）
 * @param {Array<{type?: string}>|undefined} signals - 信号列表
 * @returns {string[]}
 */
function extractSignalTypes(signals) {
  if (!Array.isArray(signals) || signals.length === 0) return [];
  return signals.map((s) => s?.type ?? "?");
}

/**
 * 合并多个信号包中的信号类型名列表（仅在 trace 启用时调用）
 * @param {SignalPacket[]} packets - 信号包列表
 * @returns {string[]}
 */
function extractPacketsSignalTypes(packets) {
  if (!Array.isArray(packets) || packets.length === 0) return [];
  const types = [];
  for (const p of packets) {
    if (!Array.isArray(p?.signals)) continue;
    for (const s of p.signals) {
      types.push(s?.type ?? "?");
    }
  }
  return types;
}

/**
 * 拼接下一跳节点路径（单段名快速路径）
 * @param {string} basePath - 当前节点路径
 * @param {string} segment - 单段边名（已由 normalizePath 规整）
 * @returns {string}
 */
function appendRouteSegment(basePath, segment) {
  if (!basePath) {
    return segment === "/" ? "/" : `/${segment}`;
  }
  if (basePath === "/") {
    return segment === "/" ? "/" : `/${segment}`;
  }
  return `${basePath}/${segment}`;
}

/**
 * 设备图节点
 * @class
 * @description
 * 图中一个信号处理单元，持有处理器、语义元数据、可变状态和入边/出边集合。
 *
 * 节点通过 {@link DevicesDAG#ensureNode} 或 {@link DevicesDAG#getNode} 获取，
 * 不应直接构造。节点状态（`state`）按节点身份共享——同一节点被多条路径
 * 到达时，它们看到的是同一份 `state`。
 * @author Zhou Chenyu
 * @example
 * // 通过 DAG 实例获取节点
 * const dag = new DevicesDAG();
 * const node = dag.ensureNode("/keyboard/code/KeyW");
 * node.setHandler((packet, ctx) => { ... });
 * node.setDefaultRoute("wasd");
 */
class DevicesDAGNode {
  /**
   * 节点 id
   * @type {number}
   */
  id;

  /**
   * 节点处理器
   * @type {import("../dag-type.js").DevicesDAGHandler|null}
   */
  handler;

  /**
   * 节点语义元数据
   * @type {Object}
   */
  semantics;

  /**
   * 节点可变状态
   * @type {Object}
   */
  state;

  /**
   * 节点声明的静态服务集合
   * @type {Object}
   */
  services;

  /**
   * 节点卸载钩子
   * @type {import("../dag-type.js").DevicesDAGNodeUmountHandler|null}
   */
  umount;

  /**
   * 默认出边名（当处理器未指定路由时使用）
   * @type {string}
   */
  defaultRoute;

  /**
   * 出边集合（边名 -> 边）
   * @type {Map<string, DevicesDAGEdge>}
   */
  outEdges;

  /**
   * 入边集合
   * @type {Set<DevicesDAGEdge>}
   */
  inEdges;

  /**
   * 节点当前的一条可达路径
   * @description
   * 由 DAG 维护：连接时快速赋值，结构变化（unmount / removeEdge）后经
   * {@link DevicesDAG#_refreshAllNodePaths} 全量重算。
   * 多入边节点取 BFS 首条可达路径；独立图（createGraph）节点恒为 null。
   * @type {string|null}
   */
  path;

  /**
   * @param {number} id - 节点唯一标识
   * @constructor
   */
  constructor(id) {
    this.id = id;
    this.handler = null;
    this.semantics = {};
    this.state = {};
    this.services = {};
    this.umount = null;
    this.defaultRoute = "";
    this.outEdges = new Map();
    this.inEdges = new Set();
    this.path = null;
  }

  /**
   * 设置节点处理器
   * @param {import("../dag-type.js").DevicesDAGHandler|null} handler - 处理器函数
   * @returns {DevicesDAGNode} 返回当前节点以链式调用
   */
  setHandler(handler) {
    this.handler = typeof handler === "function" ? handler : null;
    return this;
  }

  /**
   * 设置节点职责语义
   * @param {Object|null} semantics - 语义键值对
   * @returns {DevicesDAGNode} 返回当前节点以链式调用
   */
  setSemantics(semantics = {}) {
    this.semantics = isPlainObject(semantics) ? { ...semantics } : {};
    return this;
  }

  /**
   * 设置默认出边
   * @param {string} defaultRoute - 边名
   * @returns {DevicesDAGNode} 返回当前节点以链式调用
   */
  setDefaultRoute(defaultRoute = "") {
    this.defaultRoute = typeof defaultRoute === "string" ? defaultRoute : "";
    return this;
  }

  /**
   * 设置节点声明的静态服务集合
   * @param {Object|null} services - 服务键值对
   * @returns {DevicesDAGNode} 返回当前节点以链式调用
   */
  setServices(services = {}) {
    this.services = isPlainObject(services) ? services : {};
    return this;
  }

  /**
   * 设置卸载钩子
   * @param {import("../dag-type.js").DevicesDAGNodeUmountHandler|null} umountHandler - 卸载回调
   * @returns {DevicesDAGNode} 返回当前节点以链式调用
   */
  setUmountHandler(umountHandler) {
    this.umount = typeof umountHandler === "function" ? umountHandler : null;
    return this;
  }

  /**
   * 获取节点处理器
   * @returns {import("../dag-type.js").DevicesDAGHandler|null} 返回处理器函数或 null
   */
  getHandler() {
    return typeof this.handler === "function" ? this.handler : null;
  }

  /**
   * 获取节点职责语义
   * @returns {Object}
   */
  getSemantics() {
    return isPlainObject(this.semantics) ? { ...this.semantics } : {};
  }

  /**
   * 获取默认出边
   * @returns {string}
   */
  getDefaultRoute() {
    return this.defaultRoute || "";
  }

  /**
   * 获取节点声明的静态服务集合
   * @returns {Object}
   */
  getServices() {
    return snapshotServices(this.services);
  }

  /**
   * 获取卸载钩子
   * @returns {import("../dag-type.js").DevicesDAGNodeUmountHandler|null}
   */
  getUmountHandler() {
    return typeof this.umount === "function" ? this.umount : null;
  }

  /**
   * 从子图定义创建独立的节点图（不挂载到 DAG）
   * @description
   * 对照 {@link DevicesDAG#mountSubDAG}，但创建的是脱离 DAG 的独立节点图。
   * 每次调用都创建全新节点实例，适合 per-touch 子图等需要多份独立副本的场景。
   *
   * 节点的 tool 通过 `createProcessor()` 转为 handler，不注册到全局 tool 表。
   * 字段应用与 {@link DevicesDAG#_applyNodeDefinition} 共享 {@link applyNodeDefinitionToNode} 实现。
   *
   * 边校验（与挂载路径同规则）：边名非空字符串、引用已知局部 id、同源边名不重复、不成环；
   * 违规直接抛错（历史行为是静默跳过或覆盖，会损坏 inEdges 簿记）。
   *
   * @param {import("../dag-type.js").SubDAGDefinition} subDAGDef - 子图定义
   * @returns {DevicesDAGNode} 根入口节点
   */
  static createGraph(subDAGDef) {
    if (!subDAGDef || typeof subDAGDef !== "object") {
      return new DevicesDAGNode(0);
    }

    const { rootNodeId = 0, nodes, edges = [] } = subDAGDef;

    // 与 DevicesDAG.mountSubDAG 共用同一套结构与无环预检
    validateSubDAGDefinition(nodes, edges, { rootNodeId });

    /** @type {Map<number, DevicesDAGNode>} */
    const idMap = new Map();

    if (nodes) {
      for (const [localId, nodeDef] of nodes) {
        const node = new DevicesDAGNode(localId);
        applyNodeDefinitionToNode(node, nodeDef);
        idMap.set(localId, node);
      }
    }

    for (const edgeDef of edges) {
      const { name, fromNodeId, toNodeId } = edgeDef;
      const fromNode = idMap.get(fromNodeId);
      const toNode = idMap.get(toNodeId);
      const edge = new DevicesDAGEdge(name, fromNode, toNode);
      fromNode.outEdges.set(name, edge);
      toNode.inEdges.add(edge);
    }

    return idMap.get(rootNodeId) ?? new DevicesDAGNode(0);
  }

  /**
   * 在此节点处理信号包并递归路由到子节点
   * @description
   * 这是设备图的核心路由引擎，原 `DevicesDAG._walkSegments` 的功能。
   *
   * 流程（各阶段由对应私有方法承担）：
   * 1. {@link DevicesDAGNode#_invoke} — 构造 handlerContext、调用 handler、归一化结果
   * 2. 合并静态服务与累积上下文（禁止覆盖已有键），处理 `stop` / `explicitPackets` 终止分支
   * 3. {@link DevicesDAGNode#_route} — 根据 `packets[0].to` / `defaultRoute` / 剩余路径确定下一跳
   * 4. 沿 `outEdges` 递归调用 `child.dispatch()`
   * 5. {@link DevicesDAGNode#_drainDeferred} — 额外信号包通过 `_routeFrom()` 延迟分发
   *
   * 无 handler 的节点（如 ghost）直接透传信号到子节点。
   *
   * @param {SignalPacket|Object} packet - 输入信号包
   * @param {Object} [options={}] - 路由选项
   * @param {string} [options.path=""] - 当前节点的路径
   * @param {Object} [options.services={}] - 静态服务上下文
   * @param {number} [options.depth=0] - 当前递归深度
   * @param {number} [options.maxDepth=32] - 最大递归深度
   * @param {Object|null} [options.dag=null] - 所属 DAG 实例（用于跨节点状态管理）
   * @param {boolean} [options.strict=false] - strict 模式下 handler 报错直接抛出
   * @param {Array|null} [options.trace=null] - 路由追踪收集器，传入数组时自动记录遍历路径
   * @param {(packet: SignalPacket) => SignalPacket[]} [options.edgeNotFoundFallback] - 边不存在时的回退
   * @param {string[]|null} [options.remainingSegments=null] - 剩余路径段数组（配合 segmentIndex 避免逐跳切片分配）
   * @param {number} [options.segmentIndex=0] - remainingSegments 当前游标位置
   * @returns {{ packets: SignalPacket[], services?: Object }} 分发结果
   */
  dispatch(packet, options = {}) {
    const {
      path = this.path ?? "",
      services,
      depth = 0,
      maxDepth = 32,
      dag = null,
      strict = false,
      trace = null,
      edgeNotFoundFallback = null,
      remainingSegments = null,
      segmentIndex = 0,
    } = options;

    const inheritedServices = snapshotServices(services);
    const { layer: mergedServices, changed: servicesChanged } =
      mergeContextLayer(inheritedServices, this.services, {
        label: "Service context",
      });

    const pkt = SignalPacket.from(packet);
    const handler = this.handler;
    const hasHandler = typeof handler === "function";

    // 1. 调用 handler 并规整结果
    const result = this._invoke(pkt, handler, {
      path,
      services: mergedServices,
      depth,
      maxDepth,
      dag,
      strict,
      trace,
    });

    /**
     * 构造分发返回值（仅在实际变更时携带上下文层）
     * @param {SignalPacket[]} packets - 收集到的信号包
     * @returns {{ packets: SignalPacket[], services?: Object }}
     */
    const buildReturn = (packets) => ({
      packets,
      services: servicesChanged ? mergedServices : undefined,
    });

    // 2. 终止分支
    if (result.stop) {
      if (trace) {
        this._trace(trace, {
          path,
          depth,
          hadHandler: hasHandler,
          action: "stop",
          packetsCount: result.packets.length,
          deferredCount: 0,
          inTypes: extractSignalTypes(pkt.signals),
          outTypes: extractPacketsSignalTypes(result.packets),
        });
      }
      return buildReturn(result.packets);
    }

    if (result.explicitPackets && result.packets.length === 0) {
      if (trace) {
        this._trace(trace, {
          path,
          depth,
          hadHandler: hasHandler,
          action: "stop-empty",
          packetsCount: 0,
          deferredCount: 0,
          inTypes: extractSignalTypes(pkt.signals),
          outTypes: [],
        });
      }
      return buildReturn([]);
    }

    // 3. 路由决策：确定下一跳路径段、主包、终结包与延迟包
    const initialSegments =
      remainingSegments !== null
        ? remainingSegments
        : normalizePath(pkt.to || "");
    const initialIndex = remainingSegments !== null ? segmentIndex : 0;

    const routing = this._route(result, {
      path,
      routeSegments: initialSegments,
      segmentIndex: initialIndex,
      currentPacket: pkt,
    });

    const hasDeferred = routing.deferredPackets.length > 0;
    const drainDeferred = () =>
      hasDeferred
        ? this._drainDeferred(routing.deferredPackets, {
            path,
            services: mergedServices,
            depth: depth + 1,
            maxDepth,
            dag,
            strict,
            trace,
          })
        : [];

    // 4. 无剩余路径段 → 叶子节点
    if (routing.segmentIndex >= routing.routeSegments.length) {
      if (trace) {
        this._trace(trace, {
          path,
          depth,
          hadHandler: hasHandler,
          action: "leaf",
          packetsCount: routing.finalPackets.length,
          deferredCount: routing.deferredPackets.length,
          inTypes: extractSignalTypes(pkt.signals),
          outTypes: extractPacketsSignalTypes(routing.finalPackets),
        });
      }
      const packets = hasDeferred
        ? [...routing.finalPackets, ...drainDeferred()]
        : routing.finalPackets;
      return buildReturn(packets);
    }

    const firstSegment = routing.routeSegments[routing.segmentIndex];
    const edge = this.outEdges.get(firstSegment);

    if (!edge) {
      if (trace) {
        this._trace(trace, {
          path,
          depth,
          hadHandler: hasHandler,
          action: "edge-not-found",
          nextSegment: firstSegment,
          packetsCount: routing.finalPackets.length,
          deferredCount: routing.deferredPackets.length,
          inTypes: extractSignalTypes(pkt.signals),
          outTypes: extractPacketsSignalTypes(routing.finalPackets),
        });
      }
      const allCollected = hasDeferred
        ? [...routing.finalPackets, ...drainDeferred()]
        : routing.finalPackets;
      if (allCollected.length > 0) {
        return buildReturn(allCollected);
      }
      const fallback = edgeNotFoundFallback
        ? edgeNotFoundFallback(routing.currentPacket)
        : [];
      return buildReturn(fallback);
    }

    if (trace) {
      this._trace(trace, {
        path,
        depth,
        hadHandler: hasHandler,
        action: "route",
        nextSegment: firstSegment,
        packetsCount: result.packets.length,
        deferredCount: routing.deferredPackets.length,
        inTypes: extractSignalTypes(pkt.signals),
        outTypes: extractSignalTypes(routing.currentPacket.signals),
      });
    }

    const nextDepth = depth + 1;
    if (nextDepth > maxDepth) {
      throw new Error(
        `Dispatch depth exceeded (${maxDepth}). Possible cycle detected.`,
      );
    }

    // 5. 沿出边递归到子节点
    const childResult = edge.target.dispatch(routing.currentPacket, {
      path: appendRouteSegment(path, firstSegment),
      services: mergedServices,
      depth: nextDepth,
      maxDepth,
      dag,
      strict,
      trace,
      edgeNotFoundFallback,
      remainingSegments: routing.routeSegments,
      segmentIndex: routing.segmentIndex + 1,
    });

    const mergedPackets =
      routing.finalPackets.length === 0 && !hasDeferred
        ? childResult.packets
        : [
            ...routing.finalPackets,
            ...childResult.packets,
            ...drainDeferred(),
          ];

    return {
      packets: mergedPackets,
      services:
        childResult.services || (servicesChanged ? mergedServices : undefined),
    };
  }

  /**
   * 调用本节点 handler 并规整其结果
   * @description
   * 无 handler 的节点（如 ghost）返回透传标记，避免热路径构造多余 SignalPacket。
   * handler 抛错时 strict 模式直接抛出，否则记录错误并按无结果处理；
   * 返回 Promise 的 async handler 在 strict 模式抛错，否则告警并忽略。
   * @param {SignalPacket} pkt - 输入信号包
   * @param {Function|null} handler - 当前节点处理器
   * @param {Object} options - 调用选项
   * @param {string} options.path - 当前节点路径
   * @param {Readonly<Object>} options.services - 合并后的静态服务上下文
   * @param {number} options.depth - 当前递归深度
   * @param {number} options.maxDepth - 最大分发深度
   * @param {Object|null} options.dag - 所属 DAG 实例
   * @param {boolean} options.strict - strict 模式下 handler 报错直接抛出
   * @param {Array|null} options.trace - 路由追踪收集器
   * @returns {import("../dag-type.js").DevicesDAGHandlerResult} 规整后的 handler 结果
   * @private
   */
  _invoke(pkt, handler, { path, services, depth, maxDepth, dag, strict, trace }) {
    if (typeof handler !== "function") {
      return {
        packets: [],
        explicitPackets: false,
        passthrough: true,
      };
    }

    if (strict) {
      assertValidSignalPacket(pkt, path);
    }

    const handlerContext = this._buildHandlerContext(pkt, {
      path,
      services,
      depth,
      maxDepth,
      dag,
      strict,
      trace,
    });

    let rawResult;
    try {
      rawResult = handler(pkt, handlerContext);
    } catch (error) {
      if (strict) throw error;
      nodeLog.error(`handler error at "${path}":`, error);
      rawResult = undefined;
    }
    if (rawResult instanceof Promise) {
      if (strict) {
        throw new Error(
          `[DevicesDAGNode] async handler is not supported at "${path}". DAG handlers must be synchronous.`,
        );
      }
      nodeLog.warn(
        `async handler at "${path}" was ignored. DAG handlers must be synchronous.`,
      );
      rawResult = undefined;
    }

    return normalizeHandlerResult(rawResult);
  }

  /**
   * 根据 handler 结果决策下一跳路由
   * @description
   * 依次处理主包/延迟包拆分与 `defaultRoute` 兜底，
   * 产出继续下钻所需的路径段与游标、当前包，以及不再下钻的终结包与延迟包。
   * 所有 `to` 必须是相对路径，绝对路径直接抛错。
   *
   * 主包 `to` 为空时的语义（按优先级）：
   * 1. 节点有 `defaultRoute` → 走默认出边；
   * 2. 无剩余路径段 → 进终结包；
   * 3. 否则就地替换信号（保留原路由信息），沿剩余路径继续下传。
   *
   * 无 `to` 的额外包沿主包生效路径延迟分发；主链已到叶子时进终结包。
   * @param {import("../dag-type.js").DevicesDAGHandlerResult} result - 规整后的 handler 结果
   * @param {Object} options - 路由选项
   * @param {string} options.path - 当前节点路径（用于错误信息）
   * @param {string[]} options.routeSegments - 剩余路径段数组
   * @param {number} options.segmentIndex - routeSegments 当前游标
   * @param {SignalPacket} options.currentPacket - 当前信号包
   * @returns {{ routeSegments: string[], segmentIndex: number, currentPacket: SignalPacket, finalPackets: SignalPacket[], deferredPackets: SignalPacket[] }}
   * @private
   */
  _route(result, { path, routeSegments, segmentIndex, currentPacket }) {
    const finalPackets = [];
    const deferredPackets = [];

    // 无 handler 透传快路径：仅在走 defaultRoute 或已到叶子时创建空 to 的 SignalPacket
    if (result.passthrough) {
      if (this.defaultRoute) {
        return {
          routeSegments: normalizePath(this.defaultRoute),
          segmentIndex: 0,
          currentPacket: new SignalPacket("", currentPacket.signals),
          finalPackets,
          deferredPackets,
        };
      }
      if (segmentIndex >= routeSegments.length) {
        finalPackets.push(new SignalPacket("", currentPacket.signals));
      }
      return {
        routeSegments,
        segmentIndex,
        currentPacket,
        finalPackets,
        deferredPackets,
      };
    }

    if (result.packets.length > 0) {
      const primaryPacket = SignalPacket.from(result.packets[0]);

      if (primaryPacket.to) {
        if (primaryPacket.to.startsWith("/")) {
          throw new Error(
            `Handler at "${path}" returned an absolute path "${primaryPacket.to}". Handler "to" must be a relative path.`,
          );
        }
        routeSegments = normalizePath(primaryPacket.to);
        segmentIndex = 0;
        currentPacket = primaryPacket;
      } else if (this.defaultRoute) {
        routeSegments = normalizePath(this.defaultRoute);
        segmentIndex = 0;
        currentPacket = primaryPacket;
      } else if (segmentIndex >= routeSegments.length) {
        finalPackets.push(primaryPacket);
      } else if (primaryPacket.signals !== currentPacket.signals) {
        // 主包 to 为空：就地替换信号，保留原路由信息沿剩余路径继续
        currentPacket = new SignalPacket(
          currentPacket.to,
          primaryPacket.signals,
        );
      }

      // 额外包在主包路由决策之后处理：无 to 的包沿主包生效路径延迟分发
      for (let i = 1; i < result.packets.length; i++) {
        const p = SignalPacket.from(result.packets[i]);
        if (p.to) {
          if (p.to.startsWith("/")) {
            throw new Error(
              `Handler at "${path}" returned an extra packet with absolute path "${p.to}". Extra packet "to" must be a relative path.`,
            );
          }
          deferredPackets.push(p);
        } else if (segmentIndex < routeSegments.length) {
          const remaining =
            segmentIndex === 0
              ? routeSegments
              : routeSegments.slice(segmentIndex);
          deferredPackets.push(
            new SignalPacket(joinPath(remaining), p.signals),
          );
        } else {
          finalPackets.push(p);
        }
      }
    } else if (!result.explicitPackets) {
      if (segmentIndex >= routeSegments.length && this.defaultRoute) {
        routeSegments = normalizePath(this.defaultRoute);
        segmentIndex = 0;
      }
    }

    return {
      routeSegments,
      segmentIndex,
      currentPacket,
      finalPackets,
      deferredPackets,
    };
  }

  /**
   * 分发延迟信号包并收集其结果
   * @description 额外信号包通过 {@link DevicesDAGNode#_routeFrom} 从当前节点延迟分发。
   * @param {SignalPacket[]} deferredPackets - 延迟信号包列表
   * @param {Object} options - 路由选项（同 {@link DevicesDAGNode#_routeFrom}）
   * @returns {SignalPacket[]} 延迟分发收集到的信号包
   * @private
   */
  _drainDeferred(deferredPackets, options) {
    const results = [];
    for (const deferredPkt of deferredPackets) {
      const subResult = this._routeFrom(deferredPkt, options);
      if (subResult.packets.length > 0) {
        results.push(...subResult.packets);
      }
    }
    return results;
  }

  /**
   * 向 trace 收集器推送一条记录（仅在 trace 启用时生效）
   * @param {Array|null} trace - 路由追踪收集器
   * @param {Object} entry - trace 条目
   * @returns {void}
   * @private
   */
  _trace(trace, entry) {
    if (trace) trace.push(entry);
  }

  /**
   * 从此节点路由信号包（不处理本节点 handler）
   * @description
   * 用于延迟路由：从指定节点出发，沿边走到子节点并递归 dispatch。
   * 不调用本节点的 handler，仅做边查找与子节点递归。
   * @param {SignalPacket} packet - 信号包
   * @param {Object} options - 路由选项（同 {@link DevicesDAGNode#dispatch}）
   * @returns {{ packets: SignalPacket[], services?: Object }}
   * @private
   */
  _routeFrom(packet, options = {}) {
    const {
      path = this.path ?? "",
      services,
      depth = 0,
      maxDepth = 32,
      dag = null,
      strict = false,
      trace = null,
    } = options;

    const inheritedServices = snapshotServices(services);
    const segments = normalizePath(packet.to || "");

    if (segments.length === 0) {
      if (this.defaultRoute) {
        return this._routeFrom(
          new SignalPacket(this.defaultRoute, packet.signals),
          { ...options, depth },
        );
      }
      return { packets: [], services: undefined };
    }

    const firstSegment = segments[0];
    const edge = this.outEdges.get(firstSegment);
    if (!edge) {
      return { packets: [], services: undefined };
    }

    const child = edge.target;
    const childPath = appendRouteSegment(path, firstSegment);
    const nextDepth = depth + 1;
    if (nextDepth > maxDepth) {
      throw new Error(
        `Dispatch depth exceeded (${maxDepth}). Possible cycle detected.`,
      );
    }

    return child.dispatch(packet, {
      path: childPath,
      services: inheritedServices,
      depth: nextDepth,
      maxDepth,
      dag,
      strict,
      trace,
      remainingSegments: segments,
      segmentIndex: 1,
    });
  }

  /**
   * 构造 handler 上下文
   * @description
   * 当 `dag` 为 null 时（如独立子图场景），状态管理退化为仅读写本节点的 `state`。
   * @param {SignalPacket} packet - 当前信号包
   * @param {Object} opts - 上下文构建选项
   * @param {string} opts.path - 节点路径
   * @param {Object} opts.services - 静态服务上下文
   * @param {number} opts.depth - 递归深度
   * @param {number} opts.maxDepth - 最大分发深度
   * @param {Object|null} opts.dag - DAG 实例
   * @param {boolean} [opts.strict=false] - strict 模式下跨节点状态写入直接抛出
   * @param {Array|null} opts.trace - 路由追踪收集器
   * @returns {Object}
   * @private
   */
  _buildHandlerContext(
    packet,
    { path, services, depth, maxDepth, dag, strict = false, trace = null },
  ) {
    return createHandlerContext(this, packet, {
      path,
      services,
      depth,
      maxDepth,
      dag,
      strict,
      trace,
    });
  }
}

/**
 * 设备图有向边
 * @class
 * @description
 * 连接两个节点的有向边，携带边名。边名在源节点下唯一。
 *
 * 边由 {@link DevicesDAG#_connectNodes} 创建，不应直接 new。
 * @author Zhou Chenyu
 */
class DevicesDAGEdge {
  /**
   * 边名（在源节点下唯一）
   * @type {string}
   */
  name;

  /**
   * 源节点
   * @type {DevicesDAGNode}
   */
  source;

  /**
   * 目标节点
   * @type {DevicesDAGNode}
   */
  target;

  /**
   * @param {string} name - 边名
   * @param {DevicesDAGNode} source - 源节点
   * @param {DevicesDAGNode} target - 目标节点
   * @constructor
   */
  constructor(name, source, target) {
    this.name = name;
    this.source = source;
    this.target = target;
  }
}

export { DevicesDAGNode, DevicesDAGEdge };
