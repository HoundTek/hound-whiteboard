# 区块对象管理器文档

`ChunkObjectManager` 负责管理单区块内的静态图与覆盖区块索引，是 Worker 侧区块关系数据维护的核心组件。

## 概述

当前 `ChunkObjectManager` 的核心职责有三类：

1. 维护区块静态层叠图 `staticGraph`
2. 维护对象覆盖区块索引的读写语义
3. 通过 `board` 间接访问对象实例与对象加载/保存能力

它不拥有对象实例本身；对象实例的权威注册表位于 `BoardCore.objectLoaded`。

## 核心字段

| 名称          | 描述                                       | 类型                              |
| ------------- | ------------------------------------------ | --------------------------------- |
| `staticGraph` | 区块静态层叠图，仅存对象 id 与层关系       | `DirectedGraph`                   |
| `board`       | 所属白板引用                               | `BoardCore \| undefined`          |
| `id`          | 当前区块 id                                | `number`                          |

## 对象覆盖索引模型

### 当前权威位置

当前覆盖区块索引的权威副本集中在 `BoardCore.#objectCoverChunks`。

因此：

- `ChunkObjectManager` 的覆盖索引读写以可选链委托给 `BoardCore`
- 无 `board` 时写入为空操作，读取返回空集合

### 覆盖索引的用途

这份索引不仅用于持久化，也用于运行时行为：

- 对象创建后建立覆盖区块索引
- 对象几何变化后刷新覆盖区块索引
- AOM 在跨区块拾取与提交时读取这份索引

如果索引落后于对象真实几何，跨区块操作就会读到旧范围。

## 核心接口

### 覆盖索引接口

- `setObjectCoverChunks(objectId, chunkIds)`
- `getObjectCoverChunks(objectId)`
- `unsetObjectCoverChunks(objectId)`
- `serializeObjectCoverChunks()`
- `loadObjectCoverChunksFromData(coverIndexData)`
- `syncCoverIndexFromGraph()`

### 覆盖范围重算

- `syncObjectCoverChunksForObject(obj, chunkWidth, chunkHeight)`
- `calculateCoveredChunkIdsForRange(worldRange, chunkWidth, chunkHeight)`（静态方法）

当前算法会：

1. 从对象主判定范围 `obj.getRange().withPosition(obj.position)` 得到世界范围
2. 计算候选区块边界框
3. 逐区块做 range 相交判断
4. 生成覆盖区块 id 集合
5. 结果为空则回退为当前区块 id `this.id`

## 区块元数据读写

### `loadChunkMetadata()`

无参，经 `board.persistenceAdapter` 读取（内存模式跳过）：

```text
chunks/{chunkId}.json
```

并恢复三部分内容：

- `tierGraph`
- `objectCoverIndex`
- `objectTypes`（可选，旧板缺失时为空数组）

解析 `tierGraph` 后调用 `syncCoverIndexFromGraph()`，把静态图节点归属并回 `BoardCore` 的覆盖索引；懒加载区块因此也能补齐。`objectTypes` 经 `board.ingestObjectTypes()` 并入 BoardCore 类型索引，旧板缺失时由 `ensureObjectTypeIndex()` 回退扫描。

### `saveChunkMetadata()`

无参，经 `board.persistenceAdapter` 把：

- `staticGraph.toArray()`
- `serializeObjectCoverChunks()`
- 由静态图节点与 `board.getObjectType()` 生成、按 id 排序的 `objectTypes`

写回同一个 `chunks/{chunkId}.json`。

其中 `serializeObjectCoverChunks()` 只处理静态图并返回空数组，已提交对象的归属由 `tierGraph` 与 BoardCore 的集中索引表达。`journaler` 另外为 AOM 成员补充 `objectCoverIndex` 与 `objectTypes`，所以盘上索引可以包含未提交创建/修改；恢复与懒加载按这些索引和静态图共同补齐。

### 重要说明

当前代码**不会**把覆盖索引单独写成 `{chunkId}-object-cover.json`。

## 对象读写接口

- `loadObjects(boardRootPath)`：委托 `board.loadChunkObjectEntries(...)`
- `saveObjects(boardRootPath)`：委托 `board.saveChunkObjectEntries(...)`
- `unloadObjects()`：委托 `board.unloadChunkObjectEntries(...)`
- `unload()`：统一卸载层叠图与对象相关数据

## 与其它组件的关系

- 被 [chunk-document.md](./chunk-document.md) 持有
- 与 [board-core-document.md](../../board/docs/board-core-document.md) 一起维护对象与区块关系
- 会被 [active-object-manager-document.md](../../board/docs/active-object-manager-document.md) 的跨区块逻辑间接依赖
- 底层图结构依赖 `src/kernel/utils/directed-graph.js`

## 当前状态

- 已实现：静态图管理、覆盖区块索引管理、恢复/懒加载后按静态图重建覆盖索引、区块元数据加载/保存（经 `board.persistenceAdapter` 注入缝）、通过 `board` 间接获取对象实例、基于 `Range` 的覆盖区块计算
- 已接线：对象创建/提交路径上的覆盖索引同步、AOM 跨区块操作读取覆盖索引

## 相关文档

- [chunk-document.md](./chunk-document.md)
- [board-core-document.md](../../board/docs/board-core-document.md)
