# 时间回溯树 UI 文档

本文档描述时间回溯树（hit，Undo Tree）的前端展示与导航设计。Undo Tree 是共享历史 DAG 的前端视角，不要求底层历史是一棵单链或单树。

> [!NOTE]
>
> **当前状态**：OperationLog、HistoryGraph、本地 cursor、Undo/Redo 和历史导航接口已落地，见[历史 DAG 文档](history-document.md)与[本地历史导航文档](history-navigation-document.md)。demo 已提供 `hwb.history()`、`hwb.preview()`、`hwb.current()` 等调试入口，CLI 提供文本 DAG 展示。本文的图形化焦点链、尝试、收树、VIP、显示分块和节点菜单属于前端设计目标 [todo]。

## 术语定义

### 展示根 (root point, root)

展示根是前端为历史图选择的显示起点。它可以对应创建白板后的首个版本，也可以是一个不代表 OperationRecord 的空版本节点。

共享历史允许存在多个无父版本。展示根只组织界面，不为这些版本补写父关系。

### 当前点 (current point, curr)

当前点是本端正在查看的逻辑位置，对应 `viewCursor`。单父视图直接指向一个真实版本；多父视图由 Join Cursor 表示，其 key 不是操作 id。

当前点是本地 UI 状态，不是所有用户共享的 HEAD。下一次写入的真实父版本由 `writeParentIds` 给出；只读预览不改变底层写入位置。

### 后继点 (next point, next)

后继点是当前点的子节点中，本端最近一次沿焦点链浏览过的节点。一个节点可以有多个子节点，后继点只记录本地展示选择。

该术语与 Follow Group 的 successor 不同。后者是 group 之间的迁移关系，只由 `branch-group.originGroupId` 建立：`branchFromVersion` / `history fork` 产生 successor，`createGroup` / `history fork --detach` 不产生。它不能用来决定个人的焦点链，也与版本 DAG 的 `parentIds` 父子边无关。

### 焦点链 (focus chain)

焦点链是从展示根开始，沿本端后继点形成的一条显示路径。它用于组织树形导航，不是全局活动操作序列，也不要求包含当前 Join Cursor 的全部父版本。

### 矮树 (short tree)

矮树是显示高度小于等于 5 的树形局部视图。

### 长单链 (long unbranched chain)

长单链是经过节点数大于等于 5、且中间节点在显示投影中没有分支的路径。

### 尝试 (attempt)

尝试指一组以同一祖先为显示原点的撤回浏览，撤回次数不超过 5 次。

一次尝试在操作侧是一串 Undo 记录，在显示侧是一棵不包含当前焦点链节点的矮树。Undo 是追加到日志中的操作，不删除原操作，也不回写历史 parentIds。

### 尝试节点 (attempt node)

尝试节点是为每个可收节点创建的合成显示节点。它不对应 OperationRecord，不参与操作序号、版本 parentIds、group frontier 或同步摘要。

同一节点的各棵尝试子树先连接到尝试节点，再由尝试节点连接到原显示父节点。

### 可收的节点 (attemptable node)

当一个节点可以向下连接尝试节点时，称其为可收的节点。

### 收树 (make attempt)

收树是将满足条件的尝试整理到尝试节点下的显示过程。它只改变前端分块与折叠状态，不移动、删除或合并真实历史节点。

### 关键点 (very important point, vip)

关键点是用户或系统为版本添加的命名显示标记。VIP 的持久化和跨端共享协议 [todo]。

### 关键点树 (vip tree)

关键点树是把全部 VIP 与本端当前点组织在一起的树形展示视图。Join Cursor 的多父关系仍由 History DAG 保留，界面省略的父边不会改变真实历史。

## 操作逻辑

### 收树逻辑

对某个显示节点，先将其子节点分为两类：

- 第一类子节点：该子节点是尝试子树的根，且该子树内没有 VIP。
- 第二类子节点：除第一类之外的子节点。

当节点有多个子节点且存在第一类子节点时，它是可收的节点。前端沿显示投影遍历节点，计算各节点的可收性。

### 收树时机

预览、分支、追随、撤销或重做改变本地焦点链时，重新计算受影响节点的可收性。

- 节点从不可收变为可收时，建立或更新对应尝试节点。
- 节点从可收变为不可收时，展开对应显示分块。
- VIP 或当前点变化时，保留不能归入普通尝试的路径。

