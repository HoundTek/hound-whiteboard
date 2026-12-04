/**
 * @file CLI 帮助 JSON 与补全脚本测试
 * @description 验证 help --json 的结构化命令树与 completion 的 bash/zsh/fish 输出。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import { runCli, runCliJson, setupCliTestEnv } from "./cli-test-helper.js";

setupCliTestEnv();

describe("CLI 帮助 JSON 与补全", () => {
  jest.setTimeout(60000);

  test("help --json 输出命令树与单命令细节", async () => {
    const tree = await runCliJson(["help"]);
    expect(tree.groups.map((group) => group.name)).toEqual([
      "daemon",
      "offline",
      "read",
      "history",
      "write",
      "misc",
    ]);
    const offline = tree.groups.find((group) => group.name === "offline");
    expect(offline.commands.map((command) => command.name)).toContain("render");
    const add = tree.groups
      .find((group) => group.name === "write")
      .commands.find((command) => command.name === "add");
    expect(add.flags.map((flag) => flag.flag)).toContain("file");
    expect(add.flags.map((flag) => flag.flag)).toContain("dry-run");

    const single = await runCliJson(["help", "add"]);
    expect(single.name).toBe("add");
    expect(single.flags.map((flag) => flag.flag)).toContain("file");

    const daemon = await runCliJson(["help", "daemon"]);
    expect(daemon.subcommands.map((command) => command.name)).toEqual(
      expect.arrayContaining(["daemon.restart", "daemon.logs", "daemon.prune"]),
    );

    const history = await runCliJson(["help", "history"]);
    expect(history.subcommands.map((command) => command.name)).toEqual(
      expect.arrayContaining([
        "history.groups",
        "history.join",
        "history.status",
        "history.diff",
      ]),
    );
  });

  test("completion 输出三种 shell 脚本；未知 shell 退出码 2", async () => {
    const { stdout: bash } = await runCli(["completion", "bash"]);
    expect(bash).toContain("_hwb_completions");
    expect(bash).toContain("complete -F _hwb_completions hwb");
    expect(bash).toContain("render");

    const { stdout: zsh } = await runCli(["completion", "zsh"]);
    expect(zsh).toContain("#compdef hwb");

    const { stdout: fish } = await runCli(["completion", "fish"]);
    expect(fish).toContain("complete -c hwb");
    expect(fish).toContain("daemon");

    await expect(
      runCli(["completion", "powershell"]),
    ).rejects.toMatchObject({ code: 2 });
    await expect(runCli(["completion"])).rejects.toMatchObject({ code: 2 });
  });
});
