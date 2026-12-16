# 视口渲染器文档

`ViewportRenderer` 在一个类内管理两个 OffscreenCanvas：`#cache`（静态层预渲染缓存）和 `#output`（最终输出 canvas）。它将静态图对象（不在 AOM 中的对象）绘制到 `#cache`，最终帧输出时将静态内容合成到 `#output`（非 tile 分支从 `#cache` 拷贝，tile 分支直接合成）再叠画 AOM 中的对象，形成完整合成输出。

它统一了静态缓存与输出合成的职责，内部分别由缓存层调度器和输出层调度器管理各自的脏区合并策略，消除了双渲染器时代的时序竞态。

## 模块定位

`ViewportRenderer` 处于一条清晰的边界中：

- `ActiveObjectManager` 负责按对象是否在 AOM 中划分渲染职责：AOM 中的对象由输出层直接绘制，不在 AOM 中的对象先画到缓存再合成
- `ViewportCore` 负责回答"当前视口的缩放、原点和画布实例是什么"
- `RenderScheduler` 负责回答"何时真正执行一次 flush"——现在有两个独立的调度器实例管理各自的 dirty rects
- `ViewportRenderer` 负责合成：缓存更新（静态图对象）→ 缓存拷贝到输出 → AOM 对象叠画

## 当前职责

### 缓存管理

- 静态内容的缓存更新分两条路径，由 `#useTiles()` 判定：为真时（`tiles` 开启且视口能提供世界矩形）静态内容由 `#drawTiles()` 直接合成到输出、缓存按脏 tile 局部重建；为假时全量重建 `#cache` 再拷贝到输出
- tile 的格线由 chunk 尺寸派生并按缩放取档：每个轴取整数层级 k，使 tile 世界边长 = chunk 边长 × 2^k、屏幕边长落在 256 到 512 CSS 像素之间（`tile-grid.js` 的 `levelForChunk`；默认 1024×1024 chunk 等价于 `256 × 2^level`）。k<0 时一个 chunk 拆成整数块 tile，k>0 时一块 tile 覆盖整数个 chunk，tile 与 chunk 边界始终嵌套；矩形 chunk 得到矩形 tile。显式传 `tileSize` 时保留固定方格网格（测试、探针与手动调参用）。层级只决定切分粒度；静止帧按当前缩放光栅化，换档手势期复用历史缩放层缩放合成，停止后补精确帧
- 格线位置取整成**世界锚定的整数设备像素**，与视口原点无关；相邻块共用同一条边界，块宽与块内容在平移时都不变，平移帧只剩位图搬运。视口原点因此吸附到整数设备像素，保证换块时内容不错位
- 维护一个内部的 `#cache` OffscreenCanvas，尺寸与输出 canvas 一致
- 由 `#cacheScheduler`（`RenderScheduler` 实例）管理缓存层脏区的积累和合并
- 当 `#cacheDirty = true` 时，在输出帧渲染前主动更新缓存：全量清空 → 收集非 AOM 的静态图对象 → 按合并后的全局静态图拓扑序绘制
- 非 tile 分支的缓存总是全量重建，不做局部重建（原因见下节「为什么不做局部重建」）
- 缓存尺寸跟随 `resize()` 同步调整

### 输出合成

- 由 `#outputScheduler`（`RenderScheduler` 实例）管理输出层脏区的积累和合并
- 每次输出 flush 时，`#outputFlush()` 先调用 `#flushCacheScheduler()` 确保缓存不落后于输出，再执行输出渲染
- 输出渲染流水线：
  1. 清空输出 canvas 脏区
  2. 从缓存拷贝脏区内容到输出
  3. 按 AOM 层顺序绘制 AOM 对象
  4. 保存状态供下一帧使用
- 全量刷新时使用 `#copyCache()`，脏区刷新时使用 `#copyCacheRects()`
- `flush()` 作为兼容入口仍保持完整的缓存+输出流水线

### 失效路径

