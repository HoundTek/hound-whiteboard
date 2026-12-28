# 白板文件结构文档

本文档整理当前代码中**可以被源码直接验证**的白板文件结构与持久化语义。

需要特别说明：

- 这份文档描述的是 kernel 会话存储（`src/kernel/store/`）与 io 持久化适配器（`src/io/adapter/`）共同约定的类 Git 布局
- 默认 Worker runtime 以 `rootPath` 是否有效区分内存模式与持久化模式
- 内存模式下不落任何文件；持久化模式下根目录即板目录

> [!WARNING]
> 项目处于密集开发阶段，白板文件格式尚不稳定，暂不设 `formatVersion` 字段，格式变更时可以直接演进布局而不承诺兼容旧板。

## 概述

持久化相关代码分三层：

1. **kernel 定义缝**：`kernel/board/persistence-adapter`（区块元数据与内容寻址 blob 读写契约）、`kernel/store/session-store` 的 `SessionDriver`（最小文件操作契约）
2. **io 包实现缝**：`io/driver/`（memory / node / tauri 三实现）、`io/adapter/persistence`（PersistenceAdapter 实现）
3. **host 组合根接线**：core-worker `createBoard` 注册根目录、构造 BoardCore、恢复会话并挂接日志跟随者

板目录结构（类 Git 内容寻址布局）：

```text
{board}/
  board.json                                      # 板级配置（创建时写一次，之后只读；无 formatVersion）
  hit/
    blobs/{hash[0:2]}/{hash}.json                 # 不可变内容寻址对象快照（SHA-256 规范化 JSON，自动去重）
    logs/{encodeURIComponent(source)}/seg-{NNNNNN}.jsonl  # per-source 薄操作日志流（只存 ref/beforeRef/afterRef）
    meta/{encodeURIComponent(source)}.json        # per-source 元数据分片（计数与时间水位）
  chunks/{chunkId}.json                           # 区块物化索引（tierGraph/objectCoverIndex/objectTypes/objectHashes）
  trash/{encodeURIComponent(objectId)}.json       # 轻量 trash 指针（id/ref/chunks，不重复存大快照）
  .cli-choices.json                               # CLI 命名选择种子（可选，不属于 kernel store）
  .owner.json                                     # 板目录 owner claim（ownerId/pid/source/transport/claimedAt）
  .owner.lock                                     # claim/release 与 daemon 启动窗口锁（短时存在）
```

> [!NOTE]
>
> `.owner.json` 由 owner 维护，记录写权持有者与 transport（daemon 的 name/host/port，或 GUI 的 host/port/token），停止时清理；不属于 kernel store 布局本身。`.owner.lock` 是 claim/release 与 daemon 启动窗口的短时互斥锁，正常释放后不存在。对象快照不再单独存于 `objects/` 目录，统一沉淀在不可变对象库 `hit/blobs/` 中，区块物化索引 `chunks/{chunkId}.json` 通过 `objectHashes` 将对象 id 指向其当前快照哈希。旧的 `.daemon.json` 不再读取，导出时会一并排除。

## 各文件与目录说明

### `board.json`

板级配置文件。**创建时写一次，之后只读**（多写者共板的冲突面由此归零）。

```json
{
  "boardConfig": { "width": 1024, "height": 1024 }
}
```

字段含义：

- `boardConfig`：区块边长；它决定盘上区块划分（区块 id 由世界坐标与边长算出），恢复时以盘上配置为准。世界无限，板没有尺寸
- `lastTime` / `coreIdCounters` / `objectIdCounters`（存量兜底）：新写入落在 `hit/meta/{encodeURIComponent(source)}.json` 分片；读取时板级字段与分片归并（计数按 key 并入，`lastTime` 取全源最大）

### `hit/blobs/{hash[0:2]}/{hash}.json`

不可变内容寻址对象快照仓库（纯 JS 同步 SHA-256，64 位小写十六进制哈希，二级分桶避免单目录文件数膨胀）。

