# HoundWhiteboard Core 总览

本文档提供 `src/kernel/` + `src/ui/` + `src/host/bridges/` 当前实现的总览，重点说明 UI 线程、Worker 线程与 kernel 核心层如何协作。

更细的路径级边界见 [core-runtime-boundaries.md](./core-runtime-boundaries.md)。

## 运行时分层

当前 Core 可以按职责分为四层：

1. **宿主层**：Tauri（Rust 可信执行面：safe-io commands）/ 模板页面 / DOM 事件绑定
2. **UI 线程层**：`src/ui/**`
3. **Worker 层**：`src/host/**` + `src/renderers/**`
4. **Kernel 层**：`src/kernel/**`

其中 `src/kernel/` + `src/ui/` + `src/host/bridges/` 主要覆盖后 3 层。

四层之外有两个独立包：`src/io/`（安全文件操作，core / driver / adapter / api 分层，经 PersistenceAdapter 缝注入组合根）与 `src/cli/`（命令行第二前端，独立 Node 进程，写命令经当前 owner 的 WebSocket RPC 执行，无 owner 时自治直写）。

### 四端一板部署全景

```mermaid
flowchart LR
    GUI["GUI（Core Worker）"]
    CLI["CLI"]
    TUIMCP["TUI / MCP"]
    WEB["web demo（浏览器）"]
    DM["持板 daemon（唯一落盘方）"]
    RS["relay（仅跨机协作）"]

    GUI -->|"本机直连：WebSocket 协作通道"| DM
    CLI -->|"本机直连：WebSocket RPC"| DM
    TUIMCP -->|"本机直连：WebSocket RPC"| DM
    WEB -->|"经 relay 房间"| RS
    DM -->|"跨机时桥接"| RS
    GUI -->|"跨机时 syncUrl"| RS
```

一块板目录只有一个 owner：GUI 作为 owner 时自己写盘并开本地 owner RPC 端点；GUI 持盘时 daemon 可作为 proxy 转发 CLI RPC；无 GUI 时 daemon 自己 claim 并持板。GUI 退出并释放 claim 后，proxy daemon 接管板目录并转为 owner（请求触发或轮询），此后由它落盘。本机端不经过 relay；relay 只承载跨机协作。

### UI 线程层

UI 线程负责：

- `Board`：白板级 facade，持有 `DevicesDAG`、`signalsEventBus`、`Viewport` 集合
- `Viewport`：DOM canvas、overlay、坐标换算、Worker 同步
- `devices-dag/`：设备子图、prefix、tool 与输入路由
- `UiRenderer`：UI overlay 渲染
- `AwarenessOverlay`：协作感知装饰层（远程选择按来源着色框与来源标签、远程光标、远程框选矩形、远程手势中间帧预览）
- `BoardApiRpc`：把 UI 侧读写请求转成 Worker RPC

### Worker 层

Worker 层负责真正的数据与渲染权威：

- `CoreWorkerRuntime`：`src/host/core-worker.js` 中的消息入口与 RPC 调度器
- `BoardCore`：对象、区块、AOM、HistoryGraph、持久化协调
- `ViewportCore`：Worker 视口状态、区块缓冲、`ViewportRenderer` 渲染输出
- `ActiveObjectManager`：交互态对象与动态层关系
- `kernel/chunk/`：区块、加载器、区块对象管理
- `kernel/hit/`：操作记录、只增日志、提交边界、共享操作 DAG、Follow Group 与 Join Cursor
- `kernel/projection/`：版本板面投影、应然/物化投影与局部自愈
- `kernel/store/`：会话存储（日志跟随者增量落盘与会话恢复）
- `renderers/canvas/`：`ViewportRenderer` 与 Worker 侧脏区绘制
- `host/sync/`：协作同步（`network-coordinator` 协调器、`relay-server` 无状态中继、`amend-forwarder` amend 转发）与周期 digest 对账

### Kernel 层

Kernel 不依赖 DOM，也不依赖 Worker 宿主：

- `kernel/objects/`：对象模型、反序列化
- `kernel/range/`：几何范围与相交判断
- `renderers/canvas/`：其中的渲染器基类与调度器（不含 `ViewportRenderer`）
- `kernel/types/`：跨线程共享类型定义
- `kernel/utils/`：数学、图结构、事件总线、路径工具、计数池

## 当前主链路

### 白板初始化