| 方法                                                     | 场景                                   | 调度器                      | 效果                      |
| -------------------------------------------------------- | -------------------------------------- | --------------------------- | ------------------------- |
| `invalidateActiveObjects(objects)`                       | AOM 对象变更（create / modify / move） | `#outputScheduler` 仅输出层 | 仅失效输出层，不动缓存    |
| `invalidateCachedObjects(objects, {previousWorldRects})` | 静态图变更（commit / delete）          | 两者                        | 标记缓存脏 + 双调度器失效 |
| `invalidateChunks(chunks, previousChunks, opts)`         | 区块缓冲区变更（viewport 平移/缩放）   | 两者                        | 标记缓存脏 + 双调度器失效 |
| `invalidate(rect)`（覆写）                               | 通用脏区失效                           | 两者                        | 提交到两个调度器          |
| `invalidateViewport()`                                   | 整视口失效                             | 两者                        | 全量刷新                  |

### 调度协调

- `#outputScheduler` 通过 `this._scheduler` 公开，外部代码（如 `ViewportCore.flushRenderFrame()`）通过 `renderer._scheduler.framePending` / `renderer._scheduler.flush()` 直接访问输出调度器
- `#cacheFlush()` 仅在 `#cacheDirty` 为真时执行实际缓存更新
- `#flushCacheScheduler()` 在输出渲染前被调用：若有积压脏区则调用 `#cacheScheduler.flush()`，否则全量重建缓存
- 双调度器独立安排各自的 rAF，但输出帧总是先保证缓存最新

```mermaid
flowchart TD
  INV1["invalidateActiveObjects"] --> OS["#outputScheduler<br/>（仅输出层）"]
  INV2["invalidateCachedObjects"] --> CS["#cacheScheduler"]
  INV2 --> OS
  INV3["invalidateChunks"] --> CS
  INV3 --> OS

  CS -->|rAF| CF["#cacheFlush<br/>静态图对象绘制到 #cache"]
  OS -->|rAF| OF["#outputFlush"]
  OF --> FCS["#flushCacheScheduler<br/>先缓存后输出"]
  FCS --> CF
  FCS --> COPY["cache 拷贝<br/>#copyCache / #copyCacheRects"]
  COPY --> AOM["AOM 对象叠画到 #output"]
  AOM --> BMP["ViewportCore.flushRenderFrame<br/>transferToImageBitmap 回传 UI"]
```

## 对象收集

### 缓存层（`#collectCacheDrawables()`）

- 从 `chunkLoader.getLoadedChunks()` 读取当前已加载区块
- 合并各区块的 `staticGraph` 为全局静态图，按拓扑序排列
- **过滤掉 AOM 管理的对象**（`aom.has(id)` 为 true 的都被剔除）
- 通过 AOM 回查静态对象实例，并按 id 去重

### 输出层（`collectActiveDrawables()`）

- 直接从 AOM 读取当前层状态：遍历 `layerOrder`，active layer 中先收集 `activeObjects` 再收集 `inactiveGraph`，inactive layer 中保留在 `activeObjects` 的对象按 inactive 语义绘制
- 回退路径：未落入 `layerOrder` 的活动对象从 `activeObjects` 补收

## 脏区策略

- **缓存层调度器**使用 base 层策略（`createBaseDirtyRectThresholdStrategy`），仅用于控制刷新批次（重建范围见下文「为什么不做局部重建」）
- **输出层调度器**使用 live 层策略（`createLiveDirtyRectThresholdStrategy`），更激进的合并阈值（低 `viewportCoverageRatio`），适应逐帧变化的 AOM 输出
- 双调度器各自独立积累和合并脏区，输出帧渲染前通过 `#flushCacheScheduler()` 协调缓存 > 输出的时序保证

### 为什么不做局部重建

非 tile 分支的缓存只按整帧重建；tile 分支按脏 tile 局部重建。

局部重建要正确必须同时成立：

- 对象的实际绘制范围被失效矩形完整覆盖（描边外扩、miter 尖角、变换）
- 退出 AOM 的对象当帧被纳入静态失效
- 不在 AOM 中的对象不会被误纳入缓存

任何一条不成立，缓存就留下过期像素；这类残留叠加 AOM 当帧绘制后，半透明填充表现为整片变暗一帧

实测全量重建的代价与局部重建持平（100/300/600 笔画下倍率 ×0.96 至 ×1.00），收益实际来自输出层的脏区清除与拷贝

### 块内局部重绘与跨块整块重画

tile 缓存（`#tileStore`）的失效粒度是「块」加「块内变化矩形」：

