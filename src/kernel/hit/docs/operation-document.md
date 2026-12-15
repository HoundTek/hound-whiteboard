# 操作文档

本文档记录操作模型、提交边界以及 Undo/Redo 在共享历史 DAG 中的语义。版本与投影细则见[历史 DAG 内核文档](history-document.md)。

## 操作层级

- **原子操作**：AOM 中的帧增量，经 amend volatile 通道预览，不进 OperationLog，也不持久化。
- **分子操作**：一次手势或单步修改形成的可撤销记录。增量式分子用 `molId` 标识，多对象手势可包含多条记录。
- **超分子操作**：一次会话的逻辑撤销单元，用 `supraId` 关联成员，不要求成员在全局操作序列中连续。

```mermaid
flowchart LR
    subgraph supra["超分子（逻辑撤销单元）"]
        direction TB
        m1["分子操作"] --> m2["分子操作"] --> m3["分子操作"]
    end
    atom["原子操作 × N"] -- "endMol 物化" --> m1
```

## 提交与记录

`HitCommitter` 统一分配操作 id、单调时间与超分子 id，生成版本上下文并写入 OperationLog。`BoardApi` 提供本地 cursor 的版本父集合；`HistoryGraph.applyRecord` 重建并登记对应版本。

公共字段包括：

- `id` / `source` / `time`：`"{source}/op-{n}"`、来源与时间标记。全序为 `(time, source, seq)`。
- `parentIds`：历史版本的父版本 id 列表；单父记录的 `parentId` 仅作旧查询兼容保留。多父普通写入直接形成汇合点。
- `groupId`：所属 follow group，必填非空字符串，缺省为 `main`；与 `source`、`boardId` 和 WebSocket 通道无关。`branch-group` 的 `originGroupId:null` 只表示独立组无来源组，不是 `groupId`。
- `operationSetRoot`：父操作集与当前操作 id 形成的 `PersistentOperationSet` 根哈希。
- `sourceWatermark`：各 source 的日志序号水位，只用于同步缺口检测，不能表示任意历史分支。
- `molId` / `supraId`：增量式分子与超分子归属。
- `discard`：discard 型取消选择标志，载荷 `restore` 携带选择前快照。
- `properties` / `payload`：涉及属性与类型载荷。

日志只增不删。Undo 不删除目标记录，而是在目标事件流中改变其 active 状态；旧版本和旧操作始终可查询、预览或作为分支起点。

## 操作类型

### 白板操作

- `add-object`：携带对象全量快照及可选层位边。
- `modify-object`：携带前后全量快照；普通手势不携带层位边，擦除等直接改静态图的修改可携带前后两组边。
- `delete-object`：携带删除时刻的快照与层位边，对象进入 trash。
- `choose-object`：记录选择及可选命名 choice，携带选择时刻的提取边。
- `unchoose-object`：记录退出选择及提交边；discard 型额外携带 `restore`。
- `restore-version`：在当前写入位置追加完整纯数据基线，包含 `targetVersionId` 与对象、trash、静态图快照。

对象修改采用全量快照的记录级 LWW，不做属性级 OT 合并。层位边按记录应用；记录之外的相交对象按先后关系缝合，反向主张由操作全序后者覆盖。层位边 chunks 统一经 `normalizeLayerEdgeChunks` 归一化后再写入记录与投影。

### 历史控制操作

- `undo`：以 `targetOperationIds` 或 `targetSupraId` 指定目标。旧日志的 `targetNodeId` / `previousHeadId` 只读兼容。
- `redo`：以 `targetUndoId` 引用一条 Undo。
- `close-supra`：标记 supraId 的完整成员边界，自身不是成员、无板面效果。
- `merge-version`：以多个 `parentIds` 合并版本操作集，无额外套件效果。只在显式 merge 时写入，普通多父写入不会自动生成。
- `branch-group`：载荷含 `originGroupId` 与 `targetVersionId`，创建新的 follow group；branch 记录自身成为新组 head，origin 组 head 不前进，无对象效果。

`OperationLog` 按 supraId 索引成员，并以独立索引保存 close-supra，聚合撤销和接入依赖预检不需要扫描整条日志。

## Undo/Redo 求值

`resolveOperationActivation` 按目标事件流求值，输入是操作集合而非全局 cursor：

1. 白板操作初始参与投影。
2. Undo 将仍 active 的目标置为 inactive；目标已全部 inactive 时被吸收。
3. Redo 只恢复已生效、未重做、未被同源新工作洗刷的 Undo。
4. 同源新工作只洗刷对应来源的 Redo 资格，远端新工作不洗刷。
5. 闭合超分子按 supraId 展开全部成员，成员被并发操作分隔也不改变逻辑撤销边界。

本地 `undo()` 缺省选择本端按操作全序最近且仍 active 的白板操作，可显式指定其他来源的操作。闭合超分子整组撤销，未闭合超分子内按分子撤销。`redo()` 先检查资格，无资格时不写记录。

## 增量式分子与超分子生命周期

- `beginMol` 分配 molId 并捕获 before/create 快照；`amendMol` 只产生 volatile 帧。
- `endMol` 以当前全量快照物化记录，每对象一条、同 molId；`abortMol` 丢弃未物化修改。
- `beginSupra(key)` 开启会话；`endSupra(key)` 先闭合在途分子，成员不少于两条时追加 close-supra。
- `abortSupra(key)` 丢弃在途分子并撤销仍 active 的已物化成员。
- `supraOpId` 草稿凝聚是旧日志形态，只读兼容；新记录使用 molId/supraId。

## 相关文档

- [历史 DAG 内核文档](history-document.md)
- [本地历史导航文档](history-navigation-document.md)
- [白板投影内核文档](../../projection/docs/projection-document.md)
- [对象擦除工具文档](../../../ui/devices-dag/tools/eraser/docs/object-eraser-document.md)
