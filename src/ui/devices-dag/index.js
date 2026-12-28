/**
 * @file 设备图模块 - 统一导出入口
 * @module ui/devices-dag/index
 * @author Zhou Chenyu
 */

export { DevicesDAG } from "./dag-core/dag.js";
export {
  isPlainObject,
  isSubDAGDefinition,
  normalizeHandlerResult,
} from "./dag-core/dag-utils.js";
export { DevicesDAGNode, DevicesDAGEdge } from "./dag-core/dag-node-edge.js";
export { HandlerContext } from "./dag-core/dag-context.js";
export { DAGBuilder, DAGNodeBuilder, createSubDAG } from "./dag-core/dag-builder.js";
export {
  dagToString,
  dagToMermaid,
  traceToString,
  profileFromTrace,
} from "./dag-core/dag-debug.js";
export { SignalPacket } from "./dag-core/signal.js";
export {
  SIGNAL_TYPES,
  validateSignal,
  assertValidSignalPacket,
} from "./dag-core/signal-types.js";