- `markDirtyWorldRect(rect)` 先判断变化矩形是否完整落在单个 tile 内。完整落在单块内时把矩形记为该块的局部脏区（`dirtyRects`）；跨 tile 时直接标整块重建。
- 局部重绘只清空局部矩形，并按同一裁剪区域、按层叠顺序重画与区域相交的静态对象。单块累计的局部脏区超过 `MAX_TILE_DIRTY_RECTS` 时合并为一个包围矩形继续局部重绘，既不反复逐个裁剪，也不把大 tile 退化成整块重画。
- 跨 tile 的变化不走局部裁剪：对象跨块时局部矩形会被块边界截断，裁剪重绘会把穿过边界的对象按裁剪后的形状重画，留下可见直边。整块重画不切任何对象。
- 像素回归在 `src/tests/tile-partial-invalidation-pixels.test.js`：覆盖单 tile 提交的局部重绘与从零渲染一致、跨 tile 提交与从零渲染一致。Node 光栅器下直边不体现为像素差，跨块整块重画由 `src/renderers/canvas/tests/viewport-renderer.test.js` 记录清理范围的行为测试守住。

### tile 切分按 chunk 网格取档

`tile-grid.js` 把切分与光栅化分开：`levelForChunk(zoom, chunkSize, targetScreenSize)` 按每个轴计算整数层级 k，使 tile 世界边长 = `chunkSize × 2^k`、屏幕边长落在 `[target, 2 × target)`（默认 target = 256 CSS）。默认 1024×1024 chunk 下与 `256 × 2^level` 完全一致；自定义方形或矩形 chunk（如 800×600 在 zoom 1 时得到 400×300 矩形 tile）同样保证 tile 与 chunk 边界嵌套、网格原点对齐。tile 位图按当前缩放光栅化，保证任意档位锐利。显式传入 `tileSize` 时绕过 chunk 派生，保留固定方格网格供测试与基准探针复现固定尺寸。原实现在 `zoom === 1` 之外退回全量重绘。

块边界是**世界锚定的整数**，即 `B(i) = round(i × 屏幕边长)`，与原点无关。原点只让目标位置整体平移一个整数，因此平移不触发重新采样。早期写成 `round(i × S - origin)`，块宽会随平移抖动 ±1 像素，每帧都要重采样。

900x700 视口实测：5% 缩放的平移帧从 38.7ms 降到 1.2 至 3.4ms，六个缩放档位的覆盖率都是 100%，块间无接缝。

tile 合成的成本主要由**块数**决定，每块位图要独立搬运一次；`TILE_CACHE_MARGIN_RATIO` 给视口外留 10% 的外圈，避免小幅平移时重建边缘块。缓存按**字节**做 LRU 淘汰（`DEFAULT_TILE_BUDGET_BYTES` = 64MB），而不是按块数，因为不同层级的块占用差 4 倍。

### 换档复用：多层 tile 缓存

`#tileLayers` 按「缩放倍率 + 设备倍率」保留最多 `TILE_LAYER_LIMIT` 个光栅层，当前精确层之外的历史层供缩放手势复用：

- `#ensureCleanTiles()` 只重建当前层；切换 zoom 不再清空历史层。
- `#tryEnterZoomPreview()` 选择覆盖当前视口、倍率最接近的层。层内只有可见区 tile 被光栅化，缓存边距内的缺口先按**该层倍率**补少量 tile（`#ensureLayerTilesForWorldRect`），再按世界矩形缩放到当前视口合成。
- 当前缩放低于活动层缩放的 `PREFETCH_TRIGGER_RATIO`（0.9）时，`#prefetchCoarserLayer()` 在输出帧后按每帧 `PREFETCH_TILES_PER_FRAME`（3）块预建目标层（活动层缩放 / 2），继续缩小可直接命中。
- 预建目标层只覆盖当前视口外扩 15% 的范围；缩到新区域时由 `#ensureLayerTilesForWorldRect` 补齐剩余 tile，必要时才退回精确层重建。
- 缩放停止后 `commitZoomPreview()` 切回当前精确层补一帧；历史层保留，回到已访问倍率时直接命中。
- 预览帧先合成历史 tile，再单独绘制 AOM 活动对象，保证活动层不会被静态层盖住。
- 层总量按字节预算收敛：优先保留当前层，历史层按最近使用顺序整层丢弃，当前层再逐块 LRU。

