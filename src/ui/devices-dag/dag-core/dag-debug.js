/**
 * @file DAG 调试与可视化
 * @description
 * 提供 DevicesDAG 的文本树形表示（dagToString）、Mermaid 流程图生成（dagToMermaid）、
 * 路由追踪格式化（traceToString）与性能摘要（profileFromTrace）。
 * @module ui/devices-dag/dag-core/dag-debug
 * @author Zhou Chenyu
 */

import { DevicesDAG } from "./dag.js";
import { DevicesDAGNode } from "./dag-node-edge.js";

/**
 * 格式化节点状态中的可读标量摘要
 * @description
 * 提取节点 state 中的原始值（string / number / boolean）及数组长度摘要，
 * 过滤空字符串与空值，键名按字典序排列保证输出稳定。
 * @param {Object|null|undefined} state - 节点状态对象
 * @returns {string} 格式化后的摘要文本（无内容时返回空字符串）
 */
function formatStateSummary(state) {
  if (!state || typeof state !== "object") return "";
  const entries = [];
  for (const key of Object.keys(state).sort()) {
    const value = state[key];
    if (value === undefined || value === null || value === "") continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      const display =
        typeof value === "string" && value.length > 32
          ? `${value.slice(0, 29)}...`
          : value;
      entries.push(`${key}=${display}`);
    } else if (Array.isArray(value)) {
      entries.push(`${key}=[${value.length}]`);
    }
  }
  return entries.join(", ");
}

/**
 * 将 DevicesDAG 转换为树状字符串
 * @description
 * 从根节点开始 DFS 遍历，输出树状拓扑与节点语义/状态摘要：
 * - 多入边节点若有下游子树，仅在首次访问时展开，后续入边折叠为 `(shared #id)`
 * - 节点 state 中的原始值键值自动展示在 `{...}` 中
 * - 传入 `{ expandWrappers: true }` 时，对提供 `getDebugInfo()` 的 tool/wrapper 额外输出内部调试摘要
 * @param {DevicesDAG} dag - 设备图实例
 * @param {Object} [options={}] - 格式化选项
 * @param {boolean} [options.expandWrappers=false] - 是否展开 wrapper/tool 的 `getDebugInfo()` 摘要
 * @returns {string}
 */
function dagToString(dag, options = {}) {
  const expandWrappers = Boolean(options.expandWrappers);
  const lines = [];
  const expandedNodes = new Set();

  /**
   * 递归遍历节点
   * @param {DevicesDAGNode} node
   * @param {string} path
   * @param {string} prefix
   * @param {boolean} isLast
   */
  const traverse = (node, path = "/", prefix = "", isLast = true) => {
    const label = path === "/" ? "/" : path.split("/").at(-1);
    const branch = path === "/" ? "" : isLast ? "└── " : "├── ";

    const handler = node.getHandler?.() ?? node.handler;
    const defaultRoute = node.getDefaultRoute?.() ?? node.defaultRoute ?? "";
    const semantics = node.getSemantics?.() ?? node.semantics ?? {};
    const edges = Array.from(node.outEdges?.entries?.() ?? []).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    const alreadyExpanded = expandedNodes.has(node.id);
    const collapseSubtree = alreadyExpanded && edges.length > 0;
    expandedNodes.add(node.id);

    // viewport / prefix / tool 作为独立标签展示，其余语义归入 [...]
    const isViewport = !!semantics.viewport;
    const isPrefix = !!semantics.prefix;
    const isTool = !!semantics.tool;
    const restKeys = Object.keys(semantics).filter(
      (k) =>
        semantics[k] &&
        k !== "viewport" &&
        k !== "prefix" &&
        k !== "tool" &&
        k !== "root",
    );

    const parts = [
      `${prefix}${branch}${label}`,
      Number.isInteger(node.id) ? `#${node.id}` : "",
      handler ? "[handler]" : "",
      isViewport ? "[viewport]" : "",
      isPrefix ? "[prefix]" : "",
      isTool ? "[tool]" : "",
      defaultRoute ? `[default=${defaultRoute}]` : "",
      restKeys.length ? `[${restKeys.join(",")}]` : "",
      node.inEdges?.size > 1 ? `[in=${node.inEdges.size}]` : "",
      collapseSubtree ? `(shared #${node.id})` : "",
    ];

    const stateSummary = formatStateSummary(node.state);
    if (stateSummary) {
      parts.push(`{${stateSummary}}`);
    }

    lines.push(parts.filter(Boolean).join(" "));

    const childPrefix = prefix + (path === "/" ? "" : isLast ? "    " : "│   ");

    if (
      expandWrappers &&
      !alreadyExpanded &&
      typeof node._toolInstance?.getDebugInfo === "function"
    ) {
      try {
        const debugInfo = node._toolInstance.getDebugInfo();
        lines.push(`${childPrefix}debug: ${JSON.stringify(debugInfo)}`);
      } catch {
        lines.push(`${childPrefix}debug: (unavailable)`);
      }
    }

    if (collapseSubtree) return;

    edges.forEach(([edgeName, edge], i) => {
      const childPath = path === "/" ? `/${edgeName}` : `${path}/${edgeName}`;
      traverse(edge.target, childPath, childPrefix, i === edges.length - 1);
    });
  };

  traverse(dag._root);
  return lines.join("\n");
}

