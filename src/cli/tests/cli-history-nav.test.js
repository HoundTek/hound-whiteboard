/**
 * @file CLI 历史导航命令端到端测试
 * @description 以子进程驱动 CLI 验证 history preview/back/fork/merge/restore 的视图切换、跨进程持久化与错误路径。
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";

import {
  runCli,
  runCliJson,
  setupCliTestEnv,
  startTestDaemon,
  STROKE_DATA,
  tempBoardDir,
} from "./cli-test-helper.js";

setupCliTestEnv();

describe("CLI 历史导航", () => {
  jest.setTimeout(60000);

  test("history preview/back 在 daemon 会话上切换只读视图", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-preview", dir, { source: "cli" });
      await runCli([
        "add",
        "--daemon",
        "hnav-preview",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      await runCli([
        "add",
        "--daemon",
        "hnav-preview",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);

      const tree = await runCliJson(["history", "tree", "--daemon", "hnav-preview"]);
      expect(tree.versions[0].id).toBe("@init/op-1");
      const firstVersion = tree.versions[1].id;
      expect(firstVersion).toBe("cli/op-1");

      const preview = await runCliJson([
        "history",
        "preview",
        firstVersion,
        "--daemon",
        "hnav-preview",
      ]);
      expect(preview.versionId).toBe(firstVersion);
      expect(preview.previewing).toBe(true);
      expect(typeof preview.stateHash).toBe("string");
      expect(typeof preview.layerHash).toBe("string");

      // 预览视图对后续读命令可见：只剩版本 1 的对象
      const previewList = await runCliJson(["list", "--daemon", "hnav-preview"]);
      expect(previewList.objects.map((object) => object.id)).toEqual(["cli/1"]);

      const current = await runCliJson([
        "history",
        "back",
        "--daemon",
        "hnav-preview",
      ]);
      expect(current.previewing).toBe(false);

      const fullList = await runCliJson(["list", "--daemon", "hnav-preview"]);
      expect(fullList.objects.map((object) => object.id)).toEqual([
        "cli/1",
        "cli/2",
      ]);

      // daemon owner 部分驻留：fork 后未驻留的对象也要从已知集合与覆盖索引清掉
      const branch = await runCliJson([
        "history",
        "fork",
        firstVersion,
        "--daemon",
        "hnav-preview",
      ]);
      expect(branch.targetVersionId).toBe(firstVersion);
      expect(branch.groupId).toMatch(/^group:/);
      expect(branch).not.toHaveProperty("branchId");
      const branchList = await runCliJson(["list", "--daemon", "hnav-preview"]);
      expect(branchList.objects.map((object) => object.id)).toEqual(["cli/1"]);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history fork/merge/restore 在自治文件会话上持久化", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-file", dir, { source: "cli" });
      await runCli([
        "add",
        "--daemon",
        "hnav-file",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      await runCli([
        "add",
        "--daemon",
        "hnav-file",
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
      ]);
      const tree = await runCliJson(["history", "tree", "--daemon", "hnav-file"]);
      const firstVersion = tree.versions[1].id;
      const secondVersion = tree.versions[2].id;
      await daemon.close();
      daemon = null;

      // 从版本 1 新建组：新进程重开仍跟随 fork group，且只剩版本 1 的对象
      const branch = await runCliJson([
        "history",
        "fork",
        firstVersion,
        "--path",
        dir,
        "--autonomous",
      ]);
      expect(branch.targetVersionId).toBe(firstVersion);
      expect(branch.groupId).toMatch(/^group:/);

      const branchInfo = await runCliJson(["info", "--path", dir]);
      expect(branchInfo.groupId).toBe(branch.groupId);
      const branchList = await runCliJson(["list", "--path", dir]);
      expect(branchList.objects.map((object) => object.id)).toEqual(["cli/1"]);

      // 显式合并版本 2：父集合含版本 2，写入 frontier 推进到 merge 节点
      const merge = await runCliJson([
        "history",
        "merge",
        secondVersion,
        "--path",
        dir,
        "--autonomous",
      ]);
      expect(merge.parentIds).toContain(secondVersion);
      expect(merge.groupId).toBe(branch.groupId);

      const mergeInfo = await runCliJson(["info", "--path", dir]);
      expect(mergeInfo.writeParentIds).toEqual([merge.mergeId]);
      const mergedList = await runCliJson(["list", "--path", dir]);
      expect(mergedList.objects.map((object) => object.id)).toEqual([
        "cli/1",
        "cli/2",
      ]);

      // 恢复到版本 1：基线追加在当前写入位置，原始操作仍保留
      const restore = await runCliJson([
        "history",
        "restore",
        firstVersion,
        "--path",
        dir,
        "--autonomous",
      ]);
      expect(restore.targetVersionId).toBe(firstVersion);

      const restoredInfo = await runCliJson(["info", "--path", dir]);
      expect(restoredInfo.writeParentIds).toEqual([restore.restoreId]);
      const restoredList = await runCliJson(["list", "--path", dir]);
      expect(restoredList.objects.map((object) => object.id)).toEqual(["cli/1"]);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history fork --detach 从当前版本创建独立协作组", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-create", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "hnav-create", "--type", "CircleObject",
        "--data", "{radius: 10}",
      ]);

      const created = await runCliJson([
        "history", "fork", "--detach", "--daemon", "hnav-create",
      ]);

      expect(created).toMatchObject({
        groupId: "group:cli/op-2",
        targetVersionId: "cli/op-1",
      });
      expect(created).not.toHaveProperty("branchId");
      const groups = await runCliJson([
        "history", "groups", "--daemon", "hnav-create",
      ]);
      expect(groups.find((group) => group.groupId === created.groupId)?.current).toBe(true);
      const controls = await runCliJson([
        "ops", "--type", "branch-group", "--path", dir,
      ]);
      expect(controls).toHaveLength(1);
      expect(controls[0].payload.originGroupId).toBeNull();
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history groups/join/diff：分组列表、跟随切换与版本差异", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-groups", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "hnav-groups", "--type", "CircleObject",
        "--data", "{radius: 10}",
      ]);
      await runCli([
        "add", "--daemon", "hnav-groups", "--type", "CircleObject",
        "--data", "{radius: 20}",
      ]);

      const groups = await runCliJson([
        "history", "groups", "--daemon", "hnav-groups",
      ]);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ groupId: "main", current: true });

      const diff = await runCliJson([
        "history", "diff", "cli/op-1", "cli/op-2", "--daemon", "hnav-groups",
      ]);
      expect(diff).toMatchObject({
        from: "cli/op-1",
        to: "cli/op-2",
        added: ["cli/2"],
        removed: [],
        changed: [],
      });

      const defaultDiff = await runCliJson([
        "history", "diff", "cli/op-1", "--daemon", "hnav-groups",
      ]);
      expect(defaultDiff.to).toBe("cli/op-2");

      const branch = await runCliJson([
        "history", "fork", "cli/op-1", "--daemon", "hnav-groups",
      ]);
      const afterBranch = await runCliJson([
        "history", "groups", "--daemon", "hnav-groups",
      ]);
      expect(afterBranch.map((group) => group.groupId)).toEqual(
        expect.arrayContaining(["main", branch.groupId]),
      );

      const exact = await runCliJson([
        "history", "join", "main", "--exact", "--daemon", "hnav-groups",
      ]);
      expect(exact.groupId).toBe("main");
      expect((await runCliJson(["info", "--daemon", "hnav-groups"])).groupId).toBe("main");

      const join = await runCliJson([
        "history", "join", "main", "--daemon", "hnav-groups",
      ]);
      expect(join.groupId).toBe(branch.groupId);

      const detached = await runCliJson([
        "history", "fork", "--detach", "--verbose", "--daemon", "hnav-groups",
      ]);
      expect(detached.groupId).toBe(`group:${detached.branchId}`);
      expect((await runCliJson(["info", "--daemon", "hnav-groups"])).groupId)
        .toBe(detached.groupId);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history groups/diff --path 无 owner 时按只读处理，不需要 --autonomous", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await runCli([
        "add", "--path", dir, "--autonomous", "--source", "cli",
        "--type", "CircleObject", "--data", "{radius: 10}",
      ]);
      await runCli([
        "add", "--path", dir, "--autonomous", "--source", "cli",
        "--type", "CircleObject", "--data", "{radius: 20}",
      ]);
      const tree = await runCliJson(["history", "tree", "--path", dir]);
      const [, firstVersion, secondVersion] = tree.versions.map(
        (version) => version.id,
      );
      const groups = await runCliJson(["history", "groups", "--path", dir]);
      expect(groups[0]).toMatchObject({ groupId: "main", current: true });
      const diff = await runCliJson([
        "history", "diff", firstVersion, secondVersion, "--path", dir,
      ]);
      expect(diff).toMatchObject({
        from: firstVersion,
        to: secondVersion,
        added: ["cli/2"],
        removed: [],
      });
    } finally {
      cleanup();
    }
  });

  test("history status 只读报告当前组、head、写入位置与预览状态", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-status", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "hnav-status", "--type", "CircleObject",
        "--data", "{radius: 10}",
      ]);

      const initial = await runCliJson([
        "history", "status", "--daemon", "hnav-status",
      ]);
      expect(initial).toMatchObject({
        groupId: "main",
        previewing: false,
        previewVersionId: null,
        headIds: ["cli/op-1"],
        writeParentIds: ["cli/op-1"],
      });

      const tree = await runCliJson(["history", "tree", "--daemon", "hnav-status"]);
      const statusVersion = tree.versions[1].id;
      await runCliJson([
        "history", "preview", statusVersion, "--daemon", "hnav-status",
      ]);
      const previewing = await runCliJson([
        "history", "status", "--daemon", "hnav-status",
      ]);
      expect(previewing.previewing).toBe(true);
      expect(previewing.previewVersionId).toBe(statusVersion);
      const { stdout: previewText } = await runCli([
        "history", "status", "--daemon", "hnav-status",
      ]);
      expect(previewText).toContain(`预览：是（版本 ${statusVersion}）`);
      await runCliJson(["history", "back", "--daemon", "hnav-status"]);

      const detached = await runCliJson([
        "history", "fork", "--detach", "--verbose", "--daemon", "hnav-status",
      ]);
      const left = await runCliJson([
        "history", "status", "--daemon", "hnav-status",
      ]);
      expect(left).toMatchObject({
        groupId: detached.groupId,
        previewing: false,
        previewVersionId: null,
        headIds: [detached.branchId],
        writeParentIds: [detached.branchId],
      });

      const { stdout } = await runCli([
        "history", "status", "--daemon", "hnav-status",
      ]);
      expect(stdout).toContain(`组：${detached.groupId}`);
      expect(stdout).toContain("预览：否");
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history --verbose 在 JSON 中补回内部字段", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("hnav-verbose", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "hnav-verbose", "--type", "CircleObject",
        "--data", "{radius: 10}",
      ]);

      expect(
        await runCliJson(["history", "status", "--daemon", "hnav-verbose"]),
      ).not.toHaveProperty("viewCursor");
      const verboseStatus = await runCliJson([
        "history", "status", "--verbose", "--daemon", "hnav-verbose",
      ]);
      expect(verboseStatus.viewCursor.key).toBe("cli/op-1");

      const fork = await runCliJson([
        "history", "fork", "cli/op-1", "--verbose", "--daemon", "hnav-verbose",
      ]);
      expect(fork.branchId).toBe("cli/op-2");
      expect(fork.groupId).toBe(`group:${fork.branchId}`);

      const join = await runCliJson([
        "history", "join", "main", "--daemon", "hnav-verbose",
      ]);
      expect(join).toMatchObject({ groupId: fork.groupId });
      expect(join).not.toHaveProperty("viewCursor");
      const verboseJoin = await runCliJson([
        "history", "join", "main", "--verbose", "--daemon", "hnav-verbose",
      ]);
      expect(verboseJoin.viewCursor.key).toBe(fork.branchId);

      const groups = await runCliJson([
        "history", "groups", "--daemon", "hnav-verbose",
      ]);
      expect(
        groups.find((group) => group.groupId === fork.groupId),
      ).not.toHaveProperty("branchRecordId");
      const verboseGroups = await runCliJson([
        "history", "groups", "--verbose", "--daemon", "hnav-verbose",
      ]);
      expect(
        verboseGroups.find((group) => group.groupId === fork.groupId)
          ?.branchRecordId,
      ).toBe(fork.branchId);

      const detached = await runCliJson([
        "history", "fork", "--detach", "--daemon", "hnav-verbose",
      ]);
      expect(detached.groupId).toMatch(/^group:/);
      expect(detached).not.toHaveProperty("viewCursor");
      const verboseDetach = await runCliJson([
        "history", "fork", "--detach", "--verbose", "--daemon", "hnav-verbose",
      ]);
      expect(verboseDetach.groupId).toBe(`group:${verboseDetach.branchId}`);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("history 错误路径：缺子命令、未知子命令、缺版本、预览需 owner", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);

      await expect(runCli(["history", "--path", dir])).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("history 需要子命令"),
      });
      await expect(
        runCli(["history", "bogus", "--path", dir]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("未知 history 子命令：bogus"),
      });
      for (const legacy of [
        "current",
        "branch",
        "create-group",
        "follow",
        "refollow",
        "unfollow",
      ]) {
        await expect(
          runCli(["history", legacy, "--path", dir]),
        ).rejects.toMatchObject({
          code: 2,
          stderr: expect.stringContaining(`未知 history 子命令：${legacy}`),
        });
      }
      await expect(
        runCli(["history", "fork", "--path", dir, "--autonomous"]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("history fork 需要版本 id"),
      });
      await expect(
        runCli(["history", "fork", "cli/op-999", "--path", dir, "--autonomous"]),
      ).rejects.toMatchObject({
        code: 3,
        stderr: expect.stringContaining("历史版本不存在：cli/op-999"),
      });
      await expect(
        runCli(["history", "preview", "cli/op-1", "--path", dir]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("需要活 owner 会话"),
      });
    } finally {
      cleanup();
    }
  });
});
