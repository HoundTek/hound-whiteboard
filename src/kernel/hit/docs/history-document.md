# 历史 DAG 与 Follow Group 文档

本文档说明 `src/kernel/hit/` 的共享版本模型、Follow Group、Join Cursor 和本地写入游标。

## 核心原则

OperationLog 是权威记录，HistoryGraph 保存真实版本。每个版本由 `parentIds` 和 `PersistentOperationSet` 唯一确定；`sourceWatermark` 只用于日志同步，不能单独表示任意历史版本。

HistoryGraph 内置一个虚拟初始版本 `@init`：它不进 OperationLog、操作集为空（不含自身），构造时自带，作为所有首条记录的共同父版本。源名 `@init` 为保留源，记录校验拒绝任何真实记录占用，因此初始版本 id 恒不与真实版本冲突。空板各组 frontier 从初始版本开始，从初始状态分支有确定锚点；初始版本 id 在日志同步的依赖预检中视为恒已满足。

当前画布不是无条件合并所有版本，而是当前 view cursor 的操作集投影。`groupId` 标识协作视图，`source` 标识写端，`boardId` 标识板，WebSocket 通道标识传输连接，四者互不替代。

## Follow Group

Follow Group 是一组可以共同追随同一协作视图的端。默认组为 `main`；每条记录都必须携带非空 `groupId`，不存在未分组写入状态。`branch-group` 的 `originGroupId:null` 表示独立组没有来源组，不影响该记录自身的 `groupId`。

`FollowGroupRegistry` 从可靠记录派生每组的真实 head frontier：

- 普通记录从当前 head 删除其 parentIds，再加入自身。
- 多父普通记录自然成为汇合点，不产生自动 merge-version。
- `branch-group` 创建新组，branch 记录自身成为新组 head，origin 组 head 不前进。
- 显式 `merge-version` 与普通记录一样按 parentIds 收束 head：纳入的并发 head 被 merge id 取代，未被纳入的并发 head 继续保留，结果与到达顺序无关。

group 可以包含多个并发 head，但对外的 view/write cursor 始终是一个逻辑 Join Cursor。

## Group successor

successor 是 group 之间的迁移关系，由 `branch-group` 记录的 `originGroupId` 建立。它与版本 DAG 的 `parentIds` 父子边是两条不同的边：

- `branch-group.parentIds` 指向目标版本，决定该记录在版本 DAG 中的父版本。
- `branch-group.originGroupId` 指向来源组，决定新组是否成为来源组的直接 successor。
- 普通记录、`merge-version`、`restore-version` 不建立 successor。

创建入口与 successor 的关系：

| 创建入口 | `branch-group.originGroupId` | 是否成为来源组的 successor | 来源组 follower |
| --- | --- | --- | --- |
| `branchFromVersion(versionId)` / CLI `history fork <版本id>` / demo `hwb.branch(id)` | 当前组（缺省） | 是 | 收到记录后沿 successor 链迁移 |
| `createGroup(versionId?)` / CLI `history fork --detach` / demo `hwb.createGroup(id?)` | `null` | 否 | 不自动迁移，需显式 `refollow` 新组 |

示例：

```text
main: V1 -> V2

branchFromVersion(V1)
  branchRecord.parentIds = [V1]
  branchRecord.originGroupId = "main"
  branchRecord.groupId = "group:<branchRecordId>"
  -> main 的直接 successor 是 group:<branchRecordId>
  -> main 的 follower 收到记录后迁入新组；新组视图基于 V1，不含 V2

createGroup(V1)
  branchRecord.parentIds = [V1]
  branchRecord.originGroupId = null
  branchRecord.groupId = "group:<branchRecordId>"
  -> 新组不进入任何 successor 链
  -> 其他端需显式 refollow 新组
```

`FollowGroupRegistry.getSuccessor(groupId)` 只读取 `originGroupId === groupId` 的直接后继，并按 `compareRecords` 全序选择最大的一个。origin 相同且并发出现的多个 successor 按该顺序确定性选择，其他 successor 仍可独立 `refollow`。

`follow(groupId)` 反复沿直接 successor 前进到链尾；`refollow(groupId)` 精确停在指定组，不重放既有 successor。新的 `branch-group` 记录使当前组或其直接来源组的 successor 变化时，跟随者沿 successor 链迁移到链尾，结果与记录到达顺序无关，因此 `refollow` 是精确落点，不是永久 pin。

## Join Cursor

`createJoinCursor({groupId,parentIds,historyGraph})` 返回不可变游标：

- `parentIds` 是排序去重后的真实版本 id。
- 单父时 `key` 复用该版本 id；多父或空父时由 groupId 与 parentIds 确定性派生。
- `operationSet` 是各父版本操作集合的并集，不包含虚拟 merge id。
- `operationSetRoot` 与集合一致，可用于视图摘要和检查点。

