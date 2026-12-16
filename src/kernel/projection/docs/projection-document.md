# 白板投影内核文档

本文档说明 `src/kernel/projection/` 的应然投影、物化摘要与视图感知局部自愈。

## 职责与数据流

OperationLog 是权威记录；HistoryGraph 提供真实版本和 PersistentOperationSet；`FollowGroupRegistry` 派生当前组 frontier；`HistoryCursor` 选择当前 JoinCursor。`HistoryProjection` 计算该游标操作集的板面，`BoardProjection` 比较应然与物化摘要，只修复当前视图中的分歧叶子。

```text
OperationLog
  -> HistoryGraph / FollowGroupRegistry
  -> HistoryCursor / JoinCursor
  -> HistoryProjection / DerivedBoardProjection
  -> BoardProjection 局部调和
```

不同 group 可以拥有相同日志和 historyHash，同时拥有不同的合法 stateHash/layerHash。跨组差异不是物化错误。

## 组成

- `HistoryProjection`：按操作集与增量记录索引计算版本板面，输出 `DerivedBoardProjection`。
- `DerivedBoardProjection`：以纯序列化数据维护对象、trash、restore 基线和层序效果，不构造 BoardCore、AOM 或 BasicObject。
- `DerivedLayerProjection`：按快照几何维护静态图、层位边与层序哈希，覆盖区块从区块图推导。
- `MaterializedBoardProjection`：从 BoardCore 捕获实际对象、trash 与静态图摘要，合法未驻留内容保留逻辑叶子。
- `BoardProjection`：接收当前操作集，提供局部分歧定位、定点重捕与 pending 延期修复。

对象与 trash 叶子按完整对象 id 写入 `HashTrie`，静态图叶子按区块 id 写入，根查询不遍历对象集合。对象几何由 `kernel/objects/object-geometry` 从快照直接计算，与真实对象共用范围构造函数。

## 结构共享与增量归并

- `PersistentOperationSet` 以不可变 treap 保存操作 id；版本并集和差集共享未变子树。
- `PersistentMap` 以同样方式保存对象和 trash 快照，`set/delete` 只复制搜索路径。
- `PersistentDirectedGraph` 共享正反向邻接映射，边写入只复制搜索路径与变化邻接集合。
- `HashTrie.clone()` 使用写入时复制，后续修改只复制对应八层路径。
- `DerivedLayerProjection` 以 `SnapshotSpatialIndex` 查询几何候选，层序依赖沿实际邻接闭包扩展。

普通多父写入通过真实 parentIds 汇合，Join Cursor 不生成虚拟 merge id，也不产生自动 merge-version。Undo/Redo 的迟到目标通过目标 id 和 supraId 的反向等待索引唤醒，只重算关联对象与区块。

## 版本投影与增量合并

`HistoryProjection` 位于本目录，依赖 `hit` 的操作日志、操作集与激活语义；`project` 用于完整版本初始化，`projectChangedObjects` 以缓存投影为底座，只处理操作集差集：

- 对象按直接操作和 Undo/Redo 语义目标建立事件索引。
- 对象状态只重算直接关联对象，层序按几何候选与邻接依赖闭包扩展。
- 多父 Join 和普通多父写入使用真实 parent 集合，不生成虚拟 merge 版本。
- 跨越 restore 基线、撤销/重做使既有记录失活或需要重放旧层序记录时显式完整重建；普通追加保持增量。
- 分析缓存按 operationSetRoot 校验，未变对象继续共享旧快照。

`repairFrom` 校验检查点的 operationSetRoot。空尾部直接复制检查点投影，非空尾部走增量投影，不导出检查点完整操作集来重算激活状态。

BoardApi 与 BoardProjection 共用同一个 `HistoryProjection` 实例，启动期同一 operationSetRoot 的全量分析命中同一缓存，不会因两个实例重复重建投影。持久化检查点尚未启用，冷启动仍走日志恢复加完整投影；是否引入由真实大板的冷启动 profile 决定。

## 对象与 trash 口径

- `objects` 保存当前存活对象的序列化快照，不区分是否驻留内存。
- `trash` 保存删除记录的快照与层位边；trash 中的 modify 只更新 trash 快照。
- choose 不直接改对象数据或 trash；discard 型 unchoose 凭 `restore` 快照还原对象。
- restore-version 从最新 active 基线开始，只再应用基线之后仍 active 的记录。
- 远程 choice 标签不进入对象状态哈希。

## 层序口径

层序投影复用记录边覆盖、记录外相交缝合与删除恢复规则；记录边重写与缝合核心由 `kernel/board/layer-edges.js` 共享提供，层位边 chunks 归一化由 `hit/operation.js` 的 `normalizeLayerEdgeChunks` 统一提供。choose 正放是提取；需要在几何变化后重放其历史边时，使用与撤销 choose 相同的基线恢复路径。unchoose 按提交边写回。

`layerHash` / `derivedLayerHash` 的叶子包含排序后的静态图节点与有向边，空图不形成叶子。层序分歧独立于对象 `stateHash` 发现，可以只修一条错误边而不重写对象数据。

重写主体边时，被删除边的两侧节点（旧邻居与前驱）都要重算哈希叶子：只按新 below/above 刷新会漏掉失去邻接关系的对端，使两个不同的层图得到相同摘要，物化分歧无法被 `diffLayerKeys` 发现。

## 局部修复边界

普通物化分歧只需比较应然与物化哈希索引，再修复不同叶子，不得重放全量日志。对象数据变化采用原地修补，保留 AOM 活动对象与 choice；已创建但尚未入日志的对象有独立 pending 保护，不会被层序修复提前写回静态图，提交后交由应然投影管理。已由操作日志提交的活动对象在撤销/重做后仍按应然静态图恢复节点与层位边，不受 AOM 活动层影响。

只有当前 groupId 与 viewOperationSetRoot 一致时，同步层才比较视图哈希。组或根不同先按本端日志重算 registry/cursor；仍不同则跳过本轮，不把对端 cursor 当权威。

应然索引失效时才从当前操作集重建 DerivedProjection；历史元数据分歧经 `repairHistoryFromLog` 从权威日志重建真实 DAG，再从当前 JoinCursor 检查点恢复。无检查点的完整版本初始化是显式回退，不与普通增量合并混用。

启动恢复还需要区分已提交旧快照与未提交本地工作：只有能由 committed projection 证明的旧快照才按当前 view 调和，无法证明的对象及其层图成员关系保留。trash → objects 在 TEMP 下延期到 FULL 后恢复，合法驱逐和纯内存路径按各自驻留规则处理。

绕过内核写路径直接修改对象字段不会被物化摘要自动观察，调用方必须显式重捕对应对象或全量物化摘要。合法驻留驱逐不是对象消失，不能删除其状态叶子。需要驻留或区块元数据才能落地的修复先登记 pending，在对应 LOAD_COMPLETE 后应用。

## 基准

`yarn bench:history` 分别报告普通追加、显式 merge、Join、检查点恢复与无检查点全量初始化，并拦截热路径的全量投影、全日志导出和自动 merge-version。时间结果用于观察规模趋势，不作为跨机器绝对指标；不在本文硬编码单次运行数值。

## 相关文档

- [历史 DAG 文档](../../hit/docs/history-document.md)
- [操作文档](../../hit/docs/operation-document.md)
- [同步层文档](../../../host/sync/docs/sync-document.md)
- [会话存储文档](../../store/docs/store-document.md)
