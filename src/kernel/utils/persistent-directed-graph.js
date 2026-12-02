/**
 * @file 持久化有向图
 * @description 以不可变映射保存字符串节点的正反向邻接表，支持常数时间副本与局部路径写入。
 * @module kernel/utils/persistent-directed-graph
 * @author Zhou Chenyu
 * SPDX-License-Identifier: MIT
 */

import { PersistentMap } from "./persistent-map.js";
import { NodeNotExistError } from "./directed-graph.js";

/**
 * 持久化有向图
 * @class
 * @description 图句柄可以原地修改；clone 共享当前结构，后续写入仅复制映射搜索路径和变化邻接集合。
 */
class PersistentDirectedGraph {
  /**
   * 正向邻接表
   * @type {PersistentMap}
   * @private
   */
  #outgoing;

  /**
   * 反向邻接表
   * @type {PersistentMap}
   * @private
   */
  #incoming;

  /**
   * @param {{outgoing?: PersistentMap, incoming?: PersistentMap}} [options] - 共享邻接结构
   */
  constructor({ outgoing = new PersistentMap(), incoming = new PersistentMap() } = {}) {
    this.#outgoing = outgoing;
    this.#incoming = incoming;
  }

  /**
   * 从邻接表构造持久化有向图
   * @param {Array<[string, Iterable<string>]>} entries - 邻接表
   * @returns {PersistentDirectedGraph} 图实例
   */
  static parse(entries) {
    const graph = new PersistentDirectedGraph();
    for (const [from, targets] of entries) {
      if (!graph.hasNode(from)) graph.addNodeUnsafe(from);
      for (const to of targets) {
        if (!graph.hasNode(to)) graph.addNodeUnsafe(to);
        graph.addEdgeUnsafe(from, to);
      }
    }
    return graph;
  }

