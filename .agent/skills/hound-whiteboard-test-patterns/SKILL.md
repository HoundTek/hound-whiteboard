---
name: hound-whiteboard-test-patterns
description: Hound Whiteboard 项目的测试模式、目录结构和编写规范。在需要添加、迁移或审查测试时加载。
---

# Hound Whiteboard Test Patterns

## Agent 边界

- 浏览器 / 桌面页面 E2E 不由 agent 执行：不打开 demo / probe 页面手动操作，不启动浏览器自动化。
- 不新增浏览器 / 桌面页面 E2E 测试或脚本；工具级测试仍按本 skill 的归属规则。
- CLI / board / daemon / history 的验证见 `hound-whiteboard-cli` 的「无浏览器冒烟验证」。

## 文件头规则

测试文件（`.test.js`）**不应写 `@module`**。文件头只需要 `@file`、`@description`（可选）和 `@author`：

```javascript
/**
 * @file 区块加载器测试
 * @author Zhou Chenyu
 */
```

原因：测试不被其他模块导入，`@module` 对文档/模块图无贡献；`foo.test.js` 和 `foo.js` 天然配对，路径关系自明。

---

## 测试归属规则

测试文件与源码保持同级 `tests/` 目录：

```
src/
├── tests/                            ← 跨包冒烟 / 集成测试（board-input-flow 等，Mock 工具）
└── ui/devices-dag/tools/
    ├── creator/tests/
    │   ├── stroke-creator.test.js    ← StrokeCreatorTool 所有测试
    │   └── polygon-creator.test.js
    ├── creator/circle/tests/
    │   ├── data-creator.test.js      ← CircleDataCreatorTool 生命周期
    │   └── processors.test.js        ← 三种圆手势 interpret + 端到端
    ├── creator/gesture/tests/
    │   └── two-point-processor.test.js
    ├── modifier/tests/
    │   └── common-object-modifier.test.js
    ├── chooser/tests/
    │   ├── object-chooser.test.js
    │   └── rectangle-object-chooser.test.js
    └── wrapper/tests/
        ├── wrapper-tool.test.js      ← WrapperTool 基座
        ├── handoff-wrapper.test.js   ← handoff 机制 + 真实工具集成
        └── switcher-wrapper.test.js  ← tool-switcher 路由
```

（节选：`creator/ellipse/tests/`、`creator/eraser/tests/`、`modifier/gesture/tests/`、`tools/tests/` 等同样按此规则组织，未在树中展开。）

**规则**：

1. `board-input-flow.test.js` **禁止**放置具体工具的端到端测试 — 只放路由基础设施测试（使用 `CollectingTool` 等通用 Mock）
2. 每个工具的测试 **必须**放在该工具的 `tests/` 目录下，不得跨文件混放
3. 迁移测试后 **必须清理**被迁移文件的 import 语句

## 技术坑点

### 1. 注意 board.width / board.height 是区块边长

`board.width` 和 `board.height` 表示区块边长（存储与载入粒度，不是板尺寸，世界本身无限大）。真实 `Board` / `BoardCore` 构造时会自动归一化为默认值（1024），不会是 `0`。

但 `Viewport.chunkWidth` 的 getter 是 `this.board?.width ?? 0`：如果测试使用的是未初始化 `width`/`height` 的 Mock `board`，或者 `viewport` 尚未挂到 `board.viewports` 上，`worldToChunk` 会返回 `null`，`ensureObject` 随即返回 `false`，**对象创建静默失败**。需要显式指定较小区块边长（或使用 Mock `board`）时，在测试里明确设置：

```js
board.viewports.set("main", viewport);
board.width = 800; // Mock board 或需要覆盖默认 1024 区块边长时显式设置
board.height = 600;
```

如果测试不涉及位置→区块解析（如纯 DAG 路由测试、Mock 测试），可以省略。

### 2. dispatch 时必须传递上下文

当直接通过 DAG dispatch（绕过 `board.signalsEventBus.emit("input", ...)`）时，**必须传递 `{ board, viewport }` 上下文**：

```js
const accumulatedContext = { board, viewport };

viewport.devicesDAG.dispatch(
  {
    to: "/main/workflow",
    signals: [{ type: "position", context: { value: { x: 1, y: 1 } } }],
  },
  accumulatedContext,
); // ← 必须！
```

原因：通过 `builder.node().tool(tool)` 挂载的工具有 `toolContext = {}`，`board` 和 `viewport` 只能从 dispatch 的 accumulated context 获取。而 `board.signalsEventBus.emit("input", ...)` 内部已自动添加该上下文，不需要手动传递。

### 3. modifier 双通道：position + displacement

