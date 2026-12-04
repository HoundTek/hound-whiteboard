#!/usr/bin/env node

/**
 * @file kernel 依赖边界检查
 * @description 扫描 src/kernel 下所有 .js，验证相对 import 不出 kernel，裸 import 只允许 Node 内置模块与测试用 @jest/globals。
 * @module scripts/ci/check-kernel-boundary
 * @author Zhou Chenyu
 */

import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.HOUND_BUILD_ROOT || path.resolve(__dirname, "../..");
const KERNEL_DIR = path.join(ROOT, "src", "kernel");

/**
 * 允许的裸模块
 * @type {Set<string>}
 */
const BUILTINS = new Set(builtinModules);

/**
 * 递归收集 .js 文件
 * @param {string} dir - 目录
 * @returns {string[]} 文件列表
 */
function collectJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsFiles(full));
    } else if (entry.name.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

/**
 * 剥离注释并保留换行，避免 JSDoc 中的 import() 类型引用误报
 * @param {string} text - 源码
 * @returns {string} 剥离注释后的源码
 */
function stripComments(text) {
  let out = "";
  let mode = "code";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (mode === "code") {
      if (char === "/" && next === "*") {
        mode = "block";
        out += "  ";
        i += 1;
        continue;
      }
      if (char === "/" && next === "/") {
        mode = "line";
        out += "  ";
        i += 1;
        continue;
      }
      out += char;
      continue;
    }
    if (mode === "block") {
      if (char === "*" && next === "/") {
        mode = "code";
        out += "  ";
        i += 1;
        continue;
      }
      out += char === "\n" ? "\n" : " ";
      continue;
    }
    if (char === "\n") {
      mode = "code";
      out += "\n";
    } else {
      out += " ";
    }
  }
  return out;
}

/**
 * 计算偏移量所在行号
 * @param {string} text - 源码
 * @param {number} index - 偏移量
 * @returns {number} 行号（1 基）
 */
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * 收集一条源码中的模块说明符
 * @param {string} text - 已剥离注释的源码
 * @returns {Array<{spec: string, line: number}>} 说明符与行号
 */
function collectSpecifiers(text) {
  const specs = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      specs.push({ spec: match[1], line: lineOf(text, match.index) });
    }
  }
  return specs;
}

/**
 * 判断说明符是否为 Node 内置模块
 * @param {string} spec - 模块说明符
 * @returns {boolean} 是否为内置模块
 */
function isBuiltin(spec) {
  if (spec.startsWith("node:")) return true;
  if (BUILTINS.has(spec)) return true;
  const slash = spec.indexOf("/");
  return slash !== -1 && BUILTINS.has(spec.slice(0, slash));
}

const files = collectJsFiles(KERNEL_DIR);
const violations = [];

for (const file of files) {
  const source = stripComments(fs.readFileSync(file, "utf-8"));
  const isTest = file.endsWith(".test.js");
  for (const { spec, line } of collectSpecifiers(source)) {
    if (spec.startsWith(".")) {
      const resolved = path.resolve(path.dirname(file), spec);
      if (!resolved.startsWith(KERNEL_DIR + path.sep)) {
        violations.push({
          file,
          line,
          spec,
          reason: `相对 import 越出 kernel：${path.relative(ROOT, resolved)}`,
        });
      }
      continue;
    }
    if (isBuiltin(spec)) continue;
    if (isTest && spec === "@jest/globals") continue;
    violations.push({
      file,
      line,
      spec,
      reason: "裸 import 只允许 Node 内置模块；测试文件额外允许 @jest/globals",
    });
  }
}

if (violations.length > 0) {
  console.error(
    `\n✗ kernel 依赖边界检查失败 — ${violations.length} 处越界：\n`,
  );
  for (const violation of violations) {
    console.error(
      `  ${path.relative(ROOT, violation.file)}:${violation.line}  ${violation.spec}\n    ${violation.reason}`,
    );
  }
  process.exit(1);
} else {
  console.log(
    `✓ kernel 依赖边界检查通过 — ${files.length} 个文件均只依赖 kernel 内部、Node 内置模块与测试框架`,
  );
}
