/**
 * @file CLI owner 写路径测试
 * @description 验证活 GUI owner 存在时 --path 写命令经 owner RPC 执行，而不是直接写目录。
 * @module cli/tests/owner-write-guard.test
 * @author Zhou Chenyu
 */

import { once } from "node:events";
import { WebSocketServer } from "ws";
import { claimBoard, releaseOwnerClaim } from "../board-claim.js";
import {
  createTestBoard,
  runCli,
  setupCliTestEnv,
  STROKE_DATA,
  tempBoardDir,
} from "./cli-test-helper.js";

setupCliTestEnv();

/**
 * 启动假 GUI owner 服务
 * @param {string} token - token
 * @param {(request: Object) => *} [onRequest] - 请求处理函数（返回 Error 时按错误响应）
 * @returns {Promise<{server: WebSocketServer, port: number, requests: Object[]}>} 服务与请求记录
 */
async function createFakeOwnerServer(token, onRequest = () => "cli-test/1") {
  const requests = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (ws) => {
    ws.once("message", (data) => {
      let auth;
      try {
        auth = JSON.parse(String(data));
      } catch {
        ws.close();
        return;
      }
      if (auth?.token !== token) {
        ws.send(JSON.stringify({ ok: false }));
        ws.close();
        return;
      }
      ws.send(JSON.stringify({ ok: true }));
      ws.on("message", (requestData) => {
        const request = JSON.parse(String(requestData));
        requests.push(request);
        const result = onRequest(request);
        if (result instanceof Error) {
          ws.send(
            JSON.stringify({
              id: request.id,
              ok: false,
              error: result.message,
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: request.id, ok: true, result }));
      });
    });
  });
  return { server, port: server.address().port, requests };
}

describe("CLI owner 写路径", () => {
  test("活 GUI owner 存在时 --path 写命令经 owner RPC 执行", async () => {
    const { dir, cleanup } = tempBoardDir();
    const token = "owner-test-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-test-owner",
      pid: process.pid,
      source: "gui-test",
      boardId: null,
      transport: {
        kind: "gui",
        host: "127.0.0.1",
        port: fake.port,
        token,
      },
      claimedAt: new Date().toISOString(),
    };

    try {
      await createTestBoard(dir);
      await claimBoard(dir, claim);

      const { stdout } = await runCli([
        "add",
        "--path",
        dir,
        "--type",
        "StrokeObject",
        "--data",
        STROKE_DATA,
        "--source",
        "cli-test",
      ]);
      expect(stdout).toContain("cli-test/1");
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]).toMatchObject({
        route: "addObject",
        source: "cli-test",
      });
    } finally {
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      cleanup();
    }
  });

  test("活 GUI owner 存在时 --path modify --choice 经注册表解析成员", async () => {
    const { dir, cleanup } = tempBoardDir();
    const token = "owner-choice-token";
    const fake = await createFakeOwnerServer(token, (request) => {
      switch (request.route) {
        case "queryChoices":
          return [{ name: "gui-choice", ids: ["gui/1"] }];
        case "queryObjects":
          return [
            {
              id: "gui/1",
              isActive: true,
              position: { x: 0, y: 0 },
              choice: "gui-choice",
            },
          ];
        case "allocateMolId":
          return "gui/mol-1";
        case "modifyObjects":
        case "commitObjects":
          return null;
        default:
          return new Error(`unexpected route: ${request.route}`);
      }
    });
    const claim = {
      ownerId: "gui-choice-owner",
      pid: process.pid,
      source: "gui-test",
      boardId: null,
      transport: {
        kind: "gui",
        host: "127.0.0.1",
        port: fake.port,
        token,
      },
      claimedAt: new Date().toISOString(),
    };

    try {
      await createTestBoard(dir);
      await claimBoard(dir, claim);

      // choice 只在 GUI owner 的 AOM 注册表里，本地没有 .cli-choices.json 种子
      const { stdout } = await runCli([
        "modify",
        "--choice",
        "gui-choice",
        "--displacement",
        "5,-5",
        "--path",
        dir,
        "--source",
        "cli-test",
      ]);
      expect(stdout).toContain("modify ok");
      expect(fake.requests.map((request) => request.route)).toContain(
        "queryChoices",
      );
      const modify = fake.requests.find(
        (request) => request.route === "modifyObjects",
      );
      expect(modify.params.patches).toEqual([
        { objectId: "gui/1", patch: { position: { x: 5, y: -5 } } },
      ]);
    } finally {
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      cleanup();
    }
  });
});
