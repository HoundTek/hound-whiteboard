/**
 * @file CLI 批量与 dry-run 端到端测试
 * @description 验证 add --file/stdin、batch 操作列表、各命令 dry-run 与 --json-errors。
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";
import { jest } from "@jest/globals";

import {
  runCli,
  runCliInput,
  runCliJson,
  setupCliTestEnv,
  startTestDaemon,
  tempBoardDir,
} from "./cli-test-helper.js";

setupCliTestEnv();

describe("CLI 批量与 dry-run", () => {
  jest.setTimeout(90000);

  test("add --file/stdin、batch 执行与 dry-run", async () => {
    const { dir, cleanup } = tempBoardDir();
    const objectsFile = path.join(dir, "..", "objects.json");
    const opsFile = path.join(dir, "..", "ops.json");
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("batch-test", dir, { source: "cli" });
      await fs.writeFile(
        objectsFile,
        JSON.stringify([
          { type: "CircleObject", data: { radius: 10 }, position: { x: 0, y: 0 } },
          { type: "CircleObject", data: { radius: 20 }, position: { x: 100, y: 0 } },
        ]),
      );

      const dryAdd = await runCli([
        "add", "--file", objectsFile, "--daemon", "batch-test", "--dry-run",
      ]);
      expect(dryAdd.stdout).toContain("2 个对象");
      expect((await runCliJson(["list", "--daemon", "batch-test"])).objects).toEqual([]);

      const added = await runCli([
        "add", "--file", objectsFile, "--daemon", "batch-test",
      ]);
      expect(added.stdout.trim().split("\n")).toEqual(["cli/1", "cli/2"]);

      const stdinAdded = await runCliInput(
        ["add", "--type", "CircleObject", "--data", "-", "--daemon", "batch-test"],
        '{"radius":30}',
      );
      expect(stdinAdded.stdout.trim()).toBe("cli/3");

      await fs.writeFile(
        opsFile,
        JSON.stringify([
          { op: "add", type: "CircleObject", data: { radius: 40 }, position: { x: 200, y: 0 } },
          { op: "modify", objectId: "cli/1", displacement: { x: 5, y: 5 } },
          { op: "delete", ids: ["cli/2"] },
          { op: "undo" },
          { op: "redo" },
        ]),
      );
      const batch = await runCliJson([
        "batch", "--file", opsFile, "--daemon", "batch-test",
      ]);
      expect(batch.results.map((result) => result.op)).toEqual([
        "add", "modify", "delete", "undo", "redo",
      ]);
      expect(batch.results[0].id).toBe("cli/4");

      const moved = await runCliJson(["show", "cli/1", "--daemon", "batch-test"]);
      expect(moved.position).toEqual({ x: 5, y: 5 });
      const listed = await runCliJson(["list", "--daemon", "batch-test"]);
      expect(listed.trash).toEqual(["cli/2"]);

      await fs.writeFile(
        path.join(dir, "..", "dry-ops.json"),
        JSON.stringify([{ op: "add", type: "CircleObject", data: { radius: 50 } }]),
      );
      const dryOut = await runCli([
        "batch", "--file", path.join(dir, "..", "dry-ops.json"),
        "--daemon", "batch-test", "--dry-run",
      ]);
      expect(dryOut.stdout).toContain("1 个操作");
      expect((await runCliJson(["list", "--daemon", "batch-test"])).objects).toHaveLength(3);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("add --file/batch 接受 transform，拒绝非法数据与 transform-delta", async () => {
    const { dir, cleanup } = tempBoardDir();
    const objectsFile = path.join(dir, "..", "invalid-objects.json");
    const transformFile = path.join(dir, "..", "transform-objects.json");
    const deltaFile = path.join(dir, "..", "delta-objects.json");
    const opsFile = path.join(dir, "..", "invalid-ops.json");
    const deltaOpsFile = path.join(dir, "..", "delta-ops.json");
    const transformOpsFile = path.join(dir, "..", "transform-ops.json");
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("batch-validate", dir, { source: "cli" });

      await fs.writeFile(
        objectsFile,
        JSON.stringify([
          { type: "CircleObject", data: { radius: 10 } },
          { type: "CircleObject", data: { radius: 0 } },
        ]),
      );
      await expect(
        runCli(["add", "--file", objectsFile, "--daemon", "batch-validate"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "add", "--file", objectsFile, "--daemon", "batch-validate", "--dry-run",
        ]),
      ).rejects.toMatchObject({ code: 2 });
      expect(
        (await runCliJson(["list", "--daemon", "batch-validate"])).objects,
      ).toEqual([]);

      await fs.writeFile(
        transformFile,
        JSON.stringify([
          {
            type: "CircleObject",
            data: { radius: 10 },
            transform: { a: 2, b: 0, c: 0, d: 2 },
          },
        ]),
      );
      const { stdout: transformId } = await runCli([
        "add", "--file", transformFile, "--daemon", "batch-validate",
      ]);
      const shown = await runCliJson([
        "show", transformId.trim(), "--daemon", "batch-validate",
      ]);
      expect(shown.transform).toEqual({ a: 2, b: 0, c: 0, d: 2 });
      await expect(
        runCli([
          "add", "--file", transformFile, "--daemon", "batch-validate",
          "--transform", "3,0,0,3",
        ]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("不能与"),
      });
      expect(
        (await runCliJson(["list", "--daemon", "batch-validate"])).objects,
      ).toHaveLength(1);

      await fs.writeFile(
        deltaFile,
        JSON.stringify([
          {
            type: "CircleObject",
            data: { radius: 10 },
            transformDelta: { a: 2, b: 0, c: 0, d: 2 },
          },
        ]),
      );
      await expect(
        runCli(["add", "--file", deltaFile, "--daemon", "batch-validate"]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("transform-delta"),
      });

      await fs.writeFile(
        opsFile,
        JSON.stringify([
          { op: "add", type: "CircleObject", data: { radius: 10 } },
          { op: "add", type: "CircleObject", data: { radius: 0 } },
        ]),
      );
      await expect(
        runCli(["batch", "--file", opsFile, "--daemon", "batch-validate"]),
      ).rejects.toMatchObject({ code: 2 });

      await fs.writeFile(
        deltaOpsFile,
        JSON.stringify([
          {
            op: "add",
            type: "CircleObject",
            data: { radius: 10 },
            transformDelta: { a: 2, b: 0, c: 0, d: 2 },
          },
        ]),
      );
      await expect(
        runCli(["batch", "--file", deltaOpsFile, "--daemon", "batch-validate"]),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("transform-delta"),
      });
      await fs.writeFile(
        transformOpsFile,
        JSON.stringify([
          {
            op: "add",
            type: "CircleObject",
            data: { radius: 30 },
            transform: { a: 3, b: 0, c: 0, d: 3 },
          },
        ]),
      );
      const transformBatch = await runCliJson([
        "batch", "--file", transformOpsFile, "--daemon", "batch-validate",
      ]);
      const batchTransformId = transformBatch.results[0].id;
      const batchShown = await runCliJson([
        "show", batchTransformId, "--daemon", "batch-validate",
      ]);
      expect(batchShown.transform).toEqual({ a: 3, b: 0, c: 0, d: 3 });
      expect(
        (await runCliJson(["list", "--daemon", "batch-validate"])).objects,
      ).toHaveLength(2);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("add/delete/modify dry-run 与 --json-errors", async () => {
    const { dir, cleanup } = tempBoardDir();
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("dry-test", dir, { source: "cli" });
      const { stdout: id } = await runCli([
        "add", "--daemon", "dry-test", "--type", "CircleObject", "--data", "{radius: 10}",
      ]);
      const objectId = id.trim();

      const addDry = await runCliJson([
        "add", "--daemon", "dry-test", "--type", "CircleObject",
        "--data", "{radius: 20}", "--dry-run",
      ]);
      expect(addDry.dryRun).toBe(true);
      expect(addDry.wouldAdd.type).toBe("CircleObject");

      const deleteDry = await runCliJson([
        "delete", objectId, "--daemon", "dry-test", "--dry-run",
      ]);
      expect(deleteDry.wouldDelete).toEqual([objectId]);

      const modifyDry = await runCliJson([
        "modify", objectId, "--position", "7,7", "--daemon", "dry-test", "--dry-run",
      ]);
      expect(modifyDry.patch).toEqual({ position: { x: 7, y: 7 } });

      const shown = await runCliJson(["show", objectId, "--daemon", "dry-test"]);
      expect(shown.position).toEqual({ x: 0, y: 0 });

      await expect(
        runCli(["show", "cli/999", "--daemon", "dry-test", "--json-errors"]),
      ).rejects.toMatchObject({
        code: 3,
        stderr: expect.stringContaining('"code": "not_found"'),
      });
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });
});
