/**
 * @file UI 侧视口 facade
 * @description
 * Viewport 是 UI 线程的视口 facade，统一管理视口状态、UiRenderer、
 * workflow/overlay 挂载以及与 Worker 侧 ViewportCore 间的渲染帧与视口消息通信。
 * @module ui/components/orchestration/viewport
 * @author Zhou Chenyu
 */

import { RectangleRange } from "../../../kernel/range/index.js";
import { Vector } from "../../../kernel/utils/math.js";
import { UiRenderer } from "../renderer/ui-renderer.js";
import { clampViewportZoom } from "../../../renderers/canvas/viewport-zoom.js";
import { quantizeOriginToDevicePixel } from "../../../renderers/canvas/tile-grid.js";
import { InputScope } from "./input-scope.js";

/**
 * 规整 requestAnimationFrame 宿主
 * @returns {{ request: typeof requestAnimationFrame, cancel: typeof cancelAnimationFrame }}
 */
function resolveAnimationFrameHost() {
  const request =
    globalThis.requestAnimationFrame ??
    ((callback) => globalThis.setTimeout(() => callback(Date.now()), 16));
  const cancel =
    globalThis.cancelAnimationFrame ??
    ((timerId) => globalThis.clearTimeout(timerId));

  return { request, cancel };
}

/**
 * 连续多少次 flush 请求无产出后进入休眠
 * @description 60fps 下约 0.5 秒，覆盖一帧回传的往返延迟，不会把正常空闲误判成沉睡。
 */
const FLUSH_IDLE_STOP_FRAMES = 30;

/**
 * 区块二维坐标转回字形 id（纯数学，不依赖 Chunk 模块）
 * @param {number} x - 区块 x 坐标
 * @param {number} y - 区块 y 坐标
 * @returns {number}
 */
function _coordinateToId(x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y)) {
    throw new Error("Invalid chunk coordinate.");
  }
  const radius = Math.max(Math.abs(x), Math.abs(y));
  if (radius === 0) return 1;
  const maxId = (2 * radius + 1) ** 2;
  let diff = 0;
  if (y === -radius) {
    diff = radius - x;
  } else if (x === -radius) {
    diff = radius * 2 + (y + radius);
  } else if (y === radius) {
    diff = radius * 4 + (x + radius);
  } else if (x === radius) {
    diff = radius * 6 + (radius - y);
  } else {
    throw new Error("Coordinate is not on a valid spiral ring.");
  }
  return maxId - diff;
}

/**
 * UI 侧视口
 * @class
 * @description
 * Viewport 是 UI 线程的视口 facade，统一管理以下职责：
 * - 本地视口状态（原点、缩放）与坐标变换（screen↔world↔chunk）
 * - 接收 Worker 侧合成的渲染帧，绘制到 DOM canvas
 * - 持有 UiRenderer，管理 UI 覆盖层（overlay）的注册与补绘
 * - 提供 inputScope 供外部挂载设备子图与 workflow
 * - 通过 viewport-change 消息驱动 Worker 侧 ViewportCore 的视口同步
 * @author Zhou Chenyu
 */
class Viewport {
  /**
   * 视口根元素
   * @type {HTMLElement | null}
   */
  rootElement;

  /**
   * 所属 Board facade
   * @type {import("./board.js").Board}
   */
  board;

  /**
   * 视口 id
   * @type {string}
   */
  viewportId;

  /**
   * UI 覆盖层渲染器
   * @type {UiRenderer}
   */
  uiRenderer;

  /**
   * 输入接线作用域
   * @type {InputScope}
   */
  inputScope;

  /**
   * 当前视口原点
   * @type {Vector}
   * @private
   */
  _origin;

  /**
   * 当前缩放因子
   * @type {number}
   * @private
   */
  _zoom;

  /**
   * Worker 通信端点
   * @type {{ postMessage: Function, addEventListener: Function, removeEventListener: Function }}
   * @private
   */
  #worker;

  /**
   * awareness 消息监听集合（worker 下行的协作感知通知）
   * @type {Set<Function>}
   * @private
   */
  #awarenessListeners = new Set();

  /**
   * 显示层 DOM canvas
   * @type {HTMLCanvasElement | null}
   * @private
   */
  #canvas;

  /**
   * 显示层 2D 上下文
   * @type {CanvasRenderingContext2D | null}
   * @private
   */
  #canvasCtx;