这些操作只更新 UI 状态。权威历史继续由 OperationLog 和 HistoryGraph 保存。

### 关键点操作

#### 创建 VIP

用户为节点指定 VIP 标记与名称，再将其加入 VIP tree。

在 attempt 中创建 VIP 时，先提取包含该 VIP 的矮树，再把该路径从普通尝试中排除并重新计算显示分块。

#### 删除 VIP

删除 VIP 的标记、名称和颜色，将其移出 VIP tree，再重新计算相关显示分块。

VIP 的删除不删除对应版本或操作记录。

## 展示分块与缓存

> [!NOTE]
>
> 本章描述前端显示缓存的设计目标 [todo]。它不是板目录的持久化格式，也不要求新增一套历史数据库。

显示数据来自 `queryHistory()` 返回的 `versions`、`nodes`、`viewCursor`、`writeParentIds` 与 `previewing`。节点带 `groupId`、`inView` 与 `active`。真实版本使用 versionId 作为键；多父显示位置使用 JoinCursor.key；合成尝试节点使用独立的本地 id。

显示分块分为两类：

### 树块 (tree block)

树块保存一段树形显示投影。根节点可以是展示根或可收节点的第二类子节点；叶子可以是显示投影的叶子或另一个可收节点。

### 尝试块 (attempt block)

尝试块保存同一可收节点下的一棵或多棵尝试子树。各尝试子树的显示父节点相同，且块内不包含 VIP 或当前焦点链。

缓存失效只影响前端显示。重新读取 queryHistory 即可重建分块，不能通过丢弃缓存丢弃权威操作。

## 现行持久化边界

板目录继续使用 `board.json`、`meta/{encodeURIComponent(source)}.json`、`objects/`、`trash/`、`chunks/` 与 `hit/{encodeURIComponent(source)}/seg-{NNNNNN}.jsonl`。具体格式见[文件结构文档](../../../docs/file-structure.md)。

早期 `history/`、`edition/` 和按树块落盘的设计属于未采用方案，不是现行格式。前端的 tree block 与 attempt block 不应映射为这些目录。

## UI 规范

### hit 的显示

以 `queryHistory()` 为唯一历史查询入口，显示真实 DAG、逻辑当前点和本地焦点链。多父位置显示为一个逻辑游标，需要时可以展开其父版本。

不得把 `active` 解释为“版本已被删除”。`inView` 表示版本是否属于当前视图；白板操作的 `active` 只表示是否参与当前视图投影，控制记录为 null。视图外节点应标为“不在当前视图”，不能标成“已撤销”。

### 节点菜单

#### 节点信息

节点信息包括：

- 节点名称与 versionId
- 操作类型及其描述
- 涉及的对象
- source、groupId 与真实 parentIds

#### 节点颜色

节点颜色用于区分协作组和本地焦点路径。用户可以自定义 VIP 颜色。颜色属于展示偏好，不参与同步排序。

#### 节点注释

节点注释与 VIP 名称的存储和共享方式 [todo]。

#### 移动至此

普通“移动至此”进入 `previewVersion(versionId)` 的只读预览，`returnToCurrent()` 返回进入预览前的本地 cursor。

需要从该位置写入时，用户显式选择 `branchFromVersion(versionId)` 或 `restoreVersion(versionId)`。界面不得通过移动展示节点隐式创建全局 HEAD，也不得把 `returnToCurrent()` 当成 `refollowGroup()`。

## hit 与协作

kernel 保存共享 OperationLog 与 History DAG，每个节点记录 source 和真实父版本，全部已接收操作均可溯源。

不同用户可以在同一 follow group 中实时看到同一逻辑视图，也可以创建独立组、预览旧版本或从旧版本建立新组。当前点、焦点链、尝试、VIP 和显示分块是本地导航状态；协作一致性由操作记录、Follow Group 与同步层定义，见[历史 DAG 文档](history-document.md)和[同步层文档](../../../host/sync/docs/sync-document.md)。

## hit 与 ham

暂不考虑。

## 相关文档

- [历史 DAG 文档](history-document.md)
- [本地历史导航文档](history-navigation-document.md)
- [操作文档](operation-document.md)
- [文件结构文档](../../../docs/file-structure.md)
- [同步层文档](../../../host/sync/docs/sync-document.md)
