/**
 * @file Core Worker 持久化接线测试
 * @description 验证 worker 持久化装配：GUI 直接落盘、owner claim 生命周期、重开恢复与 owner RPC 分发。
 * @module host/tests/core-worker-persistence.test
 * @author Zhou Chenyu
 */

import { CoreWorkerRuntime } from "../core-worker.js";
import { createMemoryDriver } from "../../io/driver/memory.js";
import { installNoopOffscreenCanvas } from "../../test-support/noop-canvas.js";

/**
 * 测试用假 Worker 宿主（io-invoke 由内存驱动模拟的"Rust 侧"应答）
 * @class
 */
class FakeWorkerHost {
  /**
   * 已发送消息列表
   * @type {Array<Object>}
   */
  postedMessages;

  /**
   * 事件监听器表
   * @type {Map<string, Set<Function>>}
   */
  listeners;

  /**
   * @constructor
   */
  constructor() {
    this.postedMessages = [];
    this.listeners = new Map();
  }

  /**
   * 注册事件监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   * @returns {void}
   */
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type).add(handler);
  }

  /**
   * 注销事件监听器
   * @param {string} type - 事件类型
   * @param {Function} handler - 监听器
   * @returns {void}
   */
  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  /**
   * 发送消息
   * @param {Object} message - 消息体
   * @returns {void}
   */
  postMessage(message) {
    this.postedMessages.push(message);
  }

  /**
   * 向宿主注入一条消息
   * @param {Object} message - 要注入的消息
   * @returns {void}
   */
  emit(message) {
    for (const handler of this.listeners.get("message") ?? []) {
      handler({ data: message });
    }
  }
}

/**
 * 创建内存文件系统模拟的 Rust command 处理器
 * @param {{ failStartOwnerRpc?: boolean }} [options={}] - 选项
 * @returns {{ handler: (command: string, args: Object) => Promise<*>, driver: Object, calls: string[], reads: string[] }} 处理器、驱动、调用记录与读取路径记录
 */
function createMemoryCommandHandler({ failStartOwnerRpc = false } = {}) {
  const driver = createMemoryDriver({ rootId: "mem" });
  const calls = [];
  const reads = [];
  const handler = async (command, args) => {
    calls.push(command);
    switch (command) {
      case "safe_io_register_root":
        // Rust 侧返回纯字符串 root_id（与真实 command 行为一致）
        return "mem";
      case "safe_io_unregister_root":
        return true;
      case "safe_io_fs_read":
        reads.push(args.relPath);
        return driver.read(args.rootId, args.relPath);
      case "safe_io_fs_write":
        return driver.write(args.rootId, args.relPath, args.content);
      case "safe_io_fs_ls":
        return driver.ls(args.rootId, args.relPath);
      case "safe_io_fs_stat":
        return driver.stat(args.rootId, args.relPath);
      case "safe_io_fs_exists":
        return driver.exists(args.rootId, args.relPath);
      case "safe_io_fs_rm":
        return driver.rm(args.rootId, args.relPath);
      case "safe_io_fs_mv":
        return driver.mv(args.rootId, args.srcRel, args.destRel);
      case "safe_io_fs_mkdir":
        return driver.mkdir(args.rootId, args.relPath);
      case "start_owner_rpc":
        if (failStartOwnerRpc) {
          throw new Error("owner RPC 启动失败");
        }
        return {
          ownerId: "test-owner",
          host: "127.0.0.1",
          port: 1,
          token: "test-token",
        };
      case "stop_owner_rpc":
        return true;
      default:
        throw new Error(`unknown command ${command}`);
    }
  };
  return { handler, driver, calls, reads };
}

/** RPC 消息序号 */
let msgSeq = 0;

/**
 * 泵送一条 io-invoke 消息
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @returns {Promise<void>}
 */
async function pumpIoOnce(host, handler) {
  for (const message of host.postedMessages) {
    if (message.type !== "io-invoke" || message.__handled) continue;
    message.__handled = true;
    try {
      const result = await handler(message.command, message.args);
      host.emit({ type: "io-response", msgId: message.msgId, ok: true, result });
    } catch (error) {
      host.emit({
        type: "io-response",
        msgId: message.msgId,
        ok: false,
        error: String(error?.message ?? error),
      });
    }
  }
}

