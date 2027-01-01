# 对象选择工具文档

## 概述

对象选择工具负责从白板中挑选对象，并把它们加入 AOM 动态图，作为后续 modifier 的输入来源。

chooser 本身不修改对象几何。它的职责是：

- 决定哪些对象被选中
- 把这些对象送入 AOM
- 在必要时把选择结果桥接给 handoff / modifier

## 运行边界

- chooser 运行在 UI 线程
- 真实命中与对象摘要读取通过 `BoardApiRpc` 发往 Worker
- 选中对象进入 AOM 后，动态图由 Worker 侧 `ActiveObjectManager` 维护

## 上下文模型

chooser 接收的 `context` 遵循 DevicesDAG 的上下文模型：

- `context.services` — 静态基础设施依赖
  - `board` — Board 实例
  - `boardApi` — RPC 代理（`createObject`、`addActiveObjects`、`discardActiveObjects`、`queryObjects` 等）
  - `viewport` — 视口实例
- `context.getNodeState() / context.setNodeState()` — 节点状态读写

> 所有基础设施依赖统一通过 `context.services` 读取。

## 数据形态

chooser 统一使用 `ObjectSummary` 纯数据条目，通过以下方法处理：

- `resolveSelectedObjectReference()` — 条目透传
- `resolveSelectedObjectReferences()` — 批量归一化
- `resolveObjectSelectionWorldRange()` — 世界范围解析
- `resolveObjectIds()` — 提取对象 id（字符串）

选择集的唯一真相源是实例字段 `_selectedObjects`；`node.state.objects` 只是它同步发布的只读投影，工具逻辑禁止读回。

## process 调度

`ObjectChooserTool` 继承 `GestureTool`，`GestureTool.process()` 自动编排手势生命周期。
子类只需实现手势 hook：

```mermaid
flowchart TD
    S[signalPacket] --> Cancel{包含 cancel 或 object-cancel？}
    Cancel -->|是| CC[_onCancel: cancelGesture + clearOverlayState + discardAction]
    Cancel -->|否| End{包含 end？}
    End -->|是| EE[_onEnd: completeGesture + completeAction]
    End -->|否| Pos{包含 position？}
    Pos -->|是| isActive{isGestureActive？}
    isActive -->|否| begin[canBeginGesture → beginGesture]
    begin --> update[updateGesture<br/>→ updateSelectionRegion]
    isActive -->|是| update
```

## 子类 hook

子类通过实现以下 hook 来声明自己的选择区域：

```mermaid
classDiagram
    class ObjectChooserTool {
      +process(signalPacket, context)*
      #updateSelectionRegion(position, context)*
      #hasSelectionRegion(context)*
      #clearSelectionRegion(context)*
      #getSelectionRegion(context)*
      #submitSelection(context)
      #replaceSelection(context, objects)
    }
    class RectangleObjectChooserTool {
      #updateSelectionRegion(position, context)
      #hasSelectionRegion(context)
      #clearSelectionRegion(context)
      #getSelectionRegion(context)
      +collectUiOverlayEntries(overlayContext)
    }
    ObjectChooserTool <|-- RectangleObjectChooserTool
```

| Hook                                       | 职责                                              |
| ------------------------------------------ | ------------------------------------------------- |
| `updateSelectionRegion(position, context)` | 用新位置创建或更新选择区域几何                    |
| `hasSelectionRegion(context)`              | 返回当前是否存在有效区域                          |
| `clearSelectionRegion(context)`            | 清理区域状态（umount 和 cancel 时调用）           |
| `getSelectionRegion(context)`              | 返回区域对象，供默认 `submitSelection` 做命中检测 |

## 可选覆写

`submitSelection(context)` 默认实现：

```
getSelectionRegion(context)
  → region 无效？返回 []
  → boardApi 不存在？返回 []
  → boardApi.hitTest(region, "intersect")
  → boardApi.queryObjects(objectIds)
  → ObjectSummary[]
```

子类可覆写此方法以自定义命中方式（逐对象范围判断由 `objectIntersectsSelectionRange` 提供）。

`replaceSelection(context, objects)` 处理通用的选择替换：