/**
 * 将 DevicesDAG 转换为 Mermaid flowchart 字符串
 * @description
 * 生成一个以节点 id 为 key 的 flowchart，可直接渲染为 SVG。
 *
 * - 根节点（`semantics.root`）→ 方角矩形 `["..."]`
 * - Viewport 节点（`semantics.viewport`）→ 体育场形 `(["..."])`
 * - Prefix 节点（`semantics.prefix`）→ 子程序形 `[["..."]]`
 * - Tool 节点（`semantics.tool`）→ 数据库形 `[("...")]`
 * - 普通节点 → 圆角矩形 `("...")`
 * - 多入边节点会自然形成汇聚（DAG 特性）
 *
 * @param {DevicesDAG} dag
 * @param {Object} [options={}]
 * @param {"TD"|"LR"} [options.orientation="TD"] - 流程图方向（上下 / 左右）
 * @returns {string} Mermaid flowchart 源码
 *
 * @example
 * const dag = new DevicesDAG();
 * dag.ensureNode("/mouse/primary");
 * dag.configureNode("/mouse", { handler: () => {}, defaultRoute: "primary" });
 * console.log(dagToMermaid(dag));
 * // flowchart TD
 * //   0["/ #0 [root]"]
 * //   0 -->|"mouse"| 1
 * //   1("mouse #1 [handler] →primary")
 * //   1 -->|"primary"| 2
 * //   2("primary #2")
 */
