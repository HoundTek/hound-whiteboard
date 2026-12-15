# Core 数据模型与术语统一

本文档整理 `src/kernel/` + `src/ui/` + `src/host/bridges/` 当前实现中的核心数据模型，并明确 UI 线程、Worker 与 Kernel 层之间的权威边界。

## 数据权威划分

### UI 线程

UI 线程持有：

- `Board`
- `DevicesDAG`
- `signalsEventBus`
- `Viewport`
- tools / prefixes / devices
- 工具链中的轻量对象条目（creator `_entry`、chooser / modifier 条目）

这些对象主要服务于输入编排、局部交互和 UI overlay，不是最终对象与区块权威。

### Worker 线程

Worker 线程持有真正的 Core 数据权威：

- `BoardCore`
- `ViewportCore`
- `ActiveObjectManager`
- `Chunk` / `ChunkLoader` / `ChunkObjectManager`
- Worker 侧 base/live 渲染器
- `HistoryGraph`

### Shared 纯模型层

UI 与 Worker 共用：

- `kernel/objects/`
- `kernel/range/`
- `renderers/canvas/`
- `kernel/types/`
- `kernel/utils/`

## 白板级模型

### `Board`

`Board` 是 UI 侧白板 facade，负责：

- 持有唯一 `DevicesDAG`
- 持有 `signalsEventBus`
- 管理 `viewports`
- 通过 `BoardApiRpc` 与 Worker 通信
- 通过本地 `IncrementalIdPool` 分配来源命名空间字符串 `objectId`

### `BoardCore`

`BoardCore` 定义在 `src/kernel/board/board-core.js`，是 Worker 侧真实白板状态，关键字段按用途分组：

- 板级参数：`width` / `height`（**区块边长**，存储与载入粒度）、`rootPath`（板目录）。世界无限，板本身没有尺寸
- 持久化：`persistenceAdapter`（区块元数据与对象的读写契约）、`trash`（已删除对象的内存回收站，撤销删除的回图依据）
- 日志与历史：`operationLog`（hit 记录池）、`historyGraph`（共享版本 DAG 与持久化操作集）、`hitCommitter`（分子操作的 commit 边界单点）；view/write cursor 由 BoardApi 本地持有
- 区块装载：`chunkLoaded`（区块被哪些加载器以何种策略持有）、`objectLoaded`（当前驻留对象）、`chunkLoadEventBus`、`rootChunkLoader`
- 渲染钩子：`aomRenderHooks`（AOM 到渲染失效的注入式钩子）
- 动态图：`activeObjectManager`（活动对象动态图）、`activityEventBus`（AOM 活动事件总线）
- 私有：`#objectCoverChunks`（对象覆盖区块索引的唯一权威副本）、`#objectIdCounters`（各来源的已分配 id 计数，随板元数据持久化）

## objectId 模型

对象 id 是携带来源命名空间的字符串（如 `demo/1`），由 `IncrementalIdPool`（包装 `CounterPool`）分配。当前 `objectId` 分配规则：

1. UI 工具通过 `Board.allocateObjectId()` 申请 id
2. `Board` 使用本地 `IncrementalIdPool` 递增分配字符串 id，并经 `reportObjectIdCounter` 上报计数
3. `BoardApiRpc.createObject(type, { id, ... })` 把显式 id 发往 Worker
4. Worker 校验重复 id 后创建对象并加入 AOM；已上报的 id 池计数随会话元数据持久化，重开时续种防碰撞

角色：UI 分配、Worker 校验。`BoardCore.allocateObjectId(source)` 负责 Core 内部创建对象（如数据擦除分裂）的 id 分配；`BoardApi.addObject` 在持板侧串行完成分配与提交，供非本地前端（CLI / daemon 客户端）使用。

## 区块级模型

### `Chunk`

单个区块的运行时实体，包含：

- 区块二维坐标与区块 id
- `objectManager: ChunkObjectManager`
- 加载状态与邻接关系

### `ChunkObjectManager`

区块对象管理器，负责：

- `staticGraph`：区块内静态层叠图
- 覆盖区块索引的同步与序列化
- 区块元数据的加载 / 保存

