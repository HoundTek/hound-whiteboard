# 会话存储内核文档

本文档提供 kernel 会话存储（`src/kernel/store/`）的概述与实现语义：白板会话的存储布局、增量落盘与恢复。白板文件结构的完整说明见[文件结构文档](../../../docs/file-structure.md)，两文档互补，本文档只约束内核模块机制。

> [!NOTE]
>
> **当前状态**：per-source 日志流存储（journaler 按 record.source 写 `hit/{encodeURIComponent(source)}/`，加载时多流归并重建 HistoryGraph）、对象文件写权仲裁（远程活动对象跳过；GUI owner 关闭缺失移除）、元数据分片与离线语义（`meta/{encodeURIComponent(source)}.json` 按写端分片、GUI 断线续编与单机降级开板、CLI 无 owner 时显式 `--autonomous` 自治写）、会话恢复（HistoryGraph 与版本投影 + 层叠图回填 + id/时间续号）与跨会话撤销均已落地并固化为回归测试。GUI 与 daemon owner 都按区块懒加载（`loadAll({ includeObjects:false })` + 区块元数据 `objectTypes`；旧板回退扫描类型索引），对象实例由视口与路由按需 FullLoad。chunks/ 经实测定夺**保留落盘**（万级对象：chunks/ 直读 409ms vs 回放派生 3625ms，详见文件结构文档的决策注记）。

## 模块定位

会话存储是内核的持久化子系统。依据内核分层约定（见 [core-modules.md](../../../docs/core-modules.md)）：内核零 canvas/DOM，持久化的**逻辑**写在 kernel，文件操作原语（read/write/ls/exists/rm/mv/mkdir）从外部注入：

- `host`（组合根）：选路径 → registerRoot → bindRoot → 注入内核
- `kernel/store/session-store.js`：布局语义，create/open/save 编排、对象/trash/段文件读写
- `kernel/store/journaler.js`：日志跟随者，flush 时增量写段、对象/trash、区块文件与 `meta/{encodeURIComponent(source)}.json`；`board.json` 只在建板时写
- `io/driver/`：memory / node / tauri 三实现，纯执行，不做任何判断

## SessionDriver 契约

kernel 以结构化 typedef 定义最小文件操作接口，不 import io 包；io 包的 `bindRoot` 输出天然满足该结构。依赖方向单向：io → kernel。

所有驱动方法不抛业务错误：失败返回 null/false/[]。

## 存储布局

布局（详见[文件结构文档](../../../docs/file-structure.md)）：

```text
{board}/
  board.json                       # 板级元数据（格式版本、boardConfig；创建时写一次，之后只读）
  meta/{encodeURIComponent(source)}.json  # per-source 元数据分片（计数与时间水位）
  objects/{objectId}.json          # 存活对象快照
  trash/{objectId}.json            # trash 条目（含层位边）
  chunks/{chunkId}.json            # 区块元数据（层叠图与覆盖索引）
  hit/{source}/seg-{NNNNNN}.jsonl  # per-source 操作日志流
```

对象 id 含斜杠，文件名经 `encodeURIComponent` 编码；source 流目录名同样编码。段序号为六位十进制零填充，各流内单调递增、跨流独立。

CLI 在板目录另维护 `.cli-choices.json`（choice 驻留种子），不属内核布局，不进日志也不进 board.json。

## 打开既有板：全量或按需

`sessionStore.loadAll()` 默认读取全部对象快照；`loadAll({ includeObjects: false })` 跳过 `readAllObjects()`，返回 `objects: []`。区块元数据 `chunks/{chunkId}.json` 携带可选的 `objectTypes`（`Array<[objectId, type]>`），`restoreSession` 直接预填 BoardCore 的类型索引；因此新建板首次 `queryObjectList` 不再扫描 `objects/`。旧板缺失该字段时回退到 `readObjectTypeIndex()` 按批扫描一次（只保留 `{id, type}`）。布局与 `formatVersion` 不变。