探针基线（Node，900×700，600 笔）：

- `zoom-change-cost.mjs`：1 → 0.9 首帧重建 7 块、约 21.5ms（含预建），回到 1 重建 0；预建让后续连续缩小步骤只需补少量 tile。
- `zoom-out-chain.mjs`：1 → 0.9 → … → 0.43 连续八步覆盖率均为 100%；第 2–7 步重建增量在 0–7 块之间，不再每步整片重建。
- `tile-zoom-pan.mjs`：六个档位覆盖率 100%，平移重建不回退。

### 坐标空间：CSS 像素与设备像素

渲染器内部有两个坐标空间，混用会让整幅画面错位：

- **CSS 像素空间**：对象绘制、视口变换、脏区、tile 世界坐标、指针映射。所有几何口径都在这里。
- **设备像素空间**：位图分配、`clearRect`、缓存拷贝、tile 合成。只有真正碰像素缓冲的代码才进入这里。

`CanvasHost` 持有 `_deviceScale`（来自 `devicePixelRatio`，限制在 [1, 8]），`resize()` 的入参是 CSS 尺寸，位图按倍率放大。`Renderer` 的 `applyCssTransform(ctx, scale)` 与 `createViewportContext()` 内的 `setTransform` 都乘上倍率，因此上层代码可以始终按 CSS 坐标写。

三处易错点：

- 缓存画布必须与输出位图同尺寸（设备像素），拷贝时才允许用恒等变换 1:1 搬运
- 脏区拷贝的源矩形与目标矩形都要按倍率换算，只换一个会错位
- UI 层的 `viewport.width` / `height` 是 CSS 尺寸，`deviceWidth` / `deviceHeight` 才是位图尺寸；几何计算取错会把视口当成两倍大

tile 的世界边长由层级决定，位图边长 = 世界边长 × 倍率。曾试过反过来的口径（位图固定在 1024，世界边长随倍率缩小），DPR=2 时 tile 数翻倍，平移耗时从 7.9ms 恶化到 203ms，已回退。

| 配置（900x700，600 笔画） | 提交 p95 | 平移 p95 |
| ------------------------- | -------- | -------- |
| DPR=1 经典                | 18.6ms   | 15.7ms   |
| DPR=1 tile                | 23.7ms   | 2.2ms    |
| DPR=2 经典                | 27.2ms   | 25.0ms   |
| DPR=2 tile                | 38.7ms   | 7.9ms    |

## 快照与旧帧追踪

`ViewportRenderer` 内部维护两类状态用于对象移动时清除旧像素：

- `#previousAomEntries`：上一帧 AOM drawable 条目缓存，除屏幕范围外还携带 `drawnRects`（该对象上一次实际绘制时使用的 clip 脏区；因不相交而跳过的帧从更早条目继承）
- `#objectSnapshotRects`：显式记录的几何变更前快照（由 `captureObjectSnapshot()` 写入）

`invalidateActiveObjects()` 同时失效：对象当前屏幕范围 + 快照范围 + 上一次实际绘制区域（`drawnRects`），确保拖拽 / 变形时旧像素被清除。

### 清除覆盖不变量

输出层保证：**任一帧实际绘制的像素区域 ⊆ 下一帧清除区域**。

该不变量由 `drawnRects` 从构造上保证——记录的是绘制时实际使用的 clip 区域，而非对象自身范围的近似。因此即使渲染留白（`getRenderPadding()`）不足以覆盖实际描边溢出（例如带 transform 缩放的对象），旧像素也会在下一帧被正确清除，不会产生拉丝残留。`invalidateCachedObjects()` 在对象离开 AOM（commit / delete）时同样并入其 `drawnRects`，关闭最后一帧活动绘制溢出静态提交清除集的窗口。

## 远程手势预览

`Renderer` 基类（`renderer.js`）维护一张预览坐标表（对象 id → 预览位置）：

- `setPreviewPosition(objectId, position)` — 写入预览坐标并失效旧/新位置
- `clearPreviewPosition(objectId)` — 清除单个对象的预览（手势终点或记录归位后）
- `clearAllPreviewPositions()` — 清空全部预览（断线时对端手势状态不可信）