1. 宿主创建 `Worker(new URL("../host/core-worker.js", import.meta.url))`
2. UI 线程创建 `Board`
3. `Board.enableWorkerMode(worker)` 创建 `BoardApiRpc`
4. `BoardApiRpc.createBoard(...)` 在 Worker 中创建 `BoardCore`
5. `Board.createViewport(...)` 创建 UI 侧 `Viewport`
6. `BoardApiRpc.createViewport(...)` 在 Worker 中创建 `ViewportCore`
7. `Viewport.startWorkerSync()` 启动 `viewport-change` 与 `request-render-flush` 循环

`createBoard` 携带有效 `rootPath` 时，Worker 侧装配 tauri driver 自行落盘，并经 Rust `start_owner_rpc` claim 板目录、开本地 owner RPC 端点；已有活 owner 时开板失败，不再探测/spawn daemon。GUI 持久化开板按区块懒加载：只读元数据、日志、trash 与区块元数据，对象实例由视口与操作路由按需 FULL 加载。`syncUrl` 存在时装配 `network-coordinator` 连接协作中继（core-worker.js，失败自动重试，不阻塞开板）。web demo（浏览器无 Tauri）无文件系统能力，`rootPath` 为空降级内存模式 + relay 同步（demo/whiteboard.js）。

### demo web 模式

web 模式以 `yarn relay`（启动 WebSocket 中继）+ `yarn demo:web`（静态托管 demo 页）运行：浏览器双开 demo 页即两个协作端，经 relay 房间交换操作记录与 amend / awareness 消息；板落盘由连同一房间的持板 daemon 承担（无 daemon 则各端仅存内存）。

### 输入与工具

1. 宿主先判断输入属于哪个 viewport，并编码成 `SignalPacket`
2. 宿主调用 `board.signalsEventBus.emit("input", { to, signals })`
3. `Board` 按 `to` 中的 `viewportId` 把包送进唯一的 `Board.devicesDAG`
4. `DevicesDAG` 从 `/${viewportId}` 子树继续路由
5. 设备节点负责把宿主输入规整成稳定设备信号
6. prefix 节点负责注入参数、边级转换与局部路由；wrapper 节点内部完成顺序/互斥组合（handoff、tool-switcher）
7. tool 叶子消费最终信号，并通过 `boardApi` 或 `viewport` 修改状态

### 渲染

1. tool 通过 `BoardApiRpc` 调用 RPC（手势高频写主路径为 `beginMol` / `amendMol` / `endMol`，前端 `LocalUndoGroupManager` 在本地维护选区会话撤销分组）
2. Worker 侧 `BoardCore` / `ActiveObjectManager` 按操作类型选择性地触发 render hooks：
   - `createObject` / `modifyObject` 不涉及静态图变化，只触发 `requestActiveRender`
   - `commitObjects`（apply 到静态图）才同时触发 `requestStaticRenderForObjects` + `requestActiveRender`
3. `ViewportCore` 失效 `ViewportRenderer`，并在 flush 时输出 `render-frame`
4. UI 侧 `Viewport` 接收 `liveBitmap` 并绘制到显示 canvas
5. `UiRenderer` 在 UI 线程补绘 overlay

## Core 的职责范围

### UI 侧职责

- 输入归属与路由入口
- 设备图挂载与 workflow 编排
- 视口 DOM 生命周期
- overlay 渲染
- 对 Worker API 的异步封装
- 本地 `objectId` 分配（`Board.allocateObjectId()`）

### Worker 侧职责

- 对象与区块的真实权威状态
- 命中查询与对象摘要查询
- AOM 动态层与静态图提交
- 视口区块缓冲与位图渲染
- 操作日志、共享历史 DAG 与本地历史 cursor（撤销/重做/预览/分支/恢复/远端应用）
- 会话落盘与恢复（日志跟随者）

### Kernel 层职责

- 对象、范围、渲染器基类的纯逻辑复用
- Worker / UI / Node 测试之间共享的数据结构与算法
- JSDoc typedef 与协议约定
- 文档与操作的权威模型（hit）与持久化逻辑（`kernel/store/`，文件读写的 `SessionDriver` 由外部注入）

## 协作同步

