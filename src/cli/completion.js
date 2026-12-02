/**
 * @file CLI shell 补全脚本生成
 * @description 从命令 spec 生成 bash/zsh/fish 补全脚本，覆盖顶层命令、子命令与常用标志。
 * @module cli/completion
 * @author Zhou Chenyu
 */

import { TOPICS } from "./help.js";
import { t } from "./i18n.js";

/**
 * 顶层命令与摘要
 * @returns {Array<{name: string, summary: string}>} 命令列表
 */
function commandEntries() {
  const seen = new Set();
  const entries = [];
  for (const topic of TOPICS) {
    const name = topic.name.split(".")[0];
    if (seen.has(name)) continue;
    seen.add(name);
    const key = topic.name.includes(".") ? name : topic.key;
    entries.push({ name, summary: t(`help.${key}.summary`) });
  }
  return entries;
}

/**
 * 命令组的子命令列表
 * @param {string} group - 组名
 * @returns {string[]} 子命令名
 */
function subcommandsOf(group) {
  return TOPICS.filter((topic) => topic.group === group)
    .map((topic) => topic.name.split(".")[1])
    .filter((name) => typeof name === "string");
}

/**
 * 清理 shell 单行文本
 * @param {string} text - 原始文本
 * @returns {string} 单行文本
 */
function shellLine(text) {
  return String(text).replace(/\s+/g, " ").replace(/"/g, '\\"');
}

/**
 * 生成 bash 补全
 * @returns {string} 补全脚本
 */
function bashCompletion() {
  const commands = commandEntries()
    .map((entry) => entry.name)
    .join(" ");
  const daemonSubs = subcommandsOf("daemon").join(" ");
  const historySubs = subcommandsOf("history").join(" ");
  const flags = "--daemon --path --source --json --json-errors --help --version";
  return `# bash completion for hwb
_hwb_completions() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ "\${cur}" == -* ]]; then
    COMPREPLY=( $(compgen -W "${flags}" -- "\${cur}") )
    return 0
  fi
  case "\${prev}" in
    daemon) COMPREPLY=( $(compgen -W "${daemonSubs}" -- "\${cur}") ); return 0 ;;
    history) COMPREPLY=( $(compgen -W "${historySubs}" -- "\${cur}") ); return 0 ;;
  esac
  COMPREPLY=( $(compgen -W "${commands}" -- "\${cur}") )
}
complete -F _hwb_completions hwb
`;
}

/**
 * 生成 zsh 补全
 * @returns {string} 补全脚本
 */
function zshCompletion() {
  const lines = commandEntries().map(
    (entry) => `    "${entry.name}:${shellLine(entry.summary)}"`,
  );
  const daemonSubs = subcommandsOf("daemon").join(" ");
  const historySubs = subcommandsOf("history").join(" ");
  return `#compdef hwb
_hwb() {
  local -a commands
  commands=(
${lines.join("\n")}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "\${words[2]}" in
    daemon) _values 'daemon subcommand' ${daemonSubs} ;;
    history) _values 'history subcommand' ${historySubs} ;;
  esac
}
_hwb "$@"
`;
}

/**
 * 生成 fish 补全
 * @returns {string} 补全脚本
 */
function fishCompletion() {
  const lines = commandEntries().map(
    (entry) =>
      `complete -c hwb -n __fish_use_subcommand -a "${entry.name}" -d "${shellLine(entry.summary)}"`,
  );
  for (const sub of subcommandsOf("daemon")) {
    lines.push(
      `complete -c hwb -n "__fish_seen_subcommand_from daemon" -a "${sub}"`,
    );
  }
  for (const sub of subcommandsOf("history")) {
    lines.push(
      `complete -c hwb -n "__fish_seen_subcommand_from history" -a "${sub}"`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 生成指定 shell 的补全脚本
 * @param {string} shell - shell 名（bash/zsh/fish）
 * @returns {?string} 补全脚本；未知 shell 返回 null
 */
function formatCompletion(shell) {
  switch (shell) {
    case "bash":
      return bashCompletion();
    case "zsh":
      return zshCompletion();
    case "fish":
      return fishCompletion();
    default:
      return null;
  }
}

export { formatCompletion };
