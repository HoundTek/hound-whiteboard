/**
 * @file CLI 帮助与国际化测试
 * @description 验证 help 总览与单命令帮助路由、daemon 子命令帮助、未知主题报错，以及 HWB_LANG/LANG 语言检测。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import { runCli, setupCliTestEnv } from "./cli-test-helper.js";
import { detectLocale } from "../i18n.js";

setupCliTestEnv();

describe("CLI 帮助", () => {
  jest.setTimeout(60000);

  test("help / --help / -h 输出总览（含分组与命令）", async () => {
    const { stdout: helpCmd } = await runCli(["help"]);
    expect(helpCmd).toContain("用法：hwb");
    expect(helpCmd).toContain("daemon 管理：");
    expect(helpCmd).toContain("历史导航");
    expect(helpCmd).toContain("写命令");
    expect(helpCmd).toContain("add (--type");
    const { stdout: dashHelp } = await runCli(["--help"]);
    expect(dashHelp).toBe(helpCmd);
    const { stdout: dashH } = await runCli(["-h"]);
    expect(dashH).toBe(helpCmd);
  });

  test("help <命令> 与 <命令> --help / -h 输出一致的单命令帮助", async () => {
    const { stdout: viaHelp } = await runCli(["help", "add"]);
    expect(viaHelp).toContain("用法：hwb add");
    expect(viaHelp).toContain("标志：");
    expect(viaHelp).toContain("--data");
    expect(viaHelp).toContain("示例：");
    const { stdout: viaFlag } = await runCli(["add", "--help"]);
    expect(viaFlag).toBe(viaHelp);
    const { stdout: viaShort } = await runCli(["add", "-h"]);
    expect(viaShort).toBe(viaHelp);
  });

  test("help daemon 列出子命令；daemon <子命令> --help 打子命令帮助", async () => {
    const { stdout: daemonHelp } = await runCli(["help", "daemon"]);
    expect(daemonHelp).toContain("子命令：");
    expect(daemonHelp).toContain("daemon start");
    expect(daemonHelp).toContain("daemon release");
    const { stdout: viaHelp } = await runCli(["help", "daemon", "start"]);
    expect(viaHelp).toContain("用法：hwb daemon start --name");
    expect(viaHelp).toContain("--relay");
    expect(viaHelp).toContain("--resident-chunks");
    const { stdout: viaFlag } = await runCli(["daemon", "start", "--help"]);
    expect(viaFlag).toBe(viaHelp);
  });

  test("help history 列出子命令；history <子命令> --help 打子命令帮助", async () => {
    const { stdout: historyHelp } = await runCli(["help", "history"]);
    expect(historyHelp).toContain("子命令：");
    expect(historyHelp).toContain("history preview");
    expect(historyHelp).toContain("history merge");
    const { stdout: viaHelp } = await runCli(["help", "history", "preview"]);
    expect(viaHelp).toContain("用法：hwb history preview");
    expect(viaHelp).toContain("--daemon");
    expect(viaHelp).toContain("示例：");
    const { stdout: viaFlag } = await runCli(["history", "preview", "--help"]);
    expect(viaFlag).toBe(viaHelp);
    const { stdout: forkHelp } = await runCli(["help", "history", "fork"]);
    expect(forkHelp).toContain("--source");
    expect(forkHelp).toContain("--detach");
  });

  test("前置 --help / -h 与 help <命令> 输出一致", async () => {
    const { stdout: viaHelp } = await runCli(["help", "add"]);
    const { stdout: viaPrefix } = await runCli(["--help", "add"]);
    expect(viaPrefix).toBe(viaHelp);
    const { stdout: viaShortPrefix } = await runCli(["-h", "add"]);
    expect(viaShortPrefix).toBe(viaHelp);
    const { stdout: group } = await runCli(["--help", "daemon", "start"]);
    expect(group).toContain("用法：hwb daemon start");
  });

  test("help 自身也是帮助主题", async () => {
    const { stdout: viaTopic } = await runCli(["help", "help"]);
    expect(viaTopic).toContain("用法：hwb help");
    expect(viaTopic).toContain("帮助主题");
    const { stdout: viaFlag } = await runCli(["help", "--help"]);
    expect(viaFlag).toBe(viaTopic);
    const { stdout: viaShort } = await runCli(["help", "-h"]);
    expect(viaShort).toBe(viaTopic);
  });

  test("help objects 输出对象数据契约", async () => {
    const { stdout: text } = await runCli(["help", "objects"]);
    expect(text).toContain("对象数据契约");
    expect(text).toContain("StrokeObject");
    expect(text).toContain("CircleObject");
    expect(text).toContain("EllipseObject");
    expect(text).toContain("PolygonObject");
    expect(text).toContain("data：");
    expect(text).toContain("hwb add --daemon board1");
    const { stdout: viaFlag } = await runCli(["objects", "--help"]);
    expect(viaFlag).toBe(text);

    const { stdout: jsonOut } = await runCli(["--json", "help", "objects"]);
    const json = JSON.parse(jsonOut);
    expect(json.schemaVersion).toBe(1);
    expect(json.types.map((schema) => schema.type)).toEqual([
      "StrokeObject",
      "CircleObject",
      "EllipseObject",
      "PolygonObject",
    ]);
    const circle = json.types.find((schema) => schema.type === "CircleObject");
    expect(circle.example).toEqual({
      type: "CircleObject",
      position: { x: 100, y: 100 },
      data: { radius: 20 },
    });
  });

  test("写命令 usage 行包含 [--autonomous]", async () => {
    const topics = [
      "add", "batch", "delete", "undo", "redo", "choose", "unchoose", "modify",
    ];
    for (const topic of topics) {
      const { stdout } = await runCli(["--json", "help", topic]);
      expect(JSON.parse(stdout).usage).toContain("[--autonomous]");
    }
    for (const sub of ["fork", "merge", "restore"]) {
      const { stdout } = await runCli(["--json", "help", "history", sub]);
      expect(JSON.parse(stdout).usage).toContain("[--autonomous]");
    }
  });

  test("--source 与 --autonomous 说明出现在写命令帮助中", async () => {
    const { stdout } = await runCli(["help", "add"]);
    expect(stdout).toContain("经 daemon 写时忽略");
    expect(stdout).toContain("自治写用持久化 CLI 身份");
    expect(stdout).not.toContain("默认 cli");
    expect(stdout).toContain("--autonomous");
    expect(stdout).toContain("--transform");
    const { stdout: jsonOut } = await runCli(["help", "--json", "add"]);
    const addJson = JSON.parse(jsonOut);
    expect(addJson.flags.map((flag) => flag.flag)).toContain("autonomous");
    expect(addJson.flags.map((flag) => flag.flag)).toContain("transform");
    expect(addJson.usage).toContain("[--transform a,b,c,d]");
    expect(addJson.seeAlso).toContain("objects");
  });

  test("单命令帮助含参数、全局标志、环境变量、退出状态与相关命令", async () => {
    const { stdout } = await runCli(["help", "show"]);
    expect(stdout).toContain("参数：");
    expect(stdout).toContain("<对象id...>");
    expect(stdout).toContain("全局标志：");
    expect(stdout).toContain("--json-errors");
    expect(stdout).toContain("环境变量：");
    expect(stdout).toContain("HWB_LANG");
    expect(stdout).toContain("退出状态：");
    expect(stdout).toContain("2  用法错误");
    expect(stdout).toContain("相关命令：");
    expect(stdout).toContain("hwb list");
    const { stdout: group } = await runCli(["help", "history"]);
    expect(group).toContain("全局标志：");
    expect(group).toContain("环境变量：");
    expect(group).toContain("退出状态：");
    expect(group).toContain("相关命令：");
  });

  test("help --json 输出结构化段落且保留旧字段", async () => {
    const { stdout: commandOut } = await runCli(["--json", "help", "show"]);
    const commandHelp = JSON.parse(commandOut);
    expect(commandHelp.schemaVersion).toBe(1);
    expect(commandHelp.name).toBe("show");
    expect(commandHelp.usage).toContain("show <对象id...>");
    expect(commandHelp.flags.length).toBeGreaterThan(0);
    expect(commandHelp.examples.length).toBeGreaterThan(0);
    expect(commandHelp.positionals[0].name).toContain("对象id");
    expect(commandHelp.globalFlags.some((entry) => entry.flag === "--version")).toBe(true);
    expect(commandHelp.environment.some((entry) => entry.name === "HWB_LANG")).toBe(true);
    expect(commandHelp.exitStatus.some((entry) => entry.code === 2)).toBe(true);
    expect(commandHelp.seeAlso).toContain("list");

    const { stdout: treeOut } = await runCli(["--json", "help"]);
    const tree = JSON.parse(treeOut);
    expect(tree.schemaVersion).toBe(1);
    expect(tree.globalFlags.length).toBeGreaterThan(0);
    expect(tree.environment.length).toBeGreaterThan(0);
    expect(tree.exitStatus.length).toBeGreaterThan(0);
    const misc = tree.groups.find((group) => group.name === "misc");
    expect(misc.commands.some((entry) => entry.name === "help")).toBe(true);
    expect(tree.referenceTopics).toEqual([
      expect.objectContaining({
        name: "objects",
        usage: "hwb help objects",
      }),
    ]);

    const { stdout: groupOut } = await runCli(["help", "--json", "history"]);
    const groupHelp = JSON.parse(groupOut);
    expect(groupHelp.schemaVersion).toBe(1);
    expect(groupHelp.subcommands.length).toBeGreaterThan(0);
    expect(groupHelp.seeAlso).toContain("history.tree");
  });

  test("未知帮助主题报错退出码 1", async () => {
    await expect(runCli(["help", "nope"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("未知帮助主题：nope"),
    });
    await expect(runCli(["nope", "--help"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("未知帮助主题：nope"),
    });
    await expect(runCli(["help", "daemon", "nope"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("未知帮助主题：daemon nope"),
    });
    await expect(runCli(["daemon", "nope", "--help"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("未知帮助主题：daemon nope"),
    });
    await expect(runCli(["help", "add", "extra"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("未知帮助主题：add extra"),
    });
  });

  test("未知命令打印总览并报错退出码 1", async () => {
    await expect(runCli(["bogus"])).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringContaining("用法：hwb"),
      stderr: expect.stringContaining("未知命令：bogus"),
    });
  });
});

describe("CLI 国际化", () => {
  jest.setTimeout(60000);

  test("detectLocale：HWB_LANG 优先，zh 前缀中文其余英文", () => {
    expect(detectLocale({ HWB_LANG: "zh_CN" })).toBe("zh-CN");
    expect(detectLocale({ HWB_LANG: "en_US", LANG: "zh_CN.UTF-8" })).toBe("en-US");
    expect(detectLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(detectLocale({ LANG: "zh-Hans" })).toBe("zh-CN");
    expect(detectLocale({ LC_ALL: "zh_TW", LANG: "en_US" })).toBe("zh-CN");
    expect(detectLocale({ LANG: "en_US.UTF-8" })).toBe("en-US");
    expect(detectLocale({})).toBe("en-US");
  });

  test("HWB_LANG=en_US 时帮助与错误消息为英文", async () => {
    const { stdout } = await runCli(["help", "add"], { HWB_LANG: "en_US" });
    expect(stdout).toContain("Usage: hwb add");
    expect(stdout).toContain("Flags:");
    expect(stdout).toContain("Examples:");
    const { stdout: showEn } = await runCli(["help", "show"], {
      HWB_LANG: "en_US",
    });
    expect(showEn).toContain("Positionals:");
    expect(showEn).toContain("Global flags:");
    expect(showEn).toContain("Environment:");
    expect(showEn).toContain("Exit status:");
    expect(showEn).toContain("See also:");
    const { stdout: historyEn } = await runCli(["help", "history"], {
      HWB_LANG: "en_US",
    });
    expect(historyEn).toContain("Subcommands:");
    expect(historyEn).toContain("history preview");
    await expect(runCli(["add"], { HWB_LANG: "en_US" })).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("requires --daemon"),
    });
  });

  test("LANG=en_US.UTF-8 生效；HWB_LANG=zh_CN 覆盖英文 LANG", async () => {
    const { stdout: en } = await runCli(["help"], {
      HWB_LANG: "",
      LC_ALL: "",
      LC_MESSAGES: "",
      LANG: "en_US.UTF-8",
    });
    expect(en).toContain("Usage: hwb");
    const { stdout: zh } = await runCli(["help"], {
      HWB_LANG: "zh_CN",
      LANG: "en_US.UTF-8",
    });
    expect(zh).toContain("用法：hwb");
  });
});
