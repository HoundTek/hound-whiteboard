# 白板文件结构文档

本文档整理当前代码中**可以被源码直接验证**的白板文件结构与持久化语义。

需要特别说明：

- 这份文档描述的是 kernel 会话存储（`src/kernel/store/`）与 io 持久化适配器（`src/io/adapter/`）共同约定的布局
- 默认 Worker runtime 以 `rootPath` 是否有效区分内存模式与持久化模式
- 内存模式下不落任何文件；持久化模式下根目录即板目录

> [!WARNING]
> 项目处于密集开发阶段，白板文件格式尚不稳定：`formatVersion` 只标识当前布局版本，格式变更时可以直接修改语义或要求重新建板，不承诺为旧板提供迁移路径。

## 概述

持久化相关代码分三层：

1. **kernel 定义缝**：`kernel/board/persistence-adapter`（区块元数据与对象读写契约）、`kernel/store/session-store` 的 `SessionDriver`（最小文件操作契约）
2. **io 包实现缝**：`io/driver/`（memory / node / tauri 三实现）、`io/adapter/persistence`（PersistenceAdapter 实现）
3. **host 组合根接线**：core-worker `createBoard` 注册根目录、构造 BoardCore、恢复会话并挂接日志跟随者

板目录结构（formatVersion 1）：

```text
{board}/
  board.json                        # 板级元数据（创建时写一次，之后只读）
  meta/{encodeURIComponent(source)}.json  # per-source 元数据分片（计数与时间水位）
  objects/{encodeURIComponent(objectId)}.json  # 对象快照
  trash/{encodeURIComponent(objectId)}.json    # trash 条目
  chunks/{chunkId}.json             # 区块元数据
  hit/{encodeURIComponent(source)}/seg-{NNNNNN}.jsonl  # per-source 操作日志流
  .cli-choices.json                 # CLI 命名选择种子（可选，不属于 kernel store）
  .owner.json                       # 板目录 owner claim（ownerId/pid/source/transport/claimedAt）
  .owner.lock                       # claim/release 与 daemon 启动窗口锁（短时存在）
```

> [!NOTE]
>
> `.owner.json` 由 owner 维护，记录写权持有者与 transport（daemon 的 name/host/port，或 GUI 的 host/port/token），停止时清理；不属于 kernel store 布局本身。`.owner.lock` 是 claim/release 与 daemon 启动窗口的短时互斥锁，正常释放后不存在。GUI 开板时由 core-worker 经 Rust claim 板目录并开本地 owner RPC 端点；GUI 持盘时 daemon 只做 proxy，不写该文件；GUI 退出释放 claim 后 proxy daemon 接管，并把该文件改写为 daemon transport。daemon owner 的部分驻留不改变任何磁盘布局：对象文件仍全量在 `objects/`，类型索引随 `chunks/*.json` 的 `objectTypes` 落盘（旧板首次回退扫描）。旧的 `.daemon.json` 不再读取，导出时会一并排除。

## 各文件与目录说明

### `board.json`

板级元数据文件。**创建时写一次，之后只读**（多写者共板的冲突面由此归零）。

```json
{
  "formatVersion": 1,
  "boardConfig": { "width": 4096, "height": 4096 }
}
```

字段含义：

- `formatVersion`：布局版本号
- `boardConfig`：区块边长；它决定盘上区块划分（区块 id 由世界坐标与边长算出），恢复时以盘上配置为准。世界无限，板没有尺寸
- `lastTime` / `coreIdCounters` / `objectIdCounters`（存量兜底）：新写入落在 `meta/{encodeURIComponent(source)}.json` 分片；读取时板级字段与分片归并（计数按 key 并入，lastTime 取全源最大）
- `nextSegmentSeq`（已退役）：v1 单流的全局段序号；per-source 流的下一段序号由各流目录内最大段序直接恢复

### `meta/{encodeURIComponent(source)}.json`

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

### `objects/{objectId}.json`

活动对象的序列化快照，扁平存储，每对象一文件。

对象 id 含斜杠（如 `demo/1`），文件名经 `encodeURIComponent` 编码（如 `demo%2F1.json`）。

落盘由日志跟随者按状态调和（见『日志跟随者』）。

### `trash/{objectId}.json`

trash 条目文件，文件名编码规则与活动对象相同。内容为完整条目：

```json
{
  "data": { "id": "demo/2", "type": "StrokeObject", "...": "..." },
  "chunks": [{ "chunkId": "1", "below": ["demo/1"], "above": [] }]
}
```

- `data`：删除时刻的全量序列化
- `chunks`：删除时刻各区块的层位边（`below` / `above` 为该对象在区块静态图中的前驱与后继）

层位边使跨会话的撤销删除能把对象按原层位关系回图。

### `chunks/{chunkId}.json`

区块元数据文件：

```json
{
  "tierGraph": [],
  "objectCoverIndex": [],
  "objectTypes": []
}
```

- `tierGraph`：区块静态层叠图的数组化结果（`DirectedGraph.toArray()`）
- `objectCoverIndex`：对象覆盖区块索引，`Array<[objectId, number[]]>`。静态图成员关系仍是已提交对象的归属权威；journaler 另外为 AOM 成员写入覆盖区块，使未提交创建/修改可在重开后按区块懒加载。索引按 objectId 和 chunkId 排序，重开时逐条写回 BoardCore
- `objectTypes`：静态图节点与 AOM 成员的类型索引，`Array<[objectId, typeName]>`，可选字段（旧板缺失）；开板时预填 BoardCore 类型索引，避免首次 `queryObjectList` 扫描 `objects/`，旧板回退扫描一次

