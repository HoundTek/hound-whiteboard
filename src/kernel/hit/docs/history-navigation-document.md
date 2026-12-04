# 本地历史导航文档

本文档说明共享历史 DAG、Follow Group 和 Join Cursor 的导航操作。内核模型见[历史 DAG 文档](history-document.md)。

## 权威边界

- OperationLog 与 HistoryGraph 保存全部已接收操作和分支；内置初始版本 `@init` 不属于日志，空板 frontier 从它开始（见[历史 DAG 文档](history-document.md#核心原则)）。
- 当前画布由当前 viewCursor.operationSet 决定，不选择某个全局 HEAD。
- `groupId` 标识协作视图；view/write cursor 是本地状态，不要求不同组的视图一致。
- preview、branch、createGroup、merge、follow/refollow 与 current 是不同动作。

## 预览与返回

`previewVersion(versionId)` 使用独立只读 BoardCore。预览不写日志，不改变权威 BoardCore、group 或 writeParentIds；权威核心继续合并远端记录。一般写入口在预览中拒绝。

`returnToCurrent()` 关闭 preview 并恢复进入 preview 前的 cursor。它只退出预览，不重新加入任何 group，也不创建记录。demo 对应 `hwb.current()`。

## 从版本分支

`branchFromVersion(versionId)` 创建新的 branch group 并写入 `branch-group` 控制记录。新 group 以 branch 记录为 head，后续记录从该记录继续，不会误含目标版本之后的无关操作。

successor 只由 `branch-group.originGroupId` 建立，与版本 `parentIds` 无关：branch 记录的 `parentIds` 指向目标版本，`originGroupId` 才决定组后继。完整定义见[历史 DAG 文档的 Group successor](history-document.md#group-successor)。`branchFromVersion` 缺省 `originGroupId` 为当前组，新组成为当前组的直接 successor，origin group 的 follower 收到记录后一起进入新组；`createGroup` 固定 `originGroupId:null`，新组不进入 successor 链，不会把 main followers 一并迁走，其他端需显式 refollow。branch 前会闭合本端在途 mol。

普通 Undo 不会自动创建 branch group；需要另起写入路径时显式调用 branch。

`createGroup(versionId?)` 也写入 branch-group，但固定 `originGroupId:null`，因此新组不是任何组的 successor，原组追随者不会自动迁移，其他端可显式 refollow 新组。省略 versionId 时使用当前唯一写入版本；多父 frontier 需要先显式 merge。它是离开当前组并继续写入的入口：画布内容保持不变，后续记录落到新组。

demo 对应 `hwb.createGroup(id?)`，CLI 对应 `history fork --detach [版本id]`。

## 显式合并

`mergeVersions(versionIds)` 将当前 writeParentIds 与显式版本去重合并，写一条真实 `merge-version`。普通并发写入和派生 Join Cursor 不产生 merge-version。

merge 不改变当前 group。它可以把其他组的工作带入组视图，但只有收到该 merge 的端才显示汇合效果。demo 对应 `hwb.merge(ids)`。

## 追随与退出

- `followGroup(groupId)` 沿确定性 successor 链选择最终组。
- `createGroup(versionId?)` 从指定或当前唯一写入版本创建独立组并跟随；新组 `originGroupId` 为 null，不进入 successor 链。
- `refollowGroup(groupId)` 精确加入指定组，不重放旧 successor，也不自动合并其他组的工作；后续新 branch 事件仍可能按 successor 规则迁移。

demo 对应 `hwb.follow(groupId)`、`hwb.createGroup(id?)`、`hwb.refollow(groupId)`。

## Join Cursor 与写入父集合

group 可以有多个并发 head。`JoinCursor` 把真实 frontier 表示为一个逻辑游标：

- `parentIds` 是下一次普通写入的真实父集合。
- 单父 key 是版本 id；多父 key 是派生值，不是操作 id。
- operationSet 是父集合的并集，不包含虚拟 merge id。
- 下一次普通写入直接使用这些 parentIds，自然形成汇合点。

因此 group 的逻辑位置始终是一个游标和一个画布，而不是要求用户理解多 head。

## 查询与展示

`queryHistory()` 返回可序列化数据：

- `versions`：真实版本的 id、parentIds、operationSetRoot、operationIds、sourceWatermark。
- `nodes`：用于缩进 DAG 展示的父子关系、深度、类型、groupId、inView、active、isView、isWrite；首节点固定为初始版本（type 为 `"init"`，无来源，恒在视图内）；`active` 只对白板操作有意义，控制记录与初始版本为 null。
- `activeOperationIds`：当前视图仍参与投影的白板操作。
- `redoStack`：本端可重做的 Undo 及其目标。
- `groupId`、`viewCursor`、`writeParentIds`、`previewing`；`groupId` 始终是非空字符串。

CLI `tree`/`graph` 与 demo `hwb.history()`/`hwb.graph()` 共用这份数据。`inView` 表示版本是否属于当前视图；白板操作的 `active` 只表示是否参与当前视图投影，不表示 DAG 节点是否存在；控制记录为 null。被 Undo 或被其他组遮盖的操作仍留在完整历史中。`graph` 与 `hwb.graph()` 经 kernel 的 `formatHistoryDag` 渲染为类 lazygit 字符图，始终展示全部版本（不限于当前 follow group），最新版本在顶部，分叉支线在 base 节点上方汇入主线，合并行的父版本按年龄升序排车道（较早分支在左直行、较晚分支在右分出水平臂，与持久化的 parentIds 顺序无关）；节点字形对齐 lazygit（○ 普通版本、◎ 多父合并版本，被 Undo 的操作标 `[已撤销]`），CLI 在 kitty/ghostty 终端自动切换私用区平滑分支字形（`HWB_GRAPH_SYMBOLS=box|branch` 可强制覆盖）；节点标注所属组（`[组：名]`，组 frontier 头节点标 `（头）` 并列出组成员，按各来源最后一条写入记录确定当前归属；不写记录的跟随者不可见，非实时在线名单）。

## demo 命令

- `hwb.history()`：查询历史与当前 cursor。
- `hwb.graph()`：以类 lazygit 字符图打印全部版本（始终显示所有分支）。
- `hwb.preview(id)`：进入独立只读预览。
- `hwb.current()`：退出预览。
- `hwb.branch(id)`：创建并追随新的 branch group。
- `hwb.createGroup(id?)`：从指定或当前唯一写入版本创建独立 group 并跟随，不迁移 origin follower；也是离开当前组的入口。
- `hwb.merge(ids)`：显式创建 merge-version。
- `hwb.follow(groupId)`：沿 successor 链追随 group。
- `hwb.refollow(groupId)`：精确加入指定 group。
- `hwb.undo()` / `hwb.redo()`：按目标事件流撤销和重做。

Worker 在这些视图切换后保留 viewport id、尺寸、origin、zoom 与 devicePixelRatio，重建绑定当前 BoardCore 的 ViewportCore，并恢复区块加载与渲染钩子。

## 后续展示能力

焦点链、尝试链、DAG 图形编辑、收树、VIP 和 cherry-pick 属于本地展示与交互设计，不是共享一致性的前提，当前未承诺完整实现。它们应建立在 queryHistory 之上，不应重新引入全局 cursor 或撤销改挂。展示术语与交互设计见[时间回溯树 UI 文档](undo-tree-ui-document.md)。

## 相关文档

- [历史 DAG 文档](history-document.md)
- [操作文档](operation-document.md)
- [demo 文档](../../../demo/config/docs/demo-document.md)