当前覆盖区块索引的权威副本集中在 `BoardCore.#objectCoverChunks`。`ChunkObjectManager` 有 `board` 时会委托给 `BoardCore`，只有无 `board` 的局部测试场景才回退到本地存储。

### `chunkLoaded`

`BoardCore.chunkLoaded` 的值结构可概括为：

```js
Map<chunkId, {
  chunk,
  tempLoadedCount,
  fullLoadedCount,
  loaderStrategy,
}>
```

它表示区块当前被哪些加载器以何种策略持有，而不是对象几何本身。

## 对象级模型

### 真实对象实例

真实对象实例定义在 `kernel/objects/`，基类是 `BasicObject`，再派生出笔画、容器、一维/二维图形等对象类型。

统一字段主要包括：

- `id`
- `position`
- `transform`
- `property`
- `data`
- `rich`

### 轻量对象条目（`LightweightObjectEntry`）

`LightweightObjectEntry` 定义在 `src/kernel/types/types.js`。

它是 UI 工具链里传递对象信息的统一纯数据协议：

```js
{
  id: string,
  type: string,
  position: Vector | { x, y },
  transform?: TransformMatrix2D,
  boundingBox?: RectangleRange,
  range?: Range,
  property: Record<string, any>,
  data: Record<string, any>,
}
```

当前主要有两类场景：

| 场景   | 来源                                     | 特征                                                           |
| ------ | ---------------------------------------- | -------------------------------------------------------------- |
| 创建态 | creator `_entry`                         | `position` 往往是 `Vector`，通常还没有 `range` / `boundingBox` |
| 摘要态 | Worker 侧摘要反序列化                    | `position` 是纯对象快照，并附带 `range` / `boundingBox`        |

消费端通常通过 `Vector.parse()` 之类的逻辑统一处理两种 `position` 形态。

### `ObjectSummary`

跨线程查询返回的对象摘要同样定义在 `kernel/types/types.js`，通常包含：

- `id`
- `type`
- `isActive`
- `choice`（所属命名选择名；匿名选择或无选择时缺省）
- `position`
- `transform`
- `boundingBox`
- `range`
- `property`
- `data`

`queryObjects()` 返回 `ObjectSummary`；`hitTest()` 只返回 objectId 列表，消费端随后经 `queryObjects()` 取摘要。其字段是 `LightweightObjectEntry` 的超集，顶层另多 `isActive` / `choice`，查询结果按 `ObjectSummary` 接即可。

## 动态图与静态图

### 静态图

- 分布在各 `ChunkObjectManager.staticGraph`
- 描述已提交对象的稳定层叠关系
- `commitObjects()` 最终会把活动对象写回这部分结构

### 动态图（AOM）

- 由 `ActiveObjectManager` 管理
- 描述创建、选择、修改等交互态对象与临时层关系
- AOM 内对象由 Worker 侧 `ViewportRenderer` 的输出层负责绘制（AOM 中存在的对象不会回退到静态缓存）

AOM 内部关键结构包括：

- `activeObjects`
- `activeObjectIndex`
- `inactiveGraph`（三态模型的非活动层成员：被 pickup 一并纳入 AOM 的层成员，仍在 AOM 中）
- `layerOrder`（层序自下而上；包含 active、inactive 与 sealed 层）
- `layerIndex`
- `onLayer`
- `sealed` 层（apply 后位于其他 active 层上方、对象已写入静态图但层仍保留为层序锚点；静态渲染按 `aom.has` 过滤，绘制由 AOM inactive 层承担，待下方 active 层结束后清理）
- `#localChoices` / `#remoteChoices`（命名选择注册表，本地与远端分表）
- `baseObjectSnapshotWorldRanges`
- `baseObjectSnapshotCoverChunks`

命名选择（choice）跨端以 `"{source}/{choice}"` 形式的引用区分同名 choice（不同来源可同时选择同一对象），choice 名因此禁止含 `/`。

## 分子与超分子

