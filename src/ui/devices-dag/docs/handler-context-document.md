# handler 上下文（ctx）用法文档

## 概述

所有 DevicesDAG 节点 handler 的 `handler(packet, ctx)` 签名的第二个参数 `ctx`，即 `HandlerContext`（`DevicesDAGHandlerContext`），由 `createHandlerContext` 在信号分发、节点卸载（`umount`）与 wrapper 槽位生命周期直调时统一构建。真实 DAG 节点经 `DevicesDAGNode._buildHandlerContext` 委托，wrapper 槽位经 `_buildSlotContext` 复用同一工厂，卸载钩子在 `_umountSubgraph` 中同样经 `createHandlerContext` 构建。所有 handler（设备根节点、prefix handler、工具 processor、卸载钩子，以及直接挂在节点上的裸 handler）拿到的都是同一套接口。

`createPrefixNodeHandler` 仅在此基础上为 `ctx.state` / `ctx.getState()` 叠加 `initialState` 默认值，不引入额外字段。

## 统一上下文原则

所有 handler 和工具 processor 拿到的 `ctx` 都是同一份 `DevicesDAGHandlerContext`。
它是沿 DAG 传递上下文的**唯一来源**，handler 不应将 `ctx` 包进自定义的中间对象后再传给下游方法。

### 规则

- handler / processor 的方法签名应直接接收 `ctx`（或 `context`），不创建包装层
- 若需从 `ctx` 或 `signalPacket` 中提取派生数据，将派生值作为额外参数独立传递，而非把 `ctx` 装入一个新对象
- 违背原则的典型模式：`buildXxxContext(signalPacket, ctx)` 返回 `{ context: ctx, ... }`，迫使下游方法从包装中拆回 `ctx`

### 示例

```js
// ✅ 正确：直接传递 ctx，派生值作为独立参数
process(signalPacket, ctx) {
  const position = resolvePosition(signalPacket);
  this.doSomething(ctx, position);
}

// ❌ 错误：把 ctx 包进自定义上下文对象
process(signalPacket, ctx) {
  const customCtx = { signalPacket, ctx, signals: packet.signals };
  this.doSomething(customCtx);  // 里面还要 customCtx.ctx 才能取回 ctx
}
```

---

## ctx 成员速览

### 节点信息

| 成员                           | 类型                        | 说明                                        |
| ------------------------------ | --------------------------- | ------------------------------------------- |
| `ctx.path`                     | `string`                    | 当前节点路径（如 `/mouse/primary`）         |
| `ctx.dag`                      | `DevicesDAG\|null`          | 所属设备图实例；槽位生命周期上下文为 `null` |
| `ctx.node`                     | `DevicesDAGNode`            | 当前节点                                    |
| `ctx.semantics`                | `Object`                    | 节点语义元数据快照                          |
| `ctx.defaultRoute`             | `string`                    | 当前节点默认出边名                          |
| `ctx.resolvedDefaultRoutePath` | `string`                    | 默认出边的绝对路径                          |
| `ctx.depth`                    | `number`                    | 当前分发深度                                |
| `ctx.execution`                | `{strict, maxDepth, trace}` | 内部执行选项；工具通常不需要读取            |
| `ctx.signalPacket`             | `SignalPacket\|null`        | 当前输入信号包；生命周期直调为 `null`       |

槽位生命周期直调没有信号包，`ctx.signalPacket` 为 `null`；信号经槽位 dispatch 时仍会带上父上下文透传的 `execution`。

### 静态服务上下文

| 成员           | 类型               | 说明                                                                                                        |
| -------------- | ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `ctx.services` | `Readonly<Object>` | 沿 DAG 路径由节点声明式注入的只读冻结基础设施依赖（board、viewport 等），无新声明的下级节点直接复用父级引用 |

静态服务由节点定义注入，handler 返回值无法写入。

### 状态管理

| 成员                                  | 类型                                  | 说明                                                                       |
| ------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------- |
| `ctx.state`                           | `Object`                              | 当前节点状态快照。若走 `createPrefixNodeHandler` 已合并 `initialState`     |
| `ctx.getState()`                      | `() => Object`                        | 重读节点最新状态                                                           |
| `ctx.setState(nextState)`             | `(Object) => Object`                  | 全量覆盖节点状态                                                           |
| `ctx.patchState(partial)`             | `(Object) => Object`                  | 浅合并 `{ ...current, ...partial }`                                        |
| `ctx.getNodeState(pathOrId?)`         | `(string\|number?) => Object`         | 读取任意节点（默认为当前节点）状态；`dag=null` 时对其他路径返回 `{}`       |
| `ctx.setNodeState(pathOrId, state)`   | `(string\|number, Object) => Object`  | 发布自身节点状态；strict 抛错，非 strict 告警；`dag=null` 时不写入其他节点 |
| `ctx.delNodeState(pathOrId, ...keys)` | `(string\|number, ...string) => void` | 删除自身节点状态键；跨节点删除同 `setNodeState` 受限                       |

### 路由

| 成员                             | 类型                              | 说明                                         |
| -------------------------------- | --------------------------------- | -------------------------------------------- |
| `ctx.forward(signals?)`          | `(Array?) => { packets }`         | 沿默认出边或当前剩余路径继续下传信号（常用） |
| `ctx.routeToChild(to, signals?)` | `(string, Array?) => { packets }` | 显式路由到指定相对子路径                     |
| `ctx.stop()`                     | `() => { packets: [] }`           | 终止当前链路                                 |

### 信号构造