  /**
   * 创建共享当前结构的独立图句柄
   * @returns {PersistentDirectedGraph} 图副本
   */
  clone() {
    return new PersistentDirectedGraph({ outgoing: this.#outgoing, incoming: this.#incoming });
  }

  /**
   * 判断节点是否存在
   * @param {string} node - 节点 id
   * @returns {boolean} 是否存在
   */
  hasNode(node) {
    return this.#outgoing.has(node);
  }

  /**
   * 判断边是否存在
   * @param {string} from - 起点
   * @param {string} to - 终点
   * @returns {boolean} 是否存在
   */
  hasEdge(from, to) {
    return this.#outgoing.get(from)?.has(to) ?? false;
  }

  /**
   * 添加节点
   * @param {string} node - 节点 id
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  addNodeUnsafe(node) {
    this.#outgoing = this.#outgoing.set(node, new Set());
    this.#incoming = this.#incoming.set(node, new Set());
    return this;
  }

  /**
   * 添加边
   * @param {string} from - 起点
   * @param {string} to - 终点
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  addEdgeUnsafe(from, to) {
    const outgoing = new Set(this.#outgoing.get(from));
    const incoming = new Set(this.#incoming.get(to));
    outgoing.add(to);
    incoming.add(from);
    this.#outgoing = this.#outgoing.set(from, outgoing);
    this.#incoming = this.#incoming.set(to, incoming);
    return this;
  }

  /**
   * 删除边
   * @param {string} from - 起点
   * @param {string} to - 终点
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  deleteEdgeUnsafe(from, to) {
    const outgoing = new Set(this.#outgoing.get(from));
    const incoming = new Set(this.#incoming.get(to));
    outgoing.delete(to);
    incoming.delete(from);
    this.#outgoing = this.#outgoing.set(from, outgoing);
    this.#incoming = this.#incoming.set(to, incoming);
    return this;
  }

  /**
   * 删除节点的全部入边与出边
   * @param {string} node - 节点 id
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  deleteAllEdgesOfNodeUnsafe(node) {
    for (const neighbor of this.#outgoing.get(node)) {
      const incoming = new Set(this.#incoming.get(neighbor));
      incoming.delete(node);
      this.#incoming = this.#incoming.set(neighbor, incoming);
    }
    this.#outgoing = this.#outgoing.set(node, new Set());
    for (const neighbor of this.#incoming.get(node)) {
      const outgoing = new Set(this.#outgoing.get(neighbor));
      outgoing.delete(node);
      this.#outgoing = this.#outgoing.set(neighbor, outgoing);
    }
    this.#incoming = this.#incoming.set(node, new Set());
    return this;
  }

  /**
   * 删除节点的全部入边与出边
   * @param {string} node - 节点 id
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  deleteAllEdgesOfNode(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.deleteAllEdgesOfNodeUnsafe(node);
  }

  /**
   * 删除节点及其关联边
   * @param {string} node - 节点 id
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  deleteNodeUnsafe(node) {
    this.deleteAllEdgesOfNodeUnsafe(node);
    this.#outgoing = this.#outgoing.delete(node);
    this.#incoming = this.#incoming.delete(node);
    return this;
  }

  /**
   * 删除节点及其关联边
   * @param {string} node - 节点 id
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  deleteNode(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.deleteNodeUnsafe(node);
  }

  /**
   * 读取节点后继
   * @param {string} node - 节点 id
   * @returns {Set<string>|undefined} 后继集合
   */
  neighborsUnsafe(node) {
    return this.#outgoing.get(node);
  }

  /**
   * 读取节点后继
   * @param {string} node - 节点 id
   * @returns {Set<string>} 后继集合
   */
  neighbors(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.neighborsUnsafe(node);
  }

  /**
   * 读取节点前驱
   * @param {string} node - 节点 id
   * @returns {Set<string>|undefined} 前驱集合
   */
  predecessorsUnsafe(node) {
    return this.#incoming.get(node);
  }

  /**
   * 读取节点前驱
   * @param {string} node - 节点 id
   * @returns {Set<string>} 前驱集合
   */
  predecessors(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.predecessorsUnsafe(node);
  }

  /**
   * 节点数量
   * @type {number}
   */
  get size() {
    return this.#outgoing.size;
  }

  /**
   * 按节点 id 排序导出节点
   * @returns {string[]} 节点 id 列表
   */
  getNodes() {
    return [...this.#outgoing.keys()];
  }

  /**
   * 读取入度
   * @param {string} node - 节点 id
   * @returns {number} 入度
   */
  getInDegreeUnsafe(node) {
    return this.#incoming.get(node).size;
  }

  /**
   * 读取入度
   * @param {string} node - 节点 id
   * @returns {number} 入度
   */
  getInDegree(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.getInDegreeUnsafe(node);
  }

  /**
   * 读取节点出度
   * @param {string} node - 节点 id
   * @returns {number} 出度
   */
  getOutDegreeUnsafe(node) {
    return this.#outgoing.get(node).size;
  }

  /**
   * 读取节点出度
   * @param {string} node - 节点 id
   * @returns {number} 出度
   */
  getOutDegree(node) {
    if (!this.hasNode(node)) throw new NodeNotExistError(node);
    return this.getOutDegreeUnsafe(node);
  }

  /**
   * 导出全部节点入度
   * @returns {Map<string, number>} 入度表
   */
  getInDegreeMap() {
    return new Map([...this.#incoming.entries()].map(([node, incoming]) => [node, incoming.size]));
  }

  /**
   * 导出全部节点出度
   * @returns {Map<string, number>} 出度表
   */
  getOutDegreeMap() {
    return new Map([...this.#outgoing.entries()].map(([node, outgoing]) => [node, outgoing.size]));
  }

  /**
   * 列出无入边节点
   * @returns {string[]} 节点 id 列表
   */
  getNoIncomingNodes() {
    return this.getNodes().filter((node) => this.getInDegreeUnsafe(node) === 0);
  }

  /**
   * 列出无出边节点
   * @returns {string[]} 节点 id 列表
   */
  getNoOutgoingNodes() {
    return this.getNodes().filter((node) => this.getOutDegreeUnsafe(node) === 0);
  }

  /**
   * 以 Kahn 算法计算确定性拓扑序
   * @returns {string[]} 拓扑序；有环时仅返回可释放前缀
   */
  topoSort() {
    const inDegree = this.getInDegreeMap();
    const queue = this.getNoIncomingNodes();
    const result = [];
    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head];
      result.push(node);
      for (const neighbor of this.neighborsUnsafe(node)) {
        const degree = inDegree.get(neighbor) - 1;
        inDegree.set(neighbor, degree);
        if (degree === 0) queue.push(neighbor);
      }
    }
    return result;
  }

  /**
   * 计算拓扑序
   * @returns {string[]} 拓扑序；有环时仅返回可释放前缀
   */
  getTopologicalOrder() {
    return this.topoSort();
  }

  /**
   * 判断图是否为有向无环图
   * @returns {boolean} 是否无环
   */
  isDAG() {
    return this.topoSort().length === this.size;
  }

  /**
   * 判断是否为空图
   * @returns {boolean} 是否为空
   */
  isEmpty() {
    return this.size === 0;
  }

  /**
   * 清空图
   * @returns {PersistentDirectedGraph} 当前图句柄
   */
  clear() {
    this.#outgoing = new PersistentMap();
    this.#incoming = new PersistentMap();
    return this;
  }

  /**
   * 导出邻接表
   * @returns {Array<[string, string[]]>} 邻接表
   */
  toArray() {
    return [...this.#outgoing.entries()].map(([node, outgoing]) => [node, [...outgoing]]);
  }

  /**
   * 导出调试文本
   * @returns {string} 每行一个节点及其后继
   */
  toString() {
    return this.toArray().map(([node, outgoing]) => `${node} -> ${outgoing.join(", ")}\n`).join("");
  }

  /**
   * 比较节点与边是否全等
   * @param {PersistentDirectedGraph} otherGraph - 另一图
   * @returns {boolean} 是否全等
   */
  equals(otherGraph) {
    if (this.size !== otherGraph.size) return false;
    for (const node of this.getNodes()) {
      if (!otherGraph.hasNode(node)) return false;
      const outgoing = this.neighborsUnsafe(node);
      const otherOutgoing = otherGraph.neighborsUnsafe(node);
      if (outgoing.size !== otherOutgoing.size) return false;
      for (const neighbor of outgoing) {
        if (!otherOutgoing.has(neighbor)) return false;
      }
    }
    return true;
  }
}

export { PersistentDirectedGraph };