分子（mol）是手势高频写的记录单位：一次交互经 `beginMol(objectIds)` 开口，中间帧经 `amendMol(molId, patchesByObject)` 累积增量，`endMol(molId)` 闭合落效果记录，`abortMol(molId)` 丢弃。每个 mol 在 begin 时冻结 `groupId + baseParentIds`，供 volatile 预览和 INIT 对账使用。操作记录还包括 `close-supra`、显式 `merge-version`、`restore-version` 与 `branch-group`（见 [operation-document.md](../kernel/hit/docs/operation-document.md)）。

超分子（supra）以 `supraId` 把同会话的分子记录即时归组：`beginSupra(key)` / `endSupra(key)` 对应工具层一次完整工作流，`endSupra` 在成员不少于 2 条时追加 `close-supra` 记录，Undo 按 supraId 展开逻辑成员，不要求成员连续。`discard` 型 unchoose 用 `restore` 快照表达放弃修改。

对象操作记录携带提交/提取时刻的层位边效果（`below` / `above`），回放与远端直接应用记录边而不做几何重算；`delete-object` 记录的 `chunks` 层位边使跨会话撤销删除能按原层位关系回图。

### 对象生命周期

```mermaid
stateDiagram-v2
    [*] --> 活动对象: createObject / beginMol
    活动对象 --> 静态图: endMol 闭合 / commitObjects
    静态图 --> 活动对象: addActiveObjects（choose / modify 提取）
    静态图 --> 非活动层成员: pickup 随活动对象一并纳入 AOM
    非活动层成员 --> 静态图: commitObjects
    静态图 --> trash: deleteObjects（delete-object 记录）
    trash --> 静态图: 撤销删除（按 chunks 层位边回图）
    活动对象 --> 静态图: abortMol / discard（无效果落回）
```

活动与非活动对象都在 AOM 中（`aom.has(id) === true`），分子会话的 begin/amend/end/abort 驱动各态之间的迁移；trash 条目删除时刻的层位边是回图依据。

## 视口与渲染模型

### UI 侧 `Viewport`

`Viewport` 持有：

- `origin`
- `zoom`
- `width` / `height`
- DOM `canvas`
- `uiCanvas`
- `UiRenderer`

它负责屏幕坐标与世界坐标换算、workflow 挂载代理，以及把 Worker 帧绘制到页面。

### Worker 侧 `ViewportCore`

`ViewportCore` 持有：

- `origin`
- `zoom`
- `width` / `height`
- `chunkLoader`
- `renderer`
- `#frameDirty`
- `#frameId`

它负责：

- 视口区块缓冲管理
- `ViewportRenderer` 的缓存 / 输出失效与 flush
- 输出 `render-frame`，当前帧数据核心是 `liveBitmap`

## 持久化模型

当前持久化需要分“代码中的协议”与“默认运行时接线”理解。

### 已有协议

- `BoardCore` 通过 `persistenceAdapter` 暴露 `loadChunkMetadata` / `saveChunkMetadata` / `loadObjects` / `saveObjects` / `deleteObject`（契约与默认实现位于 `kernel/board/persistence-adapter.js`）
- 会话存储布局与恢复语义位于 `kernel/store/`（详见 [file-structure.md](./file-structure.md)）
- 文件操作实现位于 `io/` 包（driver / adapter）

### 默认运行时现状

- demo 以 `~/hound-whiteboard/demo-board` 为板目录运行于持久化模式（Tauri 可用时；浏览器 web demo 无文件系统能力，降级内存模式）
- 落盘主结构是：
  - `chunks/{chunkId}.json`：`{ tierGraph, objectCoverIndex, objectTypes }`
  - `objects/{encodeURIComponent(objectId)}.json`：扁平对象文件
  - `trash/{encodeURIComponent(objectId)}.json`：trash 条目（含层位边）
  - `hit/{encodeURIComponent(source)}/seg-{NNNNNN}.jsonl`：per-source 操作日志流
  - `meta/{encodeURIComponent(source)}.json`：per-source 元数据分片（计数与时间水位）
  - `board.json`：板元数据

### digest 与自愈