function dagToMermaid(dag, options = {}) {
  const orientation = options.orientation ?? "TD";
  const lines = [`flowchart ${orientation}`];
  const visited = new Set();

  /**
   * @param {DevicesDAGNode} node
   * @param {number|null} parentId
   * @param {string|null} edgeName
   */
  const traverse = (node, parentId = null, edgeName = null) => {
    const alreadyVisited = visited.has(node.id);

    // 画出从父节点到当前节点的边（即使节点已 visit 过也要画边）
    if (parentId !== null && edgeName !== null) {
      const safeEdge = edgeName.replace(/"/g, "'");
      lines.push(`  ${parentId} -->|"${safeEdge}"| ${node.id}`);
    }

    if (alreadyVisited) return;
    visited.add(node.id);

    const label = mermaidNodeLabel(node);
    const safeLabel = label.replace(/"/g, "'");
    const semantics = node.getSemantics?.() ?? node.semantics ?? {};

    // 根据语义选择节点形状（优先级：root > viewport > prefix > tool > 默认）
    if (semantics.root) {
      lines.push(`  ${node.id}["${safeLabel}"]`);
    } else if (semantics.viewport) {
      lines.push(`  ${node.id}(["${safeLabel}"])`);
    } else if (semantics.prefix) {
      lines.push(`  ${node.id}[["${safeLabel}"]]`);
    } else if (semantics.tool) {
      lines.push(`  ${node.id}[("${safeLabel}")]`);
    } else {
      lines.push(`  ${node.id}("${safeLabel}")`);
    }

    const edges = Array.from(node.outEdges?.entries?.() ?? []).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    for (const [name, edge] of edges) {
      traverse(edge.target, node.id, name);
    }
  };

  traverse(dag._root);
  return lines.join("\n");
}

/**
 * 生成 Mermaid 节点的可读标签
 * @param {DevicesDAGNode} node
 * @returns {string}
 */
function mermaidNodeLabel(node) {
  const parts = [];

  // 路径末段名
  const pathName = node.path
    ? node.path.split("/").at(-1) || "/"
    : `#${node.id}`;
  parts.push(pathName);

  // 节点 id
  parts.push(`#${node.id}`);

  // 语义标签（viewport/prefix/tool 独立展示，其余归入 [...]）
  const semantics = node.getSemantics?.() ?? node.semantics ?? {};
  if (semantics.viewport) parts.push("[viewport]");
  if (semantics.prefix) parts.push("[prefix]");
  if (semantics.tool) parts.push("[tool]");
  const restKeys = Object.keys(semantics).filter(
    (k) =>
      semantics[k] &&
      k !== "viewport" &&
      k !== "prefix" &&
      k !== "tool" &&
      k !== "root",
  );
  if (restKeys.length) parts.push(`[${restKeys.join(",")}]`);

  // handler 标记
  const handler = node.getHandler?.() ?? node.handler;
  if (handler) parts.push("[handler]");

  // defaultRoute 标记
  const defaultRoute = node.getDefaultRoute?.() ?? node.defaultRoute ?? "";
  if (defaultRoute) parts.push(`→${defaultRoute}`);

  return parts.join(" ");
}

/**
 * 将路由追踪数组格式化为可读文本
 * @description
 * 每行一个节点，显示路径、深度、动作、包数量以及输入/输出信号类型变换。
 * @param {Array<{
 *   path: string,
 *   depth: number,
 *   hadHandler: boolean,
 *   action: string,
 *   nextSegment?: string,
 *   packetsCount: number,
 *   deferredCount: number,
 *   inTypes?: string[],
 *   outTypes?: string[],
 * }>} trace - 路由追踪数组
 * @returns {string} 格式化后的追踪文本
 */
function traceToString(trace) {
  if (!trace || trace.length === 0) return "(empty trace)";

  const lines = trace.map((entry) => {
    const indent = "  ".repeat(entry.depth);
    const parts = [
      `${indent}${entry.path}`,
      `d=${entry.depth}`,
      entry.hadHandler ? "[handler]" : "[no-handler]",
      entry.action,
    ];
    if (entry.nextSegment) parts.push(`→${entry.nextSegment}`);
    if (entry.packetsCount > 0) parts.push(`pkts=${entry.packetsCount}`);
    if (entry.deferredCount > 0) parts.push(`deferred=${entry.deferredCount}`);
    if (Array.isArray(entry.inTypes) || Array.isArray(entry.outTypes)) {
      const inLabel = `[${(entry.inTypes ?? []).join(",")}]`;
      const outLabel = `[${(entry.outTypes ?? []).join(",")}]`;
      parts.push(`signals=${inLabel}→${outLabel}`);
    }
    return parts.join(" ");
  });

  return lines.join("\n");
}

/**
 * 从路由追踪数组计算性能摘要
 * @description
 * 从 trace 中提取最大深度、节点数、fan-out 数和 handler 调用数。
 * @param {Array} trace - 路由追踪数组
 * @returns {{ maxDepth: number, nodeCount: number, fanOutCount: number, handlerCallCount: number }}
 */
function profileFromTrace(trace) {
  if (!trace || trace.length === 0) {
    return { maxDepth: 0, nodeCount: 0, fanOutCount: 0, handlerCallCount: 0 };
  }

  let maxDepth = 0;
  let fanOutCount = 0;
  let handlerCallCount = 0;

  for (const entry of trace) {
    if (entry.depth > maxDepth) maxDepth = entry.depth;
    if (entry.deferredCount > 0) fanOutCount += entry.deferredCount;
    if (entry.hadHandler) handlerCallCount++;
  }

  return {
    maxDepth,
    nodeCount: trace.length,
    fanOutCount,
    handlerCallCount,
  };
}

export { dagToString, dagToMermaid, traceToString, profileFromTrace };
