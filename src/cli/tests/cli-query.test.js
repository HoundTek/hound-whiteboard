/**
 * @file CLI 查询命令端到端测试
 * @description 验证 list 过滤、show 多对象、inspect --all、find、stats 与 status 的输出契约。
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

describe("CLI 查询命令", () => {
  jest.setTimeout(60000);

  test("list 过滤分页、show 多对象、inspect --all 与 find", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("query-test", dir, { source: "cli" });
      const { stdout: id1 } = await runCli([
        "add", "--daemon", "query-test", "--type", "CircleObject",
        "--data", "{radius: 20}", "--position", "0,0",
      ]);
      const { stdout: id2 } = await runCli([
        "add", "--daemon", "query-test", "--type", "StrokeObject",
        "--data", STROKE_DATA, "--position", "100,100",
      ]);

      const circles = await runCliJson([
        "list", "--daemon", "query-test", "--type", "CircleObject",
      ]);
      expect(circles.objects.map((object) => object.id)).toEqual([id1.trim()]);
      expect(circles.trash).toEqual([]);

      const paged = await runCliJson([
        "list", "--daemon", "query-test", "--limit", "1", "--offset", "1",
      ]);
      expect(paged.objects.map((object) => object.id)).toEqual([id2.trim()]);

      const shown = await runCliJson([
        "show", id1.trim(), id2.trim(), "--daemon", "query-test",
      ]);
      expect(shown.map((object) => object.id)).toEqual([
        id1.trim(),
        id2.trim(),
      ]);

      const details = await runCliJson([
        "inspect", "--all", "--daemon", "query-test",
      ]);
      expect(details).toHaveLength(2);

      const pointHits = await runCliJson([
        "find", "--point", "0,0", "--daemon", "query-test",
      ]);
      expect(pointHits.ids).toEqual([id1.trim()]);

      const rectHits = await runCliJson([
        "find", "--rect", "90,90,120,120", "--daemon", "query-test",
      ]);
      expect(rectHits.ids).toContain(id2.trim());

      const stats = await runCliJson(["stats", "--daemon", "query-test"]);
      expect(stats.objects.total).toBe(2);
      expect(stats.objects.byType).toEqual({
        CircleObject: 1,
        StrokeObject: 1,
      });
      expect(stats.operations.total).toBe(2);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("status 汇总 board/owner/daemon；查询错误使用分层退出码", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("status-test", dir, { source: "cli" });

      const status = await runCliJson([
        "status", "--daemon", "status-test",
      ]);
      expect(status.board.exists).toBe(true);
      expect(status.board.config).toEqual({ width: 800, height: 600 });
      expect(status.owner).not.toBeNull();
      expect(status.daemon).toMatchObject({
        name: "status-test",
        mode: "owner",
        alive: true,
      });

      await expect(
        runCli(["inspect", "--all", "cli/1", "--daemon", "status-test"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli(["find", "--daemon", "status-test"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli(["list", "--daemon", "status-test", "--limit", "0"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli(["show", "cli/999", "--daemon", "status-test"]),
      ).rejects.toMatchObject({ code: 3 });
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });
});