```mermaid
sequenceDiagram
    participant A as 本端 BoardCore
    participant R as relay
    participant B as 对端 BoardCore

    A->>R: 本地 commit → 操作记录广播
    R->>B: 转发记录
    B->>B: 500ms 延迟容忍窗内接入 applyRemoteOperations
    A->>R: 30s 周期 digest（{logSize, logHash, historyHash, stateHash, layerHash, openMols, groupId, viewOperationSetRoot}）
    R->>B: 转发 digest
    B->>B: historyHash 比对共享 DAG
    alt 历史分歧
        B->>B: 从权威日志重建 DAG、registry/cursor 与检查点
    else 同组同视图根的物化分歧
        B->>B: repairStateFromLog 局部修复对象或区块
    else 不同组或不同视图根
        B->>B: 按本端日志重算 cursor，跳过跨视图修复
    end
```

本地操作 commit 后经中继广播；对端在 500ms 延迟容忍窗内把远程记录接入 `applyRemoteOperations`（窗内乱序按确定性定序吸收）。每 30s 周期交换 digest 对账。`historyHash` 按版本 id 排序聚合 `parentIds` 与 `operationSetRoot`，不依赖本地 cursor；历史分歧经 `repairHistoryFromLog` 从权威日志重建真实 DAG，再从当前 JoinCursor 检查点恢复。仅当 groupId 与 viewOperationSetRoot 一致时才比较 `stateHash` / `layerHash`，物化分歧经 `repairStateFromLog` 只修不同对象或区块，不改写日志。不同 group 的合法视图差异不做跨组修复。

## 当前状态

- 项目处于密集开发阶段，白板功能与持久化格式尚不稳定；板格式与接口可能随实现直接演进，不保证兼容旧版本
- Worker mode 是当前主路径
- `Board` / `Viewport` / `BoardApiRpc` / `BoardCore` / `ViewportCore` 已接通
- devices / prefixes / tools 全部停留在 UI 线程
- 高频对象修改通过 `rpc-batch` 做微任务级合并发送
- `hitTest`、`queryObjects`、`queryChunkObjects` 已接到 Worker 权威状态
- `undo` / `redo` 已接通（含侧栏按钮与快捷键）
- 持久化已接通：demo 以 `~/hound-whiteboard/demo-board` 为板目录运行，撤销历史穿越重开
- CLI 前端已接通：写命令经当前 owner（daemon owner/proxy 或 GUI owner 的本地 RPC），读命令可直读板文件；本机所有权模型为「一个板文件夹一个 owner，owner 自己落盘」——GUI 开板即 claim 并开 owner RPC 端点，无 GUI 时 daemon 是 owner，GUI 持盘时 daemon 是 proxy，GUI 退出释放 claim 后 proxy daemon 接管为 owner；GUI 与 daemon owner 都按区块部分驻留（daemon 的 `--resident-chunks` 默认 32），对象实例由视口与路由按需加载。CLI 请求携带自己的 source。relay 只承载跨机协作（详见 cli-document.md daemon 章节）

## 术语定义

- **SignalPacket**：输入系统里的标准信号包，形如 `{ to, signals }`
- **静态图**：区块内稳定层叠关系，保存在 `ChunkObjectManager.staticGraph`
- **动态图 / AOM**：交互态对象与临时层关系，由 `ActiveObjectManager` 维护
- **LightweightObjectEntry**：UI 工具链里传递的轻量对象协议，定义于 `kernel/types/types.js`
- **render hook**：AOM / BoardCore 通知视口重绘的注入式桥
- **choice（命名选择）**：活动对象的命名分组，跨端以 `"{source}/{choice}"` 区分同名 choice
- **分子（mol）**：手势高频写与单次原子批的记录单位（`beginMol` / `amendMol` / `endMol` / `abortMol` / `allocateMolId`）；长会话撤销分组在前端 `LocalUndoGroupManager` 维护
- **层位边**：对象操作记录与 trash 条目携带的 `below` / `above` 前驱后继，回图与回放的层位依据
- **digest / 自愈**：协作对账摘要 `{logSize, logHash, historyHash, objects, stateHash, derivedStateHash, layerHash, derivedLayerHash, fullResidency, openMols, groupId, viewOperationSetRoot}`；历史分歧从权威日志重建真实 DAG，只有同组同视图根才经 `repairStateFromLog` 局部自愈

## 相关文档

- [core-modules.md](./core-modules.md)
- [core-data-model.md](./core-data-model.md)
- [core-input-flow.md](./core-input-flow.md)
- [core-runtime-boundaries.md](./core-runtime-boundaries.md)
- [core-stable-interfaces.md](./core-stable-interfaces.md)
- [cli-document.md](../cli/docs/cli-document.md)