Join Cursor 不是 OperationRecord，不占操作序号，也不作为真实 parentId。下一次普通写入直接使用当前真实 frontier 作为 parentIds，因此普通记录可以承载汇合，不需要额外 merge 节点。

## 本地 cursor

本地 cursor 包含：

- `groupId`：当前组，始终是非空字符串。
- `viewCursor`：当前展示 JoinCursor。
- `writeParentIds`：下一笔真实父版本集合。
- `operationSet`：当前写入视图的完整操作集。
- `previewing`：是否处于独立只读预览。

`follow` 沿确定性 successor 链选择最终组；`refollow` 精确加入指定组，不重放旧 successor。后续新 branch 事件才继续迁移。origin 相同且并发出现的 successor 按 `compareRecords` 确定性选择，所有组仍可独立 refollow。

离开当前组不再进入未分组状态，而是显式调用 `createGroup` 从当前写入位置创建独立组：写入 `branch-group` 记录后跟随新组，画布内容不变。`refollow` 精确加入指定组；其他组的工作不会自动进入当前视图，只有显式 merge 才将其带入组视图。

## branch、merge 与 restore

`branchFromVersion(versionId)` 写入一条可靠 `branch-group` 控制记录，创建并 follow 新组。新 group id 为 `group:${branchRecord.id}`，branch 记录以目标版本为父且没有对象效果。origin group 的追随者一起迁移；独立组的 origin 为 null，不迁移 main followers。

`createGroup(versionId?)` 使用同一控制记录，但固定 `originGroupId:null`，不迁移 origin follower。省略 versionId 时使用当前唯一写入版本；多父 frontier 需要先显式 merge。其他端可显式 refollow 新组。

`mergeVersions(versionIds)` 将当前 writeParentIds 与显式版本合并为一条真实 `merge-version`。merge 不改变当前 group，也不自动 refollow。普通并发写入和 Join 不产生这种记录。

`restoreVersion(versionId)` 先校验目标版本并闭合本端在途 mol，再在当前写入位置追加恢复基线。它保留全部原始操作；早于 restore 的迟到操作可能被基线遮盖，晚于 restore 的操作继续生效。restore 与 branch 的视图选择是不同概念。

## Undo/Redo 激活语义

`resolveOperationActivation` 按目标事件流求值：

- 对象操作默认参与投影，Undo 将目标置为 inactive。
- 重复 Undo 被吸收。
- Redo 只恢复生效、未重做且未被同源新工作洗刷的 Undo；其他 source 的新工作不洗刷。
- 聚合撤销直接展开 supraId 成员，不要求全局序号连续。

Redo 在 active 表中表示是否实际生效，对象操作的 active 表示是否仍参与投影。冲突排序使用 `(time,source,seq)`，与到达顺序无关。

## 版本投影与增量合并

`HistoryProjection.project` 用于完整版本初始化。`projectChangedObjects` 以缓存投影为底座，只处理操作集差集：

- 对象按直接操作和 Undo/Redo 语义目标建立事件索引。
- 对象状态只重算直接关联对象，层序按几何候选与邻接依赖闭包扩展。
- 多父 Join 和普通多父写入使用真实 parent 集合，不生成虚拟 merge 版本。
- 跨越 restore 基线、撤销/重做使既有记录失活或需要重放旧层序记录时显式完整重建；普通追加保持增量。
- 分析缓存按 operationSetRoot 校验，未变对象继续共享旧快照。

`repairFrom` 校验检查点的 operationSetRoot。空尾部直接复制检查点投影，非空尾部走增量投影，不导出检查点完整操作集来重算激活状态。

## preview 与 current

`previewVersion(id)` 使用独立只读 BoardCore 展示目标版本，权威 BoardCore 继续接收远端记录。一般写入口在预览期间拒绝调用，preview 不修改底层 group 或 writeParentIds。

`returnToCurrent()` 只关闭 preview 并恢复底层当前 cursor。它不是 refollow，也不改变当前 group 或合并历史。

## 检查点与复杂度边界

`VersionCheckpointStore` 是进程内性能缓存，普通检查点按 LRU 预算淘汰，`pin` 保存固定项。JoinCursor.key 可作为检查点 key，operationSetRoot 继续校验内容。板目录的恢复权威仍是 OperationLog、对象/trash 与区块文件。

普通追加与 Join 的成本随新增记录和实际受影响对象、层序闭包增长，不以历史总长为输入。显式组切换、restore 和冷初始化允许完整投影。`yarn bench:history` 分别测量 append、显式 merge、Join、检查点恢复和无检查点初始化，并拦截增量路径的全量投影、全日志导出和自动 merge-version。

## 相关文档

- [本地历史导航文档](history-navigation-document.md)
- [白板投影内核文档](../../projection/docs/projection-document.md)
- [操作文档](operation-document.md)
- [同步层文档](../../../host/sync/docs/sync-document.md)
- [会话存储文档](../../store/docs/store-document.md)
