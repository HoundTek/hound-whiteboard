/**
 * @file CLI 自治写端到端测试
 * @description 验证布局 v2 离线语义：无 owner 时写命令需显式 --autonomous 才自治直写分片；有 daemon 时 --path（含 --autonomous）仍走 daemon。
 * @module cli/tests/cli-autonomous.test
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { jest, beforeAll, afterAll } from "@jest/globals";

import {
  runCli,
  runCliJson,
  setupCliTestEnv,
  startTestDaemon,
  STROKE_DATA,
  tempBoardDir,
} from "./cli-test-helper.js";

setupCliTestEnv();

/** 测试用的独立 CLI 身份文件路径（避免污染真实身份） */
let identityFile = null;

beforeAll(() => {
  identityFile = path.join(
    os.tmpdir(),
    `hwb-cli-identity-${process.pid}-${Math.random().toString(36).slice(2)}.json`,
  );
  process.env.HWB_CLI_IDENTITY_FILE = identityFile;
});

afterAll(async () => {
  delete process.env.HWB_CLI_IDENTITY_FILE;
  if (identityFile) {
    await fs.rm(identityFile, { force: true });
  }
});

describe("CLI 自治写（布局 v2 离线语义）", () => {
  jest.setTimeout(60000);

  test("无 owner 时 --autonomous 写命令直写分片，daemon 起来后归并可见", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);

      // 自治写：对象 id 带 cli-* 持久身份前缀
      const { stdout: id1 } = await runCli([
        "add",
        "--path",
        dir,
        "--autonomous",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      expect(id1.trim()).toMatch(/^cli-[0-9a-z]{4}\/1$/);
      // 身份持久化：第二次自治写续号
      const { stdout: id2 } = await runCli([
        "add",
        "--path",
        dir,
        "--autonomous",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      expect(id2.trim()).toBe(`${id1.trim().split("/")[0]}/2`);

      // 自治写的记录落在 cli-* 自己的流里
      const ops = await runCliJson(["ops", "--path", dir]);
      expect(ops.map((r) => r.source)).toEqual([id1.trim().split("/")[0], id1.trim().split("/")[0]]);
      expect(ops.map((r) => r.type)).toEqual(["add-object", "add-object"]);

      // daemon 起来后直读可见（盘归并）
      daemon = await startTestDaemon("auto-test", dir, { source: "dt" });
      const list = await runCliJson(["list", "--daemon", "auto-test"]);
      expect(list.objects.map((o) => o.id).sort()).toEqual([
        id1.trim(),
        id2.trim(),
      ]);
      await daemon.close();
      daemon = null;

      // daemon 关掉后自治撤销：各撤各的命中 cli-* 最近操作
      await runCli(["undo", "--path", dir, "--autonomous"]);
      const listAfter = await runCliJson(["list", "--path", dir]);
      expect(listAfter.objects.map((o) => o.id)).toEqual([id1.trim()]);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("无 owner 且未传 --autonomous 时写命令拒绝", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await expect(
        runCli([
          "add",
          "--path",
          dir,
          "--type",
          "CircleObject",
          "--data",
          "{radius: 10}",
        ]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("--autonomous"),
      });
      const listed = await runCliJson(["list", "--path", dir]);
      expect(listed.objects).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("自治写前先校验板存在", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await expect(
        runCli([
          "add",
          "--path",
          dir,
          "--autonomous",
          "--type",
          "CircleObject",
          "--data",
          "{radius: 10}",
        ]),
      ).rejects.toMatchObject({
        code: 3,
        stderr: expect.stringContaining("板目录不存在或不是板"),
      });
    } finally {
      cleanup();
    }
  });

  test("--autonomous 与 --daemon 互斥", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await expect(
        runCli([
          "add",
          "--daemon",
          "no-such-daemon",
          "--autonomous",
          "--type",
          "CircleObject",
          "--data",
          "{radius: 10}",
        ]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("--autonomous"),
      });
    } finally {
      cleanup();
    }
  });

  test("owner 锁被活进程占用时自治写拒绝并提示重试", async () => {
    const { dir, cleanup } = tempBoardDir();
    const lockFile = path.join(dir, ".owner.lock");
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await fs.writeFile(lockFile, String(process.pid), "utf-8");
      await expect(
        runCli([
          "add",
          "--path",
          dir,
          "--autonomous",
          "--type",
          "CircleObject",
          "--data",
          "{radius: 10}",
        ]),
      ).rejects.toMatchObject({
        code: 4,
        stderr: expect.stringContaining("正在认领该板目录"),
      });
    } finally {
      await fs.rm(lockFile, { force: true });
      cleanup();
    }
  });

  test("有 daemon 时 --path 写命令（含 --autonomous）仍走持有 daemon", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("auto-fast", dir, { source: "dsrc" });

      // --path 写命令探测到活 daemon：操作作者为 daemon 身份（经 RPC 串行分配）
      const { stdout: id } = await runCli([
        "add",
        "--path",
        dir,
        "--autonomous",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      expect(id.trim()).toBe("dsrc/1");
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });
});
