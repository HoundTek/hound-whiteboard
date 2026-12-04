/**
 * @file CLI 参数解析
 * @description 命令与标志的解析：首个非标志 token 为命令，支持 `--key value` 与 `--key=value` 两种写法。
 * @module cli/args
 * @author Zhou Chenyu
 */

/**
 * 已知布尔标志（不带值；`--flag=false` 可显式关闭）
 * @description 布尔标志不消费后续位置参数；未列出的标志仍按 `--key value` 解析。
 * @type {Set<string>}
 */
const BOOLEAN_FLAGS = new Set([
  "help",
  "json",
  "json-errors",
  "apply",
  "discard",
  "autonomous",
  "version",
  "foreground",
  "follow",
  "trash",
  "all",
  "dry-run",
  "detach",
  "exact",
  "verbose",
  "tui",
]);

/**
 * 解析布尔标志的显式值
 * @param {string} value - `--flag=value` 的值部分
 * @returns {boolean} 布尔值
 */
function parseBooleanFlagValue(value) {
  return String(value).toLowerCase() !== "false";
}

/**
 * 解析命令行参数
 * @param {string[]} argv - 参数列表（process.argv.slice(2)）
 * @returns {{command: ?string, args: string[], flags: Object}} 解析结果
 *
 * @description
 * 首个位置参数 token 为命令，命令前后的标志都按标志解析，全部 token 均为标志时命令为空（如 daemon 进程入口）；
 * `--` 之后全部按位置参数处理，若此时尚无命令则首个位置参数作为命令；
 * 布尔标志不消费后续 token，`--key=true/false` 可显式开关；
 * 其余标志支持 `--key value` 与 `--key=value` 两种写法，无值标志解析为 true。
 */
function parseArgv(argv) {
  let command;
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      for (const positional of argv.slice(i + 1)) {
        if (command === undefined) command = positional;
        else args.push(positional);
      }
      break;
    }
    if (token === "-h") {
      // -h 是 --help 的短形态，任何位置都按 help 标志解析
      flags.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const value = token.slice(eq + 1);
        flags[key] = BOOLEAN_FLAGS.has(key)
          ? parseBooleanFlagValue(value)
          : value;
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next === "--" || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else if (command === undefined) {
      command = token;
    } else {
      args.push(token);
    }
  }
  return { command, args, flags };
}

export { parseArgv };
