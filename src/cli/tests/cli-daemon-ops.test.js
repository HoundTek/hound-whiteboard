/**
 * @file CLI daemon 运维命令端到端测试
 * @description 验证日志文件、logs/stats/restart/prune/status 与 foreground 冲突路径。
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, jest } from "@jest/globals";

import {
  runCli,
  runCliJson,
  setupCliTestEnv,
  tempBoardDir,
} from "./cli-test-helper.js";
import { readEntry, writeEntry } from "../daemon-registry.js";

setupCliTestEnv();

let logRoot = null;

beforeAll(() => {
  logRoot = path.join(os.tmpdir(), `hwb-cli-logs-${process.pid}`);
  process.env.HWB_DAEMON_LOG_DIR = logRoot;
});

afterAll(async () => {
  delete process.env.HWB_DAEMON_LOG_DIR;
  if (logRoot) await fs.rm(logRoot, { recursive: true, force: true });
});

describe("CLI daemon 运维", () => {
  jest.setTimeout(90000);

  test("start 写日志；logs/stats/restart/prune/status 可用", async () => {
    const { dir, cleanup } = tempBoardDir();
    const name = "ops-cli-test";
    const zombieName = "ops-zombie";
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await runCli([
        "daemon", "start", "--name", name, "--path", dir, "--source", "cli",
      ]);

      const status = await runCliJson(["daemon", "status", "--name", name]);
      expect(status.alive).toBe(true);
      expect(status.logFile).toBe(path.join(logRoot, `${name}.log`));

      const stats = await runCliJson(["daemon", "stats", "--name", name]);
      expect(stats.mode).toBe("owner");
      expect(stats.residency.budget).toBe(32);
      expect(stats.refCount).toBe(1);

      const logs = await runCliJson(["daemon", "logs", "--name", name, "--lines", "20"]);
      expect(logs.lines.join("\n")).toContain("已启动");

      await runCli(["daemon", "restart", "--name", name]);
      const restarted = await runCliJson(["daemon", "status", "--name", name]);
      expect(restarted.alive).toBe(true);

      await expect(
        runCli([
          "daemon", "start", "--name", name, "--path", dir, "--foreground",
        ]),
      ).rejects.toMatchObject({ code: 4 });

      await writeEntry({
        name: zombieName,
        rootPath: dir,
        pid: 999999,
        port: 1,
        source: "zombie",
        startedAt: new Date().toISOString(),
      });
      const pruned = await runCliJson(["daemon", "prune"]);
      expect(pruned.removed).toContain(zombieName);
      expect(await readEntry(zombieName)).toBeNull();
      expect(await readEntry(name)).not.toBeNull();
    } finally {
      await runCli(["daemon", "stop", "--name", name]).catch(() => {});
      cleanup();
    }
  });
});
