# 阶段性稳定接口

## 概述

这一页记录当前 Core 中已经收敛、适合被业务代码直接依赖的最小接口面。

这里的“稳定”指的是：

- 当前代码树中已有明确实现
- 仓库内已有多处调用或测试依赖其语义
- 新功能应优先复用这些接口，而不是再引入旧兼容层

项目处于密集开发阶段，这里的“稳定”不构成跨版本兼容承诺：接口可以随实现直接演进。

同时要注意：

- `/workflows/` 是 Board / Viewport 层的推荐约定，不是 `DevicesDAG` 的硬性限制

## Board 与事件入口

当前业务最常直接依赖的 `Board` 接口包括：

- `enableWorkerMode(worker, options?)`
- `createViewport(rootElement, { width, height }, viewportId)`
- `allocateObjectId()`
- `getBoardApi()`
- `sharedState`

`Board.signalsEventBus` 当前稳定的输入相关事件包括：

### `input`

```js
board.signalsEventBus.emit("input", {
  to: "/viewport-id/device-path",
  signals: [...],
});
```

语义：

- `to` 必须已包含目标 `viewportId`
- `Board` 会把它分发到唯一的 `Board.devicesDAG`
- dispatch 不携带 context 参数；`board` / `boardApi` / `sharedState` 经根节点 `/` 的 services 声明式注入

## SharedStateStore

`Board.sharedState` 是跨信道会话状态的共享存储，服务于"多个设备 + 图外 UI 必须达成一致"的场景。

当前稳定接口：

- `get(key)`
- `set(key, value)`
- `subscribe(key, callback)` — 返回退订函数
- `getSnapshot()`

### 稳定语义

- 多写者、无访问控制，最后写入获胜
- `set` 在值变化时同步通知该键全部订阅者；`Object.is` 相同则跳过
- 订阅者会收到自己写入的回声，需自行容忍
- 订阅者禁止在回调内同步 dispatch 进设备图
- 写 store 不等于触发图内行为——以工具切换为例，完整切换 = `set` store + 发 `tool-switch` 信号

DAG 内经 `services.sharedState` 注入，图外代码持 `Board` 引用直接访问。详见 [shared-state-store 文档](../kernel/utils/docs/shared-state-store-document.md)。

## BoardApiRpc

实现位于 `host/bridges/board-api-rpc.js`。

当前可以稳定依赖的 `BoardApiRpc` 方法包括：

### 生命周期

- `createBoard(options)`
- `destroyBoard()`
- `createViewport(options)`
- `destroyViewport(viewportId)`

### 对象写入

- `createObject(type, props)`
- `addObject(type, props)` — 创建并提交一个对象：持板侧串行完成 id 分配与提交（CLI / daemon 客户端主路径）
- `modifyObject(objectId, patch)`
- `modifyObjects(patches)`
- `appendListItem(objectId, key, items)`
- `replaceListItem(objectId, key, index, item)`
- `removeListItem(objectId, key, index)`
- `commitObjects(objectIds, options?)`
- `deleteObjects(objectIds, options?)`
- `addActiveObjects(objectIds, options?)`
- `discardActiveObjects(objectIds, options?)`
- `eraseData(payload, options?)`

### 分子与超分子（手势高频写主路径）

- `beginMol(objectIds, options?)` / `amendMol(molId, patchesByObject)` / `endMol(molId)` / `abortMol(molId)`
- `beginSupra(key)` / `endSupra(key)` / `abortSupra(key)`

### 查询

- `queryObjects(ids)`
- `queryChunkObjects(chunkIds)`
- `hitTest(range, mode?)`
- `queryChoices()` / `queryRemoteChoices()`
- `queryOpenMols()`
- `queryMolAmendSince(molId, sinceSeq)` — 取指定分子在 seq 水位之后的 amend 段，返回冻结的 groupId/baseParentIds（断线重连对账重发用）
- `queryStateHash()` — 对象状态确定性校验和（digest 比对用）
- `repairStateFromLog()` — 从操作集派生投影局部修复物化对象与静态图（digest 分歧自愈）
- `queryHistory()` / `queryHistoryHash()` — 查询共享历史 DAG、当前 following/group/JoinCursor/writeParentIds 与历史元数据摘要
- `queryViewDigest()` — 查询当前 groupId 与 viewOperationSetRoot
- `previewVersion(versionId)` / `returnToCurrent()` — 进入独立只读历史预览 / 关闭预览并恢复底层 cursor
- `branchFromVersion(versionId)` / `mergeVersions(versionIds)` — 创建 branch group / 写显式 merge-version
- `createGroup(versionId?)` — 以 null origin 创建独立 follow group；缺省使用当前唯一写入版本，多父时先显式 merge
- `followGroup(groupId)` / `unfollowGroup()` / `refollowGroup(groupId)` — 追随、退出、精确重入 group
- `restoreVersion(versionId)` — 在当前写入位置追加恢复基线
- `rebuildHistoryCursorFromLog()` — 按本端日志重算 registry/cursor 并同步派生投影
- `requestDebug(query, extra?)`