  /**
   * ui 层 DOM canvas
   * @type {HTMLCanvasElement | null}
   * @private
   */
  #uiCanvas;

  /**
   * 当前画布宽度缓存
   * @type {number}
   * @private
   */
  #width;

  /**
   * 当前画布高度缓存
   * @type {number}
   * @private
   */
  #height;

  /**
   * 绑定后的 Worker 消息监听器
   * @type {(event: MessageEvent | { data?: any }) => void}
   * @private
   */
  #workerMessageListener;

  /**
   * 视口同步 rAF id
   * @type {number | ReturnType<typeof setTimeout> | null}
   * @private
   */
  #pendingViewportRafId;

  /**
   * render flush 循环 rAF id
   * @type {number | ReturnType<typeof setTimeout> | null}
   * @private
   */
  #pendingFlushRafId;

  /**
   * render flush 循环是否已启动
   * @type {boolean}
   * @private
   */
  #workerSyncStarted;

  /**
   * 连续未产出帧的 flush 请求次数
   * @type {number}
   * @private
   */
  #idleFlushCount = 0;

  /**
   * 已收到的 render-frame 总数
   * @type {number}
   * @private
   */
  #receivedFrameCount = 0;

  /**
   * 已绘制到显示层 canvas 的 render-frame 计数（供本地墨迹预览同步交接）
   * @type {number}
   * @private
   */
  #renderedFrameCount = 0;

  /**
   * 最近一帧 Worker 已渲染的活动笔画点数索引（objectId → 点数）
   * @type {Map<string, number>}
   * @private
   */
  #renderedStrokePointCounts = new Map();

  /**
   * 最近一帧 Worker 已渲染的活动对象位姿快照索引（objectId → 位姿）
   * @type {Map<string, Object>}
   * @private
   */
  #renderedActiveObjectPoses = new Map();

  /**
   * 最近一帧 Worker 已上屏渲染的视口状态（origin / zoom）
   * @type {{ origin: Vector, zoom: number } | null}
   * @private
   */
  #renderedViewportState = null;

  /**
   * 上一次 flush 请求时已收到的帧数
   * @type {number}
   * @private
   */
  #lastFlushFrameCount = 0;

  /**
   * 下一次 viewport-change 是否强制刷新
   * @type {boolean}
   * @private
   */
  #pendingViewportForce;

  /**
   * 下一次 viewport-change 是否携带 viewportSize
   * @type {boolean}
   * @private
   */
  #pendingViewportSizeSync;

  /**
   * 待绘制的最新渲染帧（同帧内只保留最新，旧的位图被丢弃）
   * @type {{ liveBitmap?: ImageBitmap } | null}
   * @private
   */
  #pendingRenderFrame = null;

  /**
   * 待绘制渲染帧的 rAF id
   * @type {number | ReturnType<typeof setTimeout> | null}
   * @private
   */
  #pendingFrameDrawRafId = null;

