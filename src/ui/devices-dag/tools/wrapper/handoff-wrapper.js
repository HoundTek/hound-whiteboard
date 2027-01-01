/**
 * @file handoff 包装工具
 * @description 将 first → second 两阶段顺序工作流封装为单个 wrapper tool。
 * @module ui/devices-dag/tools/wrapper/handoff-wrapper
 * @author Zhou Chenyu
 */

import { SignalPacket } from "../../dag-core/signal.js";
import { SIGNAL_TYPES } from "../../dag-core/signal-types.js";
import { normalizeObjectCollection } from "../tool.js";
import { WrapperTool } from "./wrapper-tool.js";

/**
 * 在空闲 first 相位到达时不应开启本地撤销分组的控制/广播信号集合
 * @type {ReadonlySet<string>}
 */
const NON_SESSION_OPEN_SIGNALS = new Set([
  SIGNAL_TYPES.FLIP,
  SIGNAL_TYPES.DELETE,
  SIGNAL_TYPES.CANCEL,
  SIGNAL_TYPES.SUCCESS,
  SIGNAL_TYPES.END,
  SIGNAL_TYPES.END_ACTION,
  "hit:changed",
]);

/** 本地撤销分组会话模块级单调序号（跨 wrapper 实例唯一） @type {number} */
let handoffSessionSeq = 0;

/**
 * handoff 包装工具
 * @class
 * @extends WrapperTool
 * @description
 * 两阶段顺序组合（first → second → first …）：
 * first（creator / chooser 等）完成并产出对象后切换到 second（通常为 modifier），
 * second 完成后切回 first。
 *
 * 与旧 prefix 子图实现的本质区别：`action:complete` 订阅在构造时建立一次
 * （长期订阅），不再按信号包临时订阅；相位保存在 wrapper 实例字段中，
 * 并通过 `context.patchState` 镜像到 wrapper 自己的节点 state 供外部观察。
 *
 * 构造时会自动适配子工具的提交语义：
 * - first 若声明 `autoCommit` 能力则关闭自动提交，阻止对象提前进入静态图
 * - second 若声明 `autoUmountOnApply` 能力则关闭提交后自卸载
 *
 * @example
 * const handoff = new HandoffWrapperTool({
 *   first: new RectangleObjectChooserTool(),
 *   second: new CommonObjectModifierTool({ processor: new DragGestureProcessor() }),
 * });
 */
class HandoffWrapperTool extends WrapperTool {
  /**
   * 本地撤销分组会话 key（first 阶段信号到达时开启，second 完成或会话终结时闭合）
   * @description 整个「选择 → 修改 → 提交」会话的 molId 登记在同一前端本地分组中；
   * 正常闭合后默认撤销可合并为一条显式 targetOperationIds 记录一把撤回，
   * 放弃（Esc / cancel）时中止分组，使后续 discard 分子独立可撤。
   * @type {?string}
   */
  #sessionKey = null;

  /**
   * 最近一次 cancel/discard 放弃的对象 id 列表（供紧随其后的 undo 找回修改时重新接管）
   * @type {?string[]}
   */
  #lastDiscardedIds = null;

  /**
   * 开启会话本地撤销分组（first 阶段信号到达时）
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} context - 设备图处理器上下文
   * @returns {void}
   */
  #openSessionUndoGroup(context) {
    if (this.#sessionKey !== null) {
      return;
    }
    this.#lastDiscardedIds = null;
    handoffSessionSeq += 1;
    this.#sessionKey = `handoff/${handoffSessionSeq}`;
    const manager = this.#resolveUndoGroupManager(context?.services);
    manager?.beginGroup?.(this.#sessionKey);
  }