`ViewportRenderer` 重画静态缓存与 tile 时按预览坐标临时覆盖对象的 `position`，画完还原——只影响渲染视图，不改对象数据。
预览位置同时参与世界矩形、屏幕剔除与 tile 条目收集：对象移动到新 tile 时会在新位置被光栅化。
预览变更按对象旧位置与新位置分别标脏 tile、失效输出屏幕矩形，不退回整片重建；AOM 对象经输出层 `drawObjectWithPreview` 绘制。

预览由 amend volatile 通道的分子消息驱动（`core-worker.js` 的 `#applyMolMessages`）：

- `mol-begin` 按 before/create 快照的 `position` 起预览
- `mol-amend` 的 `patch.position` 以绝对坐标覆盖（不是增量）
- `mol-end` / `mol-abort` 清除该分子的全部预览
- 每个分子挂 3s 超时兜底，消息中断时预览不残留；断线时清空全部预览并全量重画

预览变化后由 `#requestStaticRender` 调度帧；脏 tile 只重建预览覆盖到的块。对象数据在分子记录到达时归位。

## 调试 API

- `getStaticCache()`：返回内部的静态缓存 `OffscreenCanvas`，供调试面板读取
- `renderStaticCacheToCanvas(targetCanvas, dirtyRects?)`：把缓存内容渲染到外部 canvas，传入 dirtyRects 则先确保缓存最新
- `getTileDebugInfo()`：返回 tile 缓存与换档复用的调试快照
  - `enabled`：是否启用 tile 路径
  - `tileSize`：tile 基准边长配置（显式 `tileSize` 为固定方格基准；chunk 对齐模式下为目标屏幕边长）
  - `tileWidth` / `tileHeight`：当前层单块 tile 的世界宽高
  - `tileScreenWidth` / `tileScreenHeight`：当前层单块 tile 的屏幕宽高（CSS 像素）
  - `bitmapWidth` / `bitmapHeight`：单块位图宽高（设备像素）
  - `tileCount` / `dirtyCount` / `bytes`：所有层的 tile 总数、脏块数与字节占用
  - `rebuildCount`：跨层累计重建块数，层被逐出也不会回退
  - `level` / `levelY` / `zoom`：当前精确层的横向、纵向层级与缩放
  - `layers` / `layerZooms`：保留的层数与各层缩放
  - `layerStates`：每层 `{ zoom, tiles, dirty }` 明细
  - `prefetchCount`：累计预建 tile 数
- `getTileBitmapSize()`：当前精确层单块位图宽度（设备像素）；矩形 tile 的高度见 `getTileDebugInfo().bitmapHeight`

这些字段主要供 `dev/probes/zoom-out-chain.mjs`、`dev/probes/zoom-change-cost.mjs` 与调试面板使用，不参与生产逻辑。

## 构造参数

```javascript
const renderer = new ViewportRenderer(viewport, activeObjectManager, {
  canvas: outputCanvas, // options.canvas 即为输出 canvas
});
```

- 第一参数：viewport（ViewportCore 或 Viewport 兼容实例）
- 第二参数：ActiveObjectManager（可选，可通过 `setActiveObjectManager()` 后续设置）
- 第三参数：选项对象，`canvas` 指定输出 canvas；省略 `tileSize` 时从 `viewport.chunkWidth` / `chunkHeight` 派生 chunk 对齐网格，显式传 `tileSize` 时使用固定方格网格

## 当前状态

- 已实现：单渲染器合成、双调度器（缓存层 + 输出层）、缓存更新、输出合成、AOM 对象收集、AOM 排除过滤、对象级脏区失效、区块级脏区失效、多层 tile 换档复用、快照追踪、调试 API
- 已接入：`ViewportCore`、`core-worker.js` 渲染钩子、`kernel/board/aom-render-hooks.js`（kernel 侧钩子接口）、`object-modifier.js`

## 相关文档

- [viewport-core-document.md](./viewport-core-document.md)
- [active-object-manager-document.md](../../../kernel/board/docs/active-object-manager-document.md)
- [ui-renderer-document.md](../../../ui/components/renderer/docs/ui-renderer-document.md)