  /**
   * @param {{
   *   rootElement?: HTMLElement | null,
   *   canvas?: HTMLCanvasElement | null,
   *   uiCanvas?: HTMLCanvasElement | null,
   *   worker: { postMessage: Function, addEventListener: Function, removeEventListener: Function },
   * }} htmlElements - 画布元素与 Worker 选项
   * @param {import("./board.js").Board} board - 所属 Board facade
   * @param {{ width: number, height: number }} options - Viewport 尺寸选项
   * @param {string} viewportId - 视口 id
   */
  constructor(
    { rootElement, canvas, uiCanvas, worker, useTiles = true },
    board,
    { width, height },
    viewportId,
  ) {
    this.rootElement = rootElement ?? null;
    this.board = board;
    this.viewportId = viewportId;
    this.#worker = worker;
    this.#canvas = canvas ?? null;
    this.#uiCanvas = uiCanvas ?? null;
    this.#canvasCtx = this.#canvas?.getContext?.("2d") ?? null;
    this.#width = Number.isFinite(width) ? width : 0;
    this.#height = Number.isFinite(height) ? height : 0;
    this._zoom = 1;
    /**
     * 是否与 worker 侧同样启用 tile
     * @description 启用时视口原点吸附到整数设备像素，与渲染侧保持同一口径。
     * @type {boolean}
     */
    this.useTiles = useTiles;
    this.#pendingViewportRafId = null;
    this.#pendingFlushRafId = null;
    this.#pendingFrameDrawRafId = null;
    this.#pendingRenderFrame = null;
    this.#workerSyncStarted = false;
    this.#pendingViewportForce = false;
    this.#pendingViewportSizeSync = false;
    this.#workerMessageListener = this.#handleWorkerMessage.bind(this);
    this.#worker.addEventListener("message", this.#workerMessageListener);
    this.uiRenderer = new UiRenderer(this, {
      canvas: this.#uiCanvas,
    });
    this.inputScope = new InputScope(board, this);

    const liveCanvasRect = this.#canvas?.getBoundingClientRect?.();
    const canvasWidth = liveCanvasRect?.width ?? this.#width;
    const canvasHeight = liveCanvasRect?.height ?? this.#height;
    this._origin = new Vector(
      this.chunkWidth / 2 - canvasWidth / (2 * this._zoom),
      this.chunkHeight / 2 - canvasHeight / (2 * this._zoom),
    );
    this.resizeRenderLayers(this.#width, this.#height, { syncWorker: false });
  }

  /**
   * 当前视口原点
   * @type {Vector}
   */
  get origin() {
    return this._origin;
  }

  set origin(value) {
    this.setViewportState({ origin: value });
  }

  /**
   * 当前缩放因子
   * @type {number}
   */
  get zoom() {
    return this._zoom;
  }

  set zoom(value) {
    this.setViewportState({ zoom: value });
  }

  /**
   * 最近一帧 Worker 已上屏渲染的视口原点（无 Worker 帧时回退到实时 origin）
   * @type {Vector}
   */
  get renderedOrigin() {
    return this.#renderedViewportState?.origin ?? this.origin;
  }

  /**
   * 最近一帧 Worker 已上屏渲染的缩放因子（无 Worker 帧时回退到实时 zoom）
   * @type {number}
   */
  get renderedZoom() {
    return this.#renderedViewportState?.zoom ?? this.zoom;
  }

  /**
   * 当前白板级唯一设备图
   * @type {import("../../devices-dag/dag-type.js").DevicesDAG}
   */
  get devicesDAG() {
    return this.board?.devicesDAG;
  }

  /**
   * 设备像素倍率
   * @description
   * 显示层位图按该倍率分配，绘制与几何坐标仍是 CSS 像素。
   * 限制在 [1, 8]，避免异常 DPR 分配出超大位图。
   * @type {number}
   */
  get devicePixelRatio() {
    const ratio = globalThis.devicePixelRatio;
    if (!Number.isFinite(ratio) || ratio <= 0) return 1;
    return Math.min(8, Math.max(1, ratio));
  }

  /**
   * 当前视口宽度（CSS 像素）
   * @description
   * 视口几何一律以 CSS 像素为准：屏幕矩形、世界矩形、指针映射与 worker 同步都用它。
   * 位图尺寸（设备像素）另见 deviceWidth，高 DPR 下两者不相等。
   * @type {number}
   */
  get width() {
    return this.#width;
  }

  /**
   * 当前视口高度（CSS 像素）
   * @type {number}
   */
  get height() {
    return this.#height;
  }

  /**
   * 当前视口位图宽度（设备像素）
   * @description 只在真正碰像素缓冲（分配、清屏、拷贝）时使用，几何计算不得取它。
   * @type {number}
   */
  get deviceWidth() {
    return this.canvas?.width ?? this.#width;
  }

  /**
   * 当前视口位图高度（设备像素）
   * @type {number}
   */
  get deviceHeight() {
    return this.canvas?.height ?? this.#height;
  }

  /**
   * 当前视口的可见画布（liveCanvas）
   * @type {HTMLCanvasElement | null}
   */
  get canvas() {
    return this.#canvas ?? null;
  }

  /**
   * 当前区块宽（取自 board）
   * @type {number}
   */
  get chunkWidth() {
    return this.board?.width ?? 0;
  }

  /**
   * 当前区块高（取自 board）
   * @type {number}
   */
  get chunkHeight() {
    return this.board?.height ?? 0;
  }

  /**
   * 启动与 Worker 的视口同步和渲染 flush 循环
   * @returns {Viewport} 当前实例
   */
  startWorkerSync() {
    if (this.#workerSyncStarted) {
      return this;
    }

    this.#workerSyncStarted = true;
    this.#idleFlushCount = 0;
    this.#scheduleViewportSync({ force: true, includeViewportSize: true });
    this.#scheduleRenderFlush();
    return this;
  }

  /**
   * 当前视口屏幕中心点
   * @returns {Vector}
   */
  getViewportScreenCenter() {
    return new Vector(this.width / 2, this.height / 2);
  }

  /**
   * 以当前视口参数将屏幕点映射到世界坐标
   * @param {Vector | {x:number, y:number}} screenPoint - 屏幕坐标
   * @param {Vector} [origin=this.origin] - 视口原点
   * @param {number} [zoom=this.zoom] - 缩放因子
   * @returns {Vector}
   */
  screenPointToWorld(screenPoint, origin = this.origin, zoom = this.zoom) {
    const normalizedPoint =
      screenPoint instanceof Vector
        ? screenPoint
        : new Vector(screenPoint?.x ?? 0, screenPoint?.y ?? 0);

    return new Vector(
      normalizedPoint.x / zoom + origin.x,
      normalizedPoint.y / zoom + origin.y,
    );
  }

  /**
   * 统一更新视口状态
   * @param {{ origin?: Vector | {x:number, y:number}, zoom?: number }} [nextState={}] - 新视口状态
   */
  setViewportState(nextState = {}) {
    const nextOrigin =
      nextState.origin === undefined
        ? this.origin
        : nextState.origin instanceof Vector
          ? nextState.origin
          : new Vector(
              nextState.origin?.x ?? this.origin.x,
              nextState.origin?.y ?? this.origin.y,
            );
    // 缩放范围与渲染器共用同一口径：越界会让区块加载窗口爆炸
    const nextZoom =
      nextState.zoom === undefined
        ? this.zoom
        : Number.isFinite(nextState.zoom) && nextState.zoom > 0
          ? clampViewportZoom(nextState.zoom)
          : this.zoom;
    const originChanged =
      nextOrigin.x !== this.origin.x || nextOrigin.y !== this.origin.y;
    const zoomChanged = nextZoom !== this.zoom;

    // 与 worker 侧同一口径：tile 贴图要求原点是整数设备像素，
    // 否则指针换算用的原点与渲染用的原点会差半个像素
    let resolvedOrigin = nextOrigin;
    if (this.useTiles) {
      const snapped = quantizeOriginToDevicePixel(
        nextOrigin,
        nextZoom,
        this.devicePixelRatio,
      );
      resolvedOrigin = new Vector(snapped.x, snapped.y);
    }

    this._origin = resolvedOrigin;
    this._zoom = nextZoom;

    if (!originChanged && !zoomChanged) {
      return;
    }

    if (this.#renderedViewportState === null) {
      this.requestViewportUiRender();
    }
    this.#scheduleViewportSync();
  }

  /**
   * 将视口原点移动到指定世界坐标
   * @param {Vector | {x:number, y:number}} position - 新视口原点
   */
  setViewportPosition(position) {
    this.setViewportState({ origin: position });
  }

  /**
   * 以指定屏幕锚点调整缩放因子
   * @param {number} scale - 新缩放因子
   * @param {Vector | {x:number, y:number}} [screenAnchor=this.getViewportScreenCenter()] - 屏幕锚点
   */
  setViewportScale(scale, screenAnchor = this.getViewportScreenCenter()) {
    const nextZoom = Number.isFinite(scale) && scale > 0 ? scale : this.zoom;
    const normalizedAnchor =
      screenAnchor instanceof Vector
        ? screenAnchor
        : new Vector(screenAnchor?.x ?? 0, screenAnchor?.y ?? 0);
    const anchorWorld = this.screenPointToWorld(normalizedAnchor);

    this.setViewportState({
      zoom: nextZoom,
      origin: new Vector(
        anchorWorld.x - normalizedAnchor.x / nextZoom,
        anchorWorld.y - normalizedAnchor.y / nextZoom,
      ),
    });
  }

  /**
   * 以当前视口中心点为锚点调整缩放
   * @param {number} scale - 新缩放因子
   */
  setViewportScaleAroundCenter(scale) {
    this.setViewportScale(scale, this.getViewportScreenCenter());
  }

  /**
   * 请求一次视口范围内的 UI 层补绘
   */
  requestViewportUiRender() {
    this.uiRenderer?.invalidateViewport();
  }

  /**
   * 强制刷新当前视口的全屏渲染
   */
  flushViewportRender() {
    this.requestViewportUiRender();
    this.#scheduleViewportSync({
      force: true,
      includeViewportSize: true,
    });
  }

  /**
   * 调整所有渲染层尺寸
   * @param {number} width - 画布宽度
   * @param {number} height - 画布高度
   * @param {{ syncWorker?: boolean }} [options={}] - 附加选项
   */
  resizeRenderLayers(width, height, options = {}) {
    const nextWidth = Number.isFinite(width) ? width : 0;
    const nextHeight = Number.isFinite(height) ? height : 0;
    this.#width = nextWidth;
    this.#height = nextHeight;

    let resized = false;
    // 显示层位图按设备像素分配，避免浏览器把整块画布放大导致笔画发虚；
    // ui 覆盖层保持 CSS 尺寸（只画叠加线条，放大代价可接受）
    const deviceScale = this.devicePixelRatio;
    resized =
      this.#resizeCanvas(
        this.#canvas,
        Math.max(1, Math.round(nextWidth * deviceScale)),
        Math.max(1, Math.round(nextHeight * deviceScale)),
      ) || resized;
    resized = this.uiRenderer?.resize(nextWidth, nextHeight) || resized;

    if (resized) {
      this.requestRenderLayersRefresh({
        syncWorker: options.syncWorker !== false,
      });
    }
  }

  /**
   * 在渲染层尺寸变化后请求补绘
   * @param {{ syncWorker?: boolean }} [options={}] - 附加选项
   */
  requestRenderLayersRefresh(options = {}) {
    this.requestViewportUiRender();

    if (options.syncWorker !== false) {
      this.#scheduleViewportSync({
        force: true,
        includeViewportSize: true,
      });
    }
  }

  /**
   * 批量将信号包中的 position 信号从 canvas 坐标转为世界坐标
   * @description
   * 遍历信号数组，对 type === "position" 且 context.value 存在的信号做坐标变换。
   * 非 position 信号原样透传。
   * @param {Array<{type: string, context?: Object}>} signals - 原始信号列表
   * @returns {Array<{type: string, context?: Object}>} 转换后的信号列表
   */
  convertCanvasSignalsToWorld(signals) {
    return signals.map((signal) => {
      if (signal.type === "position" && signal.context?.value) {
        const raw = signal.context.value;
        return {
          ...signal,
          context: {
            ...signal.context,
            value: {
              x: raw.x / this.zoom + this.origin.x,
              y: raw.y / this.zoom + this.origin.y,
            },
          },
        };
      }
      return signal;
    });
  }

  /**
   * 注册 UI overlay provider
   * @param {Function} provider - overlay provider
   * @param {{ invalidate?: boolean }} [options={}] - 附加选项
   * @returns {Function | undefined}
   */
  registerUiOverlayProvider(provider, options = {}) {
    const registeredProvider =
      this.uiRenderer?.registerOverlayProvider?.(provider);

    if (registeredProvider && options.invalidate !== false) {
      this.uiRenderer?.invalidateViewport();
    }

    return registeredProvider;
  }

  /**
   * 注销 UI overlay provider
   * @param {Function} provider - overlay provider
   * @param {{ invalidate?: boolean }} [options={}] - 附加选项
   * @returns {boolean}
   */
  unregisterUiOverlayProvider(provider, options = {}) {
    const removed =
      this.uiRenderer?.unregisterOverlayProvider?.(provider) ?? false;

    if (removed && options.invalidate !== false) {
      this.uiRenderer?.invalidateViewport();
    }

    return removed;
  }

  /**
   * 获取当前视口屏幕矩形
   * @returns {RectangleRange}
   */
  getViewportScreenRect() {
    return new RectangleRange(0, 0, this.width, this.height);
  }

  /**
   * 获取当前视口对应的世界矩形
   * @param {Vector} [origin=this.origin] - 视口原点
   * @param {number} [zoom=this.zoom] - 缩放因子
   * @returns {RectangleRange}
   */
  getViewportWorldRect(origin = this.origin, zoom = this.zoom) {
    const viewportWidth = this.width / zoom;
    const viewportHeight = this.height / zoom;
    return new RectangleRange(0, 0, viewportWidth, viewportHeight).withPosition(
      origin,
    );
  }

  /**
   * 将世界矩形范围映射到屏幕矩形范围
   * @param {RectangleRange | { left: number, top: number, width: number, height: number }} rect - 世界矩形
   * @param {number} [padding=0] - 额外屏幕像素留白
   * @returns {RectangleRange | undefined}
   */
  worldRectToScreenRect(rect, padding = 0) {
    if (!rect) return undefined;

    const left = (rect.left - this.origin.x) * this.zoom - padding;
    const top = (rect.top - this.origin.y) * this.zoom - padding;
    const width = rect.width * this.zoom + padding * 2;
    const height = rect.height * this.zoom + padding * 2;

    return new RectangleRange(left, top, width, height);
  }

  /**
   * 将屏幕坐标映射到世界坐标
   * @param {Vector} screenPos - 屏幕坐标（clientX/clientY）
   * @returns {Vector | null}
   */
  screenToWorld(screenPos) {
    if (!this.canvas || !screenPos) return null;

    const rect = this.canvas.getBoundingClientRect();
    const canvasX = screenPos.x - rect.left;
    const canvasY = screenPos.y - rect.top;

    return new Vector(
      canvasX / this.zoom + this.origin.x,
      canvasY / this.zoom + this.origin.y,
    );
  }

  /**
   * 将世界坐标映射到区块空间坐标
   * @param {Vector} worldPos - 世界坐标
   * @returns {{ chunkId: number, x: number, y: number } | null}
   */
  worldToChunk(worldPos) {
    if (!this.board || !worldPos) return null;

    const chunkWidth = this.chunkWidth;
    const chunkHeight = this.chunkHeight;
    if (chunkWidth <= 0 || chunkHeight <= 0) return null;

    const chunkX = Math.floor(worldPos.x / chunkWidth);
    const chunkY = Math.floor(worldPos.y / chunkHeight);
    const chunkId = _coordinateToId(chunkX, chunkY);

    const chunkLocalX = worldPos.x - chunkX * chunkWidth;
    const chunkLocalY = worldPos.y - chunkY * chunkHeight;

    return { chunkId, x: chunkLocalX, y: chunkLocalY };
  }

  /**
   * 将屏幕坐标映射到区块空间坐标
   * @param {Vector} screenPos - 屏幕坐标（clientX/clientY）
   * @returns {{ chunkId: number, x: number, y: number } | null}
   */
  screenToChunk(screenPos) {
    if (!this.canvas || !this.board) return null;
    const worldPos = this.screenToWorld(screenPos);
    if (!worldPos) return null;
    return this.worldToChunk(worldPos);
  }

  /**
   * 已绘制到显示层 canvas 的渲染帧计数
   * @type {number}
   */
  get renderedFrameCount() {
    return this.#renderedFrameCount;
  }

  /**
   * 查询最近一帧 Worker 已渲染的活动笔画点数
   * @param {string} objectId - 笔画对象 id
   * @returns {number} 已渲染点数（未在活动层时为 0）
   */
  getRenderedStrokePointCount(objectId) {
    return this.#renderedStrokePointCounts.get(objectId) ?? 0;
  }

  /**
   * 获取最近一帧 Worker 已上屏渲染的活动对象位姿快照
   * @param {string | number} objectId - 对象 id
   * @returns {Object | null} 位姿快照；不存在时返回 null
   */
  getRenderedObjectPose(objectId) {
    if (objectId == null) return null;
    return this.#renderedActiveObjectPoses.get(String(objectId)) ?? null;
  }

  /**
   * 当前是否持有来自 Worker render-frame 的已上屏活动对象位姿
   * @returns {boolean}
   */
  hasRenderedObjectPoses() {
    return this.#renderedActiveObjectPoses.size > 0;
  }

  /**
   * 处理来自 Worker 的一帧渲染结果
   * @param {{ viewportId?: string | number, liveBitmap?: ImageBitmap, activeStrokePointCounts?: Record<string, number>, activeObjectPoses?: Record<string, Object> }} frameData - 渲染帧消息
   */
  onRenderFrame(frameData) {
    const { liveBitmap, activeStrokePointCounts, activeObjectPoses, viewportState } =
      frameData ?? {};

    if (
      viewportState &&
      typeof viewportState === "object" &&
      viewportState.origin &&
      Number.isFinite(viewportState.origin.x) &&
      Number.isFinite(viewportState.origin.y) &&
      Number.isFinite(viewportState.zoom) &&
      viewportState.zoom > 0
    ) {
      this.#renderedViewportState = {
        origin: new Vector(viewportState.origin.x, viewportState.origin.y),
        zoom: viewportState.zoom,
      };
    }

    if (liveBitmap && this.#canvasCtx) {
      const canvas = this.#canvas;
      this.#canvasCtx.clearRect(0, 0, canvas.width, canvas.height);
      // 显式给出目标尺寸：位图与画布的设备倍率不一致时也不会错位
      this.#canvasCtx.drawImage(liveBitmap, 0, 0, canvas.width, canvas.height);
      liveBitmap.close();
    }

    this.#renderedStrokePointCounts.clear();
    if (
      activeStrokePointCounts &&
      typeof activeStrokePointCounts === "object"
    ) {
      for (const [id, count] of Object.entries(activeStrokePointCounts)) {
        if (Number.isInteger(count) && count > 0) {
          this.#renderedStrokePointCounts.set(id, count);
        }
      }
    }
    this.#renderedActiveObjectPoses.clear();
    if (activeObjectPoses && typeof activeObjectPoses === "object") {
      for (const [id, pose] of Object.entries(activeObjectPoses)) {
        if (pose && typeof pose === "object") {
          this.#renderedActiveObjectPoses.set(String(id), pose);
        }
      }
    }
    this.#renderedFrameCount += 1;

    if (typeof this.uiRenderer?.flushNow === "function") {
      this.uiRenderer.flushNow();
    } else {
      this.uiRenderer?.invalidateViewport();
    }
  }

  /**
   * 销毁当前 Viewport
   */
  destroy() {
    const { cancel } = resolveAnimationFrameHost();
    this.#workerSyncStarted = false;

    if (this.#pendingViewportRafId != null) {
      cancel(this.#pendingViewportRafId);
      this.#pendingViewportRafId = null;
    }
    if (this.#pendingFlushRafId != null) {
      cancel(this.#pendingFlushRafId);
      this.#pendingFlushRafId = null;
    }
    if (this.#pendingFrameDrawRafId != null) {
      cancel(this.#pendingFrameDrawRafId);
      this.#pendingFrameDrawRafId = null;
    }
    this.#pendingRenderFrame?.liveBitmap?.close?.();
    this.#pendingRenderFrame = null;
    this.#renderedStrokePointCounts.clear();
    this.#renderedActiveObjectPoses.clear();
    this.#renderedViewportState = null;

    this.#worker.removeEventListener("message", this.#workerMessageListener);
    this.#awarenessListeners.clear();
    this.#canvasCtx?.clearRect(
      0,
      0,
      this.deviceWidth,
      this.deviceHeight,
    );
  }

  /**
   * 调整单个 canvas 尺寸
   * @param {HTMLCanvasElement | null} canvas - 目标 canvas
   * @param {number} width - 新宽度
   * @param {number} height - 新高度
   * @returns {boolean} 是否发生了尺寸变化
   * @private
   */
  #resizeCanvas(canvas, width, height) {
    if (!canvas) return false;
    if (canvas.width === width && canvas.height === height) {
      return false;
    }

    canvas.width = width;
    canvas.height = height;
    return true;
  }

  /**
   * 处理 Worker 消息
   * @param {MessageEvent | { data?: any }} event - Worker 消息事件
   * @returns {void}
   * @private
   */
  #handleWorkerMessage(event) {
    const message = event?.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "awareness") {
      for (const listener of this.#awarenessListeners) {
        try {
          listener(message);
        } catch {
          // 单个监听器异常不阻断其余监听器
        }
      }
      return;
    }
    if (String(message.viewportId) !== String(this.viewportId)) return;

    // worker 内容变脏的主动通知：唤醒已休眠的 flush 循环
    if (message.type === "render-dirty") {
      this.#resumeRenderFlush();
      return;
    }
    if (message.type !== "render-frame") return;

    this.#receivedFrameCount++;
    this.#queueRenderFrame(message);
  }

  /**
   * 排队一帧渲染结果，按显示节奏只绘制最新一帧
   * @description
   * Worker 可能在一帧内回传多张位图（高频 amend 各自触发过出帧）；
   * 直接逐张绘制会让主线程排队在整画布拷贝上，输入事件与光标上报随之延迟。
   * 这里只保留最新位图，旧的立即 close，并在下一次 rAF 统一上屏。
   * @param {{ liveBitmap?: ImageBitmap }} frameData - 渲染帧消息
   * @returns {void}
   * @private
   */
  #queueRenderFrame(frameData) {
    if (this.#pendingRenderFrame?.liveBitmap) {
      this.#pendingRenderFrame.liveBitmap.close?.();
    }
    this.#pendingRenderFrame = frameData;
    if (this.#pendingFrameDrawRafId != null) return;

    const { request } = resolveAnimationFrameHost();
    this.#pendingFrameDrawRafId = request(() => {
      this.#pendingFrameDrawRafId = null;
      const pending = this.#pendingRenderFrame;
      this.#pendingRenderFrame = null;
      if (pending) this.onRenderFrame(pending);
    });
  }

  /**
   * 注册 awareness 消息监听（worker 下行的协作感知通知）
   * @param {Function} listener - 监听函数
   * @returns {void}
   */
  addAwarenessListener(listener) {
    this.#awarenessListeners.add(listener);
  }

  /**
   * 注销 awareness 消息监听
   * @param {Function} listener - 监听函数
   * @returns {boolean} 是否存在并被移除
   */
  removeAwarenessListener(listener) {
    return this.#awarenessListeners.delete(listener);
  }

  /**
   * 发送 awareness 消息到 worker（经协调器 volatile 广播）
   * @param {Object} data - awareness 负载（如 {kind:"cursor", point}）
   * @returns {void}
   */
  sendAwareness(data) {
    this.#worker.postMessage({ type: "awareness-send", data });
  }

  /**
   * 安排一次 viewport-change 同步
   * @param {{ force?: boolean, includeViewportSize?: boolean }} [options={}] - 同步选项
   * @private
   */
  #scheduleViewportSync(options = {}) {
    const { request, cancel } = resolveAnimationFrameHost();
    this.#pendingViewportForce =
      this.#pendingViewportForce || options.force === true;
    this.#pendingViewportSizeSync =
      this.#pendingViewportSizeSync || options.includeViewportSize === true;

    if (this.#pendingViewportRafId != null) {
      cancel(this.#pendingViewportRafId);
    }

    this.#pendingViewportRafId = request(() => {
      this.#pendingViewportRafId = null;
      if (!this.#workerSyncStarted) {
        this.#pendingViewportForce = false;
        this.#pendingViewportSizeSync = false;
        return;
      }

      const payload = {
        type: "viewport-change",
        viewportId: this.viewportId,
        origin: {
          x: this.origin.x,
          y: this.origin.y,
        },
        zoom: this.zoom,
      };

      if (this.#pendingViewportSizeSync) {
        payload.viewportSize = {
          width: this.width,
          height: this.height,
        };
        // worker 侧拿不到显示环境倍率，必须由 UI 告知
        payload.devicePixelRatio = this.devicePixelRatio;
      }
      if (this.#pendingViewportForce) {
        payload.force = true;
      }

      this.#pendingViewportForce = false;
      this.#pendingViewportSizeSync = false;
      this.#worker.postMessage(payload);
    });
  }

  /**
   * 唤醒 render flush 循环
   * @description 休眠期间收到 worker 的 render-dirty 时调用，重置空闲计数并重新排帧。
   * @private
   */
  #resumeRenderFlush() {
    this.#idleFlushCount = 0;
    if (!this.#workerSyncStarted) return;
    if (this.#pendingFlushRafId != null) return;
    this.#scheduleRenderFlush();
  }

  /**
   * 安排下一帧 render flush 请求
   * @description
   * 连续多次请求都没有产出帧时进入休眠，不再自续期，
   * 之后由 worker 的 render-dirty 通知唤醒，避免空闲视口每秒白发几十条消息。
   * @private
   */
  #scheduleRenderFlush() {
    const { request } = resolveAnimationFrameHost();
    this.#pendingFlushRafId = request(() => {
      this.#pendingFlushRafId = null;
      if (!this.#workerSyncStarted) {
        return;
      }

      this.#worker.postMessage({
        type: "request-render-flush",
        viewportId: this.viewportId,
      });

      if (this.#receivedFrameCount === this.#lastFlushFrameCount) {
        this.#idleFlushCount++;
      } else {
        this.#idleFlushCount = 0;
      }
      this.#lastFlushFrameCount = this.#receivedFrameCount;

      if (this.#idleFlushCount >= FLUSH_IDLE_STOP_FRAMES) return;
      this.#scheduleRenderFlush();
    });
  }
}

export { Viewport };
