# 设备图开发速查文档

## 概述

本文档汇集设备图（`DevicesDAG`）日常开发中的高频决策、最小代码模板、排障步骤与反模式清单，作为各分模块详细文档的速查入口。

## 角色选型

遇到新的交互需求时，先按职责确定落点：

| 需求特征                                         | 选型        | 典型形态                       |
| ------------------------------------------------ | ----------- | ------------------------------ |
| 外部事件转语义信号，或经共享状态反向通知外部     | `device`    | `SubDAGDefinition` 工厂函数    |
| 跨多个下游复用、参与路由分支或位于具体工具之外   | `prefix`    | `createPrefixNodeHandler` 节点 |
| 绑定单一工具、把 `position` 流翻译为对象修改补丁 | `processor` | 工具内部手势处理器             |
| 顺序组合（first → second）或互斥组合（1-of-N）   | `wrapper`   | `WrapperTool` 子类（单节点）   |
| fan-out 一对多分发、多入边汇聚、多路径并发       | 图拓扑      | `addEdge` / 多入边 DAG 节点    |

判据：只有参与多路径并发拓扑的单元才建独立图节点；顺序和互斥组合收拢为 `WrapperTool`。

## 最小代码模板

### 编写 prefix 转换节点

```js
import { SIGNAL_TYPES } from "../index.js";
import { createPrefixNodeHandler } from "../prefixes/index.js";

const handler = createPrefixNodeHandler({
  initialState: { count: 0 },
  handle(packet, ctx) {
    const triggers = packet.signals.filter(
      (s) => s.type === SIGNAL_TYPES.TRIGGER,
    );
    if (triggers.length === 0) return ctx.stop();

    ctx.patchState({ count: ctx.state.count + triggers.length });
    return ctx.forward(
      triggers.map(() => ctx.signal(SIGNAL_TYPES.SUCCESS, undefined)),
    );
  },
});
```

### 编写带会话级服务的 wrapper

```js
import { WrapperTool } from "../tools/wrapper/wrapper-tool.js";

class SessionWrapper extends WrapperTool {
  #sessionKey = null;

  _getSlotExtraServices() {
    return this.#sessionKey ? { undoGroupKey: this.#sessionKey } : null;
  }

  process(packet, ctx) {
    ctx.patchState({ active: Boolean(this.#sessionKey) });
    return this._dispatchToSlot("main", packet, ctx);
  }

  reset() {}

  getDebugInfo() {
    return { sessionKey: this.#sessionKey, slots: this._listSlotIds() };
  }
}
```

### 接入统一入口与严格校验

```js
import {
  DevicesDAG,
  SIGNAL_TYPES,
  dagToString,
  traceToString,
} from "../index.js";

// 测试与开发期推荐开启 strict，捕获异步 handler、跨节点写 state 与非法信号 payload
const dag = new DevicesDAG({ strict: true });
```

## 信号排障三步法

当输入发出后工具没有按预期响应时，按以下顺序定位：

1. **检查拓扑与状态**：打印 `dagToString(dag, { expandWrappers: true })`，核对边名、`[default=...]`、`[in=...]`（多入边自动折叠为 `(shared #id)`）、节点 `{state}` 摘要以及 wrapper 的 `debug:` 槽位输出。
2. **追踪信号变换**：用 `const { trace } = dag.dispatchWithTrace(packet)` 配合 `traceToString(trace)`，逐跳查看 `action`（`route` / `stop` / `stop-empty` / `edge-not-found` / `leaf`）与 `signals=[in]→[out]`，快速定位信号是在哪一跳被过滤、改错类型或断边。
3. **开启 strict 复现**：在单测中以 `new DevicesDAG({ strict: true })` 复跑同一输入，直接暴露被非 strict 模式吞掉的 handler 异常、非法框架信号 payload 或跨节点状态写入。

## 常见坑

- **在 handler 中返回 Promise**：DAG 分发是同步的；异步结果必须通过事件钩子（如 `action:complete`）回传。
- **跨节点写入 `state`**：节点状态遵循单写者原则，只允许拥有者发布自身投影；跨节点通信走信号或事件。
- **跨挂载点复用同一 `SubDAGDefinition` 或 `Tool` 实例**：设备子图闭包持有可变状态，工具实例由注册表防重；每个挂载点必须创建新实例。
- **直接给 `node.handler` 赋值挂工具**：会绕过工具实例注册与 `umount` 钩子链，统一经 `mountWorkflow` 或子图 builder 挂载。
- **展开复制 `ctx` 对象（`{ ...ctx }`）**：`HandlerContext` 的方法定义在原型上，展开会丢失 `forward` / `patchState` / `stop` 等方法；直接传递 `ctx`，或经 `WrapperTool._getSlotExtraServices` 派生槽位服务。
- **手写 `ctx.routeToChild(ctx.defaultRoute || "", signals)`**：改用 `ctx.forward(signals)`；`routeToChild` 仅用于显式指定目标子边。
- **在模块内部另起框架信号枚举**：框架级信号统一从 `SIGNAL_TYPES` 引用，应用级自定义信号独立声明。

## 相关文档

- [DevicesDAG 核心文档](./devices-dag-document.md)
- [handler 上下文（ctx）用法](./handler-context-document.md)
- [状态模型](./state-model-document.md)
- [signal 文档](./signal-document.md)
- [修饰节点文档](../prefixes/docs/prefix-document.md)
- [wrapper（复合设备）](../tools/wrapper/docs/wrapper-document.md)
- [设备图示例](./devices-dag-example.md)
