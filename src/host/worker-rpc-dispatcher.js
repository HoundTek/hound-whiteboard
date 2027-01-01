/**
 * @file Core Worker RPC 与批处理分发器
 * @description
 * 封装 CoreWorker 的 UI RPC 请求、微任务批处理请求与 owner RPC 路由分发，
 * 统一负责参数校验、串行入队、错误编码与响应回传。
 * @module host/worker-rpc-dispatcher
 * @author Zhou Chenyu
 */

import { BOARD_API_ROUTES } from "../kernel/api/board-api-routes.js";
import { invokeBoardApiRoute } from "../kernel/api/board-api-residency.js";

/**
 * 生命周期 RPC 方法集合（不进入板操作串行队列，直接微任务调度）
 * @type {Set<string>}
 */
const LIFECYCLE_METHODS = new Set([
  "createBoard",
  "destroyBoard",
  "createViewport",
  "destroyViewport",
  "exportTrace",
  "clearTrace",
  "getTraceStats",
]);

/**
 * Core Worker RPC 分发器
 * @class
 * @description 由 CoreWorker 持有，承接 rpc / rpc-batch / owner-rpc 三类消息的路由与错误回传。
 * @author Zhou Chenyu
 */
class WorkerRpcDispatcher {
  /**
   * 宿主 CoreWorker 适配器
   * @type {Object}
   * @private
   */
  #host;

  /**
   * @param {Object} host - CoreWorker 宿主适配器
   */
  constructor(host) {
    this.#host = host;
  }

  /**
   * 处理 UI 侧单条 RPC 请求消息
   * @param {{ msgId?: string, method?: string, params?: Record<string, any> }} message - RPC 请求消息
   * @returns {void}
   */
  handleRpcMessage(message) {
    const msgId = message?.msgId;
    const method = message?.method;
    const params = message?.params ?? {};

    if (typeof msgId !== "string" || typeof method !== "string") {
      this.#host.log.warn("Ignoring malformed rpc message.", message);
      return;
    }

    const run = LIFECYCLE_METHODS.has(method)
      ? Promise.resolve().then(() => this.#dispatchRpc(method, params))
      : this.#host.enqueueBoardOp(() => this.#dispatchRpc(method, params));

    run
      .then((value) => {
        const molSeq = this.#host.getBoardCore?.()?.hitCommitter?.molSeq;
        this.#host.postMessage({
          type: "rpc-response",
          msgId,
          result: value,
          ...(Number.isInteger(molSeq) && molSeq > 0 ? { molSeq } : {}),
        });
      })
      .catch((error) => {
        this.#host.postMessage({
          type: "rpc-response",
          msgId,
          error: {
            code: error?.code ?? "INTERNAL_ERROR",
            message: error?.message ?? String(error),
          },
        });
      });
  }

  /**
   * 处理 UI 侧批量 RPC 请求（fire-and-forget，失败条目汇总为 rpc-batch-error 回传）
   * @param {{ batchId?: number, items?: Array<{ method: string } & Record<string, any>> }} message - 批量请求消息
   * @returns {void}
   */
  handleBatchMessage(message) {
    const items = message?.items;
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }

    const errors = [];
    const tasks = items.map((item, index) => {
      const { method, ...params } = item;
      return this.#host
        .enqueueBoardOp(() => this.#host.invokeBoardApi(method, params))
        .catch((error) => {
          errors.push({
            index,
            method: item?.method ?? "unknown",
            code: error?.code ?? "INTERNAL_ERROR",
            message: error?.message ?? String(error),
          });
          this.#host.log.error(
            `Batch item failed: ${item?.method ?? "unknown"}`,
            error,
          );
        });
    });

    Promise.all(tasks).then(() => {
      if (errors.length > 0) {
        this.#host.postMessage({
          type: "rpc-batch-error",
          batchId: message?.batchId,
          errors,
        });
      }
    });
  }

  /**
   * 处理 owner RPC 请求（经 BOARD_API_ROUTES 路由并在写路由响应前 flush journaler）
   * @param {{ requestId?: string, route?: string, params?: Record<string, any>, source?: string }} message - 请求消息
   * @returns {void}
   */
  handleOwnerRpcMessage(message) {
    const requestId = message?.requestId;
    const route = message?.route;
    const params = message?.params ?? {};
    const source =
      typeof message?.source === "string" ? message.source : undefined;

    if (typeof requestId !== "string" || typeof route !== "string") {
      this.#host.log.warn("Ignoring malformed owner rpc message.", message);
      return;
    }

    if (this.#host.isOwnerRpcClosing()) {
      this.#host.postMessage({
        type: "owner-rpc-response",
        requestId,
        ok: false,
        error: "owner 正在关闭",
      });
      return;
    }

    const run = async () => {
      try {
        const boardCore = this.#host.getBoardCore();
        const boardApi = this.#host.getBoardApi();
        if (boardCore === null || boardApi === null) {
          throw new Error("BoardApi is not initialized.");
        }
        const entry = BOARD_API_ROUTES[route];
        if (!entry) {
          throw new Error(`未知 route：${route}`);
        }
        const execute = async () => {
          const result = await invokeBoardApiRoute(
            boardCore,
            boardApi,
            route,
            params,
          );
          if (entry.flush !== "none") {
            const journaler = this.#host.getJournaler();
            if (journaler !== null) {
              await journaler.flush();
            }
            this.#host.scheduleFlushRenderFrames();
          }
          return result;
        };
        const result = source
          ? await boardCore.runAsSource(source, execute)
          : await execute();
        this.#host.postMessage({
          type: "owner-rpc-response",
          requestId,
          ok: true,
          result: result ?? null,
        });
      } catch (error) {
        this.#host.postMessage({
          type: "owner-rpc-response",
          requestId,
          ok: false,
          error: error?.message ?? String(error),
        });
      }
    };

    this.#host.enqueueBoardOp(run);
  }

  /**
   * 分发单条 RPC 方法到生命周期处理器或 BoardApi
   * @param {string} method - RPC 方法名
   * @param {Record<string, any>} params - RPC 参数
   * @returns {*}
   * @private
   */
  #dispatchRpc(method, params) {
    switch (method) {
      case "createBoard":
        return this.#host.createBoard(params);
      case "destroyBoard":
        return this.#host.destroyBoard();
      case "createViewport":
        return this.#host.createViewport(params.options);
      case "destroyViewport":
        return this.#host.destroyViewport(params.viewportId);
      case "exportTrace":
        return this.#host.exportTrace(params);
      case "clearTrace":
        return this.#host.clearTrace();
      case "getTraceStats":
        return this.#host.getTraceStats();
      default:
        return this.#host.invokeBoardApi(method, params);
    }
  }
}

export { WorkerRpcDispatcher };
