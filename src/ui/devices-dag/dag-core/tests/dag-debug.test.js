/**
 * @file 设备图调试与追踪测试
 * @description 验证 dagToString 状态摘要、多入边子树折叠、wrapper 展开以及 trace 信号类型输出。
 * @author Zhou Chenyu
 */

import {
  DevicesDAG,
  dagToString,
  traceToString,
} from "../../index.js";
import { WrapperTool } from "../../tools/wrapper/wrapper-tool.js";
import { Tool } from "../../tools/tool.js";

/**
 * 简单测试工具
 * @class
 * @extends Tool
 */
class DummyTool extends Tool {
  process() {}
  reset() {}
}

/**
 * 带 getDebugInfo 的测试 wrapper
 * @class
 * @extends WrapperTool
 */
class InspectableWrapper extends WrapperTool {
  constructor() {
    super();
    this._addSlot("main", new DummyTool());
  }

  process(_pkt, ctx) {
    ctx.patchState({ activeTouchCount: 2, phase: "active" });
  }

  reset() {}

  getDebugInfo() {
    return { activeTouchCount: 2, slots: this._listSlotIds() };
  }
}

describe("dag-debug", () => {
  test("dagToString 应对多入边节点的重复子树折叠显示 (shared #id)", () => {
    const dag = new DevicesDAG();
    const shared = dag.ensureNode("/shared");
    dag.ensureNode("/shared/deep-leaf");
    dag.addEdge("/", "branch-a", "/shared");
    dag.addEdge("/", "branch-b", "/shared");

    const output = dagToString(dag);
    const leafOccurrences = output.match(/deep-leaf/g) ?? [];
    expect(leafOccurrences).toHaveLength(1);
    expect(output).toContain(`(shared #${shared.id})`);
  });

  test("dagToString 应自动展示节点 state 中的标量摘要（不局限于硬编码键）", () => {
    const dag = new DevicesDAG();
    const wrapper = new InspectableWrapper();
    dag.mountWorkflow("/wf/multi", wrapper);

    dag.dispatch({ to: "/wf/multi", signals: [{ type: "touch-contacts" }] });

    const output = dag.toString();
    expect(output).toContain("activeTouchCount=2");
    expect(output).toContain("phase=active");
  });

  test("dagToString({ expandWrappers: true }) 应附加 wrapper 的 getDebugInfo 摘要", () => {
    const dag = new DevicesDAG();
    const wrapper = new InspectableWrapper();
    dag.mountWorkflow("/wf/multi", wrapper);

    const compact = dag.toString();
    expect(compact).not.toContain("debug:");

    const expanded = dag.toString({ expandWrappers: true });
    expect(expanded).toContain('debug: {"activeTouchCount":2,"slots":["main"]}');
  });

  test("dispatchWithTrace 与 traceToString 应记录每跳的输入/输出信号类型变换", () => {
    const dag = new DevicesDAG();
    dag.configureNode("/convert", {
      defaultRoute: "sink",
      handler(pkt, ctx) {
        return ctx.forward(
          pkt.signals.map(() => ctx.signal("position", { x: 1, y: 2 })),
        );
      },
    });
    dag.configureNode("/convert/sink", {
      handler(_pkt, ctx) {
        return ctx.stop();
      },
    });

    const { trace } = dag.dispatchWithTrace({
      to: "/convert",
      signals: [{ type: "trigger" }],
    });

    const convertEntry = trace.find((e) => e.path === "/convert");
    const sinkEntry = trace.find((e) => e.path === "/convert/sink");
    expect(convertEntry.inTypes).toEqual(["trigger"]);
    expect(convertEntry.outTypes).toEqual(["position"]);
    expect(sinkEntry.inTypes).toEqual(["position"]);
    expect(sinkEntry.outTypes).toEqual([]);

    const text = traceToString(trace);
    expect(text).toContain("signals=[trigger]→[position]");
    expect(text).toContain("signals=[position]→[]");
  });
});
