/**
 * @file CLI 帮助渲染
 * @description 命令 spec（单一事实来源）与帮助文本渲染：总览由 spec + 字典生成，单命令帮助含用法、说明、标志表与示例。
 * @module cli/help
 * @author Zhou Chenyu
 */

import { t, hasKey } from "./i18n.js";
import { formatObjectsHelp, objectsHelpJson } from "./object-schema.js";

/**
 * 构造标志描述符
 * @param {string} flag - 标志名（不带 -- 前缀）
 * @param {string} [value] - 值占位符的 i18n key（无值标志省略）
 * @returns {{flag: string, value: ?string}} 标志描述符
 */
function f(flag, value = null) {
  return { flag, value };
}

/** 读命令目标寻址标志组 */
const TARGETING = [f("daemon", "ph.name"), f("path", "ph.boardDir")];

/**
 * 写命令目标寻址 + 身份标志组
 * @description 写命令都允许显式 --autonomous：无 owner 时以单写端离线方式直写分片。
 */
const WRITE_TARGETING = [...TARGETING, f("source", "ph.source"), f("autonomous")];

/**
 * 位置参数名称与说明的字典 key
 * @type {Object<string, {name: string, description: string}>}
 */
const POSITIONALS = {
  objectId: { name: "ph.objectId", description: "help.positional.objectId" },
  objectIds: { name: "ph.objectIds", description: "help.positional.objectIds" },
  opId: { name: "ph.opId", description: "help.positional.opId" },
  versionId: { name: "ph.versionId", description: "help.positional.versionId" },
  versionIds: { name: "ph.versionIds", description: "help.positional.versionIds" },
  targetVersionId: {
    name: "ph.targetVersionId",
    description: "help.positional.targetVersionId",
  },
  groupId: { name: "ph.groupId", description: "help.positional.groupId" },
  choiceName: { name: "ph.choiceName", description: "help.positional.choiceName" },
  file: { name: "ph.file", description: "help.positional.file" },
  shell: { name: "ph.shell", description: "help.positional.shell" },
  topic: { name: "ph.topic", description: "help.positional.topic" },
};

/**
 * 各 topic 的位置参数（按出现顺序引用 POSITIONALS）
 * @type {Object<string, string[]>}
 */
const TOPIC_POSITIONALS = {
  import: ["file"],
  show: ["objectIds"],
  inspect: ["objectIds"],
  "history.preview": ["versionId"],
  "history.branch": ["versionId"],
  "history.create-group": ["versionId"],
  "history.merge": ["versionIds"],
  "history.restore": ["versionId"],
  "history.follow": ["groupId"],
  "history.refollow": ["groupId"],
  "history.diff": ["versionId", "targetVersionId"],
  delete: ["objectIds"],
  undo: ["opId"],
  choose: ["objectIds"],
  unchoose: ["choiceName"],
  modify: ["objectId"],
  completion: ["shell"],
  help: ["topic"],
};

/**
 * 命令的相关 topic
 * @type {Object<string, string[]>}
 */
const TOPIC_SEE_ALSO = {
  "daemon.start": ["daemon.status", "daemon.stop"],
  "daemon.restart": ["daemon.start", "daemon.logs"],
  "daemon.release": ["daemon.start", "daemon.stop"],
  "daemon.stop": ["daemon.release", "daemon.status"],
  "daemon.status": ["daemon.logs", "daemon.stats"],
  "daemon.logs": ["daemon.status", "daemon.stats"],
  "daemon.stats": ["daemon.status", "daemon.logs"],
  "daemon.prune": ["daemon.status"],
  create: ["add", "daemon.start"],
  export: ["import", "render"],
  import: ["export", "create"],
  render: ["export", "info"],
  info: ["status", "stats", "tree"],
  list: ["show", "inspect"],
  show: ["list", "inspect", "find"],
  inspect: ["show", "list"],
  find: ["list", "show"],
  stats: ["info", "status"],
  status: ["info", "daemon.status"],
  ops: ["list", "tree"],
  tree: ["graph", "info", "history"],
  graph: ["tree", "history"],
  choices: ["choose", "unchoose"],
  "history.preview": ["history.current", "tree"],
  "history.current": ["history.preview", "tree"],
  "history.branch": ["history.merge", "tree"],
  "history.create-group": ["history.groups", "history.branch"],
  "history.merge": ["history.diff", "tree"],
  "history.restore": ["history.preview", "undo"],
  "history.groups": ["history.follow", "history.create-group"],
  "history.follow": ["history.refollow", "history.unfollow"],
  "history.refollow": ["history.follow", "history.unfollow"],
  "history.unfollow": ["history.follow", "history.groups"],
  "history.diff": ["history.preview", "tree"],
  add: ["objects", "list", "show", "delete"],
  batch: ["objects", "add", "delete", "modify"],
  delete: ["list", "undo"],
  undo: ["redo", "tree"],
  redo: ["undo"],
  choose: ["choices", "unchoose", "modify"],
  unchoose: ["choose", "choices"],
  modify: ["objects", "choose", "unchoose", "add"],
  completion: ["help"],
  help: ["completion"],
};

