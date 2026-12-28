import { jest } from "@jest/globals";
import {
  DevicesDAG,
  DevicesDAGNode,
  DevicesDAGEdge,
  createSubDAG,
  traceToString,
  profileFromTrace,
} from "../../index.js";
import { SignalPacket } from "../signal.js";
import { logBus } from "../../../../kernel/utils/log/log-bus.js";

// DevicesDAG 核心测试

describe("DevicesDAG", () => {
  describe("基本节点管理", () => {
    test("构造后应存在唯一根节点 /", () => {
      const dag = new DevicesDAG();
      const root = dag.getNode("/");
      expect(root).toBeInstanceOf(DevicesDAGNode);
      expect(root.id).toBe(0);
      expect(root.semantics).toEqual({ root: true });
    });

    test("getNode('/') 应返回根节点", () => {
      const dag = new DevicesDAG();
      expect(dag.getNode("/").id).toBe(0);
    });

    test("getNode 对不存在的路径应返回 undefined", () => {
      const dag = new DevicesDAG();
      expect(dag.getNode("/nonexistent")).toBeUndefined();
    });
  });

  describe("ensureNode", () => {
    test("ensureNode 应自动创建缺失路径上的边和节点", () => {
      const dag = new DevicesDAG();
      const node = dag.ensureNode("/mouse/primary");

      expect(node).toBeInstanceOf(DevicesDAGNode);
      expect(node.id).toBeGreaterThan(0);

      // 验证路径可解析
      expect(dag.getNode("/mouse")).toBeInstanceOf(DevicesDAGNode);
      expect(dag.getNode("/mouse/primary")).toBe(node);
    });

    test("ensureNode 对已存在路径应返回已有节点（幂等）", () => {
      const dag = new DevicesDAG();
      const a = dag.ensureNode("/a/b");
      const b = dag.ensureNode("/a/b");
      expect(a).toBe(b);
    });

    test("ensureNode('/') 应返回根节点", () => {
      const dag = new DevicesDAG();
      expect(dag.ensureNode("/")).toBe(dag.getNode("/"));
    });
  });

  describe("addEdge", () => {
    test("addEdge 应在两个节点之间创建有向边", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      const edge = dag.addEdge("/a", "to-b");

      expect(edge).toBeInstanceOf(DevicesDAGEdge);
      expect(edge.name).toBe("to-b");
      expect(dag.getNode("/a/to-b")).toBeInstanceOf(DevicesDAGNode);
    });

    test("addEdge 应支持指定目标路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.ensureNode("/b-target");
      dag.addEdge("/a", "to-b", "/b-target");

      expect(dag.getNode("/a/to-b")).toBe(dag.getNode("/b-target"));
    });

    test("addEdge 在同源节点下不允许边名重复", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.addEdge("/a", "dup");

      expect(() => dag.addEdge("/a", "dup")).toThrow(/already exists/);
    });

    test("addEdge 在不同源节点下允许相同边名", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.ensureNode("/b");
      dag.addEdge("/a", "same");
      dag.addEdge("/b", "same");

      expect(dag.getNode("/a/same")).toBeInstanceOf(DevicesDAGNode);
      expect(dag.getNode("/b/same")).toBeInstanceOf(DevicesDAGNode);
      expect(dag.getNode("/a/same")).not.toBe(dag.getNode("/b/same"));
    });
  });

  describe("DAG 特性", () => {
    test("一个节点可以有多条入边（DAG 核心特性）", () => {
      const dag = new DevicesDAG();
      const shared = dag.ensureNode("/shared");

      dag.addEdge("/", "route-a", "/shared");
      dag.addEdge("/", "route-b", "/shared");

      expect(dag.getNode("/route-a")).toBe(shared);
      expect(dag.getNode("/route-b")).toBe(shared);

      // ensureNode 已创建 "shared" 边（1条）+ addEdge 两条 = 3 条入边
      expect(shared.inEdges.size).toBe(3);

      // 不同源下可以有同名边指向同一节点
      dag.ensureNode("/other-src");
      dag.addEdge("/other-src", "to-shared", "/shared");
      expect(shared.inEdges.size).toBe(4);
    });
  });

  describe("removeEdge", () => {
    test("removeEdge 应移除边但保留仍有入边的目标节点", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/shared");
      dag.addEdge("/", "a", "/shared");
      dag.addEdge("/", "b", "/shared");

      expect(dag.removeEdge("/", "a")).toBe(true);
      expect(dag.getNode("/a")).toBeUndefined(); // 路径消失
      expect(dag.getNode("/b")).toBe(dag.getNode("/shared")); // 另一条路径仍在
      expect(dag.getNode("/shared")).toBeInstanceOf(DevicesDAGNode);
    });

    test("removeEdge 应递归清理失去最后入边的孤立下游子图", () => {
      const dag = new DevicesDAG();
      const leaf = dag.ensureNode("/a/b/c");
      const nodeB = dag.getNode("/a/b");
      const nodeA = dag.getNode("/a");

      // a 只有从根的一条入边
      expect(dag.removeEdge("/", "a")).toBe(true);

      // 整条链都应不可达
      expect(dag.getNode("/a")).toBeUndefined();
      expect(dag.getNode("/a/b")).toBeUndefined();
      expect(dag.getNode("/a/b/c")).toBeUndefined();

      // 节点表应清理
      expect(dag._nodes.has(nodeA.id)).toBe(false);
      expect(dag._nodes.has(nodeB.id)).toBe(false);
      expect(dag._nodes.has(leaf.id)).toBe(false);
    });

    test("removeEdge 不能移除不存在的边", () => {
      const dag = new DevicesDAG();
      expect(dag.removeEdge("/", "nope")).toBe(false);
    });

    test("removeEdge 清理孤立节点时应执行完整 umount 钩子链并注销 tool 实例", () => {
      const dag = new DevicesDAG();
      const mockTool = {
        createProcessor() {
          const fn = () => {};
          fn.dispose = jest.fn();
          return fn;
        },
        umount: jest.fn(),
      };
      dag.mountWorkflow("/dev/tool", mockTool);
      const processor = dag.getNode("/dev/tool").handler;

      expect(dag.removeEdge("/dev", "tool")).toBe(true);

      // 完整钩子链：processor.dispose → tool.umount
      expect(processor.dispose).toHaveBeenCalledTimes(1);
      expect(mockTool.umount).toHaveBeenCalledTimes(1);

      // 节点被移除、tool 实例已注销，可重新挂载到其他路径
      expect(dag.getNode("/dev/tool")).toBeUndefined();
      expect(() => dag.mountWorkflow("/dev2/tool", mockTool)).not.toThrow();
    });

    test("removeEdge 应将传入的 context 作为 services 透传给 umount 钩子", () => {
      const dag = new DevicesDAG();
      const seen = [];
      dag.configureNode("/a/b", {
        umount(ctx) {
          seen.push(ctx.services?.marker ?? null);
        },
      });

      dag.removeEdge("/a", "b", { marker: 42 });
      expect(seen).toEqual([42]);
    });

    test("removeEdge 对多入边共享节点应在最后一条入边移除时才执行 umount 钩子", () => {
      const dag = new DevicesDAG();
      const umount = jest.fn();
      dag.configureNode("/shared/tool", { umount });
      dag.addEdge("/", "x", "/shared/tool");

      dag.removeEdge("/", "x");
      expect(umount).not.toHaveBeenCalled();
      expect(dag.getNode("/shared/tool")).toBeInstanceOf(DevicesDAGNode);

      dag.removeEdge("/shared", "tool");
      expect(umount).toHaveBeenCalledTimes(1);
      expect(dag.getNode("/shared/tool")).toBeUndefined();
    });

    test("removeEdge 清理时 umount 钩子抛错不应中断清理", () => {
      const dag = new DevicesDAG();
      const mockTool = {
        createProcessor() {
          const fn = () => {};
          fn.dispose = jest.fn(() => {
            throw new Error("dispose boom");
          });
          return fn;
        },
        umount: jest.fn(() => {
          throw new Error("umount boom");
        }),
      };
      dag.mountWorkflow("/a/tool", mockTool);

      expect(() => dag.removeEdge("/a", "tool")).not.toThrow();
      expect(dag.getNode("/a/tool")).toBeUndefined();
      // tool 实例仍被注销，可重新挂载
      expect(() => dag.mountWorkflow("/b/tool", mockTool)).not.toThrow();
    });
  });

  describe("getNodeState / setNodeState", () => {
    test("getNodeState / setNodeState 应按路径读写节点状态", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");

      dag.setNodeState("/a", { count: 5, label: "test" });
      expect(dag.getNodeState("/a")).toEqual({ count: 5, label: "test" });
    });

    test("getNodeState / setNodeState 应按节点 id 读写", () => {
      const dag = new DevicesDAG();
      const node = dag.ensureNode("/x");
      dag.setNodeState(node.id, { flag: true });
      expect(dag.getNodeState(node.id)).toEqual({ flag: true });
    });

    test("getNodeState 对不存在节点返回空对象", () => {
      const dag = new DevicesDAG();
      expect(dag.getNodeState("/nowhere")).toEqual({});
      expect(dag.getNodeState(999)).toEqual({});
    });

    test("setNodeState 应返回写入后的状态快照", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/s");
      const result = dag.setNodeState("/s", { a: 1 });
      expect(result).toEqual({ a: 1 });
    });

    test("多路径到达同一节点时状态应共享", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/shared");
      dag.addEdge("/", "via-a", "/shared");
      dag.addEdge("/", "via-b", "/shared");

      dag.setNodeState("/via-a", { value: 42 });

      // 通过另一路径读取应看到相同状态
      expect(dag.getNodeState("/via-b")).toEqual({ value: 42 });
      expect(dag.getNodeState("/shared")).toEqual({ value: 42 });
    });
  });

  describe("configureNode", () => {
    test("configureNode 应更新节点 handler / semantics / defaultRoute / umount", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");

      const handler = () => {};
      const umount = () => {};

      dag.configureNode("/a", {
        handler,
        semantics: { prefix: true },
        defaultRoute: "next",
        umount,
      });

      const node = dag.getNode("/a");
      expect(node.handler).toBe(handler);
      expect(node.semantics).toEqual({ prefix: true });
      expect(node.defaultRoute).toBe("next");
      expect(node.umount).toBe(umount);
    });

    test("configureNode 传 null 可清空 handler 和 umount", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.configureNode("/a", { handler: () => {}, umount: () => {} });
      dag.configureNode("/a", { handler: null, umount: null });

      const node = dag.getNode("/a");
      expect(node.handler).toBeNull();
      expect(node.umount).toBeNull();
    });
  });

  describe("dispatch 基础行为", () => {
    test("dispatch 应沿路径逐段调用 handler", () => {
      const dag = new DevicesDAG();
      const calls = [];

      dag.ensureNode("/mouse/primary");
      dag.configureNode("/mouse", {
        handler(pkt, ctx) {
          calls.push({
            path: ctx.path,
            signals: pkt.signals.map((s) => s.type),
          });
        },
      });
      dag.configureNode("/mouse/primary", {
        handler(pkt, ctx) {
          calls.push({
            path: ctx.path,
            signals: pkt.signals.map((s) => s.type),
          });
        },
      });

      dag.dispatch({
        to: "/mouse/primary",
        signals: [{ type: "position", context: { value: { x: 1, y: 2 } } }],
      });

      expect(calls).toEqual([
        { path: "/mouse", signals: ["position"] },
        { path: "/mouse/primary", signals: ["position"] },
      ]);
    });

    test("dispatch 路径不存在时应静默终止", () => {
      const dag = new DevicesDAG();
      const handler = jest.fn();
      dag.ensureNode("/a");
      dag.configureNode("/a", { handler });

      // /a/b 不存在
      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "test" }] }),
      ).not.toThrow();
      // handler 在 /a 触发但找不到 b 边 → 终止
      expect(handler).toHaveBeenCalled();
    });

    test("dispatch 应沿 defaultRoute 继续当 handler 无输出时", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/default-leaf");
      dag.configureNode("/a", { defaultRoute: "default-leaf" });

      const leafCalls = [];
      dag.configureNode("/a/default-leaf", {
        handler(pkt, ctx) {
          leafCalls.push(ctx.path);
        },
      });

      dag.dispatch({ to: "/a", signals: [{ type: "go" }] });

      expect(leafCalls).toEqual(["/a/default-leaf"]);
    });

    test("dispatch depth 超限应抛错", () => {
      const dag = new DevicesDAG({ maxDispatchDepth: 2 });
      // 构造一条深度路径
      dag.ensureNode("/a/b/c/d");

      expect(() =>
        dag.dispatch({ to: "/a/b/c/d", signals: [{ type: "deep" }] }),
      ).toThrow(/depth exceeded/i);
    });
  });

  describe("dispatch 服务上下文", () => {
    test("节点声明的 services 键与上游冲突时应在装配期抛错", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/", {
        services: { layer: "a" },
      });

      // layer 在 "/" 层已声明，"/a" 层再声明同名键应在 configureNode 时抛错
      expect(() =>
        dag.configureNode("/a", {
          services: { layer: "b" },
        }),
      ).toThrow(/conflicts/);
      // 冲突的 services 未写入
      expect(dag.getNode("/a").services).toEqual({});
    });

    test("dispatch 应让下游 handler 读取路径上声明的 services", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        services: { injected: 42 },
      });
      const bServices = [];
      dag.configureNode("/a/b", {
        handler(_pkt, ctx) {
          bServices.push(ctx.services.injected);
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "test" }] });

      expect(bServices[0]).toBe(42);
    });

    test("节点声明的 services 应通过 context.services 下发", () => {
      const dag = new DevicesDAG();
      const viewport = { id: "vp-1" };
      const snapshots = [];

      dag.ensureNode("/a/b");
      dag.configureNode("/", {
        services: { board: { id: "board-1" } },
      });
      dag.configureNode("/a", {
        services: { viewport },
      });
      dag.configureNode("/a/b", {
        handler(_pkt, ctx) {
          snapshots.push({
            services: { ...ctx.services },
          });
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "test" }] });

      expect(snapshots[0].services).toEqual({
        board: { id: "board-1" },
        viewport,
      });
    });

    test("getServiceContext 应聚合路径上的静态 services", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/", {
        services: { board: { id: "board-1" } },
      });
      dag.configureNode("/a", {
        services: { viewport: { id: "vp-1" } },
      });

      const serviceContext = dag.getServiceContext("/a/b");

      expect(serviceContext).toEqual({
        board: { id: "board-1" },
        viewport: { id: "vp-1" },
      });
    });
  });

  describe("服务上下文装配期预检", () => {
    test("configureNode 冲突时清理本次新建的节点链", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/", { services: { layer: "a" } });

      expect(() =>
        dag.configureNode("/new/path", { services: { layer: "b" } }),
      ).toThrow(/conflicts/);
      // 新建节点链被清理
      expect(dag.getNode("/new")).toBeUndefined();
      expect(dag.getNode("/new/path")).toBeUndefined();
    });

    test("configureNode 冲突时既有节点的原 services 不变，其余字段修改保留", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/", { services: { layer: "a" } });
      dag.configureNode("/a", { services: { own: 1 } });
      const handler = () => {};

      expect(() =>
        dag.configureNode("/a", {
          handler,
          services: { layer: "b" },
        }),
      ).toThrow(/conflicts/);

      const node = dag.getNode("/a");
      // services 恢复原值，handler 修改保留
      expect(node.services).toEqual({ own: 1 });
      expect(node.handler).toBe(handler);
    });

    test("下游声明与上游冲突时同样拦截（沿可达方向）", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/a/b/c", { services: { deep: 1 } });

      // 在下游已声明 deep 的情况下，上游再声明同名键应抛错
      expect(() => dag.configureNode("/a", { services: { deep: 2 } })).toThrow(
        /conflicts/,
      );
    });

    test("mount 合并 services 冲突应抛错", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/", { services: { shared: 1 } });

      expect(() =>
        dag.mount("/a", null, { services: { shared: 2 } }),
      ).toThrow(/conflicts/);
      expect(dag.getNode("/a")).toBeUndefined();
    });

    test("addEdge 形成的新入边路径引入冲突时应抛错且断边回滚", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/dev", { services: { svc: 1 } });
      dag.configureNode("/wf/tool", { services: { svc: 2 } });

      expect(() => dag.addEdge("/dev", "default", "/wf/tool")).toThrow(
        /conflicts/,
      );
      // 边未建立
      expect(dag.getNode("/dev").outEdges.has("default")).toBe(false);
    });

    test("多入边节点：无冲突的入边路径可建立，引入冲突的入边被拒", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/src-a", { services: { a: 1 } });
      dag.configureNode("/src-b", { services: { shared: 1 } });
      dag.configureNode("/sink", { services: { shared: 2 } });

      // A 路径无冲突
      expect(() => dag.addEdge("/src-a", "to", "/sink")).not.toThrow();
      // B 路径有冲突（src-b.shared → sink.shared）
      expect(() => dag.addEdge("/src-b", "to", "/sink")).toThrow(/conflicts/);
      // A 路径仍然完好
      expect(dag.getNode("/src-a").outEdges.has("to")).toBe(true);
    });

    test("mountSubDAG 子图 services 与挂载点上游冲突时应抛错且回滚", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/vp", { services: { viewport: {} } });
      const nodeCountBefore = dag._nodes.size;

      expect(() =>
        dag.mountSubDAG("/vp", {
          rootPath: "/sub",
          rootNodeId: 0,
          nodes: new Map([
            [0, { handler: null }],
            [1, { handler: null, services: { viewport: {} } }],
          ]),
          edges: [{ name: "child", fromNodeId: 0, toNodeId: 1 }],
        }),
      ).toThrow(/conflicts/);

      // 回滚：节点表无残留
      expect(dag._nodes.size).toBe(nodeCountBefore);
      expect(dag.getNode("/vp/sub")).toBeUndefined();
    });

    test("绕过装配 API 直接改 node.services 时 dispatch 仍抛出带前缀的错误", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/", { services: { layer: "a" } });
      dag.ensureNode("/a/b");
      // 绕过装配 API 直接写入冲突 services（模拟引擎 bug）
      dag.getNode("/a").services = { layer: "b" };

      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "test" }] }),
      ).toThrow(/\[DevicesDAG\].*already exists/);
    });
  });

  describe("dispatch 边缘行为", () => {
    test("handler 返回 stop 应终止分发", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        handler() {
          return { stop: true };
        },
      });
      const bHandler = jest.fn();
      dag.configureNode("/a/b", { handler: bHandler });

      dag.dispatch({ to: "/a/b", signals: [{ type: "test" }] });
      expect(bHandler).not.toHaveBeenCalled();
    });

    test("handler 返回 ctx.routeToChild 应覆盖下一段路由", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/x");
      dag.ensureNode("/a/y");
      dag.configureNode("/a", {
        handler(pkt, ctx) {
          return ctx.routeToChild("y", pkt.signals);
        },
      });
      const xHandler = jest.fn();
      const yHandler = jest.fn();
      dag.configureNode("/a/x", { handler: xHandler });
      dag.configureNode("/a/y", { handler: yHandler });

      dag.dispatch({ to: "/a/x", signals: [{ type: "test" }] });
      expect(xHandler).not.toHaveBeenCalled();
      expect(yHandler).toHaveBeenCalled();
    });

    test("handler 返回 ctx.forward 应在有 defaultRoute 时走默认出边、无 defaultRoute 时沿剩余路径续传", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b/c");
      dag.configureNode("/a", {
        handler(pkt, ctx) {
          return ctx.forward([{ type: "transformed" }]);
        },
      });
      dag.configureNode("/a/b", {
        defaultRoute: "c",
        handler(pkt, ctx) {
          return ctx.forward(pkt.signals);
        },
      });

      const received = [];
      dag.configureNode("/a/b/c", {
        handler(pkt) {
          received.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "raw" }] });
      expect(received).toEqual([["transformed"]]);
    });
  });

  describe("dispatch 多入边节点", () => {
    test("dispatch 沿一条路径到达多入边节点时 services 只沿该路径累积", () => {
      const dag = new DevicesDAG();
      // 构建两条路径到达同一个叶子节点
      // 路径 A: root --route-a--> interA --leaf--> shared-leaf
      // 路径 B: root --route-b--> interB --leaf--> shared-leaf
      dag.ensureNode("/route-a");
      dag.ensureNode("/route-b");
      const leaf = dag.ensureNode("/shared-leaf");
      dag.addEdge("/route-a", "leaf", "/shared-leaf");
      dag.addEdge("/route-b", "leaf", "/shared-leaf");

      dag.configureNode("/route-a", {
        services: { via: "route-a" },
      });
      dag.configureNode("/route-b", {
        services: { via: "route-b" },
      });

      const leafVias = [];
      dag.configureNode("/shared-leaf", {
        handler(_pkt, ctx) {
          leafVias.push(ctx.services.via);
        },
      });

      // 走 route-a
      dag.dispatch({ to: "/route-a/leaf", signals: [{ type: "t" }] });
      // 走 route-b
      dag.dispatch({ to: "/route-b/leaf", signals: [{ type: "t" }] });

      expect(leafVias).toEqual(["route-a", "route-b"]);
    });
  });

  describe("mount/umount Workflow", () => {
    test("mountWorkflow 应将 workflow 挂载到指定路径节点", () => {
      const dag = new DevicesDAG();
      const mockTool = {
        createProcessor() {
          const fn = (pkt, ctx) => {
            fn.lastPath = ctx.path;
          };
          fn.dispose = jest.fn();
          return fn;
        },
        umount: jest.fn(),
      };

      dag.mountWorkflow("/workflows/test-workflow", mockTool);
      const node = dag.getNode("/workflows/test-workflow");
      expect(node.handler).toBeInstanceOf(Function);
      expect(node.semantics.tool).toBe(true);

      dag.dispatch({
        to: "/workflows/test-workflow",
        signals: [{ type: "click" }],
      });
      expect(node.handler.lastPath).toBe("/workflows/test-workflow");
    });

    test("unmount 应执行卸载钩子并清理子图", () => {
      const dag = new DevicesDAG();
      const umountCalls = [];
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        umount(ctx) {
          umountCalls.push(ctx.path);
        },
      });

      dag.unmount("/a");

      expect(dag.getNode("/a")).toBeUndefined();
      expect(umountCalls).toEqual(["/a/b"]);
    });

    test("unmount 不能卸载根节点", () => {
      const dag = new DevicesDAG();
      dag.unmount("/");
      expect(dag.getNode("/")).toBeInstanceOf(DevicesDAGNode);
    });
  });

  describe("toString", () => {
    test("toString 应返回包含根节点的树状字符串", () => {
      const dag = new DevicesDAG();
      const str = dag.toString();
      expect(str).toContain("/");
      expect(str).toContain("#0");
    });

    test("toString 应包含已挂载节点和边", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/workflows/test-workflow");
      dag.configureNode("/workflows/test-workflow", {
        semantics: { tool: true },
      });

      const str = dag.toString();
      expect(str).toContain("workflows");
      expect(str).toContain("test-workflow");
      expect(str).toContain("[tool]");
    });

    test("toString 应显示 handler 和 defaultRoute 标注", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", { defaultRoute: "b" });
      dag.configureNode("/a/b", { handler: () => {} });

      const str = dag.toString();
      expect(str).toContain("[default=b]");
      expect(str).toContain("[handler]");
    });

    test("toString 应显示多入边节点的入边计数", () => {
      const dag = new DevicesDAG();
      const shared = dag.ensureNode("/shared");
      dag.addEdge("/", "route-a", "/shared");
      dag.addEdge("/", "route-b", "/shared");

      const str = dag.toString();
      expect(str).toContain("[in=3]"); // ensureNode 创建 1 条 + addEdge 2 条 = 3
    });
  });

  describe("分发边缘场景", () => {
    test("handler 返回多个 packet 时应通过 deferred routes 多路分发", () => {
      const dag = new DevicesDAG();
      // /a 分支到 /a/x 和 /a/y
      dag.ensureNode("/a/x");
      dag.ensureNode("/a/y");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              { to: "x", signals: [{ type: "to-x" }] },
              { to: "y", signals: [{ type: "to-y" }] },
            ],
          };
        },
      });

      const collected = [];
      dag.configureNode("/a/x", {
        handler(pkt) {
          collected.push({ path: "x", types: pkt.signals.map((s) => s.type) });
        },
      });
      dag.configureNode("/a/y", {
        handler(pkt) {
          collected.push({ path: "y", types: pkt.signals.map((s) => s.type) });
        },
      });

      dag.dispatch({ to: "/a", signals: [] });

      expect(collected).toHaveLength(2);
      expect(collected).toContainEqual({ path: "x", types: ["to-x"] });
      expect(collected).toContainEqual({ path: "y", types: ["to-y"] });
    });

    test("deferred route 中无 to 的 packet 应沿主包生效路径延迟分发", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/x");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              { to: "x", signals: [{ type: "primary" }] },
              { signals: [{ type: "no-to" }] }, // 无 to：沿主包生效路径（x）延迟分发
            ],
          };
        },
      });

      const calls = [];
      dag.configureNode("/a/x", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      expect(calls).toEqual([["primary"], ["no-to"]]);
    });

    test("主包无 to 且有剩余路径时应就地替换信号继续下传", () => {
      const dag = new DevicesDAG();
      let leafReceived = null;
      dag.configureNode("/a/b", {
        handler: () => ({ signals: [{ type: "transformed" }] }),
      });
      dag.configureNode("/a/b/c", {
        handler(pkt) {
          leafReceived = pkt.signals.map((s) => s.type);
          return { stop: true, packets: [] };
        },
      });

      dag.dispatch({ to: "/a/b/c", signals: [{ type: "original" }] });
      expect(leafReceived).toEqual(["transformed"]);
    });

    test("主包无 to 就地替换信号时应保畄原 packet.to 不变", () => {
      const dag = new DevicesDAG();
      let observedTo = null;
      dag.configureNode("/vp/mouse", {
        handler: (pkt) => ({ signals: pkt.signals }),
      });
      dag.configureNode("/vp/mouse/primary", {
        handler(pkt) {
          observedTo = pkt.to;
          return { stop: true, packets: [] };
        },
      });

      dag.dispatch({ to: "/vp/mouse/primary", signals: [{ type: "position" }] });
      expect(observedTo).toBe("/vp/mouse/primary");
    });

    test("主包无 to 时 defaultRoute 优先于剩余路径", () => {
      const dag = new DevicesDAG();
      const hits = [];
      dag.configureNode("/a", {
        defaultRoute: "d",
        handler: () => ({ signals: [{ type: "T" }] }),
      });
      dag.configureNode("/a/d", {
        handler(pkt) {
          hits.push(["d", pkt.signals[0].type]);
          return { stop: true, packets: [] };
        },
      });
      dag.configureNode("/a/c", {
        handler(pkt) {
          hits.push(["c", pkt.signals[0].type]);
          return { stop: true, packets: [] };
        },
      });

      dag.dispatch({ to: "/a/c", signals: [{ type: "X" }] });
      expect(hits).toEqual([["d", "T"]]);
    });

    test("叶子处无 to 的额外包应进终结包", () => {
      const dag = new DevicesDAG();
      dag.configureNode("/a", {
        handler: () => [
          { signals: [{ type: "main" }] },
          { signals: [{ type: "side" }] },
        ],
      });

      const result = dag.dispatch({ to: "/a", signals: [] });
      expect(result.packets.map((p) => p.signals[0].type)).toEqual([
        "main",
        "side",
      ]);
    });

    test("多层嵌套的 deferred routes 应正确分发", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/x/leaf");
      dag.ensureNode("/a/y/leaf");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              { to: "x/leaf", signals: [{ type: "x-leaf" }] },
              { to: "y/leaf", signals: [{ type: "y-leaf" }] },
            ],
          };
        },
      });

      const collected = [];
      dag.configureNode("/a/x/leaf", {
        handler(pkt) {
          collected.push(pkt.signals.map((s) => s.type));
        },
      });
      dag.configureNode("/a/y/leaf", {
        handler(pkt) {
          collected.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      expect(collected).toContainEqual(["x-leaf"]);
      expect(collected).toContainEqual(["y-leaf"]);
    });

    test("handler 返回 packets[0].to 应改写后续剩余路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/original-target");
      dag.ensureNode("/a/packet-target");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [{ to: "packet-target", signals: [{ type: "final" }] }],
          };
        },
      });

      const calls = [];
      dag.configureNode("/a/original-target", {
        handler: jest.fn(),
      });
      dag.configureNode("/a/packet-target", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a/original-target", signals: [] });

      expect(dag.getNode("/a/original-target").handler).not.toHaveBeenCalled();
      expect(calls).toEqual([["final"]]);
    });

    test("stop 时返回的 packets 应一并收入最终结果", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return {
            stop: true,
            packets: [{ signals: [{ type: "stopped" }] }],
          };
        },
      });

      const result = dag.dispatch({
        to: "/a/b",
        signals: [{ type: "initial" }],
      });
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].signals.map((s) => s.type)).toEqual(["stopped"]);
    });

    test("stop 但有之前累积的 finalPackets 应优先返回", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return {
            stop: true,
            packets: [{ signals: [{ type: "stop-pkt" }] }],
          };
        },
      });

      // 在 /a 的 handler 中被 stop 前，不会有 prior finalPackets
      // 所以直接用 stop 的 packets
      const result = dag.dispatch({ to: "/a/b", signals: [] });
      expect(result.packets[0].signals.map((s) => s.type)).toEqual([
        "stop-pkt",
      ]);
    });

    test("handler 显式返回空 packets 应终止分发", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return { packets: [] };
        },
      });
      const bHandler = jest.fn();
      dag.configureNode("/a/b", { handler: bHandler });

      const result = dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
      expect(bHandler).not.toHaveBeenCalled();
      expect(result.packets).toEqual([]);
    });

    test("handler 返回空且到路径末且节点无 defaultRoute 时应返回空", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/leaf");

      // handler 什么都不返回
      dag.configureNode("/leaf", { handler() {} });

      const result = dag.dispatch({ to: "/leaf", signals: [{ type: "t" }] });
      expect(result.packets).toEqual([]);
    });

    test("根节点的 defaultRoute 应在 packet 无 to 时生效", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/default-root-target");
      dag.configureNode("/", { defaultRoute: "default-root-target" });

      const calls = [];
      dag.configureNode("/default-root-target", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ signals: [{ type: "auto" }] });
      expect(calls).toEqual([["auto"]]);
    });

    test("根节点声明的 services 应传递到下游 handler", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");

      dag.configureNode("/", {
        services: { initialKey: "initialVal" },
      });

      const ctxSnap = [];
      dag.configureNode("/a", {
        handler(_pkt, ctx) {
          ctxSnap.push(ctx.services.initialKey);
        },
      });

      dag.dispatch({ to: "/a", signals: [{ type: "t" }] });

      expect(ctxSnap[0]).toBe("initialVal");
    });

    test("多节点逐层声明的 services 键应全部可见", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b/c");

      dag.configureNode("/a", {
        services: { layerA: 1 },
      });
      dag.configureNode("/a/b", {
        services: { layerB: 2 },
      });
      const finalServices = [];
      dag.configureNode("/a/b/c", {
        handler(_pkt, ctx) {
          finalServices.push({ ...ctx.services });
        },
      });

      dag.dispatch({ to: "/a/b/c", signals: [{ type: "t" }] });
      expect(finalServices[0]).toEqual({ layerA: 1, layerB: 2 });
    });

    test("handler 返回多段 packets.to 应沿新子路径直达目标节点", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/packet-override/leaf");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              { to: "packet-override/leaf", signals: [{ type: "final" }] },
            ],
          };
        },
      });

      const calls = [];
      dag.configureNode("/a/packet-override/leaf", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a/original", signals: [] });
      expect(calls).toEqual([["final"]]);
    });

    test("handler 返回包含 stop 与 packets 的混合格式应立即终止并返回结果包", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.ensureNode("/a/c");

      dag.configureNode("/a", {
        handler() {
          return {
            stop: true,
            packets: [{ to: "c", signals: [{ type: "stopped" }] }],
          };
        },
      });

      const bHandler = jest.fn();
      const cHandler = jest.fn();
      dag.configureNode("/a/b", { handler: bHandler });
      dag.configureNode("/a/c", { handler: cHandler });

      const result = dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
      expect(bHandler).not.toHaveBeenCalled();
      expect(cHandler).not.toHaveBeenCalled();
      expect(result.packets[0].signals.map((s) => s.type)).toEqual(["stopped"]);
    });

    test("addEdge 应在形成环时抛错", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.ensureNode("/b");
      dag.addEdge("/a", "to-b", "/b");
      // b → a 会形成环
      expect(() => dag.addEdge("/b", "to-a", "/a")).toThrow(/cycle/);
    });

    test("addEdge 自环应抛错", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/loop");
      expect(() => dag.addEdge("/loop", "self", "/loop")).toThrow(/cycle/);
    });

    test("defaultRoute 导致的深度超限应被捕获", () => {
      const dag = new DevicesDAG({ maxDispatchDepth: 5 });
      // 构造线性深链而非环
      dag.ensureNode("/deep/deep/deep/deep/deep/deep/deep");
      expect(() =>
        dag.dispatch({
          to: "/deep/deep/deep/deep/deep/deep/deep",
          signals: [{ type: "oops" }],
        }),
      ).toThrow(/depth exceeded/i);
    });

    test("handler 返回 undefined 应视为无输出继续走 defaultRoute", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/default-leaf");
      dag.configureNode("/a", { defaultRoute: "default-leaf" });

      const leafCalls = [];
      dag.configureNode("/a/default-leaf", {
        handler(pkt) {
          leafCalls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [{ type: "go" }] });
      expect(leafCalls).toEqual([["go"]]);
    });

    test("handler 返回裸 SignalPacket 应正确路由", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return new SignalPacket("b", [{ type: "forwarded" }]);
        },
      });

      const calls = [];
      dag.configureNode("/a/b", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      expect(calls).toEqual([["forwarded"]]);
    });

    test("handler 返回裸对象（无 packets/stop 标记）应视为信号包", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return { to: "b", signals: [{ type: "bare" }] };
        },
      });

      const calls = [];
      dag.configureNode("/a/b", {
        handler(pkt) {
          calls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      expect(calls).toEqual([["bare"]]);
    });

    test("handler 返回数组且元素为裸信号包应全部处理", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/x");
      dag.ensureNode("/a/y");

      dag.configureNode("/a", {
        handler() {
          return [
            { to: "x", signals: [{ type: "arr-x" }] },
            { to: "y", signals: [{ type: "arr-y" }] },
          ];
        },
      });

      const collected = [];
      dag.configureNode("/a/x", {
        handler(pkt) {
          collected.push(pkt.signals.map((s) => s.type));
        },
      });
      dag.configureNode("/a/y", {
        handler(pkt) {
          collected.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      expect(collected).toHaveLength(2);
      expect(collected).toContainEqual(["arr-x"]);
      expect(collected).toContainEqual(["arr-y"]);
    });

    test("handler 返回 null 应视为无输出但 defaultRoute 仍生效", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/default-leaf");
      dag.configureNode("/a", { defaultRoute: "default-leaf" });

      dag.configureNode("/a", { handler: () => null });

      const result = dag.dispatch({ to: "/a", signals: [{ type: "t" }] });
      // null → normalizeHandlerResult → { packets: [], explicitPackets: false }
      // 走到路径末且有 defaultRoute → 继续走到 /a/default-leaf
      // /a/default-leaf 无 handler → 生成默认包
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].signals.map((s) => s.type)).toEqual(["t"]);
    });

    test("dispatch 到完全不存在的路径应静默终止", () => {
      const dag = new DevicesDAG();
      const result = dag.dispatch({
        to: "/nowhere",
        signals: [{ type: "ghost" }],
      });
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].signals.map((s) => s.type)).toEqual(["ghost"]);
    });

    test("dispatch 中间段不存在但前面已有 finalPackets 应返回已收集的", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              { to: "b", signals: [{ type: "to-b" }] },
              { to: "c", signals: [{ type: "to-c" }] }, // /a/c 不存在
            ],
          };
        },
      });

      const bCalls = [];
      dag.configureNode("/a/b", {
        handler(pkt) {
          bCalls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a", signals: [] });
      // /a/b 应收到信号
      expect(bCalls).toEqual([["to-b"]]);
      // /a/c 不存在 → deferred route 静默终止
    });
  });

  describe("tool 实例重复挂载检查", () => {
    const makeTool = () => ({
      createProcessor() {
        return () => {};
      },
    });

    test("同一 tool 实例重复 mountWorkflow 应抛错", () => {
      const dag = new DevicesDAG();
      const tool = makeTool();
      dag.mountWorkflow("/wf/a", tool);
      expect(() => dag.mountWorkflow("/wf/b", tool)).toThrow(
        /already mounted/i,
      );
    });

    test("卸载后重新挂载同一 tool 实例应成功", () => {
      const dag = new DevicesDAG();
      const tool = makeTool();

      dag.mountWorkflow("/wf/a", tool);

      dag.unmount("/wf");
      // 卸载后 _mountedToolInstances 已清理
      expect(dag._mountedToolInstances.has(tool)).toBe(false);

      // 重新挂载应成功
      expect(() => dag.mountWorkflow("/wf2/a", tool)).not.toThrow();
      expect(dag.getNode("/wf2/a")).not.toBeUndefined();
    });

    test("不同 tool 实例挂载到不同路径应正常", () => {
      const dag = new DevicesDAG();
      const toolA = makeTool();
      const toolB = makeTool();
      expect(() => dag.mountWorkflow("/wf/a", toolA)).not.toThrow();
      expect(() => dag.mountWorkflow("/wf/b", toolB)).not.toThrow();
    });

    test("通过 mountSubDAG 挂载同一 tool 实例两次应抛错", () => {
      const dag = new DevicesDAG();
      const tool = makeTool();

      const b1 = createSubDAG("/sub1");
      b1.node().tool(tool);
      dag.mountSubDAG("", b1.build());

      const b2 = createSubDAG("/sub2");
      b2.node().tool(tool);
      expect(() => dag.mountSubDAG("", b2.build())).toThrow(/already mounted/i);
    });
  });

  describe("getNode 相对路径", () => {
    test("getNode 应支持相对路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      expect(dag.getNode("a/b")).toBeInstanceOf(DevicesDAGNode);
      expect(dag.getNode("a/b")).toBe(dag.getNode("/a/b"));
    });
  });

  describe("resolveRelativeNode", () => {
    test("resolveRelativeNode 应相对 fromNode 解析子路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b/c");
      const bNode = dag.getNode("/a/b");

      expect(dag.resolveRelativeNode(bNode, "c")).toBe(dag.getNode("/a/b/c"));
    });

    test("resolveRelativeNode 应支持 .. 解析兄弟路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b/c");
      dag.ensureNode("/a/b/sibling");
      const cNode = dag.getNode("/a/b/c");

      expect(dag.resolveRelativeNode(cNode, "../sibling")).toBe(
        dag.getNode("/a/b/sibling"),
      );
    });

    test("resolveRelativeNode 在 fromNode 为 undefined 时应返回 undefined", () => {
      const dag = new DevicesDAG();
      expect(dag.resolveRelativeNode(undefined, "a")).toBeUndefined();
    });

    test("resolveRelativeNode 空路径应返回 fromNode 自身", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      const bNode = dag.getNode("/a/b");
      expect(dag.resolveRelativeNode(bNode, "")).toBe(bNode);
    });
  });

  describe("getNodePath", () => {
    test("getNodePath 应返回节点的一条可达路径", () => {
      const dag = new DevicesDAG();
      const node = dag.ensureNode("/a/b");
      const path = dag.getNodePath(node);
      expect(path).toBe("/a/b");
    });

    test("getNodePath 对根节点应返回 /", () => {
      const dag = new DevicesDAG();
      expect(dag.getNodePath(dag.getNode("/"))).toBe("/");
    });

    test("getNodePath 对 undefined 应返回 undefined", () => {
      const dag = new DevicesDAG();
      expect(dag.getNodePath(undefined)).toBeUndefined();
    });

    test("getNodePath 对多入边节点应返回其中一条路径", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/shared");
      dag.addEdge("/", "via-a", "/shared");
      dag.addEdge("/", "via-b", "/shared");
      const path = dag.getNodePath(dag.getNode("/shared"));
      expect(typeof path).toBe("string");
      expect(path.startsWith("/")).toBe(true);
    });
  });

  describe("mount() 方法", () => {
    test("mount 应设置 handler、semantics 和 defaultRoute", () => {
      const dag = new DevicesDAG();
      const handler = () => {};
      const node = dag.mount("/mounted", handler, {
        semantics: { prefix: true },
        defaultRoute: "next",
      });
      expect(node.handler).toBe(handler);
      expect(node.semantics).toMatchObject({ prefix: true });
      expect(node.defaultRoute).toBe("next");
    });

    test("mount 应通过 defaultRoute 设置默认路由", () => {
      const dag = new DevicesDAG();
      const node = dag.mount("/mounted", () => {}, {
        defaultRoute: "leaf",
      });
      expect(node.defaultRoute).toBe("leaf");
    });

    test("mount 不传 defaultRoute 时应为空串", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/mounted");
      const node = dag.mount("/mounted", () => {}, {});
      expect(node.defaultRoute).toBe("");
    });

    test("mount 不传 handler 不应覆盖已有 handler", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/mounted");
      dag.configureNode("/mounted", { handler: () => "existing" });
      dag.mount("/mounted");
      expect(dag.getNode("/mounted").handler).toBeInstanceOf(Function);
    });

    test("mount 应设置 umount 钩子", () => {
      const dag = new DevicesDAG();
      const cleanup = () => {};
      dag.mount("/mounted", () => {}, { umount: cleanup });
      expect(dag.getNode("/mounted").umount).toBe(cleanup);
    });
  });

  describe("mountWorkflow 边界", () => {
    test("mountWorkflow 在节点已有 handler 时应抛错", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/occupied");
      dag.configureNode("/occupied", { handler: () => {} });
      const tool = {
        createProcessor() {
          return () => {};
        },
      };
      expect(() => dag.mountWorkflow("/occupied", tool)).toThrow(
        /already has a handler/i,
      );
    });

    test("mountWorkflow 传入 SubDAGDefinition 应委托 mountSubDAG", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/wf-sub");
      const handler = () => {};
      builder.node().handler(handler);
      const subDAG = builder.build();

      const result = dag.mountWorkflow("/workflows/wf", subDAG);
      expect(Array.isArray(result)).toBe(true);
      expect(dag.getNode("/workflows/wf")).toBeInstanceOf(DevicesDAGNode);
    });
  });

  describe("mountSubDAG 边界", () => {
    test("mountSubDAG 传入 null 应返回空数组", () => {
      const dag = new DevicesDAG();
      expect(dag.mountSubDAG("", null)).toEqual([]);
    });

    test("mountSubDAG 传入非对象应返回空数组", () => {
      const dag = new DevicesDAG();
      expect(dag.mountSubDAG("", "not-object")).toEqual([]);
    });

    test("mountSubDAG 与既有出边名冲突应抛错且不产生孤儿节点", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/dup");
      const r = builder.node();
      const c = builder.node();
      builder.edge("link", r, c);
      // 先手动创建同一条边
      dag.ensureNode("/dup/link");
      const nodeCountBefore = dag._nodes.size;

      expect(() => dag.mountSubDAG("", builder.build())).toThrow(
        /already exists/,
      );
      // 预检零副作用：不新增任何节点
      expect(dag._nodes.size).toBe(nodeCountBefore);
    });

    test("mountSubDAG 定义内重复边名应抛错", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/dup2");
      const r = builder.node();
      const a = builder.node();
      const b = builder.node();
      builder.edge("link", r, a);
      builder.edge("link", r, b);

      expect(() => dag.mountSubDAG("", builder.build())).toThrow(
        /Duplicate edge name/,
      );
      expect(dag.getNode("/dup2")).toBeUndefined();
    });

    test("mountSubDAG 边引用未知节点 id 应抛错", () => {
      const dag = new DevicesDAG();
      expect(() =>
        dag.mountSubDAG("", {
          rootPath: "/bad-ref",
          rootNodeId: 0,
          nodes: new Map([[0, { handler: null }]]),
          edges: [{ name: "x", fromNodeId: 0, toNodeId: 99 }],
        }),
      ).toThrow(/unknown node id/);
      expect(dag.getNode("/bad-ref")).toBeUndefined();
    });

    test("mountSubDAG 子图内部成环应抛错", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/cyc");
      const a = builder.node();
      const b = builder.node();
      builder.edge("ab", a, b);
      builder.edge("ba", b, a);

      expect(() => dag.mountSubDAG("", builder.build())).toThrow(/cycle/);
      expect(dag.getNode("/cyc")).toBeUndefined();
    });

    test("mountSubDAG 挂载已注册的 tool 应抛错且原挂载完好", () => {
      const dag = new DevicesDAG();
      const tool = {
        createProcessor() {
          const fn = () => {};
          fn.dispose = jest.fn();
          return fn;
        },
        umount: jest.fn(),
      };
      dag.mountWorkflow("/first", tool);

      const builder = createSubDAG("/second");
      builder.node().tool(tool);

      expect(() => dag.mountSubDAG("", builder.build())).toThrow(
        /already mounted/,
      );
      // 原挂载完好
      expect(dag.getNode("/first").handler).toBeInstanceOf(Function);
      expect(dag.getNode("/second")).toBeUndefined();
    });

    test("mountSubDAG 根节点已有 handler 时定义再提供 handler 应抛错", () => {
      const dag = new DevicesDAG();
      const originalHandler = () => {};
      dag.configureNode("/occupied", { handler: originalHandler });

      const builder = createSubDAG("/occupied");
      builder.node().handler(() => {});

      expect(() => dag.mountSubDAG("", builder.build())).toThrow(
        /already has a handler/,
      );
      expect(dag.getNode("/occupied").handler).toBe(originalHandler);
    });

    test("mountSubDAG 中 createProcessor 抛错应回滚（注销 tool、移除新建节点）", () => {
      const dag = new DevicesDAG();
      const goodTool = {
        createProcessor() {
          return () => {};
        },
      };
      const badTool = {
        createProcessor() {
          throw new Error("createProcessor boom");
        },
      };

      const nodeCountBefore = dag._nodes.size;
      expect(() =>
        dag.mountSubDAG("", {
          rootPath: "/rb",
          rootNodeId: 0,
          nodes: new Map([
            [0, { tool: goodTool }],
            [1, { tool: badTool }],
          ]),
          edges: [{ name: "next", fromNodeId: 0, toNodeId: 1 }],
        }),
      ).toThrow(/createProcessor boom/);

      // 已登记的 goodTool 被注销，可重新挂载
      expect(() => dag.mountWorkflow("/elsewhere", goodTool)).not.toThrow();
      // 本次新建的节点被移除（/elsewhere 是新建挂载，不在回滚范围内）
      expect(dag.getNode("/rb")).toBeUndefined();
      expect(dag._nodes.size).toBe(nodeCountBefore + 1);
    });

    test("mountWorkflow 中 createProcessor 抛错应注销 tool 实例", () => {
      const dag = new DevicesDAG();
      const badTool = {
        createProcessor() {
          throw new Error("createProcessor boom");
        },
      };

      expect(() => dag.mountWorkflow("/wf/tool", badTool)).toThrow(
        /createProcessor boom/,
      );
      expect(dag._mountedToolInstances.has(badTool)).toBe(false);
    });
  });

  describe("SubDAGDefinition 防重挂载", () => {
    test("同一 SubDAGDefinition 重复挂载应抛错", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/dev-a");
      builder.node().handler(() => {});
      const def = builder.build();

      dag.mountSubDAG("", def);
      expect(() => dag.mountSubDAG("/other", def)).toThrow(/already mounted/);
    });

    test("同一工厂新建的定义可分别挂载", () => {
      const dag = new DevicesDAG();
      const build = () => {
        const builder = createSubDAG("/dev-b");
        builder.node().handler(() => {});
        return builder.build();
      };

      dag.mountSubDAG("", build());
      expect(() => dag.mountSubDAG("/other", build())).not.toThrow();
    });

    test("经 mountWorkflow 挂载的子图定义同样防重（spread 不绕过）", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/ignored");
      builder.node().handler(() => {});
      const def = builder.build();

      dag.mountWorkflow("/wf/a", def);
      expect(() => dag.mountWorkflow("/wf/b", def)).toThrow(/already mounted/);
    });

    test("挂载失败的定义未登记，重试时仍报校验错误而非重复挂载", () => {
      const dag = new DevicesDAG();
      const builder = createSubDAG("/dup4");
      const r = builder.node();
      const a = builder.node();
      const b = builder.node();
      builder.edge("link", r, a);
      builder.edge("link", r, b);
      const def = builder.build();

      expect(() => dag.mountSubDAG("", def)).toThrow(/Duplicate/);
      // 定义未因失败挂载被登记，重试仍报预检错误
      expect(() => dag.mountSubDAG("", def)).toThrow(/Duplicate/);
    });
  });

  describe("node.path 维护", () => {
    test("共享节点的 anchor 路径卸载后，幸存节点 path 刷新为仍存在的路径", () => {
      const dag = new DevicesDAG();
      const node = dag.addEdge("/", "a").target;
      dag.addEdge("/", "b", "/a");
      expect(node.path).toBe("/a");

      dag.unmount("/a");

      expect(node.path).toBe("/b");
      expect(dag.getNode("/b")).toBe(node);
    });

    test("removeEdge 清理后幸存下游节点的 path 同步刷新", () => {
      const dag = new DevicesDAG();
      const child = dag.addEdge("/", "x").target;
      const grand = dag.addEdge("/x", "grand").target;
      dag.addEdge("/", "alt", "/x");
      expect(grand.path).toBe("/x/grand");

      dag.removeEdge("/", "x");

      expect(grand.path).toBe("/alt/grand");
      expect(dag.getNode("/alt/grand")).toBe(grand);
      expect(child.path).toBe("/alt");
    });
  });

  describe("unmount 边界", () => {
    test("unmount 对不存在的路径应返回 false", () => {
      const dag = new DevicesDAG();
      expect(dag.unmount("/nowhere")).toBe(false);
    });

    test("unmount 对中间段缺失的路径应返回 false", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      expect(dag.unmount("/a/b/c")).toBe(false);
    });

    test("unmount 应清理 tool 实例注册", () => {
      const dag = new DevicesDAG();
      const tool = {
        createProcessor() {
          return () => {};
        },
      };
      dag.mountWorkflow("/wf/tool", tool);
      expect(dag._mountedToolInstances.has(tool)).toBe(true);
      dag.unmount("/wf");
      expect(dag._mountedToolInstances.has(tool)).toBe(false);
    });

    test("unmount 钩子抛错应记录日志且不中断卸载链", () => {
      const dag = new DevicesDAG();
      const warnEntries = [];
      const off = logBus.onLevels(["WARN"], (entry) =>
        warnEntries.push(entry),
      );

      const previousUmount = jest.fn();
      dag.ensureNode("/wf/tool");
      dag.configureNode("/wf/tool", { umount: previousUmount });

      const tool = {
        createProcessor() {
          const processor = () => {};
          processor.dispose = () => {};
          return processor;
        },
        umount() {
          throw new Error("umount boom");
        },
      };
      dag.mountWorkflow("/wf/tool", tool);

      try {
        expect(() => dag.unmount("/wf/tool")).not.toThrow();
        // tool.umount 抛错不中断卸载链：原卸载钩子仍被执行
        expect(previousUmount).toHaveBeenCalledTimes(1);
        // 错误经 log 工具按 WARN 级记录
        expect(warnEntries.length).toBeGreaterThan(0);
      } finally {
        off();
      }
    });

    test("unmount 时原卸载钩子抛错应记录日志且不中断清理", () => {
      const dag = new DevicesDAG();
      const warnEntries = [];
      const off = logBus.onLevels(["WARN"], (entry) =>
        warnEntries.push(entry),
      );

      const previousUmount = jest.fn(() => {
        throw new Error("previous boom");
      });
      dag.ensureNode("/wf/tool");
      dag.configureNode("/wf/tool", { umount: previousUmount });

      const tool = {
        createProcessor() {
          const processor = () => {};
          processor.dispose = jest.fn();
          return processor;
        },
        umount: jest.fn(),
      };
      dag.mountWorkflow("/wf/tool", tool);

      try {
        expect(() => dag.unmount("/wf/tool")).not.toThrow();
        expect(previousUmount).toHaveBeenCalledTimes(1);
        // 原钩子抛错不影响节点清理与 tool 实例注销
        expect(dag.getNode("/wf/tool")).toBeUndefined();
        expect(dag._mountedToolInstances.has(tool)).toBe(false);
        expect(warnEntries.length).toBeGreaterThan(0);
      } finally {
        off();
      }
    });

    test("unmount 多入边节点只清除指定路径的入边", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/shared");
      dag.addEdge("/", "route-a", "/shared");
      dag.addEdge("/", "route-b", "/shared");

      // 卸载 route-a 路径
      dag.unmount("/route-a");
      expect(dag.getNode("/route-a")).toBeUndefined();
      // route-b 仍然可达
      expect(dag.getNode("/route-b")).toBeDefined();
      expect(dag.getNode("/route-b")).toBe(dag.getNode("/shared"));
    });

    test("unmount 多入边共享节点后另一路径 dispatch 仍有效", () => {
      const dag = new DevicesDAG();
      const calls = [];
      dag.ensureNode("/shared");
      dag.configureNode("/shared", {
        handler: (pkt) => {
          calls.push(pkt.signals[0].type);
          return { stop: true };
        },
      });
      dag.addEdge("/", "route-a", "/shared");
      dag.addEdge("/", "route-b", "/shared");

      dag.unmount("/route-a");

      // route-b 路径 dispatch 仍能到达 /shared
      dag.dispatch({
        to: "/route-b",
        signals: [{ type: "ping" }],
      });
      expect(calls).toEqual(["ping"]);
    });

    test("unmount 多入边共享子图只清理孤立部分", () => {
      const dag = new DevicesDAG();
      const umountCalls = [];
      // /parent-a → /shared-child → /shared-grandchild
      // /parent-b → /shared-child → /shared-grandchild
      dag.ensureNode("/shared-child");
      dag.ensureNode("/shared-grandchild");
      dag.addEdge("/", "parent-a", "/shared-child");
      dag.addEdge("/", "parent-b", "/shared-child");
      dag.addEdge("/shared-child", "child", "/shared-grandchild");
      dag.configureNode("/shared-grandchild", {
        umount(ctx) {
          umountCalls.push(ctx.path);
        },
      });

      // 卸载 parent-a 路径
      dag.unmount("/parent-a");

      // shared-child 仍有 parent-b 入边，不应被卸载
      expect(dag.getNode("/parent-b")).toBeDefined();
      expect(dag.getNode("/shared-child")).toBeDefined();
      // shared-grandchild 仍可达，umount 钩子不应被调用
      expect(dag.getNode("/shared-child/child")).toBeDefined();
      expect(umountCalls).toEqual([]);
    });

    test("unmountWorkflow 应委托 unmount", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/wf/test");
      const result = dag.unmountWorkflow("/wf");
      expect(result).toBe(true);
      expect(dag.getNode("/wf")).toBeUndefined();
    });
  });

  describe("configureNode 边界", () => {
    test("configureNode 应通过 defaultRoute 设置默认路由", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/legacy");
      dag.configureNode("/legacy", { defaultRoute: "old-way" });
      expect(dag.getNode("/legacy").defaultRoute).toBe("old-way");
    });

    test("configureNode 的 defaultRoute 为 null 时应清空", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/legacy");
      dag.configureNode("/legacy", { defaultRoute: "before" });
      dag.configureNode("/legacy", { defaultRoute: null });
      expect(dag.getNode("/legacy").defaultRoute).toBe("");
    });
  });

  describe("dispatch 其他边缘场景", () => {
    test("dispatch 深度超限应在 _walkSegments 中抛错", () => {
      const dag = new DevicesDAG({ maxDispatchDepth: 2 });
      dag.ensureNode("/deep/deep/deep");
      expect(() =>
        dag.dispatch({ to: "/deep/deep/deep", signals: [{ type: "d" }] }),
      ).toThrow(/depth exceeded/i);
    });

    test("dispatch 无 to 且根节点无 defaultRoute 应返回原包", () => {
      const dag = new DevicesDAG();
      const result = dag.dispatch({ signals: [{ type: "no-target" }] });
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].signals[0].type).toBe("no-target");
    });

    test("dispatch 在路径末节点无 handler 应有默认行为", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      const result = dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
      // 中间 /a 无 handler → 默认生成继续包
      // 末端 /a/b 无 handler → 默认生成最终包
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].signals[0].type).toBe("t");
    });

    test("handler 返回的信号包（含空信号数组）应替代原包继续下传", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        handler() {
          return { signals: [] };
        },
      });
      const bCalls = [];
      dag.configureNode("/a/b", {
        handler(pkt) {
          bCalls.push(pkt.signals.map((s) => s.type));
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
      // 无 to 的主包就地替换信号：下游收到 handler 返回的空信号数组
      expect(bCalls).toEqual([[]]);
    });

    test("多包返回：主包优先于延迟包到达目标节点", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      const order = [];
      dag.configureNode("/a", {
        handler() {
          return {
            packets: [
              new SignalPacket("b", [{ type: "primary" }]),
              new SignalPacket("b", [{ type: "deferred-1" }]),
              new SignalPacket("b", [{ type: "deferred-2" }]),
            ],
          };
        },
      });

      dag.configureNode("/a/b", {
        handler(pkt) {
          for (const s of pkt.signals) {
            order.push(s.type);
          }
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "start" }] });

      // primary 的 to:"b" 路由到 /a/b，deferred 随后
      expect(order).toEqual(["primary", "deferred-1", "deferred-2"]);
    });
  });

  describe("setNodeState 边界", () => {
    test("setNodeState 传入非纯对象应使用空对象", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.setNodeState("/a", "not-object");
      expect(dag.getNodeState("/a")).toEqual({});
    });

    test("setNodeState 无 state 参数应使用空对象", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");
      dag.setNodeState("/a", { count: 5 });
      dag.setNodeState("/a");
      expect(dag.getNodeState("/a")).toEqual({});
    });

    test("setNodeState 写入不存在的路径应告警且不创建节点", () => {
      const dag = new DevicesDAG();
      const warnEntries = [];
      const off = logBus.onLevels(["WARN"], (entry) =>
        warnEntries.push(entry),
      );
      try {
        const result = dag.setNodeState("/typo/path", { x: 1 });
        expect(result).toEqual({});
        expect(dag.getNode("/typo")).toBeUndefined();
        expect(warnEntries.length).toBeGreaterThan(0);
      } finally {
        off();
      }
    });

    test("setNodeState 写入不存在的节点时 strict 模式应抛错", () => {
      const dag = new DevicesDAG({ strict: true });
      expect(() => dag.setNodeState("/nowhere", { x: 1 })).toThrow(
        /not found/,
      );
    });

    test("setNodeState 不应复活已卸载的节点", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.unmount("/a");

      dag.setNodeState("/a/b", { x: 1 });

      expect(dag.getNode("/a")).toBeUndefined();
      expect(dag.getNode("/a/b")).toBeUndefined();
    });
  });

  describe("toString 其他场景", () => {
    test("空 DAG 的 toString 应包含根节点", () => {
      const dag = new DevicesDAG();
      const str = dag.toString();
      expect(str).toContain("/");
      expect(str).toContain("#0");
    });

    test("toString 应显示 viewport 标注", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/mon");
      dag.configureNode("/mon", { semantics: { viewport: true } });
      const str = dag.toString();
      expect(str).toContain("[viewport]");
    });
  });

  describe("strict 模式", () => {
    test("strict 模式下 handler 报错应直接抛出", () => {
      const dag = new DevicesDAG({ strict: true });
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        handler() {
          throw new Error("boom");
        },
      });
      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] }),
      ).toThrow("boom");
    });

    test("非 strict 模式下 handler 报错应静默吞掉", () => {
      const dag = new DevicesDAG({ strict: false });
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        handler() {
          throw new Error("boom");
        },
      });
      allowConsoleError();
      const result = dag.dispatch({
        to: "/a/b",
        signals: [{ type: "t" }],
      });
      // handler 报错被吞掉，无输出
      expect(result.packets).toHaveLength(0);
    });

    test("strict 模式下 async handler 应抛错", () => {
      const dag = new DevicesDAG({ strict: true });
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        handler() {
          return Promise.resolve();
        },
      });
      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] }),
      ).toThrow(/async handler is not supported/);
    });

    test("非 strict 模式下 async handler 应被静默忽略", () => {
      const dag = new DevicesDAG({ strict: false });
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        handler() {
          return Promise.resolve();
        },
      });
      const result = dag.dispatch({
        to: "/a/b",
        signals: [{ type: "t" }],
      });
      // async handler 被忽略，无输出
      expect(result.packets).toHaveLength(0);
    });

    test("strict 模式下跨节点 setNodeState 应抛错", () => {
      const dag = new DevicesDAG({ strict: true });
      dag.ensureNode("/a/b");
      dag.ensureNode("/other");
      dag.configureNode("/a/b", {
        handler(pkt, ctx) {
          ctx.setNodeState("/other", { hacked: true });
          return ctx.stop();
        },
      });
      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] }),
      ).toThrow(/cross-node setNodeState/);
    });

    test("非 strict 模式下跨节点 setNodeState 应告警但仍写入", () => {
      const dag = new DevicesDAG({ strict: false });
      const warnEntries = [];
      const off = logBus.onLevels(["WARN"], (entry) =>
        warnEntries.push(entry),
      );
      dag.ensureNode("/a/b");
      dag.ensureNode("/other");
      dag.configureNode("/a/b", {
        handler(pkt, ctx) {
          ctx.setNodeState("/other", { hacked: true });
          return ctx.stop();
        },
      });
      try {
        dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
        expect(dag.getNodeState("/other")).toMatchObject({ hacked: true });
        expect(warnEntries.length).toBeGreaterThan(0);
      } finally {
        off();
      }
    });

    test("写入自身节点不受跨节点限制", () => {
      const dag = new DevicesDAG({ strict: true });
      dag.ensureNode("/a/b");
      dag.configureNode("/a/b", {
        handler(pkt, ctx) {
          ctx.setNodeState(ctx.path, { own: 1 });
          return ctx.stop();
        },
      });
      expect(() =>
        dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] }),
      ).not.toThrow();
      expect(dag.getNodeState("/a/b")).toMatchObject({ own: 1 });
    });
  });

  describe("route trace 与 profiling", () => {
    test("dispatchWithTrace 应返回 trace 数组", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        handler() {},
      });

      const result = dag.dispatchWithTrace({
        to: "/a/b",
        signals: [{ type: "t" }],
      });

      expect(result.packets).toHaveLength(1);
      expect(Array.isArray(result.trace)).toBe(true);
      expect(result.trace.length).toBeGreaterThan(0);
    });

    test("trace 应记录每个节点的路径和动作", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        handler: () => ({ stop: true }),
      });

      const result = dag.dispatchWithTrace({
        to: "/a/b",
        signals: [{ type: "t" }],
      });

      const paths = result.trace.map((e) => e.path);
      expect(paths).toContain("/a");
      const stopEntry = result.trace.find((e) => e.action === "stop");
      expect(stopEntry).toBeDefined();
    });

    test("traceToString 应生成可读文本", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");

      const result = dag.dispatchWithTrace({
        to: "/a/b",
        signals: [{ type: "t" }],
      });

      const str = traceToString(result.trace);
      expect(typeof str).toBe("string");
      expect(str).toContain("/a");
    });

    test("profileFromTrace 应计算性能摘要", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a/b");
      dag.configureNode("/a", {
        handler() {},
      });

      const result = dag.dispatchWithTrace({
        to: "/a/b",
        signals: [{ type: "t" }],
      });

      const profile = profileFromTrace(result.trace);
      expect(profile.nodeCount).toBeGreaterThan(0);
      expect(profile.handlerCallCount).toBeGreaterThanOrEqual(1);
      expect(profile.maxDepth).toBeGreaterThan(0);
      expect(profile.fanOutCount).toBe(0);
    });

    test("dispatch（无 trace）不应返回 trace 字段", () => {
      const dag = new DevicesDAG();
      dag.ensureNode("/a");

      const result = dag.dispatch({
        to: "/a",
        signals: [{ type: "t" }],
      });

      expect(result.trace).toBeUndefined();
    });
  });

  describe("HandlerContext 一致性与只读服务透传", () => {
    test("umount 钩子应收到与 dispatch 同构的 HandlerContext（含 getState/patchState/signalPacket=null 与跨节点守卫）", () => {
      const dag = new DevicesDAG({ strict: true });
      dag.ensureNode("/other");
      dag.configureNode("/a/b", {
        handler(pkt, ctx) {
          ctx.patchState({ count: 7 });
          return ctx.stop();
        },
        umount(ctx) {
          expect(ctx.signalPacket).toBeNull();
          expect(ctx.path).toBe("/a/b");
          expect(ctx.getState()).toEqual({ count: 7 });
          expect(ctx.state).toEqual({ count: 7 });
          expect(ctx.services.reason).toBe("cleanup");
          expect(() => ctx.setNodeState("/other", { leak: true })).toThrow(
            /cross-node/,
          );
          ctx.patchState({ disposed: true });
          expect(ctx.getState()).toEqual({ count: 7, disposed: true });
        },
      });

      dag.dispatch({ to: "/a/b", signals: [{ type: "t" }] });
      expect(dag.unmount("/a/b", { reason: "cleanup" })).toBe(true);
    });

    test("无新 services 声明的下游节点应复用冻结的父级 services 引用", () => {
      const dag = new DevicesDAG();
      const seenServices = [];
      dag.configureNode("/vp", {
        services: { marker: "v1" },
      });
      dag.configureNode("/vp/a", {
        handler(pkt, ctx) {
          seenServices.push(ctx.services);
          return ctx.routeToChild("b", pkt.signals);
        },
      });
      dag.configureNode("/vp/a/b", {
        handler(pkt, ctx) {
          seenServices.push(ctx.services);
          return ctx.stop();
        },
      });

      dag.dispatch({ to: "/vp/a", signals: [{ type: "t" }] });

      expect(seenServices).toHaveLength(2);
      expect(seenServices[0]).toBe(seenServices[1]);
      expect(Object.isFrozen(seenServices[0])).toBe(true);
      expect(seenServices[0].marker).toBe("v1");
    });
  });
});
