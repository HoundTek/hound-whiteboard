#!/usr/bin/env node
/**
 * @file 调试轨迹命令行分档解析器
 * @description 读取一份或多份客户端 .json 与 Sync Hub .jsonl 轨迹文件，按 L0-L3 档位过滤输出、比对跨端分叉或生成声明式测例骨架。
 * @author Zhou Chenyu
 */

import fs from "node:fs";
import path from "node:path";
import {
  analyzeTraces,
  formatTraceReport,
  generateScenarioSkeleton,
  parseTraceText,
} from "../../src/host/debug-trace-parser.js";

/**
 * 打印命令行用法说明
 * @returns {void}
 */
function printUsage() {
  console.log(`用法：
  yarn trace <trace1.json> [trace2.json] [hub.jsonl] [选项]
  node scripts/debug/parse-trace.mjs <文件...> [选项]

选项：
  --tier <0|1|2|3>        显示最高档位（默认 1）
                          0 = 摘要/异常/自愈/断连/书签
                          1 = + 语义操作（OperationRecord 收发与三哈希）
                          2 = + 同步协议帧（records/init/blobs/digest/awareness）
                          3 = + 全量明细日志与光标事件
  --format <text|md|json> 输出格式（默认 text）
  --source <标识>         仅展示指定端的事件流
  --object <objectId>     仅展示涉及指定对象的事件
  --op <recordId>         仅展示涉及指定操作记录的事件
  --around <时间>         以某时刻为中心切片（支持 HH:MM:SS.mmm / ISO / 毫秒数）
  --window <毫秒>         与 --around 搭配的时间窗半径（默认 2000）
  --limit <条数>          最多展示事件条数（默认 500；0 表示不限）
  --to-scenario           输出 defineSyncScenario 回归测例骨架代码
  -h, --help              显示本帮助`);
}

/**
 * 解析命令行参数
 * @param {string[]} argv - 参数列表
 * @returns {Object} 解析后的文件列表与选项
 */
function parseCliArgs(argv) {
  const files = [];
  const opts = {
    tier: 1,
    format: "text",
    source: null,
    objectId: null,
    opId: null,
    around: null,
    windowMs: 2000,
    limit: 500,
    toScenario: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--tier") {
      const value = Number(argv[++i]);
      if (![0, 1, 2, 3].includes(value)) {
        throw new Error(`--tier 必须是 0、1、2 或 3，收到：${String(value)}`);
      }
      opts.tier = value;
    } else if (arg === "--format") {
      const fmt = argv[++i];
      if (!["text", "md", "json"].includes(fmt)) {
        throw new Error(`--format 必须是 text、md 或 json，收到：${String(fmt)}`);
      }
      opts.format = fmt;
    } else if (arg === "--source") {
      opts.source = argv[++i] ?? null;
    } else if (arg === "--object") {
      opts.objectId = argv[++i] ?? null;
    } else if (arg === "--op") {
      opts.opId = argv[++i] ?? null;
    } else if (arg === "--around") {
      opts.around = argv[++i] ?? null;
    } else if (arg === "--window") {
      opts.windowMs = Number(argv[++i]);
    } else if (arg === "--limit") {
      opts.limit = Number(argv[++i]);
    } else if (arg === "--to-scenario") {
      opts.toScenario = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数：${arg}`);
    } else {
      files.push(arg);
    }
  }
  return { files, opts };
}

try {
  const { files, opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help || files.length === 0) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
  }

  const bundles = files.map((filePath) => {
    const abs = path.resolve(filePath);
    const raw = fs.readFileSync(abs, "utf8");
    return parseTraceText(raw, path.basename(filePath));
  });

  if (opts.toScenario) {
    console.log(generateScenarioSkeleton(bundles));
    process.exit(0);
  }

  const report = analyzeTraces(bundles, opts);
  if (opts.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTraceReport(report, opts.format));
  }
} catch (error) {
  console.error(`解析失败：${error?.message ?? error}`);
  process.exit(1);
}
