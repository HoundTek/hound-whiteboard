/**
 * @file 板 daemon 端到端测试
 * @description 验证 daemon 持板、RPC 命令执行、owner claim 生命周期、僵尸回退与经中继的实时互见。
 * @module cli/tests/board-daemon.test
 * @author Zhou Chenyu
 */

import { jest } from "@jest/globals";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  OWNER_FILE,
  startBoardDaemon,
  readDaemonDescriptor,
} from "../board-daemon.js";
import {
  daemonIdentityFile,
  daemonsDir,
  readEntry,
  writeEntry,
} from "../daemon-registry.js";
import {
  claimBoard,
  readOwnerClaim,
  releaseOwnerClaim,
} from "../board-claim.js";
import {
  connectDaemonByName,
  connectDaemonByPath,
} from "../daemon-client.js";
import { openBoardSession } from "../board-session.js";
import { getLocale, initI18n } from "../i18n.js";
import { createRelayServer } from "../../host/sync/relay-server.js";
import { createNetworkCoordinator } from "../../host/sync/network-coordinator.js";
import { BoardApi } from "../../kernel/api/board-api.js";
import { BoardCore } from "../../kernel/board/board-core.js";
import { createDefaultAomRenderHooks } from "../../kernel/board/aom-render-hooks.js";
import { createDefaultPersistenceAdapter } from "../../kernel/board/persistence-adapter.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../index.js", import.meta.url));

/** 测试用的独立 daemon 全局引用路径（避免并行测试互相覆盖） */
let refFile = null;

beforeAll(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hwb-daemon-reg-"));
  refFile = path.join(dir, "daemon.json");
  process.env.HWB_DAEMON_DIR = refFile;
  // 子进程语言固定为中文：断言中文文案不随运行环境 LANG 漂移
  process.env.HWB_LANG ??= "zh_CN";
});

afterAll(async () => {
  delete process.env.HWB_DAEMON_DIR;
  if (refFile) {
    await fs.rm(path.dirname(refFile), { recursive: true, force: true });
  }
});

/** 示例笔画数据 */
const STROKE_DATA = {
  points: [
    { x: 10, y: 10, pressure: 0.5 },
    { x: 30, y: 20, pressure: 0.5 },
  ],
  color: "#000",
  width: 2,
};

/**
 * 创建临时板目录并建空板
 * @returns {Promise<{dir: string, cleanup: Function}>} 目录与清理函数
 */
async function tempBoard() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hwb-daemon-test-"));
  const session = await openBoardSession(dir, {
    create: true,
    width: 800,
    height: 600,
  });
  await session.flush();
  await session.close();
  return {
    dir,
    // Windows 下文件句柄释放有延迟，cleanup 重试若干次
    cleanup: async () => {
      for (let i = 0; i < 10; i += 1) {
        try {
          await fs.rm(dir, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    },
  };
}

/**
 * 轮询等待条件成立
 * @param {Function} fn - 条件函数
 * @param {number} [timeout=3000] - 超时毫秒数
 * @returns {Promise<void>}
 */
async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("waitFor 超时");
}


/**
 * 启动假 GUI owner WS 服务
 * @param {string} token - token
 * @returns {Promise<{server: WebSocketServer, port: number, requests: Object[]}>} 服务与请求记录
 */
async function createFakeOwnerServer(token) {
  const requests = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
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
        ws.send(
          JSON.stringify({
            id: request.id,
            ok: true,
            result: request.route === "addObject" ? "daemon-c/1" : null,
          }),
        );
      });
    });
  });
  return { server, port: server.address().port, requests };
}