- 相同规范化 JSON 内容的快照天然去重，写盘前若已存在则幂等跳过
- 快照一旦落盘不可修改、不随当前视图删除而擦除，供历史预览、撤销/重做与分支恢复按哈希直接复用
- 落盘先于薄操作日志段，确保崩溃后日志中不会出现悬空哈希引用

### `hit/logs/{source}/seg-{NNNNNN}.jsonl`

操作日志流：每个写端进程按自己的 source 独占一个流目录（目录名经 `encodeURIComponent` 编码），只追加自己的段，流内段序号独立递增。段写入为原子写（临时文件 + rename），崩溃不留撕裂段。`hit/logs/` 下的散文件（非流目录）一律不读。

段内容为 JSONL：一行一条薄操作记录（`OperationRecord` 仅携带轻量 `ObjectBlobRef`：`{ hash, type, bounds }`，不内嵌大快照，结构见 [operation-document.md](../kernel/hit/docs/operation-document.md)）。

打开板时归并全部流：按 `record.source` 分组、组内按操作序号升序、按 id 去重，组按 source 字典序拼接，经 `OperationLog.fromJSON` 重建日志。`BoardCore` 按确定性记录顺序与 `parentIds` 重建 HistoryGraph 和各版本的 PersistentOperationSet，撤销、重做与历史版本查询由此穿越重开。

### `hit/meta/{encodeURIComponent(source)}.json`

per-source 元数据分片（原子写）。各写端只写自己负责的分片：本端 + 本会话代写过日志流的来源（daemon 代写 relay 远端来源）。文件名中的 source 与日志流目录一样经过 `encodeURIComponent` 编码。

```json
{
  "lastTime": 1786009532137,
  "coreIdCounters": { "dev-8f3a": 2 },
  "objectIdCounters": { "dev-8f3a": 17 }
}
```

- `lastTime`：该写端已落盘记录的最晚时间标记
- `coreIdCounters` / `objectIdCounters`：仅该 source 的计数切片，重开时续号防碰撞

### `chunks/{chunkId}.json`

区块物化索引文件：

```json
{
  "tierGraph": [],
  "objectCoverIndex": [],
  "objectTypes": [],
  "objectHashes": []
}
```

- `tierGraph`：区块静态层叠图的数组化结果（`DirectedGraph.toArray()`）
- `objectCoverIndex`：对象覆盖区块索引，`Array<[objectId, number[]]>`。静态图成员关系仍是已提交对象的归属权威；journaler 另外为 AOM 成员写入覆盖区块，使未提交创建/修改可在重开后按区块懒加载
- `objectTypes`：静态图节点与 AOM 成员的类型索引，`Array<[objectId, typeName]>`；开板时预填 BoardCore 类型索引，避免首次 `queryObjectList` 扫描对象文件
- `objectHashes`：静态图节点与 AOM 成员的内容哈希索引，`Array<[objectId, hash]>`；区块从 TEMP 升为 FULL 时据此按哈希从 `hit/blobs/` 批量加载对象快照

落盘由日志跟随者按状态调和（见『日志跟随者』）。

### `trash/{objectId}.json`

轻量 trash 指针文件，文件名经 `encodeURIComponent` 编码。不再重复存储对象大快照，仅存内容寻址引用与删除时刻层位边：

```json
{
  "id": "demo/2",
  "ref": { "hash": "<64-hex>", "type": "StrokeObject", "bounds": { "left": 0, "top": 0, "width": 40, "height": 2 } },
  "chunks": [{ "chunkId": "1", "below": ["demo/1"], "above": [] }]
}
```

- `id`：对象 id
- `ref`：删除时刻对象快照的轻量内容寻址引用（快照本体位于 `hit/blobs/`）
- `chunks`：删除时刻各区块的层位边（`below` / `above` 为该对象在区块静态图中的前驱与后继）

层位边与不可变 blob 使跨会话撤销删除能把对象按原层位关系完整回图。

## 落盘语义

### 日志跟随者