### 撤销/重做与其他

- `undo()` / `redo()`
- `reportObjectIdCounter(source, counter)` / `getObjectIdCounters()`
- `flush()` / `onBatchError(handler)`

### 需要特别说明的语义

- `modifyObject` / `appendListItem` / `replaceListItem` / `removeListItem` 当前会被微任务级合并为 `rpc-batch`；`amendMol` 同帧按 `molId` 合并
- `createObject` 当前要求显式传入 `props.id`
- `undo` / `redo` 已落地：路由层 `undo` 支持显式 `targetNodeId`，缺省各撤各的（只撤本端最近操作）

## DevicesDAG

当前建议依赖的 `DevicesDAG` 方法有：

- `getNode(path)`
- `getNodePath(node)`
- `ensureNode(path)`
- `addEdge(fromPath, edgeName, toPath)`
- `removeEdge(fromPath, edgeName)`
- `getNodeState(pathOrId)`
- `setNodeState(pathOrId, state)`
- `configureNode(path, options)`
- `mount(path, handler?, options?)`
- `mountWorkflow(path, workflow)`
- `mountSubDAG(basePath, subDAGDefinition)`
- `dispatch(packet)`
- `unmountWorkflow(path, context?)`
- `unmount(path, context?)`

### 稳定语义

- `configureNode()` **可以** 更新 `handler`、`semantics`、`defaultRoute`、`umount`
- `mountWorkflow(path, workflow)` 接受 **任意路径**；是否使用 `/workflows/` 由上层约定决定
- `workflow` 可以是单个 Tool，也可以是 `SubDAGDefinition`
- `mountSubDAG(basePath, subDAGDefinition)` 使用 `basePath + rootPath` 共同决定最终挂载路径
- 节点身份由 **node id** 决定，不是由路径字符串决定
- 同一节点允许多入边，多条路径可达同一个节点

## DevicesDAGHandlerContext

当前稳定字段包括：

- `node`
- `dag`
- `path`
- `semantics`
- `defaultRoute`
- `resolvedDefaultRoutePath`
- `depth`
- `execution`
- `signalPacket`
- `state`
- `getState()`
- `setState(nextState)`
- `patchState(partial)`
- `getNodeState(pathOrId?)`
- `setNodeState(pathOrId, state)`
- `delNodeState(pathOrId?, ...keys)`
- `routeToChild(to, signals?)`
- `stop()`
- `signal(type, value, extra?)`

### 稳定语义

- 槽位生命周期上下文中 `dag` 与 `signalPacket` 为 `null`；`execution` 是内部执行选项（strict / maxDepth / trace），工具通常不需要读取
- 节点 `state` 是拥有者发布的只读投影；真相源放闭包 / 实例字段
- `setNodeState` / `delNodeState` 仅限写入自身节点，跨节点写入在 strict 模式抛错、非 strict 模式告警；`dag=null` 时不写入其他节点
- `ctx.state` 是入口快照；写入后若要读取最新值，应调用 `getState()`
- `routeToChild()` 是向下转发信号的统一方式
- `signal()` 统一构造 `{ type, context }` 结构

## DevicesDAGHandlerResult

当前 handler 返回值已经收敛为以下字段：

```js
{
  packets?: SignalPacket[],
  redirect?: string,
  stop?: boolean,
}
```

### 稳定语义

- `packets`：后续要继续路由的包列表
- `redirect`：覆盖接下来要走的路径段
- `stop`：立即终止当前链路
- 若显式返回 `packets: []`，当前链路终止
- 若未显式返回 `packets`，则保持默认继续逻辑

## SubDAGDefinition

当前稳定结构如下：

```js
{
  rootPath: "/sub-dag-root",
  rootNodeId: 0,
  nodes: new Map([
    [0, { handler, semantics, defaultRoute, tool, umount }],
  ]),
  edges: [
    { name: "child", fromNodeId: 0, toNodeId: 1 },
  ],
}
```

推荐通过 `createSubDAG(rootPath).build()` 生成，而不是手写旧对象树协议。
该定义只承载结构字段，不承载设备级函数 API。

## Tool

当前建议依赖的 `Tool` 基类接口有：

- `createProcessor()`
- `syncUiOverlay(context?)`
- `createUiOverlayBinding()`
- `process(signalPacket, context)`
- `umount(context?)`
- `reset()`
- `resolveNodeState(context?, statePath?)`
- `writeNodeState(context?, nextState, statePath?)`
- `resolveContextObjects(context?)`
- `setContextObjects(context?, objects)`
- `clearContextObjects(context?)`
- `collectUiOverlayEntries(overlayContext?)`
- `requestUiOverlayRefresh(context?)`
- `on(hookName, listener)` / `off(hookName, listener)`

