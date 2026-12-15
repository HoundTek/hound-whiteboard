# 同步层文档

`src/host/sync/` 提供 WebSocket 无状态中继、网络协调器、远端记录接入、amend 预览转发与视图感知对账。relay 只转发，owner 只写盘；收敛来自 OperationLog、真实 DAG 和确定性投影，不来自中心排序服务。

## 通道与协议

板即房间。客户端用 `source + boardId` 加入 relay，成员消息在房间内转发；`follow group` 是另一层视图概念，不依赖机器或连接数。

| 方向 | 消息 | 用途 |
| --- | --- | --- |
| 客户端 → 服务器 | `{type:"join",boardId,source}` | 加入房间 |
| 服务器 → 客户端 | `{type:"joined",source,peers}` | 成员与当前 peers |
| 服务器 → 客户端 | `{type:"peer-joined"/"peer-left",source}` | 成员变化 |
| 客户端 ↔ 服务器 | `{type:"records",records}` | 可靠操作记录 |
| 客户端 ↔ 服务器 | `{type:"aom",source,event}` | 活动事件 |
| 客户端 ↔ 服务器 | `{type:"awareness",source,data}` | volatile 感知与 amend |
| 客户端 → 服务器 | `{type:"request-init",lastSeen?,openMols?}` | 请求增量日志与在途预览对账 |
| 服务器 → 客户端 | `{type:"respond-init",source,to,records,openMols}` | 定向缺口响应 |
| 客户端 → 服务器 | `{type:"digest",digest}` | 周期状态摘要 |

`sourceWatermark` 只用于发现缺失记录，不能表示任意历史版本。版本身份来自 parentIds 与 PersistentOperationSet。

网络协调器实例只服务一次连接会话：断线、连接失败或 `close()` 后再调用 `connect()` 会被拒绝，宿主重连须创建新实例；连接失败路径自动退订日志与活动监听、关闭 ingestor 并清理定时器，旧套接字的迟到事件按套接字身份忽略。

## 本地写入 → 远端

- **微任务合批**：连续产生的记录合为一批发送；同批成员保持完整，接收端按 supraId 分组应用。
- **活动事件**：choose/commit 事件即时广播，提供实时互斥与可见性；choose 记录同时进入可靠日志。
- **光标**：发送时由 Worker 附加当前 `groupId`，只在同组显示；缺失 `groupId` 的旧消息按 `main` 兼容，`null` 或非字符串按非法输入丢弃。异组光标不转发到 UI overlay，历史视图切换时清理旧在场状态。
- **amend**：begin 即时发送，中间帧按 33ms 合批，position/transform/data 为绝对值，append items 按序累积，seq 取批内最大；end 先冲出残余缓冲，abort 丢弃对应缓冲。均走 volatile 通道，不进日志。

每个 mol 在 begin 时冻结 `groupId + baseParentIds`，begin/amend/end/abort 都携带这组基线。`groupId` 恒为非空字符串；`canApplyPreview` 要求组严格相同且全部父版本属于当前视图；空父集合表示根预览。`null` 或缺失组的远端分子消息按非法输入丢弃。

Worker 在转发给 UI overlay 之前按同一条规则过滤 begin/amend，mol-amend 中含多个 mol 时逐个过滤，结束与中止消息仍用于清理。UI overlay 与 Worker 渲染预览共享同一个视图边界。

预览按 `(source,molId)` 隔离。正式记录经 ingestor 的 `onApplied` 通知 CoreWorker，按相同复合键归位对应预览，其他 mol 不受影响。即使 append 后监听器抛错，实际已入日志的记录也会归位；回调异常与接入结果隔离。成员离开（`peer-left`）或同 source 新会话接管（`peer-joined` 触发 `peer-reset` awareness）时清除该来源的远程分子预览水位与 Worker 渲染预览，避免残留状态抑制后续 `mol-begin` 重放。

## 远端 → 本地

`remote-record-ingestor` 负责去重、结构预检、pending 缓冲和分组排空：