`kernel/store/journaler` 订阅操作日志的 append 事件（本地 commit 与远端应用共用同一入日志通道），微任务合批后自动落盘。每轮 flush 按严格顺序执行：

1. **不可变 blob 落盘**：把未持久化快照写入 `hit/blobs/{aa}/{hash}.json`；若此步失败，本轮暂缓追加日志段以防悬空引用
2. **薄日志段追加**：队列中的新记录按 `record.source` 分组，每组写为一段 `hit/logs/{source}/seg-{N}.jsonl`
3. **轻量 trash 指针与区块物化索引调和**：以板当前状态为准更新 `trash/{id}.json`（远程活动对象跳过）与 `chunks/{chunkId}.json`（含 `objectHashes`，指纹比对仅写差异）
4. **元数据分片更新**：写本端（与代写来源）的 `hit/meta/{encodeURIComponent(source)}.json` 分片；读会话以 `writeMeta:false` 保持零写盘

### 写权矩阵（现行布局）

| 文件                                      | 谁写                                     | 冲突兜底                           |
| ----------------------------------------- | ---------------------------------------- | ---------------------------------- |
| `board.json`                              | 创建者一次，之后只读                     | —                                  |
| `hit/blobs/{aa}/{hash}.json`              | 任意写端（不可变内容寻址）               | 天然幂等，同哈希同内容，原子写     |
| `hit/logs/{source}/`                      | 仅该 source 进程（或代写其流的 daemon）  | 硬隔离零冲突；段序号占用时递增自愈 |
| `hit/meta/{encodeURIComponent(source)}.json` | 该 source 的写端（含代写其流的 daemon）  | 硬隔离零冲突；原子写               |
| `chunks/{chunkId}.json`                   | 各写端指纹调和（收敛后内容相同）         | 原子写                             |
| `trash/{id}.json`                         | 活动方（AOM 仲裁，远程活动跳过）         | 原子写 + digest 对账               |

### 会话恢复

打开既有板（core-worker `createBoard` 携带有效 `rootPath`）：

1. `registerRoot` 注册根目录（`~` 家目录展开；目录不存在且声明写权限时自动创建）
2. CLI 全量命令使用 `loadAll()` 读取全部 blob 并按 `chunks#objectHashes` 水合对象；GUI 与 daemon owner 使用 `loadAll({ includeObjects:false })`，跳过对象水合，区块保持 TEMP 待按需加载
3. 构造 BoardCore：`hitRecords` 重建日志与共享历史 DAG，`blobs` 预填内存 `BlobStore`，`lastTime` 与 `coreIdCounters` 续号
4. `restoreSession` 回填层叠图、覆盖索引、`objectTypes`、`objectHashes` 与轻量 trash 指针。GUI 与 daemon owner 传入 `chunksTemp:true`，视口和查询/写/undo 路由按需将区块升为 FULL 并经 `loadBlobs` 读取对象快照
5. 挂接日志跟随者（以已持久化 blob 与盘上索引为指纹种子，避免首轮重写）

### 安全边界

webview 与 worker 只构造受限意图（`rootId` + 相对路径），root 注册表、路径校验、符号链接边界与权限强制全部在 Rust（`src-tauri/src/commands/`）。详见 [src/io/README.md](../io/README.md)。

## 当前已知约束

- 选择状态（活动对象集合）不随会话持久化，重开后为空
- 区块只增不减：已从板上卸载的区块其元数据文件保留在盘上
- GUI 与 daemon owner 使用区块懒加载，CLI 普通短命令仍全量恢复；对象实例是否驻留取决于区块加载窗口，诊断判断应使用驻留无关摘要

## 相关文档

- [src/io/README.md](../io/README.md)
- [operation-document.md](../kernel/hit/docs/operation-document.md)
- [history-document.md](../kernel/hit/docs/history-document.md)
- [board-core-document.md](../kernel/board/docs/board-core-document.md)
- [core-data-model.md](./core-data-model.md)
- [core-overview.md](./core-overview.md)