### 稳定语义

- Tool 是 **叶子消费型处理器**；需要转发信号时由 prefix 或外层 DAG handler 负责，不要把 Tool 当成路由层
- `createProcessor()` 会把 Tool 包装成可挂到 DAG 节点上的 handler
- overlay provider 的注册/注销由 `createUiOverlayBinding()` 负责
- 工具共享对象优先走节点 `state`

## 已移除接口（breaking change）

以下接口曾经稳定，现已移除：

- **`ctx.acc` / handler 返回值的 `acc` 字段（累积上下文）**：整体拆除。
  - 基础设施依赖 → 改用节点声明式 `services`
  - 工具行为控制标志（`autoCommit`、`autoUmountOnApply`）→ 改用工具的显式实例属性
  - 其余链路级参数 → 改用信号字段或平铺 context 键（如 `context.resolvePosition`）
- **handoff / tool-switcher 的 prefix 子图工厂**（`createHandoffSubDAG`、`createToolSwitcherSubDAG`、`createMultiToolPrefixHandler`）：由 `tools/wrapper/` 的 `HandoffWrapperTool`、`ToolSwitcherWrapper` 取代，wrapper 作为普通 Tool 通过 `mountWorkflow` 单节点挂载。
- **button-group 设备的 `onUpdate` 构造选项**：输出信道改走共享状态——设备写入 `services.sharedState`（键为必传的 `stateKey` 选项，由接线层注册，无默认值），消费者（如 DOM 工具栏）通过 `board.sharedState.subscribe` 订阅，接线移到设备外部。
- **touchscreen 设备的 `onUpdate` 构造选项**：载荷与 `touch-contacts` 信号完全重复且零消费者，已删除；`createTouchscreenDevice()` 不再接受参数。

## Viewport

当前建议依赖的 Viewport 接口包括：

### 设备图挂载

设备图挂载入口位于 `viewport.inputScope`（`input-scope.js`）：

- `inputScope.mountDevice(name, subDAGDefinition)`
- `inputScope.mountWorkflow(name, workflow)`
- `inputScope.unmountWorkflow(name, edgesToRemove?)`
- `inputScope.addEdge({ from, to?, name?, prefix? })`
- `inputScope.removeEdge({ from, edge? })`
- 通过 `viewport.devicesDAG` 读取白板级唯一 DAG

### 视口控制

- `setViewportPosition(position)`
- `setViewportScale(scale, screenAnchor?)`
- `setViewportScaleAroundCenter(scale)`
- `setViewportState({ origin?, zoom? })`
- `flushViewportRender()`
- `resizeRenderLayers(width, height, options?)`
- `requestViewportUiRender()`

### 坐标与区块换算

- `screenPointToWorld(screenPoint, origin?, zoom?)`
- `screenToWorld(screenPos)`
- `worldToChunk(worldPos)`
- `screenToChunk(screenPos)`
- `getViewportWorldRect(origin?, zoom?)`
- `worldRectToScreenRect(rect, padding?)`

### UI overlay

- `registerUiOverlayProvider(provider, options?)`
- `unregisterUiOverlayProvider(provider, options?)`

### 协作感知（awareness）

- `addAwarenessListener(listener)` / `removeAwarenessListener(listener)`
- `sendAwareness(data)`

### 稳定语义

- Viewport 不拥有独立 `DevicesDAG`
- 所有挂载最终都代理到 `Board.devicesDAG`
- `inputScope.mountWorkflow()` 的 `name` 支持嵌套路径（如 `tool-switcher/stroke`），可将工具挂到子图内部的透传节点

## 当前不应写成已稳定的部分

以下能力当前不要在业务文档里写成“已可依赖实现”：

- 完整文件模式默认已接通（勿采用此说法）
- `/workflows/` 是 `DevicesDAG` 的硬约束（勿采用此说法；实为 Board / Viewport 层的约定）
- 旧术语 `processor` / `defaultPath` / `configure` 事件可继续扩展（勿采用此说法）

## 相关文档

- [handler 上下文（ctx）用法](../ui/devices-dag/docs/handler-context-document.md)
- [设备图](../ui/devices-dag/docs/devices-dag-document.md)
- [设备定义](../ui/devices-dag/devices/docs/device-document.md)
- [wrapper（复合设备）](../ui/devices-dag/tools/wrapper/docs/wrapper-document.md)
- [对象创建工具](../ui/devices-dag/tools/creator/docs/object-creator-document.md)
- [对象选择工具](../ui/devices-dag/tools/chooser/docs/object-chooser-document.md)
- [对象修改工具](../ui/devices-dag/tools/modifier/docs/object-modifier-document.md)
- [Core 输入流](./core-input-flow.md)
