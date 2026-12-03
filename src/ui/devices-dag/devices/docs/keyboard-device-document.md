# 键盘设备文档

## 概述

键盘设备负责把宿主层已经确认归属到某个 Viewport 的键盘输入，翻译成 Core 内稳定的设备信号。

根路径固定为 `/keyboard`，整体结构由 `createSubDAG("/keyboard")` 构建。

`createKeyboardDevice()` **不接受任何参数**——设备内部预创建了 `STANDARD_KEYBOARD_CODES`（105 个标准键位）的全部 code 节点，每个 code 节点统一 `defaultRoute = "default"`。设备不负责把工具层信号转成 `position` / `displacement`，只负责从原始键盘事件中稳定产出 `trigger` / `trigger-repeat` / `release` / `cancel` 四类工具层信号。

## 节点结构

### 内部结构

键盘设备默认创建以下节点：

```mermaid
flowchart TD
  K("keyboard #1 [handler]")
  K -->|"event"| E("event #2")
  K -->|"keydown"| Kd("keydown #3")
  K -->|"keyup"| Ku("keyup #4")
  K -->|"repeat"| Rp("repeat #5")
  K -->|"cancel"| Cc("cancel #6")
  K -->|"code"| Cd("code #7")

  Cd -->|"Space"| Sp("Space #8 →default")
  Cd -->|"KeyW"| W("KeyW #9 →default")
  Cd -->|"ArrowUp"| Up("ArrowUp #10 →default")
  Cd -->|"KeyA"| A("KeyA #11 →default")
  Cd -->|"..."| Dots("... #N →default")
```

文本形式：

```
keyboard/ (root handler: 更新状态 + 分流)
├── event/ ← 所有原始键盘事件
├── keydown/ ← 非 repeat 的 keydown
├── keyup/ ← keyup 或 end
├── repeat/ ← repeat keydown
├── cancel/ ← cancel
└── code/ ← code 节点容器
    ├── Space/ ← defaultRoute: "default"
    ├── KeyW/ ← defaultRoute: "default"
    ├── ArrowUp/ ← defaultRoute: "default"
    ├── Digit1/ ← defaultRoute: "default"
    ├── KeyA/ ← defaultRoute: "default"
    ├── F1/ ← defaultRoute: "default"
    └── ... 共 105 个
```

所有 105 个 code 节点（从 `KeyA` 到 `ContextMenu`）均**不带 handler**，统一 `defaultRoute: "default"`。

### 外部接入

外部通过 `edge.prefix` 在 code 节点的 `"default"` 边上注入信号转换：

```mermaid
flowchart LR
  Sp("Space #1 →default")
  Sp -->|"default"| P1
  P1[["Space/ #2 [prefix] [handler]"]]
  P1 -->|"default"| WFC[("/workflows/create-circle #3 [tool]")]

  W("KeyW #4 →default")
  W -->|"default"| P2
  P2[["KeyW/ #5 [prefix] [handler]"]]
  P2 -->|"default"| WFW[("/workflows/wasd-move #6 [tool]")]

  A("KeyA #7 →default")
  A -->|"default"| P3
  P3[["KeyA/ #8 [prefix] [handler]"]]
  P3 -->|"default"| WFW

  Up("ArrowUp #9 →default")
  Up -->|"default"| P4
  P4[["ArrowUp/ #10 [prefix] [handler]"]]
  P4 -->|"default"| WFV[("/workflows/viewport #11 [tool]")]
```

## 信号语义

键盘设备内部会把宿主事件规整为两层语义：

- 原始层：`keydown`、`keyup`、`cancel`、`end`
- 工具层：`trigger`、`trigger-repeat`、`release`、`cancel`

转换规则如下：

| 原始信号        | 生成信号         | 条件               |
| --------------- | ---------------- | ------------------ |
| `keydown`       | `trigger`        | `repeat === false` |
| `keydown`       | `trigger-repeat` | `repeat === true`  |
| `keyup` / `end` | `release`        | —                  |
| `cancel`        | `cancel`         | —                  |

`trigger-repeat` 由长按触发的系统 repeat keydown 产生，demo 的 WASD 长按移动即消费此信号持续发出 displacement。

工具层信号类型定义在 `SIGNAL_TYPES`（`dag-core/signal-types.js`）中：

- `SIGNAL_TYPES.TRIGGER` = `"trigger"`
- `SIGNAL_TYPES.TRIGGER_REPEAT` = `"trigger-repeat"`
- `SIGNAL_TYPES.RELEASE` = `"release"`
- `SIGNAL_TYPES.CANCEL` = `"cancel"`

## 设备状态

键盘设备不在闭包中保留按键状态；它只把当前输入包规整为 keydown / keyup / cancel 信号，
并按 `repeat` 标志路由到 repeat 分支。按键是否仍被按住由下游工具或 prefix 自行维护。

## 常量

`STANDARD_KEYBOARD_CODES` 定义了 105 个标准键盘码，涵盖：

| 分类       | 数量 | 示例                                              |
| ---------- | ---- | ------------------------------------------------- |
| 字母       | 26   | `KeyA` ~ `KeyZ`                                   |
| 主键盘数字 | 10   | `Digit0` ~ `Digit9`                               |
| 功能键     | 12   | `F1` ~ `F12`                                      |
| 方向键     | 4    | `ArrowUp` / `Down` / `Left` / `Right`             |
| 导航       | 4    | `Home`, `End`, `PageUp`, `PageDown`               |
| 编辑       | 3    | `Insert`, `Delete`, `Backspace`                   |
| 空白       | 3    | `Space`, `Tab`, `Enter`                           |
| 修饰键     | 8    | `ShiftLeft` / `Right`, `ControlLeft` / `Right` 等 |
| 符号       | 12   | `Minus`, `Equal`, `BracketLeft` / `Right` 等      |
| 小键盘     | 16   | `Numpad0` ~ `Numpad9`, 运算符, 小数点, 回车       |
| 锁定       | 3    | `CapsLock`, `NumLock`, `ScrollLock`               |
| 其它       | 4    | `Escape`, `Pause`, `PrintScreen`, `ContextMenu`   |