/**
 * 命令组的相关 topic
 * @type {Object<string, string[]>}
 */
const GROUP_SEE_ALSO = {
  daemon: ["status", "info", "help"],
  history: ["tree", "info", "help"],
};

/**
 * 命令帮助 spec（键为 topic 名，渲染文案经 i18n 字典解析）
 * @description group 决定总览分组；key 是字典 help 节下的条目名；flags 为标志表（说明先查命令专属，回退通用/修改标志）。
 * @type {Array<{name: string, key: string, group: string, flags: Array<{flag: string, value: ?string}>}>}
 */
const TOPICS = [
  {
    name: "daemon.start",
    key: "daemonStart",
    group: "daemon",
    flags: [
      f("name", "ph.name"),
      f("path", "ph.boardDir"),
      f("source", "ph.identity"),
      f("relay", "ph.relay"),
      f("board-id", "ph.room"),
      f("port", "ph.port"),
      f("log-file", "ph.logFile"),
      f("foreground"),
      f("resident-chunks", "ph.n"),
    ],
  },
  { name: "daemon.restart", key: "daemonRestart", group: "daemon", flags: [f("name", "ph.name")] },
  { name: "daemon.release", key: "daemonRelease", group: "daemon", flags: [f("name", "ph.name")] },
  { name: "daemon.stop", key: "daemonStop", group: "daemon", flags: [f("name", "ph.name")] },
  { name: "daemon.status", key: "daemonStatus", group: "daemon", flags: [f("name", "ph.name"), f("json")] },
  {
    name: "daemon.logs",
    key: "daemonLogs",
    group: "daemon",
    flags: [f("name", "ph.name"), f("lines", "ph.n"), f("follow"), f("json")],
  },
  {
    name: "daemon.stats",
    key: "daemonStats",
    group: "daemon",
    flags: [f("name", "ph.name"), f("json")],
  },
  { name: "daemon.prune", key: "daemonPrune", group: "daemon", flags: [f("json")] },
  {
    name: "create",
    key: "create",
    group: "offline",
    flags: [
      f("path", "ph.boardDir"),
      f("chunk-width", "ph.px"),
      f("chunk-height", "ph.px"),
      f("source", "ph.identity"),
      f("json"),
    ],
  },
  {
    name: "export",
    key: "export",
    group: "offline",
    flags: [f("path", "ph.boardDir"), f("out", "ph.file"), f("json")],
  },
  { name: "import", key: "import", group: "offline", flags: [f("path", "ph.boardDir"), f("json")] },
  {
    name: "render",
    key: "render",
    group: "offline",
    flags: [
      f("path", "ph.boardDir"),
      f("daemon", "ph.name"),
      f("rect", "ph.rect"),
      f("zoom", "ph.zoom"),
      f("out", "ph.imageFile"),
      f("background", "ph.color"),
      f("format", "ph.format"),
      f("quality", "ph.n"),
      f("json"),
    ],
  },
  { name: "info", key: "info", group: "read", flags: [...TARGETING, f("json")] },
  {
    name: "list",
    key: "list",
    group: "read",
    flags: [
      f("type", "ph.type"),
      f("limit", "ph.n"),
      f("offset", "ph.n"),
      f("trash"),
      ...TARGETING,
      f("json"),
    ],
  },
  { name: "show", key: "show", group: "read", flags: [...TARGETING, f("json")] },
  {
    name: "inspect",
    key: "inspect",
    group: "read",
    flags: [f("all"), ...TARGETING, f("json")],
  },
  {
    name: "find",
    key: "find",
    group: "read",
    flags: [f("point", "ph.xy"), f("rect", "ph.rect"), ...TARGETING, f("json")],
  },
  { name: "stats", key: "stats", group: "read", flags: [...TARGETING, f("json")] },
  { name: "status", key: "status", group: "read", flags: [...TARGETING, f("json")] },
  {
    name: "ops",
    key: "ops",
    group: "read",
    flags: [f("source", "ph.source"), f("type", "ph.type"), f("limit", "ph.n"), ...TARGETING, f("json")],
  },
  { name: "tree", key: "tree", group: "read", flags: [...TARGETING, f("json")] },
  { name: "graph", key: "graph", group: "read", flags: [...TARGETING, f("json")] },
  {
    name: "history.preview",
    key: "historyPreview",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.current",
    key: "historyCurrent",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.branch",
    key: "historyBranch",
    group: "history",
    flags: [...WRITE_TARGETING, f("json")],
  },
  {
    name: "history.create-group",
    key: "historyCreateGroup",
    group: "history",
    flags: [...WRITE_TARGETING, f("json")],
  },
  {
    name: "history.merge",
    key: "historyMerge",
    group: "history",
    flags: [...WRITE_TARGETING, f("json")],
  },
  {
    name: "history.restore",
    key: "historyRestore",
    group: "history",
    flags: [...WRITE_TARGETING, f("json")],
  },
  {
    name: "history.groups",
    key: "historyGroups",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.follow",
    key: "historyFollow",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.refollow",
    key: "historyRefollow",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.unfollow",
    key: "historyUnfollow",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  {
    name: "history.diff",
    key: "historyDiff",
    group: "history",
    flags: [...TARGETING, f("json")],
  },
  { name: "choices", key: "choices", group: "read", flags: [...TARGETING, f("json")] },
  {
    name: "add",
    key: "add",
    group: "write",
    flags: [
      f("type", "ph.type"),
      f("data", "ph.json"),
      f("file", "ph.jsonFile"),
      f("property", "ph.json"),
      f("position", "ph.xy"),
      f("transform", "ph.abcd"),
      f("dry-run"),
      ...WRITE_TARGETING,
      f("json"),
    ],
  },
  {
    name: "batch",
    key: "batch",
    group: "write",
    flags: [
      f("file", "ph.jsonFile"),
      f("dry-run"),
      ...WRITE_TARGETING,
      f("json"),
    ],
  },
  {
    name: "delete",
    key: "delete",
    group: "write",
    flags: [f("dry-run"), ...WRITE_TARGETING, f("json")],
  },
  { name: "undo", key: "undo", group: "write", flags: [...WRITE_TARGETING, f("json")] },
  { name: "redo", key: "redo", group: "write", flags: [...WRITE_TARGETING, f("json")] },
  { name: "choose", key: "choose", group: "write", flags: [f("choice", "ph.choice"), ...WRITE_TARGETING, f("json")] },
  {
    name: "unchoose",
    key: "unchoose",
    group: "write",
    flags: [f("apply"), f("discard"), ...WRITE_TARGETING, f("json")],
  },
  {
    name: "modify",
    key: "modify",
    group: "write",
    flags: [
      f("choice", "ph.choice"),
      f("displacement", "ph.xy"),
      f("transform-delta", "ph.abcd"),
      f("position", "ph.xy"),
      f("transform", "ph.abcd"),
      f("property", "ph.json"),
      f("data", "ph.json"),
      f("dry-run"),
      ...WRITE_TARGETING,
      f("json"),
    ],
  },
  { name: "completion", key: "completion", group: "misc", flags: [] },
  { name: "help", key: "help", group: "misc", flags: [f("json")] },
];

/**
 * 总览分组顺序
 * @type {string[]}
 */
const GROUP_ORDER = ["daemon", "offline", "read", "history", "write", "misc"];

/**
 * 带子命令的命令组（帮助按组渲染子命令列表）
 * @type {Set<string>}
 */
const COMMAND_GROUPS = new Set(["daemon", "history"]);

/**
 * 全局标志（所有命令通用，说明为字典 key）
 * @type {Array<{flag: string, description: string}>}
 */
const GLOBAL_FLAGS = [
  { flag: "-h, --help", description: "help.globalFlag.help" },
  { flag: "--version", description: "help.globalFlag.version" },
  { flag: "--json-errors", description: "help.globalFlag.jsonErrors" },
  { flag: "--", description: "help.globalFlag.terminator" },
];

/**
 * 环境变量（说明为字典 key）
 * @type {Array<{name: string, key: string}>}
 */
const ENVIRONMENT = [
  { name: "HWB_LANG", key: "lang" },
  { name: "HWB_DAEMON_DIR", key: "daemonDir" },
  { name: "HWB_DAEMON_LOG_DIR", key: "daemonLogDir" },
  { name: "HWB_CLI_IDENTITY_FILE", key: "cliIdentityFile" },
  { name: "LANG / LC_ALL / LC_MESSAGES", key: "locale" },
];

/**
 * 退出状态（与 errors.js 的 EXIT_CODES 对齐）
 * @type {Array<{code: number, key: string}>}
 */
const EXIT_STATUS = [
  { code: 0, key: "success" },
  { code: 1, key: "general" },
  { code: 2, key: "usage" },
  { code: 3, key: "notFound" },
  { code: 4, key: "conflict" },
  { code: 5, key: "rpc" },
];

/**
 * 把 help 位置参数解析为 topic 名
 * @param {string[]} args - 位置参数（如 ["daemon", "start"] 或 ["add"]）
 * @returns {?string} topic 名（如 "daemon.start"）；参数形状不合法时返回 null
 */
function resolveTopicName(args) {
  if (COMMAND_GROUPS.has(args[0])) {
    if (args.length > 2) return null;
    return args[1] ? `${args[0]}.${args[1]}` : args[0];
  }
  return args.length > 1 ? null : args[0];
}

/**
 * 将命令 spec 的位置参数解析为可渲染条目
 * @param {Object} entry - TOPICS 条目
 * @returns {Array<{name: string, description: string}>} 位置参数条目
 */
function positionalsOf(entry) {
  return (TOPIC_POSITIONALS[entry.name] ?? []).map((key) => {
    const spec = POSITIONALS[key];
    return { name: t(spec.name), description: t(spec.description) };
  });
}

/**
 * 全局标志的可序列化条目
 * @returns {Array<{flag: string, value: ?string, description: string}>} 全局标志
 */
function globalFlagsJson() {
  return GLOBAL_FLAGS.map(({ flag, description }) => ({
    flag,
    value: null,
    description: t(description),
  }));
}

/**
 * 环境变量的可序列化条目
 * @returns {Array<{name: string, description: string}>} 环境变量
 */
function environmentJson() {
  return ENVIRONMENT.map(({ name, key }) => ({
    name,
    description: t(`help.environment.${key}`),
  }));
}

/**
 * 退出状态的可序列化条目
 * @returns {Array<{code: number, description: string}>} 退出状态
 */
function exitStatusJson() {
  return EXIT_STATUS.map(({ code, key }) => ({
    code,
    description: t(`help.exitStatus.${key}`),
  }));
}

/**
 * 追加环境变量段落
 * @param {string[]} lines - 行缓冲
 * @returns {void}
 */
function pushEnvironmentSection(lines) {
  lines.push("", t("help.label.environment"));
  for (const { name, key } of ENVIRONMENT) {
    lines.push(`  ${name}  ${t(`help.environment.${key}`)}`);
  }
}

/**
 * 追加退出状态段落
 * @param {string[]} lines - 行缓冲
 * @returns {void}
 */
function pushExitStatusSection(lines) {
  lines.push("", t("help.label.exitStatus"));
  for (const { code, key } of EXIT_STATUS) {
    lines.push(`  ${code}  ${t(`help.exitStatus.${key}`)}`);
  }
}

/**
 * 追加全局标志、环境变量与退出状态段落
 * @param {string[]} lines - 行缓冲
 * @returns {void}
 */
function pushGlobalSections(lines) {
  lines.push("", t("help.label.globalFlags"));
  for (const { flag, description } of GLOBAL_FLAGS) {
    lines.push(`  ${flag}  ${t(description)}`);
  }
  pushEnvironmentSection(lines);
  pushExitStatusSection(lines);
}

/**
 * 追加相关命令段落
 * @param {string[]} lines - 行缓冲
 * @param {string[]} topics - 相关 topic 名
 * @returns {void}
 */
function pushSeeAlso(lines, topics) {
  if (topics.length === 0) return;
  lines.push("", t("help.label.seeAlso"));
  for (const topic of topics) {
    lines.push(`  hwb ${topic.replace(/\./g, " ")}`);
  }
}

/**
 * 渲染命令组帮助（用法、说明、子命令列表与通用段落）
 * @param {string} group - 组名（同时是字典 key 与 topic 名）
 * @returns {string} 帮助文本
 */
function formatGroupHelp(group) {
  const lines = [
    `${t("help.label.usage")}hwb ${t(`help.${group}.usage`)}`,
    "",
    t(`help.${group}.description`),
    "",
    t("help.label.subcommands"),
  ];
  for (const entry of TOPICS.filter((topicEntry) => topicEntry.group === group)) {
    lines.push(`  ${t(`help.${entry.key}.usage`)}`);
    lines.push(`      ${t(`help.${entry.key}.summary`)}`);
  }
  lines.push("", t(`help.${group}.subcommands`));
  pushGlobalSections(lines);
  pushSeeAlso(lines, GROUP_SEE_ALSO[group] ?? []);
  return lines.join("\n");
}

/**
 * 解析标志说明：命令专属优先，回退修改标志表，再回退通用标志表
 * @param {string} key - 命令字典条目名
 * @param {string} flag - 标志名
 * @returns {string} 标志说明
 */
function flagDescription(key, flag) {
  const specific = `help.${key}.flag.${flag}`;
  if (hasKey(specific)) return t(specific);
  const modify = `help.modifyFlag.${flag}`;
  if (hasKey(modify)) return t(modify);
  return t(`help.commonFlag.${flag}`);
}

/**
 * 渲染单命令帮助
 * @param {string} topic - topic 名（命令名或 daemon.<子命令>，"daemon" 渲染子命令列表）
 * @returns {?string} 帮助文本；未知 topic 返回 null
 */
function formatCommandHelp(topic) {
  if (topic === "objects") {
    return formatObjectsHelp();
  }
  if (COMMAND_GROUPS.has(topic)) {
    return formatGroupHelp(topic);
  }
  const entry = TOPICS.find((topicEntry) => topicEntry.name === topic);
  if (!entry) return null;
  const positionals = positionalsOf(entry);
  const lines = [
    `${t("help.label.usage")}hwb ${t(`help.${entry.key}.usage`)}`,
    "",
    t(`help.${entry.key}.description`),
  ];
  if (positionals.length > 0) {
    lines.push("", t("help.label.positionals"));
    for (const { name, description } of positionals) {
      lines.push(`  ${name}  ${description}`);
    }
  }
  lines.push("", t("help.label.flags"));
  if (entry.flags.length === 0) {
    lines.push(`  ${t("help.label.noFlags")}`);
  } else {
    for (const { flag, value } of entry.flags) {
      const rendered = value ? `--${flag} ${t(value)}` : `--${flag}`;
      lines.push(`  ${rendered}  ${flagDescription(entry.key, flag)}`);
    }
  }
  pushGlobalSections(lines);
  if (hasKey(`help.${entry.key}.examples`)) {
    lines.push("", t("help.label.examples"));
    for (const line of t(`help.${entry.key}.examples`).split("\n")) {
      lines.push(`  ${line}`);
    }
  }
  pushSeeAlso(lines, TOPIC_SEE_ALSO[entry.name] ?? []);
  return lines.join("\n");
}

/**
 * 将命令 spec 渲染为可序列化帮助条目
 * @param {Object} entry - TOPICS 条目
 * @returns {Object} 帮助条目
 */
function commandHelpEntry(entry) {
  return {
    name: entry.name,
    group: entry.group,
    summary: t(`help.${entry.key}.summary`),
    usage: t(`help.${entry.key}.usage`),
    description: t(`help.${entry.key}.description`),
    positionals: positionalsOf(entry),
    flags: entry.flags.map(({ flag, value }) => ({
      flag,
      value: value ? t(value) : null,
      description: flagDescription(entry.key, flag),
    })),
    globalFlags: globalFlagsJson(),
    environment: environmentJson(),
    exitStatus: exitStatusJson(),
    examples: hasKey(`help.${entry.key}.examples`)
      ? t(`help.${entry.key}.examples`).split("\n")
      : [],
    seeAlso: TOPIC_SEE_ALSO[entry.name] ?? [],
  };
}

/**
 * 渲染结构化帮助（供 --json 与 agent 读取）
 * @param {string} [topic] - topic 名；省略时输出全部命令树
 * @returns {?Object} 帮助结构；未知 topic 返回 null
 */
function formatHelpJson(topic) {
  if (topic === "objects") {
    return objectsHelpJson();
  }
  if (topic === undefined) {
    return {
      schemaVersion: 1,
      synopsis: t("usage.synopsis"),
      groups: GROUP_ORDER.map((group) => ({
        name: group,
        title: t(`usage.group.${group}`),
        commands: TOPICS.filter((entry) => entry.group === group).map(
          commandHelpEntry,
        ),
      })),
      referenceTopics: [
        {
          name: "objects",
          usage: "hwb help objects",
          summary: t("help.objects.summary"),
        },
      ],
      commonFlags: t("usage.commonFlags"),
      modifyFlags: t("usage.modifyFlags"),
      globalFlags: globalFlagsJson(),
      environment: environmentJson(),
      exitStatus: exitStatusJson(),
    };
  }
  if (COMMAND_GROUPS.has(topic)) {
    return {
      schemaVersion: 1,
      name: topic,
      group: topic,
      usage: t(`help.${topic}.usage`),
      description: t(`help.${topic}.description`),
      summary: t(`help.${topic}.summary`),
      subcommands: TOPICS.filter((entry) => entry.group === topic).map(
        commandHelpEntry,
      ),
      globalFlags: globalFlagsJson(),
      environment: environmentJson(),
      exitStatus: exitStatusJson(),
      seeAlso: GROUP_SEE_ALSO[topic] ?? [],
    };
  }
  const entry = TOPICS.find((topicEntry) => topicEntry.name === topic);
  return entry ? { schemaVersion: 1, ...commandHelpEntry(entry) } : null;
}

/**
 * 渲染顶层用法总览（由 spec 生成，替代手写 USAGE）
 * @returns {string} 总览文本
 */
function formatOverview() {
  const lines = [t("usage.synopsis")];
  for (const group of GROUP_ORDER) {
    lines.push("", t(`usage.group.${group}`));
    for (const entry of TOPICS.filter((topicEntry) => topicEntry.group === group)) {
      lines.push(`  ${t(`help.${entry.key}.usage`)}`);
      lines.push(`      ${t(`help.${entry.key}.summary`)}`);
    }
  }
  lines.push("", t("usage.objectsHint"), "", t("usage.modifyFlags"), "", t("usage.commonFlags"));
  pushEnvironmentSection(lines);
  pushExitStatusSection(lines);
  lines.push("", t("usage.collab"));
  return lines.join("\n");
}

export {
  TOPICS,
  resolveTopicName,
  formatCommandHelp,
  formatHelpJson,
  formatOverview,
};
