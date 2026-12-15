# 层叠图文档

本文档提供层叠图（tier graph）的概述。

层叠图是活动对象管理器（AOM）用来管理对象间层级关系的工具。

## 符号约定

- 所有集合均用大写黑板体表示，如集合 $\mathbb{A}$
- 所有对象均用小写正粗体表示，如对象 $\mathbf{a}$，如未特殊说明，字母相同的对象与点被视为对应的，比如 $\mathbf{a}$ 在图上对应的点为 $A$
- 除动态状态图 $\mathbf{D}$ 外，所有的图均用大写花体表示，如图 $\mathcal{G}$
- 所有图上的点均用大写斜体表示，如点 $A$
- 所有函数和自然数变量均用小写斜体表示，如 $f(x)$
- 函数 $V(\mathcal{G})$ 用以获取图 $\mathcal{G}$ 的点集
- 函数 $\operatorname{src}(\mathcal{G})$ 用以获取图 $\mathcal{G}$ 入度为 $0$ 的点的点集
- 函数 $\operatorname{sink}(\mathcal{G})$ 用以获取图 $\mathcal{G}$ 出度为 $0$ 的点的点集
- $P \to Q$ 表示 $P$ 与 $Q$ 间有一条从 $P$ 到 $Q$ 的边
- $P \xrightarrow{*} Q$ 表示存在从 $P$ 到 $Q$ 的路径（$\to$ 的传递闭包）

## 层叠图概述

对于一个区块上的对象，我们可以用有向无环图来表示对象间的层级关系（可以不连通）。

我们维护一张有向无环图：静态状态图 $\mathcal{S}$。还会维护一个由 $n$ 个三元组 $(s_i, \mathbb{A}_i, \mathcal{D}_i)$ 构成的有序序列，称为动态状态图 $\mathbf{D}$。下标由小到大即层由下到上。其中 $s_i \in \{\text{active}, \text{inactive}, \text{sealed}\}$ 表示该层的状态：$\text{active}$ 为活动层，$\text{inactive}$ 为非活动层，$\text{sealed}$ 为对象已写回 $\mathcal{S}$ 但层仍作为层序锚点保留在 $\mathbf{D}$ 中的非活动层。它们并称层叠图。为方便起见，$P \in \mathbf{D}$ 表示点 $P$ 属于 $\mathbf{D}$ 中某一层的活动对象集或非活动子图。

静态状态图表示最后一次刷新时对象间的层级关系。若 $P, Q \in V(\mathcal{S})$ 且存在边 $P \to Q$，则表示 $P$、$Q$ 间有交集，且 $\mathbf{p}$ 在 $\mathbf{q}$ 之下。

动态状态图表示下次刷新时对象额外应遵循的层级关系，用于确定对象间谁应在谁之上。若 $P, Q \in \mathbf{D}$ 且 $P \xrightarrow{*} Q$，则在下次刷新时，若 $\mathbf{p}$、$\mathbf{q}$ 间有交集，则表示 $\mathbf{p}$ 应在 $\mathbf{q}$ 之下。

当某层 $s_i = \text{inactive}$ 时，$\mathbb{A}_i$ 中保留下来的点不再表示“当前活动对象”，而是按 $\mathcal{D}_i$ 的语义处理。

当某层 $s_i = \text{sealed}$ 时，层内对象已经写回静态状态图 $\mathcal{S}$，但层仍保留在 $\mathbf{D}$ 中参与层序比较与 AOM 绘制：其对象在渲染时遮蔽静态图中的同 id 副本，避免重复绘制；后续下层对象提交或清理时继续利用该层的层序位置，待其下方不再有活动层后整层从 $\mathbf{D}$ 移除。

## 层叠图基础操作

### 注册某层

动态状态图 $\mathbf{D}$ 由若干层 $(s_i, \mathbb{A}_i, \mathcal{D}_i)$ 按序构成，层与层之间存在上下顺序关系。

注册某层即向 $\mathbf{D}$ 中添加一个新层 $(s_{n+1}, \mathbb{A}_{n+1}, \mathcal{D}_{n+1})$，置于序列末尾，即最上方。新注册的层默认满足 $s_{n+1} = \text{active}$ 且不是 sealed 层。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md)。

### 清理动态图

清理动态图是指从 $\mathbf{D}$ 中删去以下两类层：

- 位于最下面一个 active 层之下的所有 non-active 层（包括 inactive 与 sealed 层）
- 结构为空的层：$\mathbb{A}_i = \varnothing$ 且 $V(\mathcal{D}_i) = \varnothing$

若当前不存在任何 active 层，则整个 $\mathbf{D}$ 会被清空。清理无提交标记的 inactive 层前先将其对象写回 $\mathcal{S}$；sealed 层的对象已经写回 $\mathcal{S}$，清理时只移除动态层映射与空层，不重复写回对象。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md)。

## 层叠图操作逻辑

### 在白板中添加对象

默认情况下，越新的对象越应在最上层。

在向白板中添加对象 $\mathbf{a}$ 时，分两步完成：

1. **加入动态图**：在 $\mathbf{D}$ 中创建新层 $(\text{active}, \{A\}, \varnothing)$，顺序在最上方。
2. **提交**：将 $\mathbf{a}$ 作为活动对象提交（参见下文“提交活动对象”），此时 $A$ 从 $\mathbf{D}$ 移入 $\mathcal{S}$，并根据相交关系写入对应的边。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md) 的“加入白板外对象”与“提交并取消选择”两节。