| 成员                              | 类型                               | 说明                                           |
| --------------------------------- | ---------------------------------- | ---------------------------------------------- |
| `ctx.signal(type, value, extra?)` | `(string, any, Object?) => Object` | 构造 `{ type, context: { value?, ...extra } }` |

`value` 为 `undefined` 时省略 `context.value`。

```js
ctx.signal("position", { x: 10, y: 20 });
// → { type: "position", context: { value: { x: 10, y: 20 } } }

ctx.signal("displacement", { x: 5, y: 3 }, { position: { x: 120, y: 220 } });
// → { type: "displacement", context: { value: { x: 5, y: 3 }, position: { x: 120, y: 220 } } }

ctx.signal("flush", undefined, { code: "KeyR" });
// → { type: "flush", context: { code: "KeyR" } }
```

---

## 状态管理

### 读取

```js
handler(packet, ctx) {
  const { anchor } = ctx.state;     // 读取快照
  const latest = ctx.getState();    // 读取最新状态
}
```

若 handler 通过 `createPrefixNodeHandler` 包装且提供了 `initialState`，首次调用时通过 `patchState` 将缺失的默认值写入节点 state。此后 `ctx.state` / `ctx.getState()` 与外部 `dag.getNodeState(path)` 形状一致。

```js
// initialState = { phase: "idle" }
// 首次调用后 node.state = { phase: "idle" }
// handler 后续写入：ctx.patchState({ anchor: { x: 10, y: 20 } })
// node.state = { phase: "idle", anchor: { x: 10, y: 20 } }
ctx.state; // { phase: "idle", anchor: { x: 10, y: 20 } }
dag.getNodeState(path); // { phase: "idle", anchor: { x: 10, y: 20 } }  ← 形状一致
```

`createPrefixNodeHandler` 的包装形态：

```js
createPrefixNodeHandler({
  initialState: { anchor: null },
  handle(packet, ctx) {
    // 首次调用时 node.state 已写入 { anchor: null }
    // ctx.state 与 dag.getNodeState(ctx.path) 形状一致
    ctx.patchState({ anchor: current });
    return ctx.routeToChild("tool", packet.signals);
  },
});
```

### 写入

```js
ctx.setState({ anchor: { x: 100, y: 200 }, active: true }); // 全量覆盖
ctx.patchState({ anchor: null }); // 浅合并（常用）
```

### 与 React useState 的异同

| 方面       | React useState                                 | DAG handler ctx                                        |
| ---------- | ---------------------------------------------- | ------------------------------------------------------ |
| 读快照     | `const [state] = useState()` — 一次渲染内不变  | `ctx.state` — handler 入口快照，同次分发内不变         |
| 写新值     | `setState(nextState)` — 队列化，下次渲染才生效 | `ctx.setState(nextState)` — **同步写入节点**，立即生效 |
| 写入后重读 | 同一渲染内不可达新值                           | `ctx.getState()` 可立即读到新值                        |

DAG 的状态写入是**同步**的，`setState` / `patchState` 立即修改节点内部存储，不会延迟。

`ctx.state` 在 handler 入口处一次性构造，`setState` / `patchState` 写入的是节点内部存储，
**不会**修改已解构出来的 `ctx.state` 对象。写入后立即读取 `ctx.state` 得到的是旧值。

```js
// ❌ 错误：state 仍是写入前的快照
const state = ctx.state;
ctx.patchState({ anchor: current });
const x = current.x - state.anchor.x; // state.anchor 可能还是 null

// ✅ 正确：写入后用 getState() 重新读取
ctx.patchState({ anchor: current });
const latest = ctx.getState();
const x = current.x - latest.anchor.x;

// ✅ 也正确：写入前将旧值保留到本地变量
const state = ctx.state;
const anchor = state.anchor;
ctx.patchState({ anchor: current });
const x = current.x - (anchor?.x ?? current.x); // 用本地变量兜底
```

---

## 路由

### `ctx.forward(signals?)`

沿当前节点的 `defaultRoute` 或剩余路径继续下传信号。适用于绝大多数转换或过滤信号的 prefix / device 节点：

```js
// 原样透传
return ctx.forward(packet.signals);

// 转发变换后的信号
return ctx.forward([ctx.signal("position", worldPos)]);
```

若不传 `signals`，默认使用当前 `signalPacket.signals`。

### `ctx.routeToChild(to, signals?)`

显式将信号路由到指定相对子路径（如条件分支或具名子通道）：

```js
return ctx.routeToChild("tool", [ctx.signal("displacement", { x: 5, y: 3 })]);
```

若不传 `signals`，默认使用当前 `signalPacket.signals`。

### `ctx.stop()`

终止当前链路。

```js
return ctx.stop();
```

---

## 典型用法

```js
handler(packet, ctx) {
  // 1. 不感兴趣 → 沿默认出边或剩余路径透传
  if (!interesting(packet)) {
    return ctx.forward(packet.signals);
  }

  // 2. 消费 + 状态写入（如捕获锚点）
  if (shouldCapture) {
    ctx.patchState({ anchor: current });
    return ctx.stop();
  }

  // 3. 状态机切换 + 显式分支路由
  ctx.setState({ phase: "next" });
  return ctx.routeToChild("tool", [
    ctx.signal("position", newPos),
  ]);
}
```

---

## 相关文档

- [开发速查手册](./devices-dag-cookbook-document.md)
- [DevicesDAG 核心文档](./devices-dag-document.md)
- [状态模型](./state-model-document.md)
- [修饰节点文档](../prefixes/docs/prefix-document.md)
- [Core 稳定接口](../../../docs/core-stable-interfaces.md)
- [signal 文档](./signal-document.md)