describe("板 daemon", () => {
  test("RPC 命令执行：增删查与撤销", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-test",
    });
    try {
      const desc = await readDaemonDescriptor(dir);
      expect(desc.port).toBe(daemon.port);
      expect(desc.source).toBe("daemon-test");

      const client = await connectDaemonByPath(dir);
      expect(client).not.toBeNull();
      expect(client.source).toBe("daemon-test");

      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      expect(id).toBe("daemon-test/1");

      const info = await client.api.queryBoardInfo();
      expect(info.records).toBe(1);
      expect(info.objects).toBe(1);

      const data = await client.api.queryObject(id);
      expect(data.id).toBe(id);

      await client.api.deleteObjects([id]);
      let list = await client.api.queryObjectList();
      expect(list.trash).toEqual([id]);

      await client.api.undo();
      list = await client.api.queryObjectList();
      expect(list.objects.map((o) => o.id)).toEqual([id]);
      expect(list.trash).toEqual([]);

      client.close();
    } finally {
      await daemon.close();
      await cleanup();
    }
    // 描述文件随关闭删除
    expect(await readDaemonDescriptor(dir)).toBeNull();
  });

  test("活 daemon 存在时拒绝重复启动；僵尸 owner claim 回退 null", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-test",
    });
    try {
      await expect(
        startBoardDaemon({ name: "other-dt", rootPath: dir, source: "other" }),
      ).rejects.toThrow("已有 daemon");
    } finally {
      await daemon.close();
    }

    // 僵尸 owner claim（无活进程）：客户端连接回退 null
    await fs.writeFile(
      path.join(dir, OWNER_FILE),
      JSON.stringify({
        ownerId: "ghost-owner",
        pid: 1,
        source: "ghost",
        boardId: null,
        transport: {
          kind: "daemon",
          name: "ghost",
          host: "127.0.0.1",
          port: 1,
        },
        claimedAt: new Date().toISOString(),
      }),
      "utf-8",
    );
    expect(await connectDaemonByPath(dir)).toBeNull();
    await cleanup();
  });

  test("daemon 落盘：关闭后板上数据可经文件模式恢复", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-test",
    });
    const client = await connectDaemonByPath(dir);
    const id = await client.api.addObject("StrokeObject", {
      data: { ...STROKE_DATA },
    });
    client.close();
    await daemon.close();

    // 文件模式重开：daemon 期间的变更已落盘
    const session = await openBoardSession(dir, { source: "cli" });
    expect(session.boardCore.getObjectById(id)).not.toBeNull();
    expect(session.boardCore.operationLog.size).toBe(1);
    await session.close();
    await cleanup();
  });

  test("重复关闭共享同一清理承诺且最终落盘", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-close",
    });
    const client = await connectDaemonByPath(dir);
    const id = await client.api.addObject("StrokeObject", {
      data: { ...STROKE_DATA },
    });
    client.close();

    const first = daemon.close();
    const second = daemon.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    const session = await openBoardSession(dir, { source: "cli" });
    expect(session.boardCore.getObjectById(id)).toBeDefined();
    await session.close();
    await cleanup();
  });


  test("daemon 连中继：CLI 操作与协作端实时互见", async () => {
    const relay = createRelayServer({ port: 0 });
    await relay.ready;
    const relayUrl = `ws://127.0.0.1:${relay.port}`;
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon",
      relayUrl,
      boardId: "test-room",
    });

    // 协作对端（等价于 GUI 窗口）
    const peerCore = new BoardCore({
      width: 800,
      height: 600,
      source: "peer",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const peerApi = new BoardApi(peerCore);
    const peerCoordinator = createNetworkCoordinator({
      boardCore: peerCore,
      boardApi: peerApi,
      url: relayUrl,
      boardId: "test-room",
    });

    try {
      await peerCoordinator.connect();

      // CLI → daemon → relay → 对端可见
      const client = await connectDaemonByPath(dir);
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await waitFor(() => peerCore.getObjectById(id) != null);
      expect(peerCore.operationLog.size).toBe(1);

      // 对端 → relay → daemon 可见（CLI 查询面同步看到）
      const peerId = await peerApi.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await waitFor(async () => {
        const list = await client.api.queryObjectList();
        return list.objects.some((o) => o.id === peerId);
      });

      // CLI 撤销 daemon 侧操作 → 对端同步收敛
      await client.api.undo();
      await waitFor(() => {
        const info = peerApi.queryBoardInfo();
        return info.records === 3 && info.objects === 1;
      });
      expect(peerCore.getObjectById(id)).toBeUndefined();
      expect(peerCore.getObjectById(peerId)).not.toBeNull();

      client.close();
    } finally {
      await peerCoordinator.close();
      await daemon.close();
      await relay.close();
      await cleanup();
    }
  }, 15000);

  test("CLI 子进程按 --daemon 寻址：命令经 daemon 执行且身份属 daemon", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-x",
    });
    try {
      // 无 --source：daemon 模式下身份属 daemon，add 输出 daemon 前缀 id
      const { stdout: idOut } = await execFileAsync(
        process.execPath,
        [
          CLI_PATH,
          "add",
          "--daemon",
          "dt",
          "--type",
          "StrokeObject",
          "--data",
          JSON.stringify(STROKE_DATA),
        ],
        { env: process.env },
      );
      expect(idOut.trim()).toBe("daemon-x/1");

      const { stdout: listOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "list", "--daemon", "dt", "--json"],
        { env: process.env },
      );
      const listed = JSON.parse(listOut);
      expect(listed.objects).toEqual([
        { id: "daemon-x/1", type: "StrokeObject" },
      ]);

      await execFileAsync(process.execPath, [CLI_PATH, "undo", "--daemon", "dt"], { env: process.env });
      const { stdout: infoOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "info", "--daemon", "dt", "--json"],
        { env: process.env },
      );
      expect(JSON.parse(infoOut).objects).toBe(0);
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 20000);

  test("CLI 按 --daemon 显式寻址操作", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-y",
    });
    try {
      const { stdout: idOut } = await execFileAsync(
        process.execPath,
        [
          CLI_PATH,
          "add",
          "--daemon",
          "dt",
          "--type",
          "StrokeObject",
          "--data",
          JSON.stringify(STROKE_DATA),
        ],
        { env: process.env },
      );
      expect(idOut.trim()).toBe("daemon-y/1");

      const { stdout: listOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "list", "--daemon", "dt", "--json"],
        { env: process.env },
      );
      const listed = JSON.parse(listOut);
      expect(listed.objects).toEqual([
        { id: "daemon-y/1", type: "StrokeObject" },
      ]);
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 20000);

  test("show/delete 的对象 id 不误判为 daemon 名", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-z",
    });
    try {
      const { stdout: idOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "add", "--daemon", "dt", "--type", "CircleObject", "--data", "{radius: 20}"],
        { env: process.env },
      );
      const id = idOut.trim();
      expect(id).toBe("daemon-z/1");

      const { stdout: showOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "show", id, "--daemon", "dt", "--json"],
        { env: process.env },
      );
      expect(JSON.parse(showOut).data.radius).toBe(20);

      await execFileAsync(process.execPath, [CLI_PATH, "delete", id, "--daemon", "dt"], {
        env: process.env,
      });
      const { stdout: listOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "list", "--daemon", "dt", "--json"],
        { env: process.env },
      );
      expect(JSON.parse(listOut).trash).toEqual([id]);

      // undo 带显式操作 id：免路径下不误判为板路径；撤销 delete 节点后 trash 清空、对象回 objects
      const { stdout: undoOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "undo", "daemon-z/op-2", "--daemon", "dt"],
        { env: process.env },
      );
      expect(undoOut).toContain("撤销 daemon-z/op-2");
      const { stdout: listOut2 } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "list", "--daemon", "dt", "--json"],
        { env: process.env },
      );
      const afterUndo = JSON.parse(listOut2);
      expect(afterUndo.trash).toEqual([]);
      expect(afterUndo.objects.map((o) => o.id)).toEqual([id]);
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 20000);


  test("daemon 先于中继启动：自动重连后参与协作", async () => {
    // 先占一个空闲端口再释放，模拟中继未启动
    const probe = createRelayServer({ port: 0 });
    await probe.ready;
    const port = probe.port;
    await probe.close();

    const { dir, cleanup } = await tempBoard();
    const relayUrl = `ws://127.0.0.1:${port}`;
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-r",
      relayUrl,
      boardId: "room",
    });
    try {
      // 中继后启动，daemon 应在重试周期内自动连上
      const relay = createRelayServer({ port });
      await relay.ready;
      try {
        await waitFor(() => relay.roomSize("room") >= 1, 15000);

        const client = await connectDaemonByPath(dir);
        const id = await client.api.addObject("StrokeObject", {
          data: { ...STROKE_DATA },
        });

        const peerCore = new BoardCore({
          width: 800,
          height: 600,
          source: "peer",
          aomRenderHooks: createDefaultAomRenderHooks(),
          persistenceAdapter: createDefaultPersistenceAdapter(),
        });
        const peerApi = new BoardApi(peerCore);
        const peerCoordinator = createNetworkCoordinator({
          boardCore: peerCore,
          boardApi: peerApi,
          url: relayUrl,
          boardId: "room",
        });
        await peerCoordinator.connect();
        await waitFor(() => peerCore.getObjectById(id) != null);
        await peerCoordinator.close();
        client.close();
      } finally {
        await relay.close();
      }
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 25000);

  test("daemon 模式 choice 驻留：多次 modify 累积，unchoose --apply 一次提交", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-c",
    });
    try {
      const run = (argv) =>
        execFileAsync(process.execPath, [CLI_PATH, ...argv], {
          env: process.env,
        });
      const { stdout: idOut } = await run([
        "add", "--type", "StrokeObject",
        "--data", "{points:[{x:1,y:1},{x:9,y:9}]}",
        "--position", "10,10",
        "--daemon", "dt"]);
      const id = idOut.trim();

      await run(["choose", id, "--choice", "c1", "--daemon", "dt"]);
      await run(["modify", "--choice", "c1", "--displacement", "5,5", "--daemon", "dt"]);
      await run(["modify", "--choice", "c1", "--displacement", "5,5", "--daemon", "dt"]);

      // 驻留期间静态图未变（修改在 AOM 活动对象上）
      const { stdout: listMid } = await run([
        "ops",
        "--type",
        "modify-object",
        "--json", "--daemon", "dt"]);
      expect(JSON.parse(listMid)).toHaveLength(0);

      await run(["unchoose", "c1", "--apply", "--daemon", "dt"]);
      const { stdout: showOut } = await run(["show", id, "--json", "--daemon", "dt"]);
      expect(JSON.parse(showOut).position).toEqual({ x: 20, y: 20 });

      // 两次 modify 累积为一条 modify-object 记录
      const { stdout: opsOut } = await run([
        "ops",
        "--type",
        "modify-object",
        "--json", "--daemon", "dt"]);
      expect(JSON.parse(opsOut)).toHaveLength(1);

      // buffer 已清
      const { stdout: choicesOut } = await run(["choices", "--json", "--daemon", "dt"]);
      expect(JSON.parse(choicesOut)).toEqual({});

      // discard 放弃：修改还原到选择前状态，不产生 modify 记录
      const { stdout: beforeOut } = await run(["show", id, "--json", "--daemon", "dt"]);
      const beforePos = JSON.parse(beforeOut).position;
      await run(["choose", id, "--choice", "drop", "--daemon", "dt"]);
      await run(["modify", "--choice", "drop", "--displacement", "77,77", "--daemon", "dt"]);
      await run(["unchoose", "drop", "--discard", "--daemon", "dt"]);
      const { stdout: afterOut } = await run(["show", id, "--json", "--daemon", "dt"]);
      expect(JSON.parse(afterOut).position).toEqual(beforePos);
      const { stdout: opsAfter } = await run([
        "ops",
        "--type",
        "modify-object",
        "--json", "--daemon", "dt"]);
      expect(JSON.parse(opsAfter)).toHaveLength(1);
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 25000);

  test("daemon 重启后 choice 从文件种子自愈：modify 重选重建注册表", async () => {
    const { dir, cleanup } = await tempBoard();
    let daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-r",
    });
    const run = (argv) =>
      execFileAsync(process.execPath, [CLI_PATH, ...argv], {
        env: process.env,
      });
    try {
      const { stdout: idOut } = await run([
        "add", "--type", "StrokeObject",
        "--data", "{points:[{x:1,y:1},{x:9,y:9}]}",
        "--position", "10,10",
        "--daemon", "dt"]);
      const id = idOut.trim();
      await run(["choose", id, "--choice", "c1", "--daemon", "dt"]);

      // 注册表权威：驻留中的成员标 active:true
      const before = JSON.parse((await run(["choices", "--json", "--daemon", "dt"])).stdout);
      expect(before.c1).toEqual([{ id, missing: false, active: true }]);

      // 重启 daemon：AOM 注册表随进程丢失，buffer 文件种子仍在
      await daemon.close();
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "dt",
        source: "daemon-r",
      });

      const unrestored = JSON.parse((await run(["choices", "--json", "--daemon", "dt"])).stdout);
      expect(unrestored.c1).toEqual([{ id, missing: false, active: false }]);

      // modify 触发自愈重选：注册表重建，驻留期间修改不入日志
      await run(["modify", "--choice", "c1", "--displacement", "5,5", "--daemon", "dt"]);
      const healed = JSON.parse((await run(["choices", "--json", "--daemon", "dt"])).stdout);
      expect(healed.c1).toEqual([{ id, missing: false, active: true }]);
      const midOps = JSON.parse(
        (await run(["ops", "--type", "modify-object", "--json", "--daemon", "dt"])).stdout,
      );
      expect(midOps).toHaveLength(0);

      await run(["unchoose", "c1", "--apply", "--daemon", "dt"]);
      const shown = JSON.parse((await run(["show", id, "--json", "--daemon", "dt"])).stdout);
      expect(shown.position).toEqual({ x: 15, y: 15 });
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 30000);

  test("并发 RPC addObject：id 不撞号、记录完整", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-c",
    });
    const client1 = await connectDaemonByPath(dir);
    const client2 = await connectDaemonByPath(dir);
    try {
      const calls = [];
      for (let i = 0; i < 5; i++) {
        calls.push(
          client1.api.addObject("StrokeObject", { data: { ...STROKE_DATA } }),
        );
        calls.push(
          client2.api.addObject("StrokeObject", { data: { ...STROKE_DATA } }),
        );
      }
      const ids = await Promise.all(calls);
      expect(new Set(ids).size).toBe(10);
      // 串行队列下全部落盘：记录数与对象数一致
      const records = await client1.api.queryOperations();
      expect(records).toHaveLength(10);
      expect((await client1.api.queryObjectList()).objects).toHaveLength(10);
    } finally {
      client1.close();
      client2.close();
      await daemon.close();
      await cleanup();
    }
  }, 30000);

  test("引用计数：start 幂等、release 归零自动退出", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-c",
    });
    const run = (argv) =>
      execFileAsync(process.execPath, [CLI_PATH, ...argv], {
        env: process.env,
      });
    try {
      // start 后引用 1
      expect(JSON.parse((await run(["daemon", "status", "--name", "dt", "--json"])).stdout).refCount).toBe(1);
      // 重复 start（幂等）引用 +1、release -1
      await run(["daemon", "start", "--name", "dt", "--path", dir]);
      expect(JSON.parse((await run(["daemon", "status", "--name", "dt", "--json"])).stdout).refCount).toBe(2);
      await run(["daemon", "release", "--name", "dt"]);
      expect(JSON.parse((await run(["daemon", "status", "--name", "dt", "--json"])).stdout).refCount).toBe(1);

      // 最后一次 release 归零：daemon 自动关闭，注册表条目消失
      await run(["daemon", "release", "--name", "dt"]);
      await waitFor(async () => {
        try {
          await run(["daemon", "status", "--name", "dt", "--json"]);
          return false;
        } catch {
          return true;
        }
      });
      await expect(run(["daemon", "status", "--name", "dt"])).rejects.toMatchObject({ code: 3 });
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 30000);


  test("close 排空 in-flight RPC：已到达队列的操作不丢", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "dt",
      source: "daemon-c",
    });
    const client = await connectDaemonByPath(dir);
    try {
      // 前 3 个操作等待完成：确认通道与队列工作
      for (let i = 0; i < 3; i++) {
        await client.api.addObject("StrokeObject", {
          data: { ...STROKE_DATA },
        });
      }
      // 再发 3 个不等待响应，给本地回环留送达时间后立即 close：
      // 已入队的操作应被排空落盘，响应在关连接前发出
      const pending = [];
      for (let i = 0; i < 3; i++) {
        pending.push(
          client.api.addObject("StrokeObject", { data: { ...STROKE_DATA } }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      await daemon.close();
      const ids = await Promise.all(pending);
      expect(ids).toHaveLength(3);

      // 重开板：6 个对象全部落盘
      const session = await openBoardSession(dir, { source: "cli" });
      try {
        expect(session.api.queryObjectList().objects).toHaveLength(6);
        expect(session.api.queryOperations()).toHaveLength(6);
      } finally {
        await session.close();
      }
    } finally {
      client.close();
      await cleanup();
    }
  }, 30000);
});

  test("GUI owner 持盘时 daemon 进入 proxy 并转发 RPC", async () => {
    const { dir, cleanup } = await tempBoard();
    const token = "owner-proxy-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-owner",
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
    let daemon = null;
    try {
      await claimBoard(dir, claim);
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "proxy-dt",
        source: "daemon-c",
      });
      expect(daemon.mode).toBe("proxy");
      expect((await readEntry("proxy-dt")).mode).toBe("proxy");

      const client = await connectDaemonByName("proxy-dt");
      expect(client).not.toBeNull();
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      expect(id).toBe("daemon-c/1");
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]).toMatchObject({
        route: "addObject",
        source: "daemon-c",
      });
      client.close();
    } finally {
      await daemon?.close();
      expect((await readOwnerClaim(dir))?.ownerId).toBe("gui-owner");
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      await cleanup();
    }
  }, 15000);

  test("GUI owner 退出后 daemon 轮询接管板目录并转为 owner", async () => {
    const { dir, cleanup } = await tempBoard();
    const token = "owner-handover-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-owner-handover",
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
    let daemon = null;
    try {
      await claimBoard(dir, claim);
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "handover-dt",
        source: "daemon-h",
        handoverPollMs: 50,
      });
      expect(daemon.mode).toBe("proxy");

      // 模拟 GUI 关闭：断开代理连接、释放 claim（flush 已在其销毁流程内完成）
      for (const ws of fake.server.clients) ws.terminate();
      fake.server.close();
      await releaseOwnerClaim(dir, claim.ownerId);

      await waitFor(
        async () => (await readEntry("handover-dt"))?.mode === "owner",
        5000,
      );
      expect(daemon.mode).toBe("owner");
      const ownerClaim = await readOwnerClaim(dir);
      expect(ownerClaim?.transport).toMatchObject({
        kind: "daemon",
        name: "handover-dt",
        port: daemon.port,
      });
      expect(ownerClaim?.source).toBe("daemon-h");

      // 交接后按板目录寻址可直接读写，且用 daemon 自己的 source 落盘
      const client = await connectDaemonByPath(dir);
      expect(client).not.toBeNull();
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      expect(id).toBe("daemon-h/1");
      client.close();
    } finally {
      await daemon?.close();
      expect(await readOwnerClaim(dir)).toBeNull();
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      await cleanup();
    }
  }, 20000);

  test("proxy daemon 接管板目录后恢复中继协作并与远端双向收敛", async () => {
    const relay = createRelayServer({ port: 0 });
    await relay.ready;
    const relayUrl = `ws://127.0.0.1:${relay.port}`;
    const room = "handover-sync-room";
    const { dir, cleanup } = await tempBoard();
    const token = "owner-handover-sync-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-owner-handover-sync",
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
    let daemon = null;
    let client = null;
    const peerCore = new BoardCore({
      width: 800,
      height: 600,
      source: "peer",
      aomRenderHooks: createDefaultAomRenderHooks(),
      persistenceAdapter: createDefaultPersistenceAdapter(),
    });
    const peerApi = new BoardApi(peerCore);
    const peerCoordinator = createNetworkCoordinator({
      boardCore: peerCore,
      boardApi: peerApi,
      url: relayUrl,
      boardId: room,
    });
    try {
      await claimBoard(dir, claim);
      await peerCoordinator.connect();

      // 模拟 GUI owner 在持盘期间本地写入并落盘
      const guiSession = await openBoardSession(dir, { source: "gui-test" });
      const guiId = await guiSession.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await guiSession.flush();
      await guiSession.close();

      // 远端在 daemon 仍为 proxy 时写入中继
      const peerId = await peerApi.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await waitFor(() => relay.roomSize(room) >= 1, 5000);

      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "handover-sync",
        source: "daemon-hs",
        relayUrl,
        boardId: room,
        handoverPollMs: 50,
      });
      expect(daemon.mode).toBe("proxy");

      // 模拟 GUI 关闭：断开代理连接并释放 claim
      for (const ws of fake.server.clients) ws.terminate();
      fake.server.close();
      await releaseOwnerClaim(dir, claim.ownerId);

      await waitFor(
        async () => (await readEntry("handover-sync"))?.mode === "owner",
        5000,
      );
      await waitFor(() => relay.roomSize(room) >= 2, 5000);

      client = await connectDaemonByPath(dir);
      expect(client).not.toBeNull();
      await waitFor(async () => {
        const list = await client.api.queryObjectList();
        return list.objects.some((object) => object.id === peerId);
      }, 5000);
      await waitFor(
        () =>
          peerApi
            .queryObjectList()
            .objects.some((object) => object.id === guiId),
        5000,
      );

      // 接管后两端继续写入并收敛
      const localId = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await waitFor(
        () =>
          peerApi
            .queryObjectList()
            .objects.some((object) => object.id === localId),
        5000,
      );
      const peerId2 = await peerApi.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      await waitFor(async () => {
        const list = await client.api.queryObjectList();
        return list.objects.some((object) => object.id === peerId2);
      }, 5000);

      const localInfo = await client.api.queryBoardInfo();
      const peerInfo = peerApi.queryBoardInfo();
      expect(localInfo.records).toBe(4);
      expect(peerInfo.records).toBe(4);
      expect(localInfo.objects).toBe(4);
      expect(peerInfo.objects).toBe(4);
    } finally {
      client?.close();
      await peerCoordinator.close();
      await daemon?.close();
      fake.server.close();
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      await relay.close();
      await cleanup();
    }
  }, 20000);

  test("proxy daemon 在请求触发下接管板目录", async () => {
    const { dir, cleanup } = await tempBoard();
    const token = "owner-handover-req-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-owner-handover-req",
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
    let daemon = null;
    try {
      await claimBoard(dir, claim);
      // 轮询间隔设得足够长：本次交接只能由请求失败触发
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "handover-req",
        source: "daemon-h2",
        handoverPollMs: 60000,
      });
      expect(daemon.mode).toBe("proxy");

      for (const ws of fake.server.clients) ws.terminate();
      fake.server.close();
      await releaseOwnerClaim(dir, claim.ownerId);
      // 让本地回环的 FIN 先到达，确保代理会话已不可写
      await new Promise((resolve) => setTimeout(resolve, 100));

      const client = await connectDaemonByName("handover-req");
      expect(client).not.toBeNull();
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      expect(id).toBe("daemon-h2/1");
      expect(daemon.mode).toBe("owner");
      expect((await readEntry("handover-req")).mode).toBe("owner");
      expect((await readOwnerClaim(dir))?.transport).toMatchObject({
        kind: "daemon",
        name: "handover-req",
      });
      client.close();
    } finally {
      await daemon?.close();
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      await cleanup();
    }
  }, 20000);

  test("新 GUI 重新持盘时 proxy 不接管，继续转发 RPC", async () => {
    const { dir, cleanup } = await tempBoard();
    const oldFake = await createFakeOwnerServer("owner-old-token");
    const newFake = await createFakeOwnerServer("owner-new-token");
    const oldClaim = {
      ownerId: "gui-owner-old",
      pid: process.pid,
      source: "gui-test",
      boardId: null,
      transport: {
        kind: "gui",
        host: "127.0.0.1",
        port: oldFake.port,
        token: "owner-old-token",
      },
      claimedAt: new Date().toISOString(),
    };
    const newClaim = {
      ...oldClaim,
      ownerId: "gui-owner-new",
      transport: {
        kind: "gui",
        host: "127.0.0.1",
        port: newFake.port,
        token: "owner-new-token",
      },
    };
    let daemon = null;
    try {
      await claimBoard(dir, oldClaim);
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "handover-alive",
        source: "daemon-h3",
        handoverPollMs: 60000,
      });
      expect(daemon.mode).toBe("proxy");

      // 另一 GUI 接手：旧 claim 释放后立刻写入新 claim
      await releaseOwnerClaim(dir, oldClaim.ownerId);
      await claimBoard(dir, newClaim);
      for (const ws of oldFake.server.clients) ws.terminate();
      oldFake.server.close();
      await new Promise((resolve) => setTimeout(resolve, 100));

      const client = await connectDaemonByName("handover-alive");
      expect(client).not.toBeNull();
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      expect(id).toBe("daemon-c/1");
      expect(daemon.mode).toBe("proxy");
      expect(newFake.requests).toHaveLength(1);
      expect(newFake.requests[0]).toMatchObject({
        route: "addObject",
        source: "daemon-h3",
      });
      expect((await readOwnerClaim(dir))?.ownerId).toBe("gui-owner-new");
      client.close();
    } finally {
      await daemon?.close();
      await releaseOwnerClaim(dir, newClaim.ownerId).catch(() => {});
      oldFake.server.close();
      newFake.server.close();
      await cleanup();
    }
  }, 20000);

  test("daemon owner 以部分驻留启动并按需加载对象", async () => {
    const { dir, cleanup } = await tempBoard();
    const seed = await openBoardSession(dir, { source: "seed" });
    let id1 = null;
    let id2 = null;
    try {
      id1 = await seed.api.addObject("StrokeObject", {
        position: { x: 10, y: 10 },
        data: { ...STROKE_DATA },
      });
      id2 = await seed.api.addObject("StrokeObject", {
        position: { x: 900, y: 700 },
        data: { ...STROKE_DATA },
      });
      await seed.flush();
    } finally {
      await seed.close();
    }

    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "a5-dt",
      source: "daemon-a5",
      residentChunks: 1,
    });
    try {
      expect(daemon.residencyStats()).toMatchObject({
        budget: 1,
        fullChunks: 0,
        residentObjects: 0,
      });

      const client = await connectDaemonByPath(dir);
      try {
        const list = await client.api.queryObjectList();
        expect(list.objects.map((o) => o.id).sort()).toEqual(
          [id1, id2].sort(),
        );
        expect(list.objects.every((o) => o.type === "StrokeObject")).toBe(
          true,
        );
        expect(daemon.residencyStats().fullChunks).toBe(0);

        const first = await client.api.queryObject(id1);
        expect(first.data.points).toHaveLength(2);
        expect(daemon.residencyStats().fullChunks).toBe(1);

        const second = await client.api.queryObject(id2);
        expect(second.id).toBe(id2);
        expect(daemon.residencyStats().fullChunks).toBe(1);
      } finally {
        client.close();
      }
    } finally {
      await daemon.close();
      await cleanup();
    }
  }, 30000);

  test("daemon owner 驻留缓存保护 AOM 成员", async () => {
    const { dir, cleanup } = await tempBoard();
    const seed = await openBoardSession(dir, { source: "seed" });
    let id1 = null;
    let id2 = null;
    try {
      id1 = await seed.api.addObject("StrokeObject", {
        position: { x: 10, y: 10 },
        data: { ...STROKE_DATA },
      });
      id2 = await seed.api.addObject("StrokeObject", {
        position: { x: 900, y: 700 },
        data: { ...STROKE_DATA },
      });
      await seed.flush();
    } finally {
      await seed.close();
    }

    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "a5-pin",
      source: "daemon-a5",
      residentChunks: 1,
    });
    const client = await connectDaemonByPath(dir);
    try {
      await client.api.queryObject(id1);
      await client.api.addActiveObjects([id1], { choice: "hold" });
      await client.api.queryObject(id2);
      expect(daemon.residencyStats().pinnedChunks).toBeGreaterThanOrEqual(1);
      expect(daemon.residencyStats().fullChunks).toBeGreaterThan(1);
      expect((await client.api.queryObject(id1)).id).toBe(id1);

      await client.api.discardActiveObjects([id1]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await client.api.queryObject(id2);
      expect(daemon.residencyStats().fullChunks).toBe(1);
    } finally {
      client.close();
      await daemon.close();
      await cleanup();
    }
  }, 30000);

  test("部分驻留下删除、撤销与修改跨区块可回读", async () => {
    const { dir, cleanup } = await tempBoard();
    const seed = await openBoardSession(dir, { source: "seed" });
    let id1 = null;
    let id2 = null;
    try {
      id1 = await seed.api.addObject("StrokeObject", {
        position: { x: 10, y: 10 },
        data: { ...STROKE_DATA },
      });
      id2 = await seed.api.addObject("StrokeObject", {
        position: { x: 900, y: 700 },
        data: { ...STROKE_DATA },
      });
      await seed.flush();
    } finally {
      await seed.close();
    }

    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "a5-edit",
      source: "daemon-a5",
      residentChunks: 1,
    });
    const client = await connectDaemonByPath(dir);
    try {
      await client.api.queryObject(id1);
      await client.api.deleteObjects([id2]);
      let list = await client.api.queryObjectList();
      expect(list.trash).toContain(id2);
      expect(list.objects.map((o) => o.id)).not.toContain(id2);

      await client.api.undo();
      list = await client.api.queryObjectList();
      expect(list.objects.map((o) => o.id).sort()).toEqual([id1, id2].sort());
      expect(list.trash).toEqual([]);
      expect((await client.api.queryObject(id1)).id).toBe(id1);

      await client.api.addActiveObjects([id1]);
      await client.api.modifyObject(id1, { position: { x: 20, y: 20 } });
      await client.api.commitObjects([id1]);
      expect((await client.api.queryObject(id1)).position).toEqual({
        x: 20,
        y: 20,
      });
    } finally {
      client.close();
      await daemon.close();
      await cleanup();
    }
  }, 30000);

  test("CLI daemon start 在 GUI owner 下进入 proxy", async () => {
    const { dir, cleanup } = await tempBoard();
    const token = "owner-proxy-cli-token";
    const fake = await createFakeOwnerServer(token);
    const claim = {
      ownerId: "gui-owner-cli",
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
    const run = (argv) =>
      execFileAsync(process.execPath, [CLI_PATH, ...argv], {
        env: process.env,
      });
    try {
      await claimBoard(dir, claim);
      const { stdout } = await run([
        "daemon",
        "start",
        "--name",
        "proxy-cli",
        "--path",
        dir,
      ]);
      expect(stdout).toContain("proxy-cli");

      const status = JSON.parse(
        (await run(["daemon", "status", "--name", "proxy-cli", "--json"])).stdout,
      );
      expect(status.mode).toBe("proxy");

      await run(["daemon", "stop", "--name", "proxy-cli"]);
      expect((await readOwnerClaim(dir))?.ownerId).toBe("gui-owner-cli");
    } finally {
      await run(["daemon", "stop", "--name", "proxy-cli"]).catch(() => {});
      await releaseOwnerClaim(dir, claim.ownerId).catch(() => {});
      fake.server.close();
      await cleanup();
    }
  }, 30000);

describe("daemon 身份持久化", () => {
  test("首启生成 daemon-* 身份并写入身份映射文件", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "id-first",
    });
    try {
      expect(daemon.source).toMatch(/^daemon-[0-9a-z]{4}$/);
      const text = await fs.readFile(daemonIdentityFile("id-first"), "utf-8");
      expect(JSON.parse(text).source).toBe(daemon.source);
    } finally {
      await daemon.close();
      await cleanup();
    }
  });

  test("停止后重启同名 daemon 身份不变（stop 删注册表条目不影响身份映射）", async () => {
    const { dir, cleanup } = await tempBoard();
    const first = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "id-stable",
    });
    const firstSource = first.source;
    await first.close();
    const second = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "id-stable",
    });
    try {
      expect(second.source).toBe(firstSource);
    } finally {
      await second.close();
      await cleanup();
    }
  });

  test("不同 name 分配不同身份", async () => {
    const { dir: dirA, cleanup: cleanupA } = await tempBoard();
    const { dir: dirB, cleanup: cleanupB } = await tempBoard();
    const daemonA = await startBoardDaemon({
      rootPath: dirA,
      exitOnZero: false,
      name: "id-distinct-a",
    });
    const daemonB = await startBoardDaemon({
      rootPath: dirB,
      exitOnZero: false,
      name: "id-distinct-b",
    });
    try {
      expect(daemonA.source).not.toBe(daemonB.source);
    } finally {
      await daemonA.close();
      await daemonB.close();
      await cleanupA();
      await cleanupB();
    }
  });

  test("显式 source 优先于身份映射", async () => {
    const { dir, cleanup } = await tempBoard();
    const daemon = await startBoardDaemon({
      rootPath: dir,
      exitOnZero: false,
      name: "id-explicit",
      source: "explicit-src",
    });
    try {
      expect(daemon.source).toBe("explicit-src");
    } finally {
      await daemon.close();
      await cleanup();
    }
  });
});