/**
 * 发送 RPC 并等待响应（期间泵送全部 io-invoke 转发）
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @param {string} method - RPC 方法名
 * @param {Object} [params] - RPC 参数
 * @returns {Promise<*>} RPC 结果
 */
async function rpcCall(host, handler, method, params = {}) {
  const msgId = `t-${++msgSeq}`;
  host.emit({ type: "rpc", msgId, method, params });
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await pumpIoOnce(host, handler);
    const response = host.postedMessages.find(
      (m) => m.type === "rpc-response" && m.msgId === msgId,
    );
    if (response) {
      if (response.error) throw new Error(response.error.message);
      return response.result;
    }
  }
  throw new Error(`rpc ${method} 超时`);
}

/**
 * 发送 owner RPC 请求并等待响应
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @param {string} requestId - 请求 id
 * @param {string} route - route 名
 * @param {Object} [params] - 参数
 * @param {string} [source] - 调用方 source
 * @returns {Promise<Object>} worker 响应
 */
async function ownerRpcCall(
  host,
  handler,
  requestId,
  route,
  params = {},
  source,
) {
  host.emit({ type: "owner-rpc-request", requestId, route, params, source });
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await pumpIoOnce(host, handler);
    const response = host.postedMessages.find(
      (m) => m.type === "owner-rpc-response" && m.requestId === requestId,
    );
    if (response) return response;
  }
  throw new Error(`owner rpc ${route} 超时`);
}

/**
 * 泵送 worker 的 io-invoke 转发直到静止
 * @description
 * journaler 的落盘由微任务合批触发，单次泵送返回时可能还有新消息尚未入队；
 * 连续两轮（中间让出一个宏任务）都没有未处理消息才判定静止。
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @param {number} [timeoutMs=4000] - 超时毫秒数
 * @returns {Promise<void>}
 */
async function drainIo(host, handler, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let quietPasses = 0;
  while (Date.now() < deadline) {
    const pending = host.postedMessages.filter(
      (m) => m.type === "io-invoke" && !m.__handled,
    ).length;
    if (pending === 0) {
      quietPasses += 1;
      if (quietPasses >= 2) return;
    } else {
      quietPasses = 0;
    }
    await pumpIoOnce(host, handler);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const pending = host.postedMessages.filter(
    (m) => m.type === "io-invoke" && !m.__handled,
  ).length;
  throw new Error(`io 排空超时（仍有 ${pending} 条未处理）`);
}

/**
 * 边泵送 IO 边等待条件成立
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @param {Function} probe - 条件探测函数
 * @param {string} label - 超时错误中的条件描述
 * @param {number} [timeoutMs=4000] - 超时毫秒数
 * @returns {Promise<void>}
 */
async function pumpUntil(host, handler, probe, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await pumpIoOnce(host, handler);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (await probe()) return;
  }
  throw new Error(`${label} 超时`);
}

/**
 * 销毁 runtime 并泵送其 io-invoke（stop_owner_rpc）
 * @param {CoreWorkerRuntime} runtime - 运行时
 * @param {FakeWorkerHost} host - 假宿主
 * @param {(command: string, args: Object) => Promise<*>} handler - Rust command 处理器
 * @returns {Promise<void>}
 */
async function destroyRuntime(runtime, host, handler) {
  let settled = false;
  const done = runtime.destroyBoard().finally(() => {
    settled = true;
  });
  done.catch(() => { });
  await pumpUntil(host, handler, () => settled, "destroyBoard 完成");
  await done;
}

/**
 * 创建一笔静态笔画
 * @param {FakeWorkerHost} host - 假宿主
 * @param {Function} handler - Rust command 处理器
 * @param {string} id - 对象 id
 * @returns {Promise<void>}
 */
async function createStroke(host, handler, id) {
  await rpcCall(host, handler, "createObject", {
    type: "StrokeObject",
    props: {
      id,
      position: { x: 0, y: 0 },
      property: { width: 2 },
      data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
    },
  });
  await rpcCall(host, handler, "commitObjects", { objectIds: [id] });
}