GUI 与 daemon owner 都使用该模式：BoardCore 以 TEMP 状态恢复区块元数据，不注册对象实例；视口、hitTest、AOM 提交与查询/写/undo 路由再按区块 FullLoad。journaler 的 `knownObjects` 种子为空，但 BoardCore 记录对象从盘加载时的原始 JSON 指纹；首轮 flush 对未修改对象只补指纹、不重写，修改过的对象正常落盘。

## 落盘语义（日志跟随者）

journaler 订阅操作日志的 append 事件——本地 commit 与远端应用共用同一入日志通道，订阅者由此观察到全部新增记录，无需逐类型效果逻辑。

- **合批**：记录入队后经微任务合批自动落盘；`flush()` 提供可等待的排空洞；`detach()` 退订并排空。
- **flush 编排**：新记录按 record.source 分组写为各源流的日志段（原子写：临时文件 + rename）→ 对象/trash 文件调和 → 区块元数据调和 → 写 source 元数据分片。
- **失败与重试**：驱动返回 false 或抛错时不得更新对应成功指纹；日志段保留队首，对象、trash、区块与元数据保留下轮重试。显式 `flush()` 汇总各阶段失败并 reject，串行链仍可继续后续 flush；daemon 仅在应落盘内容全部成功后回复 RPC 成功。
- **流归并**：打开板时各 per-source 流按「source 分组、组内操作序号升序、id 去重、组按 source 字典序拼接」归并——满足操作日志 per-source 序号连续与时间单调的准入校验；HistoryGraph 再按 parentIds 和 PersistentOperationSet 恢复版本，投影按操作全序确定，与归并顺序无关。
- **指纹调和**：对象与区块文件按板当前状态对齐——序列化指纹（JSON 串）比对，仅写差异；遍历 `objectLoaded` 注册表写入 `objects/`，trash 条目写 `trash/`（层位边集合归一化为数组）。删除只针对不在板内已知对象集合、不在 trash 且未被写权仲裁保护的对象，因此未驻留但已知的对象不会因为不在 `objectLoaded` 而被误删。撤销/重做/远端记录引起的任意状态迁移统一收敛。注意此处的「活动对象」指内存中在场对象，与 AOM 三态术语中的「活动对象」不是一回事（AOM 活动态是被选中、正在操作的对象）。
- **写权仲裁**：远程活动对象（AOM `isRemoteActive`）跳过不写不移除——写权属活动方；对象活性取板内已知集合（覆盖索引/静态图节点，驻留无关），真正移除的对象经显式删除队列落盘，`removeMissing` 仅控制未登记缺失对象的扫尾（GUI owner 以 `removeMissing:false` 防误删远端对象）；日志流按 `persistStream` 过滤：GUI owner 不设置过滤，落全部来源的流，daemon 落自己与 relay 远端来源的流、不落直连客户端流；元数据按 source 分片（`meta/{encodeURIComponent(source)}.json`：本端 + 本会话代写过流的来源）；读会话以 `writeMeta:false` 保持零写盘。
- **指纹种子**：打开既有板时以盘上内容为种子挂接（含各源流的下一段序号 `nextSegmentSeqBySource`，由各流目录内最大段序恢复），首轮 flush 不做无谓重写。

## 会话恢复

打开既有板（构造 BoardCore 时传入会话选项，随后 `restoreSession`）：