协作端周期交换 digest（`{logSize, logHash, historyHash, objects, stateHash, derivedStateHash, layerHash, derivedLayerHash, fullResidency, openMols, groupId, viewOperationSetRoot}`）做对账：`logSize` / `logHash` 比对日志水位与内容，`openMols` 对账未闭合分子及其 `groupId/baseParentIds`，`historyHash` 是按 id 排序的真实历史元数据摘要；`stateHash` / `layerHash` 是当前 JoinCursor 的物化对象与静态图摘要，derived 对应字段是同一操作集的应然投影。只有 groupId 与 viewOperationSetRoot 一致才比较视图哈希；不同 group 的合法视图差异不做跨组物化修复。历史分歧经 `repairHistoryFromLog` 从权威日志重建真实 DAG 并从当前游标检查点恢复；物化对象或层序分歧经 `repairStateFromLog` 只修不同叶子，不改写日志、不回放全日志。

落盘权威属于 owner：每块板由一个 owner 独占落盘（进程内 BoardCore + 日志跟随者）。GUI 作为 owner 时由 Worker 内装配的日志跟随者直接落盘并开本地 owner RPC 端点；CLI 启动的 daemon 作为 owner 时由 daemon 落盘，GUI 退出释放 claim 后 proxy daemon 接管落盘。daemon owner 按区块部分驻留：开板只载日志、trash 与区块元数据，对象实例由查询/写/undo 路由按需 FullLoad，驻留预算由 `--resident-chunks` 控制。非 owner 不直接写目录。

```mermaid
flowchart LR
    BC["BoardCore（权威状态）"] -->|append 事件| JR["journaler（微任务合批、指纹调和）"]
    JR -->|新记录按 source 分组| HIT["hit/{source}/seg-*.jsonl"]
    JR -->|对象调和（写权仲裁：远程活动跳过）| OBJ["objects/*.json"]
    JR -->|trash 条目| TRASH["trash/*.json"]
    JR -->|层叠图指纹比对| CHUNK["chunks/*.json"]
    JR -->|本端与代写来源| META["meta/{encodeURIComponent(source)}.json"]
```

### 未采用的持久化布局

以下布局不在当前实现中：

- 每个对象 JSON 包含 `ownerChunkId`
- 对象按 `objects/chunk{chunkId}/{objectId}.json` 组织

当前对象使用扁平路径 `objects/{encodeURIComponent(objectId)}.json`；对象覆盖哪些区块由 BoardCore 的内存索引与 `chunks/*.json` 的 `objectCoverIndex` 表达。

`delete-object` 记录与 trash 条目的 `chunks` 层位边是代码保证。

## 术语定义

- **SignalPacket**：输入系统中的标准信号包，形如 `{ to, signals }`
- **LightweightObjectEntry**：UI 工具链共享的轻量对象协议
- **静态图**：区块级稳定层叠图
- **动态图 / AOM**：交互态对象与动态层关系
- **ObjectSummary**：跨线程查询返回的对象摘要
- **render hook**：BoardCore / AOM 到 ViewportCore 渲染失效的桥接协议
- **分子（mol）**：手势高频写的记录单位，`beginMol` / `amendMol` / `endMol` / `abortMol` 驱动
- **超分子（supra）**：以 `supraId` 归组同会话分子记录，`close-supra` 标记会话闭合，聚合撤销直接展开成员
- **层位边**：对象操作记录与 trash 条目携带的 `below` / `above` 前驱后继，回图与回放的层位依据
- **choice（命名选择）**：活动对象的命名分组，跨端以 `"{source}/{choice}"` 区分同名 choice
- **digest**：协作对账摘要 `{logSize, logHash, historyHash, objects, stateHash, derivedStateHash, layerHash, derivedLayerHash, fullResidency, openMols, groupId, viewOperationSetRoot}`，历史分歧从权威日志重建真实 DAG，只有同组同视图根才经 `repairStateFromLog` 局部自愈

## 相关文档

- [core-overview.md](./core-overview.md)
- [core-runtime-boundaries.md](./core-runtime-boundaries.md)
- [file-structure.md](./file-structure.md)
- [board-document.md](../ui/components/orchestration/docs/board-document.md)
- [active-object-manager-document.md](../kernel/board/docs/active-object-manager-document.md)
