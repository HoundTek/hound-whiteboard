/**
 * @file CLI 错误类型与退出码
 * @description 为命令错误附加机器可读 code 与分层退出码；顶层按 --json-errors 输出结构化错误。
 * @module cli/errors
 * @author Zhou Chenyu
 */

/**
 * CLI 退出码
 * @description 1 为未分类错误；2 用法；3 未找到；4 冲突；5 RPC/连接/超时。
 * @type {{GENERAL: number, USAGE: number, NOT_FOUND: number, CONFLICT: number, RPC: number}}
 */
const EXIT_CODES = {
  GENERAL: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  RPC: 5,
};

/**
 * 带退出码与机器可读错误码的命令错误
 */
class CliError extends Error {
  /**
   * 机器可读错误码
   * @type {string}
   */
  code;

  /**
   * 进程退出码
   * @type {number}
   */
  exitCode;

  /**
   * @param {string} message - 用户可读消息
   * @param {Object} [options={}] - 选项
   * @param {string} [options.code="error"] - 机器可读错误码
   * @param {number} [options.exitCode=1] - 进程退出码
   */
  constructor(message, { code = "error", exitCode = EXIT_CODES.GENERAL } = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/**
 * 构造用法错误
 * @param {string} message - 用户可读消息
 * @returns {CliError} 用法错误
 */
function usageError(message) {
  return new CliError(message, {
    code: "usage",
    exitCode: EXIT_CODES.USAGE,
  });
}

/**
 * 构造未找到错误
 * @param {string} message - 用户可读消息
 * @returns {CliError} 未找到错误
 */
function notFoundError(message) {
  return new CliError(message, {
    code: "not_found",
    exitCode: EXIT_CODES.NOT_FOUND,
  });
}

/**
 * 构造冲突错误
 * @param {string} message - 用户可读消息
 * @returns {CliError} 冲突错误
 */
function conflictError(message) {
  return new CliError(message, {
    code: "conflict",
    exitCode: EXIT_CODES.CONFLICT,
  });
}

/**
 * 构造 RPC/连接/超时错误
 * @param {string} message - 用户可读消息
 * @returns {CliError} RPC 错误
 */
function rpcError(message) {
  return new CliError(message, {
    code: "rpc",
    exitCode: EXIT_CODES.RPC,
  });
}

export {
  EXIT_CODES,
  CliError,
  usageError,
  notFoundError,
  conflictError,
  rpcError,
};