1. `hitRecords` 经 `OperationLog.fromJSON` 重建日志，`restoreHistoryGraph` 按 `parentIds` 的拓扑依赖恢复全部版本与 PersistentOperationSet。跨来源记录即使按 `(time, source, seq)` 全序排列时子记录先于父记录，也必须等待父版本就绪，不能按全序直接覆盖父子关系。
2. BoardApi 以恢复后的 HistoryGraph 重建 FollowGroupRegistry：普通记录按真实父集合推进各组 head frontier，`branch-group` 恢复原组与新组关系并按 `compareRecords` 选择确定性 successor，`merge-version` 将所属组 frontier 归一到真实 merge 版本。记录的 `groupId`、多父 `parentIds`、`operationSetRoot` 与 `sourceWatermark` 均随 JSONL 日志往返，无需另存组表或 Join 版本。
3. 本地 cursor 不属于板内权威数据。重开时以 `main` 为默认 follow 入口，按日志恢复出的确定性 successor 链求值；`follow/unfollow/refollow` 成员关系、preview 状态及当前组选择不写入 `board.json`、`meta/` 或操作记录。`groupId:null` 记录仍是共享日志事实，但不表示重开后继续 unfollow。
4. 盘上对象、trash 与区块快照可能来自上次会话的本地视图。BoardApi 按重开后的当前 Join Cursor 派生应然投影，并局部调和快照；上次 unfollow 后产生的未分组对象仍保留在日志中，但不因旧快照进入默认 follow 视图。启动调和以全量 committed projection 逐对象证明旧快照：位置、data/chunks 和层图签名一致才按当前 view 修改，无法证明的未提交创建/修改/删除及其层图成员关系保留。部分驻留端保留合法未驻留对象，需要的物化修复延期到对应区块 FULL 加载后执行；trash → objects 也遵守该延期，纯内存路径不等待 FULL。
5. journaler 为静态图节点和 AOM 成员写入 `objectCoverIndex` 与 `objectTypes`。静态图仍是已提交对象归属权威，AOM 索引使未提交创建和几何修改在 TEMP 恢复后能够按覆盖区块 FullLoad；空点列等未就绪几何以无索引处理，后续修改再补齐。
6. `lastTime` 续给 commit 边界的时间标记，`coreIdCounters` 续给 Core 侧对象 id 分配器，`objectIdCounters` 续给 UI 侧对象 id 池（UI 经 `reportObjectIdCounter` 上报，随板元数据持久化）。元数据可能落后于实际对象：启动时按日志中的 add-object 与恢复对象 id 单调推高计数，避免重开后分配重复 id。Undo/Redo 激活状态由目标事件流重新求值，可继续撤销、重做、预览、分支或恢复。
7. `restoreSession` 回填区块层叠图并按静态图重建覆盖索引、注册对象实例、恢复 trash 条目；全量恢复时区块标记完整加载态，部分驻留恢复只准备区块元数据，对象实例留待 FULL 加载。

## 关键设计点

- **日志即变更馈送**：一切变更过 commit 边界进 append-only 日志且记录携带全量快照，落盘只需跟随日志增长，无需脏跟踪。
- **调和优于效果推导**：对象/区块文件以板当前状态为准做指纹调和，撤销、重做、远端应用引起的迁移自动正确。
- **id 计数进元数据**：id 分配单调不回拨；现存 id 会随 trash 清空或撤销消失，而日志永远引用它们，故计数器显式入 meta、开板读回，不依赖扫描现存 id。
- **崩溃窗口**：上报与提交经同一 RPC 通道保序，任何包含新增记录的落盘批次其元数据不落后于记录。

## 设计约束

- 选择状态（活动对象集合）不随会话持久化，重开后为空；follow 成员关系、preview 与本地 cursor 同样属于临时会话状态。日志记录中的 `groupId` 描述共享历史归属，不是本地 follow 成员关系的持久化。
- 区块只增不减：已卸载区块的元数据文件保留在盘上。
- GUI 与 daemon owner 使用区块懒加载，CLI 普通短命令仍全量恢复；对象实例是否驻留取决于区块加载窗口，诊断判断应使用驻留无关摘要。

## 相关文档

- [file-structure.md](../../../docs/file-structure.md)
- [operation-document.md](../../hit/docs/operation-document.md)
- [history-document.md](../../hit/docs/history-document.md)
- [board-core-document.md](../../board/docs/board-core-document.md)
- [src/io/README.md](../../../io/README.md)