落盘由日志跟随者按状态调和（见『日志跟随者』）。

> [!NOTE]
>
> **chunks/ 保留落盘（2026-08-15 实测定夺）**：曾评估「chunks/ 停止落盘、加载时从对象与日志派生重建」（分片布局的写冲突消除动议）。万级对象实测（`yarn bench:chunk`，10,000 对象 / 11,351 条记录）：基线（chunks/ 直读 + restoreSession）409ms，全量回放派生 3625ms（约 9 倍，且随历史长度无限增长，违反「打开耗时与历史操作数脱钩」）；chunks/ 读取本身仅 3.3ms，零收益。双写软冲突由原子写与收敛内容兜底。
>
> 注记时曾存在的「实况提交与重放派生的 z-order 语义差」已随层位边效果记录消除：对象操作记录携带提交/提取时刻的层位边（below/above），回放与远端直接应用记录边而不做几何重算；记录之外的相交对象按先后缝合——正放缝后写者居上、历史恢复缝较晚物化者居上。同夹具复测（2026-08-15）：相交对层位反转为 0（两路视觉等价），非相交对的绘制序换位属插入序副产物、视觉无关。旧日志形态（记录未携带层位边）回退几何居上派生。

### `hit/{source}/seg-{NNNNNN}.jsonl`

操作日志流：每个写端进程按自己的 source 独占一个流目录（目录名经 `encodeURIComponent` 编码），只追加自己的段，流内段序号独立递增。段写入为原子写（临时文件 + rename），崩溃不留撕裂段。`hit/` 下的散文件（非流目录）一律不读。

段内容为 JSONL：一行一条序列化操作记录（分子操作记录结构见 [operation-document.md](../kernel/hit/docs/operation-document.md)）。

打开板时归并全部流：按 record.source 分组、组内按操作序号升序、按 id 去重，组按 source 字典序拼接，经 `OperationLog.fromJSON` 重建日志。`BoardCore` 按确定性记录顺序与 `parentIds` 重建 HistoryGraph 和各版本的 PersistentOperationSet，撤销、重做与历史版本查询由此穿越重开。

## 落盘语义

### 日志跟随者

`kernel/store/journaler` 订阅操作日志的 append 事件（本地 commit 与远端应用共用同一入日志通道），微任务合批后自动落盘。每轮 flush 按序执行：

1. 队列中的新记录按 record.source 分组，每组写为一段 `hit/{source}/seg-{N}.jsonl`（各写端只写自己的流；daemon 代写 relay 远端来源的流）
2. 对象文件调和：板上现存的非 trash 对象（含非活动层成员）写 `objects/`，trash 条目写 `trash/`；对象活性取板内已知集合（覆盖索引/静态图节点，驻留无关），真正移除的对象经显式删除队列落盘，未登记的缺失对象由 `removeMissing` 扫尾；**写权仲裁**——远程活动对象（AOM `isRemoteActive`）跳过不写不移除（写权属活动方）；GUI 开 chunkUnload 时仍以 `removeMissing:false` 防止误删远端对象
3. 区块元数据调和：层叠图与覆盖索引指纹比对，仅写差异
4. 写本端（与代写来源）的 `meta/{encodeURIComponent(source)}.json` 分片；读会话以 `writeMeta:false` 保持零写盘

调和以板当前状态为准，撤销/重做/远端记录引起的任意状态迁移统一收敛，无逐类型效果逻辑。

### 写权矩阵（现行布局）

| 文件                                    | 谁写                                                   | 冲突兜底                           |
| --------------------------------------- | ------------------------------------------------------ | ---------------------------------- |
| `board.json`                            | 创建者一次，之后只读                                   | —                                  |
| `meta/{encodeURIComponent(source)}.json` | 该 source 的写端（含代写其流的 daemon）               | 硬隔离零冲突；原子写               |
| `objects/{id}.json` / `trash/{id}.json` | 活动方（AOM 仲裁，远程活动跳过）；静态对象双侧指纹调和 | 原子写 + digest 对账               |
| `hit/{source}/`                         | 仅该 source 进程                                       | 硬隔离零冲突；段序号占用时递增自愈 |
| `chunks/{chunkId}.json`                 | 各写端指纹调和（收敛后内容相同）                       | 原子写                             |

### 会话恢复

打开既有板（core-worker `createBoard` 携带有效 `rootPath`）：

1. `registerRoot` 注册根目录（`~` 家目录展开；目录不存在且声明写权限时自动创建）
2. CLI 全量命令使用 `loadAll()` 读取对象；GUI 与 daemon owner 使用 `loadAll({ includeObjects:false })`，只读板元数据、日志、区块元数据与 trash，对象实例留待按需加载
3. 构造 BoardCore：`hitRecords` 重建日志与共享历史 DAG，`lastTime` 与 `coreIdCounters` 续号
4. `restoreSession` 回填层叠图与覆盖索引并恢复 trash 条目。全量恢复会注册对象实例并把区块标记为 FULL；GUI 与 daemon owner 传入 `chunksTemp:true`，区块标记为 TEMP、不注册对象实例，视口和查询/写/undo 路由再按需 FULL 加载
5. 挂接日志跟随者（以盘上内容为指纹种子，避免首轮重写）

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