`GestureBasedObjectModifierTool`（包括 `CommonObjectModifierTool`）同时接受 `position`（绝对坐标）和 `displacement`（相对位移）两种信号：

| 信号           | 行为                                             |
| -------------- | ------------------------------------------------ |
| `position`     | 驱动手势状态机（begin → update → end/cancel）    |
| `displacement` | 无状态增量，直接累加到对象位置，不参与手势状态机 |

```js
// ✅ position 信号（绝对世界坐标）
emit("input", {
  signals: [{ type: "position", context: { value: { x: 10, y: 10 } } }],
});

// ✅ displacement 信号（相对位移增量）
emit("input", {
  signals: [{ type: "displacement", context: { value: { x: 3, y: 0 } } }],
});

// ✅ 两者并存
emit("input", {
  signals: [
    { type: "position", context: { value: { x: 10, y: 10 } } },
    { type: "displacement", context: { value: { x: 3, y: 0 } } },
  ],
});
```

手势生命周期（position 驱动）：

| 信号            | 作用                               |
| --------------- | ---------------------------------- |
| 首个 `position` | 记录锚点，启动手势（对象暂不动）   |
| 后续 `position` | 以锚点为基准计算位移并更新对象位置 |
| `end`           | 结束手势，对象保留在 AOM 动态图中  |
| `success`       | 将修改提交到静态图                 |

Displacement 特性：

- **无准入检测**：displacement 信号到达时跳过 `canBeginGesture`
- **可与 position 叠加**：同帧内先执行 position 手势更新，再累加 displacement 增量
- **锚点同步**：`DragGestureProcessor.displace` 在平移对象后同步平移各对象基准位置（锚点不动），使后续 position 不产生跳跃
- **cancel 兼容**：如果手势未激活，`DragGestureProcessor.displace` 会在首次 displacement 时记录初始位置，确保 cancel 能正确回退

### 4. 断言要验证实际效果

不要只检查对象非空，或只断言 AOM 里有 1 个对象。直接验证对象状态：

```js
// ✅ 强断言：验证位置确实变了
expect(creatorTool.obj.position.serialize()).toEqual({
  x: createdPosition.x + 3,
  y: createdPosition.y,
});

// ✅ 强断言：验证对象已落到正确的区块
expect(ownerChunk.objectManager.getObject(obj.id)).toBe(obj);

// ❌ 弱断言：无法发现 displacement 被静默忽略
expect(obj).not.toBeNull();
expect(AOM.size).toBe(1);
```

`.not.toBeNull()` 仅应在结构验证（如检查 DAG 节点是否存在）时使用。

补充原则：

- 修改类操作同时断言修改前和修改后的状态
- 失败路径也要断言：拒绝、回滚、错误信息、状态未变
- 异步操作必须 await 或 flush，确保断言发生在副作用之后
- 不要只断言「调用过」，还要断言调用的结果

## Fixture 与确定性

- 在进入被测路径前初始化所有必需的配置、尺寸、依赖和上下文；缺失字段可能让逻辑静默返回
- 绕过公共入口直接调用内部 API 时，传入与公共入口相同的上下文和依赖
- 每个输入通道分别覆盖，再覆盖组合场景；只测主通道容易漏掉另一条路径
- 测试之间保持隔离：临时目录唯一、全局状态复位、mock 在 `afterEach` 中恢复
- 清理放在 `finally` 或统一的 teardown 中，失败时也要执行
- 避免依赖真实时间、随机数、文件顺序和网络；必要时注入时钟、ID 生成器或使用固定种子

## 排查静默失败

测试通过但功能实际没生效时，按以下顺序排查：

1. 被测对象依赖的配置是否初始化（尺寸、容量、开关、默认值）
2. 绕过公共入口时是否漏传上下文、依赖或标志位
3. 是否只覆盖了主输入通道，另一条通道被忽略
4. 断言是否太弱，只检查了非空或数量
5. 前一个测试是否留下了全局状态、临时文件或未恢复的 mock
6. 异步副作用是否在断言之后才发生
7. fixture 是否为空，导致测试在空转上通过

对关键 fixture 加自检断言：数据量、条目数、已加载对象数应大于 0。断言失败应抛错，不要降级为警告。

## 迁移与审查

迁移测试时：

- 保留原覆盖范围，不要因为拆分而丢失场景
- 更新 import 路径，删除不再使用的引用
- 合并重复用例，避免同一行为在多个文件里重复测试
- 先跑目标文件，再跑全量测试

审查测试时：

- 断言是否验证了实际效果
- fixture 是否有效、是否清理
- 是否覆盖失败路径和边界条件
- 是否存在顺序依赖或共享可变状态
- 是否只测了 mock，没有测真实集成路径