  /**
   * 正常闭合会话本地撤销分组
   * @returns {void}
   */
  #closeSessionUndoGroup() {
    if (this.#sessionKey === null) {
      return;
    }
    const key = this.#sessionKey;
    this.#sessionKey = null;
    const manager = this.#resolveUndoGroupManager(this._resolveLatestServices());
    manager?.endGroup?.(key);
  }

  /**
   * 中止会话本地撤销分组（不把后续 discard 纳入已闭合分组）
   * @returns {void}
   */
  #abortSessionUndoGroup() {
    if (this.#sessionKey === null) {
      return;
    }
    const key = this.#sessionKey;
    this.#sessionKey = null;
    const manager = this.#resolveUndoGroupManager(this._resolveLatestServices());
    manager?.abortGroup?.(key);
  }

  /**
   * 从服务容器解析本地撤销分组管理器
   * @param {Object} [services] - DAG 服务对象
   * @returns {?Object} 本地撤销分组管理器
   */
  #resolveUndoGroupManager(services) {
    return services?.undoGroupManager ?? services?.board?.undoGroupManager ?? null;
  }

  /**
   * 向槽位派生会话本地撤销分组上下文（供基座自动合并进槽位 services）
   * @returns {{ undoGroupKey: string, undoGroupManager?: Object }|null}
   * @protected
   */
  _getSlotExtraServices() {
    if (this.#sessionKey === null) return null;
    const undoGroupManager = this.#resolveUndoGroupManager(this._resolveLatestServices());
    return undoGroupManager
      ? { undoGroupKey: this.#sessionKey, undoGroupManager }
      : { undoGroupKey: this.#sessionKey };
  }

  /**
   * 第一阶段工具
   * @type {Tool}
   */
  #first;

  /**
   * 第二阶段工具
   * @type {Tool}
   */
  #second;

  /**
   * 是否在 handoff 时自动桥接对象上下文
   * @type {boolean}
   */
  #autoBridgeObjects;

  /**
   * 当前相位
   * @type {"first"|"second"}
   */
  #phase = "first";

  /**
   * 最近一次镜像到节点 state 的相位
   * @type {"first"|"second"|null}
   */
  #lastMirroredPhase = null;

  /**
   * 最近一次 process 的处理器上下文，供完成回调镜像状态使用
   * @type {import("../../dag-type.js").DevicesDAGHandlerContext|null}
   */
  #latestContext = null;

  /**
   * @param {{
   *   first: Tool,
   *   second: Tool,
   *   autoBridgeObjects?: boolean,
   * }} options - handoff 配置
   * @param {Tool} options.first - 第一阶段工具（creator / chooser 等）
   * @param {Tool} options.second - 第二阶段工具（通常为 modifier）
   * @param {boolean} [options.autoBridgeObjects=true] - 是否在 handoff 时自动桥接对象上下文
   * @throws {TypeError} first / second 不是 Tool 实例或两者为同一实例时抛出
   */
  constructor({ first, second, autoBridgeObjects = true } = {}) {
    super();

    if (!first || typeof first.createProcessor !== "function") {
      throw new TypeError("HandoffWrapperTool: first must be a Tool instance.");
    }
    if (!second || typeof second.createProcessor !== "function") {
      throw new TypeError(
        "HandoffWrapperTool: second must be a Tool instance.",
      );
    }
    if (first === second) {
      throw new TypeError(
        "HandoffWrapperTool: first and second cannot be the same tool instance.",
      );
    }

    this.#first = first;
    this.#second = second;
    this.#autoBridgeObjects = autoBridgeObjects !== false;

    // wrapper 嵌入场景：阻止 creator 提前 commit、modifier 提交后自卸载
    if (first.capabilities?.autoCommit) {
      first.setAutoCommit(false);
    }
    if (second.capabilities?.autoUmountOnApply) {
      second.setAutoUmountOnApply(false);
    }

    this._addSlot("first", first);
    this._addSlot("second", second);

    // 长期订阅：与旧实现每包临时订阅的本质区别
    first.on("action:complete", (eventContext, result) =>
      this.#onFirstComplete(eventContext, result),
    );
    second.on("action:complete", (eventContext, result) =>
      this.#onSecondComplete(eventContext, result),
    );
  }

  /**
   * 切换相位并镜像到节点 state
   * @param {"first"|"second"} phase - 目标相位
   * @returns {void}
   */
  #setPhase(phase) {
    this.#phase = phase;
    this.#mirrorPhase();
  }

  /**
   * 将当前相位镜像到 wrapper 自己的节点 state
   * @description 替代原 DAG 子图的结构可观察性，供外部 `getNodeState` 观察。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context=this.#latestContext] - 镜像使用的上下文
   * @returns {void}
   */
  #mirrorPhase(context = this.#latestContext) {
    context?.patchState?.({
      phase: this.#phase,
      activeChild: this.#phase,
    });
    this.#lastMirroredPhase = this.#phase;
  }

  /**
   * first 完成回调：对象桥接到 second 并切换相位
   * @description 空对象数组不切换相位（对齐旧行为）。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} eventContext - 完成事件的上下文
   * @param {*} result - 完成事件的结果载荷
   * @returns {void}
   */
  #onFirstComplete(eventContext, result) {
    const objects = normalizeObjectCollection(result).filter(Boolean);
    if (objects.length === 0) {
      return;
    }

    this.#lastDiscardedIds = null;
    // 选择完成：choose 批次已登记进本地撤销分组，保持开启等待 second 阶段分子
    if (this.#autoBridgeObjects) {
      this.#second.receiveHandoffObjects?.(objects, eventContext ?? {});
    }

    this.#setPhase("second");
  }

  /**
   * second 完成回调：切回 first 并刷新 UI overlay
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} eventContext - 完成事件的上下文
   * @param {*} result - 完成事件的结果载荷
   * @returns {void}
   */
  #onSecondComplete(eventContext, result) {
    this.#setPhase("first");
    if (result?.stale === true) {
      this.#abortSessionUndoGroup();
      this._resolveLatestServices()?.viewport?.requestViewportUiRender?.();
      return;
    }
    this.#closeSessionUndoGroup();
    this._resolveLatestServices()?.viewport?.requestViewportUiRender?.();
  }

  /**
   * 尝试在 hit:changed 后重新接管因撤销 discard 而恢复激活的对象
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} context - 设备图处理器上下文
   * @returns {void}
   */
  #tryReadoptDiscardedObjects(context) {
    const boardApi = context?.services?.boardApi;
    const candidateIds = this.#lastDiscardedIds;
    if (
      typeof boardApi?.queryObjects !== "function" ||
      !Array.isArray(candidateIds) ||
      candidateIds.length === 0
    ) {
      return;
    }
    Promise.resolve(boardApi.queryObjects(candidateIds))
      .then((summaries) => {
        if (this.#phase !== "first" || this.#lastDiscardedIds !== candidateIds) {
          return;
        }
        const activeSummaries = (summaries ?? []).filter(
          (s) => s && s.isActive === true,
        );
        if (activeSummaries.length === 0) {
          return;
        }
        this.#lastDiscardedIds = null;
        this.#openSessionUndoGroup(context);
        if (this.#autoBridgeObjects) {
          this.#second.receiveHandoffObjects?.(
            activeSummaries,
            this._buildSlotContext("second", context),
          );
        }
        this.#setPhase("second");
        this._resolveLatestServices()?.viewport?.requestViewportUiRender?.();
      })
      .catch(() => {});
  }

  /**
   * 处理一个完整信号包，转发到当前相位对应的子工具
   * @description
   * 相位镜像值与当前相位不同时先同步到节点 state。
   * second 阶段收到 cancel 信号且 dispatch 后相位未被完成回调改变时，
   * 丢弃 second 持有的活动对象、切回 first 并刷新 UI overlay（对齐旧 `completeOnCancel` 行为）。
   * @param {SignalPacket|Object} signalPacket - 输入信号包
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  process(signalPacket, context = {}) {
    const packet = SignalPacket.from(signalPacket);
    this.#latestContext = context;

    if (this.#phase !== this.#lastMirroredPhase) {
      this.#mirrorPhase(context);
    }

    // first 阶段仅在出现非控制/广播信号时开启本地撤销分组
    if (
      this.#phase === "first" &&
      packet.signals.some(
        (signal) => signal?.type && !NON_SESSION_OPEN_SIGNALS.has(signal.type),
      )
    ) {
      this.#openSessionUndoGroup(context);
    }

    const phaseBeforeDispatch = this.#phase;
    const hasCancelSignal = packet.signals.some(
      (signal) => signal?.type === "cancel",
    );

    this._dispatchToSlot(phaseBeforeDispatch, packet, context);

    if (
      phaseBeforeDispatch === "second" &&
      hasCancelSignal &&
      this.#phase === "second"
    ) {
      // Esc 为放弃闭合：先中止本地撤销分组，再显式丢弃活动对象，
      // 使生成的 discard 型 unchoose 分子独立于会话分组之外，便于用户通过撤销找回修改
      const slotContext = this._buildSlotContext("second", context);
      const heldObjects =
        typeof this.#second.resolveActiveModifiedObjects === "function"
          ? this.#second.resolveActiveModifiedObjects(slotContext)
          : [];
      const discardedIds =
        typeof this.#second.resolveObjectIds === "function"
          ? this.#second.resolveObjectIds(slotContext, heldObjects)
          : heldObjects.map((o) => o?.id).filter((id) => id != null);
      this.#abortSessionUndoGroup();
      this.#second.discardAction?.(slotContext);
      this.#lastDiscardedIds =
        discardedIds.length > 0 ? discardedIds.map(String) : null;
      this.#setPhase("first");
      this._resolveLatestServices()?.viewport?.requestViewportUiRender?.();
    } else if (
      phaseBeforeDispatch === "first" &&
      this.#lastDiscardedIds !== null &&
      packet.signals.some((signal) => signal?.type === "hit:changed")
    ) {
      this.#tryReadoptDiscardedObjects(context);
    }
  }

  /**
   * 结束当前动作
   * @description 对当前相位工具调用 `endAction`，上下文为槽位作用域上下文（状态读写落在槽位 shell 节点）。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {*} 当前相位工具 endAction 的返回值
   */
  endAction(context = {}) {
    const result = this._getSlot(this.#phase)?.tool?.endAction(
      this._buildSlotContext(this.#phase, context),
    );
    this.#closeSessionUndoGroup();
    return result;
  }

  /**
   * 取消当前动作
   * @description 先中止本地撤销分组，再对当前相位工具调用 `cancelAction`（槽位作用域上下文）并切回 first。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  cancelAction(context = {}) {
    this.#abortSessionUndoGroup();
    this._getSlot(this.#phase)?.tool?.cancelAction(
      this._buildSlotContext(this.#phase, context),
    );
    this.#setPhase("first");
  }

  /**
   * 重置相位到 first
   * @description 不销毁槽位，已建立的订阅与桥接关系保留。
   * @returns {void}
   */
  reset() {
    this.#phase = "first";
    this.#lastMirroredPhase = null;
    this.#lastDiscardedIds = null;
  }

  /**
   * 获取调试信息
   * @returns {{ phase: "first"|"second" }} 当前相位
   */
  getDebugInfo() {
    return { phase: this.#phase };
  }

  /**
   * 卸载时闭合本地撤销分组
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  umount(context = {}) {
    this.#lastDiscardedIds = null;
    this.#closeSessionUndoGroup();
    super.umount(context);
  }
}

export { HandoffWrapperTool };
