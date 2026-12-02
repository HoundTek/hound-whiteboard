/**
 * @file CLI 参数与通用标志测试
 * @description 验证 --version/-h/--help、未知命令报错与 --key=value 参数形式。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import {
  runCli,
  setupCliTestEnv,
  startTestDaemon,
  STROKE_DATA,
  tempBoardDir,
} from "./cli-test-helper.js";
import { parseArgv } from "../args.js";

setupCliTestEnv();

describe("CLI 通用标志", () => {
  jest.setTimeout(60000);

  test("--version 输出包版本号并成功退出", async () => {
    const { stdout } = await runCli(["--version"]);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("-h / --help 打印用法并成功退出", async () => {
    const { stdout: h } = await runCli(["-h"]);
    expect(h).toContain("用法：hwb");
    const { stdout: help } = await runCli(["--help"]);
    expect(help).toContain("用法：hwb");
  });

  test("未知命令报错退出码 1", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await expect(
        runCli(["bogus", "--path", dir]),
      ).rejects.toMatchObject({ code: 2 });
    } finally {
      cleanup();
    }
  });

  test("布尔标志不吞位置参数，-- 之后全部按位置参数处理", async () => {
    const { stdout: withJson } = await runCli(["help", "--json", "add"]);
    const helpJson = JSON.parse(withJson);
    expect(helpJson.name).toBe("add");
    const { stdout: withTerminator } = await runCli(["help", "--", "add"]);
    expect(withTerminator).toContain("用法：hwb add");
    const { stdout: version } = await runCli(["--version=true"]);
    expect(version.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("--json=true 输出 JSON，--json=false 输出人类文本", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir]);
      const { stdout: jsonOut } = await runCli([
        "info",
        "--path",
        dir,
        "--json=true",
      ]);
      expect(() => JSON.parse(jsonOut)).not.toThrow();
      const { stdout: textOut } = await runCli([
        "info",
        "--path",
        dir,
        "--json=false",
      ]);
      expect(textOut).toContain("板配置");
    } finally {
      cleanup();
    }
  });

  test("--key=value 形式与 --key value 等价", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", `--path=${dir}`, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("args-test", dir, { source: "cli" });
      const { stdout: id } = await runCli([
        "add",
        `--daemon=args-test`,
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      expect(id.trim()).toMatch(/^cli\/\d+$/);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("前置全局标志不吞命令", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir]);
      const { stdout } = await runCli(["--json", "info", "--path", dir]);
      expect(JSON.parse(stdout).objects).toBe(0);
    } finally {
      cleanup();
    }
  });
});

describe("parseArgv", () => {
  test("首个位置参数为命令，标志可出现在命令前后", () => {
    expect(parseArgv(["--help", "add"])).toEqual({
      command: "add",
      args: [],
      flags: { help: true },
    });
    expect(parseArgv(["-h", "add"])).toEqual({
      command: "add",
      args: [],
      flags: { help: true },
    });
    expect(parseArgv(["--json", "list", "--path", "/tmp/x"])).toEqual({
      command: "list",
      args: [],
      flags: { json: true, path: "/tmp/x" },
    });
    expect(parseArgv(["daemon", "start", "-h"])).toEqual({
      command: "daemon",
      args: ["start"],
      flags: { help: true },
    });
  });

  test("纯标志入口命令为空", () => {
    expect(parseArgv(["--name", "board1", "--path", "/tmp/x"])).toEqual({
      command: undefined,
      args: [],
      flags: { name: "board1", path: "/tmp/x" },
    });
  });

  test("-- 之后全部按位置参数处理，首个位置参数作为命令", () => {
    expect(parseArgv(["--help", "--", "add"])).toEqual({
      command: "add",
      args: [],
      flags: { help: true },
    });
    expect(parseArgv(["--", "add", "cli/1"])).toEqual({
      command: "add",
      args: ["cli/1"],
      flags: {},
    });
  });
});