### 在白板中删除对象

将指定对象 $\mathbf{a}$ 从动态状态图中移除：找到 $A$ 所在层，将 $A$ 从该层的 $\mathbb{A}_i$ 中删去。若该层 $\mathbb{A}_i$ 因此变为空集，则将 $s_i$ 标记为 $\text{inactive}$。最后执行动态图清理，由下层向上删除位于最下面 active 层之下的 inactive 层。

注意：该操作仅在 $\mathbf{D}$ 层面处理，$\mathcal{S}$ 中对应 $A$ 的节点和边由下层组件负责清理。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md) 的“从白板删除并取消选择”一节。

### 在白板上选择对象

将被选择的对象所对应的点集记为 $\mathbb{A}$（活动点集）。选择过程分以下四步。

#### 提取子图

提取 $\mathcal{S}$ 的最大子图 $\mathcal{G}$，满足：

1. $\operatorname{src}(\mathcal{G}) \subseteq \mathbb{A}$
2. $\forall P \in V(\mathcal{G}), \exists Q \in \mathbb{A}: Q \xrightarrow{*} P$
3. $\forall P \in V(\mathcal{S}) \setminus V(\mathcal{G}), \forall Q \in \mathbb{A}: \neg(Q \xrightarrow{*} P)$

#### 计算层数

对 $\mathcal{G}$ 中每个点 $P$，定义其层数为：

$$
\text{层数}(P) = \max_{\substack{S \in \operatorname{src}(\mathcal{G}) \\ \rho: S \xrightarrow{*} P}} \text{active\_count}(\rho)
$$

其中 $\text{active\_count}(\rho)$ 为路径 $\rho$ 中属于 $\mathbb{A}$ 的点的数量。层数为正整数。

该定义等价于：

- **后继为活动点的边**：层数至少比前驱大 $1$
- **后继为非活动点的边**：层数至少与前驱相同
- 取所有可能取值中的最小值

#### 构造新层

按层数将 $\mathcal{G}$ 中的点分配到新的层 $(\text{active}, \mathbb{A}_i, \mathcal{D}_i)$：

1. 活动对象加入第 $i$ 层的活动对象集 $\mathbb{A}_i$
2. 非活动对象加入第 $i$ 层的非活动子图 $\mathcal{D}_i$，仅保留同层非活动对象间的边（删去所有跨层边）

#### 合并入动态图

将新层按层数从小到大的顺序依次并入 $\mathbf{D}$，合并时需满足：

1. 若 $P \in \mathbb{A}$ 在 $\mathbf{D}$ 的旧层中已存在，则新层必须插入到该旧层**之下**
2. 同一活动对象不能在多个层中同时出现

选择单个对象（$|\mathbb{A}| = 1$）是此过程的特殊情况：子图 $\mathcal{G}$ 退化为以该对象为唯一源点的可达子图，层数退化为 $S \xrightarrow{*} P$ 中活动点的计数（其中 $S$ 为唯一源点）。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md) 的“选择对象”一节。

### 提交活动对象

提交活动对象是指将活动点集 $\mathbb{A}$ 从动态状态图 $\mathbf{D}$ 移回静态状态图 $\mathcal{S}$。

每个区块各维护一张 $\mathcal{S}$。对象跨区块移动时，需要同时处理原区块与当前覆盖区块。

首先，对于每个 $\mathbf{a} \in \mathbb{A}$，从不再覆盖的旧区块 $\mathcal{S}$ 中移除节点 $A$ 和关联边，并清空当前覆盖区块中 $A$ 的所有旧边。

然后，对每个 $\mathbf{a} \in \mathbb{A}$：

1. 算出与 $\mathbf{a}$ 相交的对象集 $\mathbb{C}$
2. 结合 $\mathbf{D}$ 中层与层的上下关系确定 $\mathbf{a}$ 在 $\mathcal{S}$ 中应处于哪些对象之上、哪些对象之下；比较包含其他层的活动对象与 sealed 层对象，尚未进入 $\mathcal{S}$ 的锚点不形成实际边
3. 将上述关系以边的形式写入 $\mathcal{S}$

所有对象提交完毕后，把相关层标记为 inactive，然后对 $\mathbf{D}$ 执行清理。若被标记为 inactive 的层下方仍存在 active 层，则该层不能立即从 $\mathbf{D}$ 移除，而是标记为 $\text{sealed}$：对象已在 $\mathcal{S}$ 中就位，层留在 $\mathbf{D}$ 中作为后续跨层关系计算与 AOM 绘制的层序锚点。下方 active 层之后提交时，其对象会依据该 sealed 层的层序写入与上层对象的边；当不再有 active 层位于 sealed 层之下时，清理阶段移除该 sealed 层的动态映射，不重复写回对象。

其实现见 [active-object-manager-document.md](./active-object-manager-document.md) 的“提交并取消选择”一节。

### 置顶选择的对象

将指定对象集 $\mathbb{A}$ 中各对象从 $\mathbf{D}$ 中其当前所在的活动层移除，执行动态图清理，再为 $\mathbb{A}$ 中各对象按其原有层间关系在 $\mathbf{D}$ 中创建新层并置于顶部。

其实现状态：[todo] 动态图语义定义如上，`ActiveObjectManager` 尚无对应方法（当前无「置顶」入口）。

## 相关文档

- [层叠图的逐步推演](./tier-graph-example.md)
- [活动对象管理器](./active-object-manager-document.md)
- [BoardCore](./board-core-document.md)