`DEVICE_DEFAULT_ROUTE` 定义为字符串 `"default"`，是所有设备叶节点的默认路由名。

从各设备模块直接导入构建函数，常量从 `constant.js` 导入，信号类型从 `dag-core/signal-types.js` 导入：

```js
import { createKeyboardDevice } from "./keyboard-device.js";
import { createMouseDevice } from "./mouse-device.js";
import { createTouchscreenDevice } from "./touchscreen-device.js";
import { createButtonGroupDevice } from "./button-group-device.js";
import { STANDARD_KEYBOARD_CODES, DEVICE_DEFAULT_ROUTE } from "./constant.js";
import { SIGNAL_TYPES } from "../dag-core/signal-types.js";
```

## 一个 Tool 实例只能挂载到一个节点

> [!WARNING]
> 不要将同一个 Tool 实例通过 `mountWorkflow` 挂载到多个不同的 DAG 节点上。

原因：

- Tool 实例内部持有可变状态（如 WASD 坐标工具的 `position`）
- 如果同一实例挂在多个节点上，每次信号到达都会修改这个共享状态
- 不同路径的信号会在彼此不知情的情况下覆盖对方的累积结果
- 卸载时也会导致问题（`unmount` 钩子只在第一个节点卸载时触发一次）

**正确做法**：创建一个共享 workflow 节点，然后通过 `addEdge` 让多条路径汇聚到它，每条路径挂各自的 prefix：

```js
// ✅ 正确：每个键位通过各自 prefix 汇聚到共享 workflow
const wasdPrefix = (code, vector) =>
  createEdgePrefix({
    handler(packet) {
      const signals = packet.signals
        .filter(
          (s) =>
            s.type === SIGNAL_TYPES.TRIGGER ||
            s.type === SIGNAL_TYPES.TRIGGER_REPEAT,
        )
        .map((s) => ({
          type: "displacement",
          context: { value: { ...vector }, code, sourceType: s.type },
        }));
      return signals.length === 0 ? [] : { signals };
    },
  });

const scope = viewport.inputScope;
scope.mountWorkflow("wasd-move", wasdTool);
scope.addEdge({
  from: "keyboard/code/KeyW",
  to: "workflows/wasd-move",
  prefix: wasdPrefix("KeyW", { x: 0, y: -1 }),
});
scope.addEdge({
  from: "keyboard/code/KeyA",
  to: "workflows/wasd-move",
  prefix: wasdPrefix("KeyA", { x: -1, y: 0 }),
});
scope.addEdge({
  from: "keyboard/code/KeyS",
  to: "workflows/wasd-move",
  prefix: wasdPrefix("KeyS", { x: 0, y: 1 }),
});
scope.addEdge({
  from: "keyboard/code/KeyD",
  to: "workflows/wasd-move",
  prefix: wasdPrefix("KeyD", { x: 1, y: 0 }),
});
```

## 推荐挂载方式

键盘设备本身挂在 Viewport 边界下：

```js
viewport.inputScope.mountDevice("keyboard", createKeyboardDevice());
```

所有 workflow 统一通过 `inputScope.mountWorkflow(name, workflow)` 挂载，再用 `inputScope.addEdge({ from, to, prefix })` 接线，使用 `prefix` 注入信号转换逻辑：

```js
const scope = viewport.inputScope;

// 简单的信号转发（如 Space 触发随机圆）
scope.mountWorkflow("create-circle", randomCircleSubDAG);
scope.addEdge({
  from: "keyboard/code/Space",
  to: "workflows/create-circle",
  prefix: createEdgePrefix(buildKeyboardTriggerForwardNodeConfig()),
});

// 需要 viewport 引用的信号转换（如视口平移）
scope.mountWorkflow("viewport", ViewportTool);
scope.addEdge({
  from: "keyboard/code/ArrowUp",
  to: "workflows/viewport",
  prefix: createEdgePrefix(
    buildViewportPositionNodeConfig({ x: 0, y: -1 }, 200),
  ),
});

// 鼠标设备不需要 prefix（信号直接可被工具消费）
scope.mountWorkflow("primary-stroke", strokeTool);
scope.addEdge({ from: "mouse/primary", to: "workflows/primary-stroke" });
```

prefix handler 不应指定 `to:`。路由由 `defaultRoute: "default"` 自动完成。

## 设计要点

- `createKeyboardDevice()` 无参数：预创建全部 105 个标准 code 节点，`defaultRoute` 统一为 `"default"`
- 设备只负责信号产出：原始键盘事件 → `trigger` / `trigger-repeat` / `release` / `cancel`
- 信号转换交给 `edge.prefix`：在 mount 时注入，不修改设备节点
- 多键位汇聚到同一 workflow：通过 `edge.prefix` 各走各的 prefix，汇聚到共享 workflow 节点
- 常量从 `devices/constant.js` 集中管理，各设备模块按需导入

## 相关文档

- [设备定义](./device-document.md)
- [设备图](../../docs/devices-dag-document.md)
- [Core 输入编码](../../../../docs/core-input-encoding.md)