/**
 * 装配持久化模式的 runtime
 * @param {{ failStartOwnerRpc?: boolean }} [options={}] - 选项
 * @returns {Promise<Object>} 测试上下文
 */
async function setup(options = {}) {
  const host = new FakeWorkerHost();
  const runtime = new CoreWorkerRuntime(host);
  runtime.start();
  const { handler, driver, calls, reads } = createMemoryCommandHandler(options);
  await rpcCall(host, handler, "createBoard", {
    width: 800,
    height: 600,
    rootPath: "/boards/demo",
    source: "demo",
  });
  return { host, runtime, handler, driver, calls, reads };
}

describe("CoreWorker 持久化接线", () => {
  test("rootPath 有效时 GUI 直接落盘并 claim owner RPC", async () => {
    const { host, runtime, handler, driver, calls } = await setup();
    try {
      await createStroke(host, handler, "demo/1");
      await drainIo(host, handler);

      const seg = await driver.read("mem", "hit/logs/demo/seg-000000.jsonl");
      const meta = await driver.read("mem", "hit/meta/demo.json");
      const record = JSON.parse(seg.trim().split("\n")[0]);
      const hash = record.payload.ref.hash;
      const blob = await driver.read("mem", `hit/blobs/${hash.slice(0, 2)}/${hash}.json`);
      expect(blob).toContain('"demo/1"');
      expect(seg).toContain('"demo/op-1"');
      expect(typeof meta).toBe("string");
      expect(calls).toContain("start_owner_rpc");
    } finally {
      await destroyRuntime(runtime, host, handler);
    }
    expect(calls).toContain("stop_owner_rpc");
  });

  test("重开后从盘恢复对象", async () => {
    const first = await setup();
    await createStroke(first.host, first.handler, "demo/1");
    await drainIo(first.host, first.handler);
    await destroyRuntime(first.runtime, first.host, first.handler);

    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    try {
      await rpcCall(host, first.handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/demo",
        source: "demo",
      });
      const list = await rpcCall(host, first.handler, "queryObjectList");
      expect(list.objects.map((obj) => obj.id)).toContain("demo/1");
    } finally {
      await destroyRuntime(runtime, host, first.handler);
    }
  });

  test("懒加载开板不读对象文件，首次清单与类型查询走区块元数据", async () => {
    const first = await setup();
    await createStroke(first.host, first.handler, "demo/1");
    await drainIo(first.host, first.handler);
    await destroyRuntime(first.runtime, first.host, first.handler);

    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    try {
      first.reads.length = 0;
      await rpcCall(host, first.handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/demo",
        source: "demo",
      });
      expect(
        first.reads.filter((relPath) => relPath.startsWith("hit/blobs/")),
      ).toEqual([]);

      const list = await rpcCall(host, first.handler, "queryObjectList");
      expect(list.objects).toEqual([
        { id: "demo/1", type: "StrokeObject" },
      ]);
      expect(
        first.reads.filter((relPath) => relPath.startsWith("hit/blobs/")),
      ).toEqual([]);

      const info = await rpcCall(host, first.handler, "queryBoardInfo");
      expect(info.objects).toBe(1);

      const data = await rpcCall(host, first.handler, "queryObject", {
        objectId: "demo/1",
      });
      expect(data.data.points).toHaveLength(2);
      expect(
        first.reads.some((relPath) => relPath.startsWith("hit/blobs/")),
      ).toBe(true);
    } finally {
      await destroyRuntime(runtime, host, first.handler);
    }
  });

  test("rootPath 重开按默认 main 清理异组快照且保持懒加载", async () => {
    const first = await setup();
    await createStroke(first.host, first.handler, "demo/main");
    await rpcCall(first.host, first.handler, "createGroup");
    await createStroke(first.host, first.handler, "demo/free");
    await drainIo(first.host, first.handler);
    await destroyRuntime(first.runtime, first.host, first.handler);

    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    try {
      first.reads.length = 0;
      await rpcCall(host, first.handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/demo",
        source: "demo",
      });
      const info = await rpcCall(host, first.handler, "queryBoardInfo");
      expect(info).toMatchObject({ groupId: "main", objects: 1, trash: 0 });
      const list = await rpcCall(host, first.handler, "queryObjectList");
      expect(list.objects.map((object) => object.id)).toEqual(["demo/main"]);
      expect(first.reads.filter((path) => path.startsWith("hit/blobs/"))).toEqual([]);

      const restored = await rpcCall(host, first.handler, "queryObject", {
        objectId: "demo/main",
      });
      expect(restored.id).toBe("demo/main");
      expect(first.reads.some((path) => path.startsWith("hit/blobs/"))).toBe(true);
    } finally {
      await destroyRuntime(runtime, host, first.handler);
    }
  });

  test("rootPath 重开保留未提交创建和修改", async () => {
    const first = await setup();
    await createStroke(first.host, first.handler, "demo/committed");
    await rpcCall(first.host, first.handler, "createObject", {
      type: "StrokeObject",
      props: {
        id: "demo/draft",
        position: { x: 0, y: 0 },
        property: { width: 2 },
        data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
      },
    });
    await rpcCall(first.host, first.handler, "addActiveObjects", {
      objectIds: ["demo/committed"],
    });
    await rpcCall(first.host, first.handler, "modifyObject", {
      objectId: "demo/committed",
      patch: { position: { x: 99, y: 0 } },
    });
    await drainIo(first.host, first.handler);
    await destroyRuntime(first.runtime, first.host, first.handler);

    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    try {
      await rpcCall(host, first.handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/demo",
        source: "demo",
      });
      expect((await rpcCall(host, first.handler, "queryObject", {
        objectId: "demo/draft",
      })).id).toBe("demo/draft");
      expect((await rpcCall(host, first.handler, "queryObject", {
        objectId: "demo/committed",
      })).position.x).toBe(99);
    } finally {
      await destroyRuntime(runtime, host, first.handler);
    }
  });

  test("创建视口后按可视区块加载对象文件", async () => {
    const first = await setup();
    await createStroke(first.host, first.handler, "demo/1");
    await drainIo(first.host, first.handler);
    await destroyRuntime(first.runtime, first.host, first.handler);

    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    const restoreOffscreenCanvas = installNoopOffscreenCanvas();
    try {
      await rpcCall(host, first.handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/demo",
        source: "demo",
      });
      first.reads.length = 0;

      await rpcCall(host, first.handler, "createViewport", {
        options: { viewportId: "main", width: 400, height: 300 },
      });
      host.emit({
        type: "viewport-change",
        viewportId: "main",
        origin: { x: 0, y: 0 },
        zoom: 1,
        viewportSize: { width: 400, height: 300 },
      });

      await pumpUntil(
        host,
        first.handler,
        () =>
          first.reads.some((relPath) => relPath.startsWith("hit/blobs/")),
        "区块对象载入",
      );
    } finally {
      await destroyRuntime(runtime, host, first.handler);
      restoreOffscreenCanvas();
    }
  });

  test("owner RPC 请求经 worker 分发，写路由在响应前 flush", async () => {
    const { host, handler, runtime, driver } = await setup();
    try {
      const response = await ownerRpcCall(host, handler, "r1", "addObject", {
        type: "StrokeObject",
        props: {
          id: "demo/2",
          position: { x: 0, y: 0 },
          property: { width: 2 },
          data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
        },
      });
      expect(response.ok).toBe(true);
      expect(typeof response.result).toBe("string");
      const seg = await driver.read("mem", "hit/logs/demo/seg-000000.jsonl");
      const record = JSON.parse(seg.trim().split("\n")[0]);
      const hash = record.payload.ref.hash;
      const blob = await driver.read(
        "mem",
        `hit/blobs/${hash.slice(0, 2)}/${hash}.json`,
      );
      expect(blob).toContain(response.result);

      const unknown = await ownerRpcCall(host, handler, "r2", "nope");
      expect(unknown.ok).toBe(false);
      expect(unknown.error).toContain("未知 route");
    } finally {
      await destroyRuntime(runtime, host, handler);
    }
  });

  test("owner RPC 按请求 source 执行并保留 per-source 撤销", async () => {
    const { host, handler, runtime } = await setup();
    try {
      const ownerObjectId = await rpcCall(host, handler, "addObject", {
        type: "StrokeObject",
        props: {
          position: { x: 0, y: 0 },
          property: { width: 2 },
          data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
        },
      });
      expect(ownerObjectId).toMatch(/^demo\//);

      const cliAdd = await ownerRpcCall(
        host,
        handler,
        "r1",
        "addObject",
        {
          type: "StrokeObject",
          props: {
            position: { x: 20, y: 0 },
            property: { width: 2 },
            data: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
          },
        },
        "cli-1",
      );
      expect(cliAdd.ok).toBe(true);
      expect(cliAdd.result).toMatch(/^cli-1\//);

      const ops = await ownerRpcCall(
        host,
        handler,
        "r2",
        "queryOperations",
        {},
        "cli-1",
      );
      expect(ops.ok).toBe(true);
      expect(ops.result.some((record) => record.source === "cli-1")).toBe(true);

      const undo = await ownerRpcCall(host, handler, "r3", "undo", {}, "cli-1");
      expect(undo.ok).toBe(true);
      const list = await ownerRpcCall(
        host,
        handler,
        "r4",
        "queryObjectList",
        {},
        "cli-1",
      );
      const ids = list.result.objects.map((obj) => obj.id);
      expect(ids).toContain(ownerObjectId);
      expect(ids).not.toContain(cliAdd.result);
    } finally {
      await destroyRuntime(runtime, host, handler);
    }
  });

  test("owner RPC 启动失败时不降级开板", async () => {
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    const { handler } = createMemoryCommandHandler({ failStartOwnerRpc: true });
    await expect(
      rpcCall(host, handler, "createBoard", {
        width: 800,
        height: 600,
        rootPath: "/boards/fail",
        source: "demo",
      }),
    ).rejects.toThrow("owner RPC 启动失败");
  });

  test("rootPath 缺省保持内存模式（无 io 转发）", async () => {
    const host = new FakeWorkerHost();
    const runtime = new CoreWorkerRuntime(host);
    runtime.start();
    const { handler } = createMemoryCommandHandler();

    await rpcCall(host, handler, "createBoard", { width: 800, height: 600 });
    await createStroke(host, handler, "demo/1");
    await new Promise((resolve) => setTimeout(resolve, 20));

    const ioInvokes = host.postedMessages.filter((m) => m.type === "io-invoke");
    expect(ioInvokes).toHaveLength(0);
  });

  test("销毁时先 flush 落盘再释放 owner claim", async () => {
    const { host, runtime, handler, driver, calls } = await setup();
    await createStroke(host, handler, "demo/1");

    await destroyRuntime(runtime, host, handler);

    const stopIndex = calls.indexOf("stop_owner_rpc");
    const lastWriteIndex = calls.lastIndexOf("safe_io_fs_write");
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(lastWriteIndex).toBeGreaterThanOrEqual(0);
    expect(stopIndex).toBeGreaterThan(lastWriteIndex);
    // claim 释放前对象快照已完整落盘
    const seg = await driver.read("mem", "hit/logs/demo/seg-000000.jsonl");
    const hash = JSON.parse(seg.trim().split("\n")[0]).payload.ref.hash;
    expect(await driver.read("mem", `hit/blobs/${hash.slice(0, 2)}/${hash}.json`)).toContain("demo/1");
  });

  test("销毁期间 owner RPC 直接拒绝", async () => {
    const { host, runtime, handler } = await setup();
    const destroyed = runtime.destroyBoard();
    let settled = false;
    const tracked = destroyed.finally(() => {
      settled = true;
    });
    tracked.catch(() => { });
    host.emit({
      type: "owner-rpc-request",
      requestId: "closing-1",
      route: "queryBoardInfo",
      params: {},
    });
    await pumpUntil(host, handler, () => settled, "destroyBoard 完成");
    await tracked;

    const response = host.postedMessages.find(
      (m) => m.type === "owner-rpc-response" && m.requestId === "closing-1",
    );
    expect(response).toMatchObject({ ok: false, error: "owner 正在关闭" });
    expect(
      host.postedMessages.find(
        (m) => m.type === "owner-rpc-response" && m.requestId === "closing-1" && m.ok,
      ),
    ).toBeUndefined();
  });
});