- 按 source 的连续序号和各通道共享的权威日志水位接入，不持有可能过期的私有水位。
- 依赖包括 parentIds、Undo/Redo 目标和 restore/branch 的 targetVersionId。
- 暂缺依赖继续等待；目标已被拒绝时级联拒绝（覆盖 parentIds、同源前序序号、UNDO/REDO 目标、RESTORE_VERSION/BRANCH_GROUP 目标及被拒绝 close-supra 对应的 targetSupraId），不写日志，不永久 pending。
- 错误 operationSetRoot 在写日志前由暂存 HistoryGraph 预检，同批父版本可先验证再落地。
- 非当前视图的记录（异组）只入共享日志、不物化：MODIFY 目标不要求已驻留，refollow/merge 后由投影从日志还原。同组 MODIFY 目标被 restore 基线或撤销合法遮盖而缺席时同样允许入日志，投影忽略该效果。
- `onApplied` 只通知实际新写入日志的记录，成功与异常路径保持一致；`close()` 后不再进入后续分组或触发 `onApplied`/`onReject`，已在途的 `applyRemoteOperations` 写入不回滚。

乱序记录进入 500ms 容忍窗；连续 3 窗未补齐则携带 lastSeen 请求缺口。

## INIT 与在途预览

join 和 peer-joined 时互发 `request-init(lastSeen,openMols)`。`respond-init` 只包含缺口记录；无 lastSeen 时为全量，增量无缺口不回应。

openMols 的清单和重放帧携带 `source/groupId/baseParentIds/seq`。对方缺 molId 时重发 begin 与全部 amend，seq 落后时只补其后 amend。清单按 `(source,molId)` 隔离，同 molId 的不同来源不会相互覆盖。

真实历史视图切换（包括远端 branch）会清 remoteMolStates 与旧预览，并显式请求 INIT，使不兼容 begin 能在兼容视图中重放。Worker 同时向 UI 发送 `history-view-changed`，overlay 清空旧创建预览和远程选择后重新拉取。request-init 在 relay 默认 1000ms 限流下进行合并调度：窗口内只保留一个 trailing，发送时重新计算 lastSeen/openMols，cleanup 取消待发送请求。

## digest 与视图感知自愈

默认每 30s 交换：

```text
{logSize, logHash, historyHash, objects,
 stateHash, derivedStateHash, layerHash, derivedLayerHash,
 fullResidency, openMols, groupId, viewOperationSetRoot}
```

处理顺序：

1. 日志数量或 logHash 分歧时按 lastSeen 补缺口。
2. historyHash 分歧时从本端权威日志拓扑重建真实 DAG，再重算 registry/cursor 和当前视图。
3. 仅当 groupId 与 viewOperationSetRoot 一致时比较 derived/state/layer 哈希。
4. 同组根不同先按本端日志重算 registry/cursor 并同步派生投影；仍不同则跳过，不把对端 cursor 当权威。
5. 同组物化分歧经 `repairStateFromLog` 只修不同对象或区块，不回放全日志。

不同 group 可以拥有相同 logHash/historyHash 和不同合法 stateHash/layerHash，不触发跨组物化修复。任一端 openMols > 0 时跳过本轮物化比对；正式记录落板不被本端 openMols 全局阻断，只保护在途对象。

## 收敛语义

- **日志是权威**：choose/unchoose 随可靠记录同步，活动效果按 source 路由。
- **group 决定视图**：不同组只共享日志，不共享当前画布；只有相同 view cursor 才比较视图摘要。
- **Join 是派生游标**：普通多父写入自然汇合，自动 Join 不占日志空间；显式 merge-version 只用于有意义的历史汇合。
- **trash 一致**：delete 记录携带快照与层位边，add/restore 维护“对象在册即无 trash 条目”。
- **局部自愈**：对象与层序摘要保留合法未驻留状态，fullResidency 仅作诊断。

## 设计约束

- relay 不缓存记录，owner 不承担合并排序服务。
- 不引入全局锁、中心序列号或 OT 服务。
- amend 可丢，正式记录和 INIT 负责最终归位。
- 普通追加与合并只处理操作差集、直接关联对象及层序依赖闭包，不回放整条历史。
- 启动恢复按 committed projection 证明清理旧快照，无法证明的未提交工作保留；TEMP 下 trash 恢复延期到 FULL。

## 相关文档

- [历史 DAG 文档](../../../kernel/hit/docs/history-document.md)
- [本地历史导航文档](../../../kernel/hit/docs/history-navigation-document.md)
- [白板投影内核文档](../../../kernel/projection/docs/projection-document.md)
- [会话存储文档](../../../kernel/store/docs/store-document.md)