describe("daemon 错误消息国际化", () => {
  test("startBoardDaemon 与 owner claim 的错误使用当前语言", async () => {
    const previousLocale = getLocale();
    initI18n({ HWB_LANG: "en_US" });
    try {
      await expect(
        startBoardDaemon({
          name: "i18n-test",
          rootPath: "/tmp/i18n-test",
          residentChunks: 0,
        }),
      ).rejects.toThrow("Resident chunk count must be a positive integer.");
      await expect(claimBoard("/tmp/i18n-test", {})).rejects.toThrow(
        "Invalid owner claim.",
      );
    } finally {
      initI18n({ HWB_LANG: previousLocale });
    }
  });
});

describe("daemon 双向交接（反向让权与自动接回）", () => {
  test("owner 态 daemon 收到 daemon-handover 后 flush 落盘、释放 claim 并退为 proxy，GUI 退出后再自动接回", async () => {
    const { dir, cleanup } = await tempBoard();
    const token = "reverse-handover-token";
    const fake = await createFakeOwnerServer(token);
    const guiClaim = {
      ownerId: "gui-owner-reverse-handover",
      pid: process.pid,
      source: "gui-rh",
      boardId: null,
      transport: {
        kind: "gui",
        host: "127.0.0.1",
        port: fake.port,
        token,
      },
      claimedAt: new Date().toISOString(),
    };
    let daemon = null;
    let client = null;
    try {
      daemon = await startBoardDaemon({
        rootPath: dir,
        exitOnZero: false,
        name: "reverse-handover",
        source: "daemon-rh",
        handoverPollMs: 50,
      });
      expect(daemon.mode).toBe("owner");

      // 先经 daemon 写入一个对象，验证让权前会完整 flush 落盘
      client = await connectDaemonByPath(dir);
      const id = await client.api.addObject("StrokeObject", {
        data: { ...STROKE_DATA },
      });
      client.close();
      client = null;

      // 模拟 GUI 启动前发 daemon-handover 请求
      const handoverRes = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ id: 1, route: "daemon-handover", params: { graceMs: 1000 } }));
        });
        ws.addEventListener("message", (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.id === 1) {
            ws.close();
            resolve(msg);
          }
        });
        ws.addEventListener("error", reject);
      });
      expect(handoverRes.ok).toBe(true);
      expect(handoverRes.result).toEqual({ yielded: true, mode: "proxy" });
      expect(daemon.mode).toBe("proxy");
      expect(await readOwnerClaim(dir)).toBeNull();

      // 模拟 GUI 读盘验证对象已落盘，并认领 GUI owner
      const checkSession = await openBoardSession(dir, { source: "gui-rh", writeMeta: false });
      try {
        expect(checkSession.api.queryObjectList().objects.some((o) => o.id === id)).toBe(true);
      } finally {
        await checkSession.close();
      }
      await claimBoard(dir, guiClaim);

      // GUI 退出并释放 claim 后，daemon 经轮询自动接管回 owner
      for (const ws of fake.server.clients) ws.terminate();
      fake.server.close();
      await releaseOwnerClaim(dir, guiClaim.ownerId);

      await waitFor(
        async () => daemon.mode === "owner" && (await readEntry("reverse-handover"))?.mode === "owner",
        5000,
      );
      expect(daemon.mode).toBe("owner");
    } finally {
      client?.close();
      await daemon?.close();
      fake.server.close();
      await releaseOwnerClaim(dir, guiClaim.ownerId).catch(() => {});
      await cleanup();
    }
  }, 15000);
});