1. 从 `_selectedObjects` 读取旧选择并丢弃（`boardApi.discardActiveObjects`）
2. 清空 `_selectedObjects` 真相源与 objects 投影（`clearContextObjects`）
3. 解析新条目
4. 激活新对象（`boardApi.addActiveObjects`）
5. 按回执过滤：`addActiveObjects` 返回内核实际接受的对象 id，远程活动对象
   与缺失对象不在回执中，必须从选择集与 overlay 中剔除（回执异步时
   `replaceSelection` 返回 Promise，结果未知按全量接受）
6. 写入 `_selectedObjects` 并同步发布 objects 投影（`setContextObjects`）

若处于 `HandoffWrapperTool` 本地撤销分组会话中（`context.services.undoGroupKey` 与
`undoGroupManager`），`addActiveObjects` 会预分配 `molId` 并登记进当前分组；
`discardAction` / `umount` 中的 discard 不登记进会话分组。

## 选择生命周期

`_onEnd` 由 `GestureTool.process()` 触发，调用 `completeAction`。Chooser 覆写 `completeAction`，
经 `unifyActionResult` 统一同步与异步命中检测：

```mermaid
sequenceDiagram
    participant Gesture as GestureTool.process()
    participant Chooser as ObjectChooserTool
    participant Board as boardApi

    Gesture->>+Chooser: _onEnd(interaction)
    Chooser->>Chooser: completeAction(context)
    Chooser->>Board: submitSelection(context)
    Board-->>Chooser: Promise<ObjectSummary[]>
    Note over Chooser: Promise resolved
    Chooser->>Chooser: _applySelection
    Chooser->>Board: discardActiveObjects(previousIds)
    Chooser->>Board: addActiveObjects(nextIds)
    Chooser->>Chooser: afterChoose / confirmSelection
    Chooser->>Chooser: afterAction → action:complete
```

`_applySelection` 总是在 end 手势后执行一次 `replaceSelection`，即使命中结果为空——空选择同样会清理上一轮选择。`afterChoose` 和 `confirmSelection` 只在有选中对象时触发。

## hit 变更后的幽灵选择清理

`process()` 收到 `hit:changed` 信号时先经 `#pruneStaleSelection` 做失效清理：
按 `queryObjects` 校验选择集中各对象的 `isActive`，对象不存在或已被移出活动层
（如选择被撤销的幽灵选择）则移出选择集并同步 objects 投影，选中框随之消失。

## overlay

父类默认 overlay 路径直接调用 `ui-overlay-factory.js` 导出的纯函数：

```js
import { createCompatSelectionEntriesForSummaries } from "../../../components/renderer/ui-overlay-factory.js";

const objects = this._overlaySelectedObjects;
createCompatSelectionEntriesForSummaries(objects, "chooser", viewport);
```

`objects` 取自 overlay 专用字段 `_overlaySelectedObjects`，由 `_applySelection` 写入、`clearOverlayState` 清空，
不是真相源 `_selectedObjects`。无 `renderer` 或选择集为空时，`collectUiOverlayEntries` 直接返回空数组。

兼容 summary-like 条目和 plain `boundingBox` / `worldRect`。子类可在 `collectUiOverlayEntries` 中通过 `super.collectUiOverlayEntries()` 组合基类结果后附加自己的区域 overlay。

## 卸载清理

`umount(context)` 依次执行：

1. `clearSelectionRegion(context)` — 清理子类区域状态
2. `discardActiveObjects` — 丢弃 `_selectedObjects` 中的当前活动对象
3. 清空 `_selectedObjects` 真相源与 objects 投影（`clearContextObjects`）
4. `super.umount()`

## 相关文档

- [rectangle-object-chooser-document.md](./rectangle-object-chooser-document.md)
- [object-modifier-document.md](../../modifier/docs/object-modifier-document.md)
- [wrapper-document.md](../../wrapper/docs/wrapper-document.md)
- [ui-renderer-document.md](../../../../components/renderer/docs/ui-renderer-document.md)
- [core-runtime-boundaries.md](../../../../../docs/core-runtime-boundaries.md)
