/**
 * @file 对象创建工具
 * @description 提供对象创建流程的工具基类。
 * @module ui/devices-dag/tools/creator/object-creator
 * @author Zhou Chenyu
 */

import { Vector } from "../../../../kernel/utils/math.js";
import { SignalPacket } from "../../dag-core/signal.js";
import { SIGNAL_TYPES } from "../../dag-core/signal-types.js";
import { GestureTool } from "../gesture-tool.js";

/**
 * 从信号列表中提取 prefix 注入的对象属性
 * @param {Array<Object>} signals - 输入信号列表
 * @returns {Record<string, any>|null}
 */
function extractInjectedProperty(signals) {
  const propertySignal = signals.find(
    (signal) => signal.type === SIGNAL_TYPES.PROPERTY,
  );
  const value = propertySignal?.context?.value;
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : null;
}

/**
 * 对象创建工具基类
 * @class
 * @abstract
 * @extends GestureTool
 * @description
 * 对象创建工具负责在白板上创建新对象。
 * 该基类复用 GestureTool 的手势路由骨架，但保留 Creator 自身的提交语义：
 * finalize 总是执行，beforeCommit 仅决定是否进入静态图，不影响 `action:complete` 通知。
 * @author Zhou Chenyu
 */
class ObjectCreatorTool extends GestureTool {
  /**
   * 当前正在创建对象的本地状态
   * @description
   * 纯数据对象，遵循 LightweightObjectEntry 协议，不再持有 BasicObject 实例。
   * 手势期几何读写均通过此对象完成，Worker 侧同步通过 RPC fire-and-forget 平行维护。
   * 子类的 `create()` 实现应设置 `type` 字段与其 `getCreatedObjectType()` 返回值一致。
   * @type {import("../../../../kernel/types/types.js").LightweightObjectEntry | null}
   */
  _entry;

  /**
   * 当前创建对象的 id
   * @type {number | null}
   */
  objectId;

  /**
   * 当前对象是否已经完成提交
   * @type {boolean}
   */
  isObjectCreationCompleted;

  /**
   * 从信号包中提取的注入属性
   * @type {Record<string, any>|null}
   */
  _pendingProperty;

  /**
   * 最近一次动作提交时持有的交互上下文
   * @type {Object|null}
   * @protected
   */
  _pendingActionInteraction;

  /**
   * 创建失败闩锁
   * @description
   * Worker 侧 createObject 失败后置位，阻断同一手势内的重复创建尝试；
   * 在 `_onEnd` 与 `umount` 中清除，使下一次落笔获得全新机会。
   * @type {boolean}
   * @protected
   */
  _hasCreationFailed;

  /**
   * 当前创建手势的增量式分子 id
   * @description
   * 创建 RPC 发出后经 `boardApi.beginMol`（create 型）分配；手势期间追点/补丁改经
   * `amendMol` 流入 amend 流（不产生记录），`completeCreatedObject` 时 `endMol`
   * 折叠物化为 add-object 记录（commitObjects 凭物化水位跳过重复 add），
   * 取消路径 `abortMol` 丢弃 amend 流并移除暂存对象。
   * `null` 表示无在途分子（旧 appendListItem/modifyObject 直调路径）。
   * @type {?string}
   * @protected
   */
  _molId;

  /**
   * 分子 id 确认中的挂起状态
   * @description
   * Worker 模式下 beginMol 经 RPC 确认异步返回 molId；挂起期间 append 条目按序
   * 入 `queue` 缓冲（增量必须保序），绝对量补丁合并入 `patch`（覆盖即最新），
   * molId 到达后由 `_resolveCreateMol` 按序补发并执行延迟的闭合/中止/提交。
   * abort 时挂起状态立即与手势解绑（本字段置空），stale pending 由
   * `_resolveCreateMol` 走 abort 分支自决，不阻塞新手势的 beginMol。
   * @type {?{ closing: "end"|"abort"|null, context: Object, objectId: number|string, queue: Array<Object>, patch: Object|null, commit: boolean }}
   * @protected
   */
  _molPending;

  /**
   * 最近一次完成动作对应的内核定稿/提交 Promise（供子类安排本地预览原子交接）
   * @type {Promise<*> | null}
   * @protected
   */
  _lastFinalizePromise;

  /**
   * 动作完成时是否自动将对象提交到静态图
   * @description wrapper 嵌入场景（如 HandoffWrapperTool）由 wrapper 置为 false，
   * 阻止对象提前进入静态图，使其留在 AOM 动态图等待 modifier 最终提交。
   * @type {boolean}
   */
  autoCommit;

  /**
   * @param {{ autoCommit?: boolean }} [options={}] - 配置选项
   * @constructor
   */
  constructor(options = {}) {
    super();
    this.autoActionOnGestureEnd = true;
    this.autoCommit = options.autoCommit !== false;
    this._entry = null;
    this.objectId = null;
    this.isObjectCreationCompleted = false;
    this._pendingProperty = null;
    this._pendingActionInteraction = null;
    this._hasCreationFailed = false;
    this._molId = null;
    this._molPending = null;
    this._lastFinalizePromise = null;
  }

  /**
   * 工具能力声明
   * @returns {import("../tool.js").ToolCapabilities}
   */
  get capabilities() {
    return { ...super.capabilities, autoCommit: true };
  }

  /**
   * 设置动作完成时是否自动提交
   * @param {boolean} enabled - 是否启用
   * @returns {void}
   */
  setAutoCommit(enabled) {
    this.autoCommit = enabled !== false;
  }

  /**
   * 解析序列化的对象生成工具数据以创建工具实例
   * @static
   * @abstract
   * @param {Object} toolData - 序列化的工具数据
   * @returns {ObjectCreatorTool} 创建的对象生成工具实例
   */
  static parse(toolData) {
    throw new Error("Method not implemented.");
  }

  /**
   * 序列化对象生成工具实例以保存工具数据
   * @abstract
   * @return {Object} 序列化后的工具数据
   */
  serialize() {
    throw new Error("Method not implemented.");
  }

  /**
   * 构建 Creator 交互上下文
   * @param {SignalPacket|Object} signalPacket - 输入信号包
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {Object} 交互上下文
   */
  buildInteractionContext(signalPacket, context = {}) {
    const normalizedPacket = SignalPacket.from(signalPacket);
    const baseInteraction = super.buildInteraction(normalizedPacket, context);
    const signals = normalizedPacket.signals;
    const positionSignal = signals.find(
      (signal) => signal.type === SIGNAL_TYPES.POSITION,
    );

    return {
      ...baseInteraction,
      signalPacket: normalizedPacket,
      isGestureEnded: baseInteraction.hasEnd,
      isGestureCancelled: baseInteraction.hasCancel,
      isObjectEnded: baseInteraction.hasObjectEnd,
      isObjectCancelled: baseInteraction.hasObjectCancel,
      objectId: positionSignal?.context?.objectId,
      injectedProperty: extractInjectedProperty(signals),
    };
  }

  /**
   * 兼容 GestureTool 的交互构建入口
   * @param {SignalPacket} signalPacket - 输入信号包
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {Object} 交互上下文
   */
  buildInteraction(signalPacket, context = {}) {
    return this.buildInteractionContext(signalPacket, context);
  }

  /**
   * 返回当前 Creator 对应的对象类型名
   * @returns {string} 对象类型名；未接入创建路径时返回 undefined
   * @protected
   */
  getCreatedObjectType() {
    throw new Error("Method not implemented.");
  }

  /**
   * 解析新对象的初始属性
   * @param {Object} interaction - 当前交互上下文
   * @returns {Record<string, any>} 初始属性快照
   * @protected
   */
  resolveCreatedObjectProperty(interaction) {
    const baseProperty =
      this.property &&
      typeof this.property === "object" &&
      !Array.isArray(this.property)
        ? this.property
        : {};

    return {
      ...baseProperty,
      ...(interaction?.injectedProperty ?? {}),
    };
  }

  /**
   * 解析新对象的初始专属数据
   * @param {Object} interaction - 当前交互上下文
   * @returns {Record<string, any>} 初始数据快照
   * @protected
   */
  resolveCreatedObjectData(interaction) {
    return {};
  }

  /**
   * 初始化当前创建对象的本地草稿状态
   * @param {Object} interaction - 当前交互上下文
   * @param {Record<string, any>} property - 初始属性快照
   * @param {Record<string, any>} data - 初始数据快照
   * @returns {Object} 本地草稿对象
   * @protected
   */
  initializeCreatedObjectDraft(interaction, property, data) {
    this.create(interaction.position, interaction.objectId);
    const createdObject = this._entry;

    if (!createdObject) {
      throw new Error(
        `Failed to create local draft object: ${interaction.objectId}`,
      );
    }

    if (property) {
      Object.assign(createdObject.property, property);
    }
    if (data) {
      Object.assign(createdObject.data, data);
    }

    return createdObject;
  }

  /**
   * 通过 RPC 创建对象并初始化本地草稿
   * @param {Object} interaction - 当前交互上下文
   * @returns {boolean} 是否成功通过 RPC 创建对象
   * @protected
   */
  createObjectViaRpc(interaction) {
    const boardApi = interaction?.context?.services?.boardApi;
    const objectType = this.getCreatedObjectType();

    if (
      !boardApi ||
      typeof objectType !== "string" ||
      interaction?.objectId == null ||
      !interaction?.position
    ) {
      return false;
    }

    const property = this.resolveCreatedObjectProperty(interaction);
    const data = this.resolveCreatedObjectData(interaction);
    const createdObject = this.initializeCreatedObjectDraft(
      interaction,
      property,
      data,
    );

    Promise.resolve(
      boardApi.createObject(objectType, {
        id: interaction.objectId,
        position: interaction.position,
        property,
        data,
      }),
    ).catch((error) => {
      this.handleCreationFailure(error, interaction);
    });

    this.objectId = interaction.objectId;
    this._entry = createdObject;
    this._beginCreateMol(interaction?.context);
    return true;
  }

  /**
   * 处理 Worker 侧对象创建失败
   * @description
   * createObject 的回执经 rpc-response 异步返回。失败时（如对象类型未在
   * Worker 侧注册）必须终止本地草稿，否则 UI 的 `_entry` 会与 Worker 状态
   * 永久分叉：对象看似存在，实则从未被创建。
   * 处理顺序：先置空 `objectId`（阻断后续 modifyObject/discard 的无效 RPC），
   * 再清理本地状态并置失败闩锁，最后走标准 cancelAction 收尾
   * （此时 discard 路径因 objectId 为空不会再发 RPC）。
   * @param {Error} error - RPC 返回的创建错误
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   * @protected
   */
  handleCreationFailure(error, interaction) {
    console.error(
      `[Creator] Failed to create object ${interaction?.objectId ?? this.objectId} via RPC:`,
      error,
    );

    this.objectId = null;
    this._entry = null;
    this.isObjectCreationCompleted = false;
    this.isGestureActive = false;
    this._hasCreationFailed = true;
    this.cancelAction(interaction?.context ?? {});
  }

  /**
   * 确保当前交互已拥有对象实例
   * @param {Object} interaction - 当前交互上下文
   * @returns {boolean} 是否已拥有对象实例
   */
  ensureObject(interaction) {
    if (this._hasCreationFailed) {
      return false;
    }

    if (!this._entry || this.isObjectCreationCompleted) {
      this._pendingProperty = interaction?.injectedProperty ?? null;

      if (interaction.objectId == null) {
        const allocatedId =
          interaction?.context?.services?.board?.allocateObjectId?.();
        if (allocatedId != null) {
          interaction.objectId = allocatedId;
        }
      }

      if (interaction.objectId == null) {
        return false;
      }
      this.objectId = interaction.objectId;

      if (!this.createObjectViaRpc(interaction)) {
        this._pendingProperty = null;
        return false;
      }

      this._pendingProperty = null;
      this.isObjectCreationCompleted = false;
      this.syncCreatedObjectContext(interaction?.context);
    }

    return true;
  }

  /**
   * GestureTool 生命周期适配：确保草稿对象存在
   * @param {Object} interaction - 当前交互上下文
   * @returns {boolean}
   * @protected
   */
  _ensureObject(interaction) {
    return this.ensureObject(interaction);
  }

  /**
   * 将当前创建对象写回上下文
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @param {BasicObject} [objectEntry=this.obj] - 当前对象
   * @returns {Array<BasicObject>}
   */
  syncCreatedObjectContext(context = {}, localState = this._entry) {
    return this.setContextObjects(context, localState ? [localState] : []);
  }

  /**
   * 应用手势 processor 编译出的对象补丁
   * @description
   * 手势 processor 的唯一写入口：先更新本地 `_entry`
   * （position 规整为 Vector、data 合并、transform 存 `{a,b,c,d}` 纯对象），
   * 再平行维护 Worker 侧对象——分子在途时经 `amendMol` 入 amend 流，
   * molId 确认中合并入挂起缓冲（绝对量补丁覆盖即最新），无在途分子时
   * `modifyObject` fire-and-forget 直调。
   * patch 形状与 `boardApi.modifyObject(objectId, patch)` 的补丁契约一致。
   * @param {import("./gesture/two-point-processor.js").GesturePatch} patch - 手势补丁
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   */
  applyGesturePatch(patch, interaction) {
    if (!patch || typeof patch !== "object") {
      return;
    }

    if (this._entry) {
      if (patch.position) {
        this._entry.position = new Vector(patch.position.x, patch.position.y);
      }
      if (patch.data && typeof patch.data === "object") {
        Object.assign(this._entry.data, patch.data);
      }
      if (patch.transform && typeof patch.transform === "object") {
        this._entry.transform = { ...patch.transform };
      }
    }

    const boardApi = interaction?.context?.services?.boardApi;
    if (boardApi && this.objectId != null) {
      if (this._molId !== null) {
        // 分子在途：补丁入 amend 流（不产生记录），endMol 时折叠物化
        boardApi.amendMol?.(this._molId, { [this.objectId]: patch });
      } else if (this._molPending !== null) {
        // molId 确认中：绝对量补丁可覆盖合并，确认后由 _resolveCreateMol 补发最新值
        this._molPending.patch = {
          ...(this._molPending.patch ?? {}),
          ...patch,
        };
      } else {
        boardApi.modifyObject(this.objectId, patch);
      }
    }
  }

  /**
   * 卸载或结束 workflow 时撤销未提交对象
   * @description
   * 在途创建分子优先经 `abortMol` 中止：amend 流丢弃，暂存对象随分子移除，
   * 无需再走 discardActiveObjects；无在途分子时回退旧 discard 路径。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  discardCreatedObjects(context = {}) {
    if (this._abortCreatedMol(context)) {
      return;
    }
    const boardApi = context?.services?.boardApi;
    if (boardApi && this.objectId != null) {
      boardApi.discardActiveObjects([this.objectId]);
    }
  }

  /**
   * 在 position 信号到达时处理 Creator 的空间更新
   * @description
   * Creator 与通用 GestureTool 的区别在于：首个 position 仅执行 begin，不在同一帧执行 update，
   * 以保持 Stroke/Circle/Polygon 现有的计数与几何语义不变。
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   * @protected
   */
  _handleSpatialUpdate(interaction) {
    if (!interaction.position) {
      return;
    }

    if (!this.isGestureActive) {
      if (this.canBeginGesture(interaction) === false) {
        return;
      }
      if (this._ensureObject(interaction) === false) {
        return;
      }

      if (!this.isActionActive) {
        this.beginAction(interaction.context);
      }

      this.beginGesture(interaction);
      this.isGestureActive = true;
      this._emit("gesture:begin", interaction);
      return;
    }

    this.updateGesture(interaction);
    this._emit("gesture:update", interaction);
  }

  /**
   * 开始一次创建手势
   * @param {Object} interaction - 当前交互上下文
   */
  beginGesture(interaction) {
    this.beforeGeometryMutation(interaction);
    this.afterGeometryMutation(interaction);
  }

  /**
   * 在对象几何变更前执行钩子
   * @description Creator 的几何脏区与快照由 Core 侧自动处理，此处保留为空钩子。
   * @param {Object} interaction - 当前交互上下文
   */
  beforeGeometryMutation(interaction) {
    return undefined;
  }

  /**
   * 在对象几何变更后请求活动层刷新
   * @description
   * boardApi 存在时 Creator 通过 RPC 修改对象，Core 侧 RPC handler 已自动
   * 触发 ViewportRenderer 输出刷新。此处仅刷新 UI overlay。
   * @param {Object} interaction - 当前交互上下文
   */
  afterGeometryMutation(interaction) {
    if (!this._entry) return;
    this.requestUiOverlayRefresh(interaction?.context ?? {});
  }

  /**
   * 更新一次创建手势
   * @param {Object} interaction - 当前交互上下文
   */
  updateGesture(interaction) {
    this.afterGeometryMutation(interaction);
  }

  /**
   * 完成一次创建手势
   * @param {Object} interaction - 当前交互上下文
   */
  completeGesture(interaction) {
    this.afterGeometryMutation(interaction);
    return undefined;
  }

  /**
   * 取消当前创建手势
   * @param {Object} interaction - 当前交互上下文
   */
  cancelGesture(interaction) {
    return undefined;
  }

  /**
   * 解析已完成对象的局部外接矩形
   * @description
   * 子类必须覆写此方法，在 `finalizeCreatedObject` 中被调用，
   * 将计算结果回填到 `this._entry.boundingBox`，使创建态条目
   * 可以被 modifier 直接消费（准入检测、overlay 渲染）。
   * @param {Object} interaction - 当前交互上下文
   * @returns {{ left: number, top: number, width: number, height: number }} 局部外接矩形
   * @protected
   * @abstract
   */
  resolveCreatedObjectBoundingBox(interaction) {
    throw new Error("Method not implemented.");
  }

  /**
   * 决定 finalize 之后是否将对象提交到静态图
   * @description
   * handoff 工作流 override 此钩子返回 false 以阻止提交，
   * 使对象停留在 AOM 动态图中等待 modifier 最终提交。
   * @param {Object} interaction - 当前交互上下文
   * @returns {boolean}
   * @protected
   */
  beforeCommitCreatedObject(interaction) {
    return true;
  }

  /**
   * 固化对象上下文（同步到 node state、标记完成）
   * @description
   * 无论后续是否 commit，此步骤始终执行。
   * 同时校验并回填 `boundingBox`，确保条目在后续 handoff 桥接时
   * 携带完整的几何边界信息。entry 协议违例（type 不匹配、
   * boundingBox 缺失）会抛错——modifier 的准入检测依赖这些字段，
   * 缺失时宁可显式失败也不让对象静默不可选。
   * @param {Object} interaction - 当前交互上下文
   * @protected
   */
  finalizeCreatedObject(interaction) {
    const context = interaction?.context ?? {};

    if (this._entry?.type !== this.getCreatedObjectType()) {
      throw new Error(
        `${this.constructor.name}: entry.type (${this._entry?.type}) must match getCreatedObjectType() (${this.getCreatedObjectType()}). ` +
          "Check the `create()` implementation against the LightweightObjectEntry protocol.",
      );
    }

    const boundingBox = this.resolveCreatedObjectBoundingBox(interaction);
    if (!boundingBox) {
      throw new Error(
        `${this.constructor.name}: resolveCreatedObjectBoundingBox() must return a bounding box. ` +
          "The handoff/modifier admission check depends on entry.boundingBox.",
      );
    }
    this._entry.boundingBox = boundingBox;

    this.syncCreatedObjectContext(context, this._entry);
    this.isObjectCreationCompleted = true;
  }

  /**
   * 将对象正式提交到静态图
   * @description
   * 仅当 {@link beforeCommitCreatedObject} 返回 true 时由
   * {@link completeCreatedObject} 调用。
   * molId 确认中（Worker 模式）时提交延迟到补发与 endMol 之后，
   * 保持 amend → endMol → commitObjects 的内核侧顺序。
   * @param {Object} interaction - 当前交互上下文
   * @protected
   */
  commitCreatedObject(interaction) {
    const context = interaction?.context ?? {};
    const boardApi = context.services?.boardApi;

    if (boardApi && this.objectId != null) {
      if (this._molPending !== null) {
        this._molPending.commit = true;
      } else {
        this._commitObjectsViaApi(boardApi, this.objectId);
      }
    }

    this.clearContextObjects(context);
  }

  /**
   * 经 boardApi 提交对象并对账回执
   * @description
   * 提交回执（Worker 返回的实际提交 id 列表）用于对账：
   * 期望 id 缺失时告警——正常路径已被创建失败兜底拦截，
   * 此处是防止对象静默丢失的最后一张网。
   * @param {Object} boardApi - 白板 API
   * @param {number|string} objectId - 待提交的对象 id
   * @returns {void}
   * @protected
   */
  _commitObjectsViaApi(boardApi, objectId) {
    const commitPromise = Promise.resolve(boardApi.commitObjects([objectId]))
      .then((committedIds) => {
        if (Array.isArray(committedIds) && !committedIds.includes(objectId)) {
          console.error(
            `[Creator] Object ${objectId} was lost: commitObjects did not report it as committed.`,
          );
        }
        return committedIds;
      })
      .catch((error) => {
        console.error(`[Creator] Failed to commit object ${objectId}:`, error);
      });
    this._lastFinalizePromise = commitPromise;
    return commitPromise;
  }

  /**
   * 为当前创建对象开启 create 型增量式分子（幂等）
   * @description
   * boardApi 具备分子能力（beginMol/amendMol）时在 createObject 之后立即分配 molId；
   * 无分子能力或 beginMol 同步抛错时保持 `_molId = null`，后续追点回退旧
   * appendListItem/modifyObject 直调路径。Worker 模式 beginMol 异步返回（Promise），
   * 进入挂起状态由 `_resolveCreateMol` 收尾。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   * @protected
   */
  _beginCreateMol(context = {}) {
    if (this._molId !== null || this._molPending !== null) return;
    const boardApi = context?.services?.boardApi;
    if (
      typeof boardApi?.beginMol !== "function" ||
      typeof boardApi?.amendMol !== "function"
    ) {
      return;
    }
    if (this.objectId == null) return;

    const preallocatedMolId =
      context?.services?.board?.allocateMolId?.() ?? null;
    const undoGroupKey = context?.services?.undoGroupKey;
    const undoGroupManager =
      context?.services?.undoGroupManager ??
      context?.services?.board?.undoGroupManager;
    const beginOptions = {
      create: true,
    };
    if (typeof preallocatedMolId === "string" && preallocatedMolId !== "") {
      beginOptions.molId = preallocatedMolId;
    }

    let allocated;
    try {
      allocated = boardApi.beginMol([this.objectId], beginOptions);
    } catch {
      return;
    }
    if (
      undoGroupKey &&
      undoGroupManager &&
      typeof preallocatedMolId === "string" &&
      preallocatedMolId !== ""
    ) {
      undoGroupManager.recordMol(undoGroupKey, preallocatedMolId);
    }

    if (typeof allocated?.then === "function") {
      if (typeof preallocatedMolId === "string" && preallocatedMolId !== "") {
        // 0-RTT 快路径：前端已预分配 molId，立即进入分子在途态发出首点 amend，省去一轮 RPC 往返
        this._molId = preallocatedMolId;
        Promise.resolve(allocated).catch(() => {
          if (this._molId === preallocatedMolId) {
            this._molId = null;
          }
        });
        return;
      }
      // Worker 兜底模式（未提供预分配器）：molId 经 RPC 确认异步到达；确认前 append 按序缓冲
      const pending = {
        closing: null,
        context,
        objectId: this.objectId,
        queue: [],
        patch: null,
        commit: false,
        resolveFinalize: null,
      };
      this._molPending = pending;
      Promise.resolve(allocated).then(
        (molId) => this._resolveCreateMol(pending, molId),
        () => {
          if (this._molPending === pending) {
            this._molPending = null;
          }
          // 已被 abort 解绑的挂起缓冲同样按旧路径自决（discardActiveObjects 移除暂存对象）
          this._flushPendingMolLegacy(pending);
          pending.resolveFinalize?.();
        },
      );
      return;
    }

    if (typeof allocated === "string" && allocated !== "") {
      this._molId = allocated;
      if (undoGroupKey && undoGroupManager) {
        undoGroupManager.recordMol(undoGroupKey, allocated);
      }
    }
  }

  /**
   * molId 确认到达：按序补发挂起缓冲并执行延迟的闭合/中止/提交
   * @description
   * 已被 abort 解绑的 stale pending（`this._molPending !== pending`）同样走 abort
   * 分支自决（缓冲不补发），但不得接管当前手势的分子状态。
   * @param {Object} pending - 挂起状态
   * @param {*} molId - beginMol 确认的分子 id（非字符串时视为分配失败，回退旧路径补发）
   * @returns {void}
   * @protected
   */
  _resolveCreateMol(pending, molId) {
    const isCurrent = this._molPending === pending;
    if (!isCurrent && pending.closing !== "abort" && pending.closing !== "end") {
      return;
    }
    if (isCurrent) {
      this._molPending = null;
    }
    const boardApi = pending.context?.services?.boardApi;
    if (typeof molId !== "string" || molId === "") {
      this._flushPendingMolLegacy(pending);
      return;
    }
    if (pending.closing === "abort") {
      // 挂起期间无 amend 到达内核，abort 直接移除暂存对象（缓冲无需补发）
      boardApi?.abortMol?.(molId);
      return;
    }
    const undoGroupKey = pending.context?.services?.undoGroupKey;
    const undoGroupManager =
      pending.context?.services?.undoGroupManager ??
      pending.context?.services?.board?.undoGroupManager;
    if (undoGroupKey && undoGroupManager) {
      undoGroupManager.recordMol(undoGroupKey, molId);
    }
    if (pending.closing === "end") {
      // 已闭合的挂起分子不得覆盖可能已开始的新手势 _molId
      this._replayPendingMol(pending, boardApi, molId);
      const endPromise = Promise.resolve(boardApi?.endMol?.(molId));
      if (pending.commit && pending.objectId != null) {
        const commitPromise = this._commitObjectsViaApi(boardApi, pending.objectId);
        Promise.resolve(commitPromise).finally(() => pending.resolveFinalize?.());
      } else {
        endPromise.finally(() => pending.resolveFinalize?.());
      }
      return;
    }
    this._molId = molId;
    this._replayPendingMol(pending, boardApi, molId);
  }

  /**
   * 按序补发挂起期间缓冲的内核写
   * @description
   * 绝对量补丁合并为单条 amend；append 条目按到达顺序补发，
   * 同 key 的连续 append 折叠为一条 amend（增量保序，且避免 RPC 同帧批合并丢点）；
   * amend patch 无 replace 语义，replace 走 replaceListItem 直调并保持相对次序。
   * @param {Object} pending - 挂起状态
   * @param {Object} boardApi - 白板 API
   * @param {string} molId - 已确认的分子 id
   * @returns {void}
   * @protected
   */
  _replayPendingMol(pending, boardApi, molId) {
    if (!boardApi || pending.objectId == null) return;
    const objectId = pending.objectId;

    if (pending.patch && Object.keys(pending.patch).length > 0) {
      boardApi.amendMol?.(molId, { [objectId]: pending.patch });
    }

    let runKey = null;
    let runItems = [];
    const flushAppendRun = () => {
      if (runKey === null || runItems.length === 0) return;
      boardApi.amendMol?.(molId, {
        [objectId]: { append: { key: runKey, items: runItems } },
      });
      runKey = null;
      runItems = [];
    };

    for (const entry of pending.queue) {
      if (entry.items) {
        if (runKey !== null && runKey !== entry.key) {
          flushAppendRun();
        }
        runKey = entry.key;
        runItems.push(...entry.items);
      } else {
        flushAppendRun();
        boardApi.replaceListItem?.(
          objectId,
          entry.key,
          entry.index,
          entry.item,
        );
      }
    }
    flushAppendRun();
  }

  /**
   * beginMol 失败后的旧路径补发
   * @description
   * 分子未建立（RPC 拒绝或返回非法 molId）时，挂起缓冲改走旧直调路径补发，
   * 避免挂起窗口内的追点在内核侧丢失；延迟中止/提交同样按旧路径兑现。
   * @param {Object} pending - 挂起状态
   * @returns {void}
   * @protected
   */
  _flushPendingMolLegacy(pending) {
    const boardApi = pending.context?.services?.boardApi;
    if (!boardApi || pending.objectId == null) return;
    const objectId = pending.objectId;

    if (pending.closing === "abort") {
      boardApi.discardActiveObjects?.([objectId]);
      return;
    }
    if (pending.patch && Object.keys(pending.patch).length > 0) {
      boardApi.modifyObject?.(objectId, pending.patch);
    }
    for (const entry of pending.queue) {
      if (entry.items) {
        boardApi.appendListItem?.(objectId, entry.key, entry.items);
      } else {
        boardApi.replaceListItem?.(
          objectId,
          entry.key,
          entry.index,
          entry.item,
        );
      }
    }
    if (pending.closing === "end" && pending.commit) {
      this._commitObjectsViaApi(boardApi, objectId);
    }
  }

  /**
   * 向当前创建对象的列表字段追加元素（分子感知的统一写入口）
   * @description
   * 分子在途时经 `amendMol` 的 append patch 入 amend 流；molId 确认中按序缓冲；
   * 无在途分子时回退 `appendListItem` 直调。本地 `_entry` 的更新由子类自行承担。
   * @param {Object} interaction - 当前交互上下文
   * @param {string} key - 列表字段名（如 stroke/polygon 的 "points"）
   * @param {any[]} items - 追加的元素集合
   * @returns {void}
   * @protected
   */
  _appendCreatedObjectItems(interaction, key, items) {
    const boardApi = interaction?.context?.services?.boardApi;
    if (!boardApi || this.objectId == null) return;

    if (this._molId !== null) {
      boardApi.amendMol?.(this._molId, {
        [this.objectId]: { append: { key, items } },
      });
      return;
    }
    if (this._molPending !== null) {
      // append 为增量必须保序：缓冲待 molId 确认后按序补发
      this._molPending.queue.push({ key, items: [...items] });
      return;
    }
    boardApi.appendListItem(this.objectId, key, items);
  }

  /**
   * 替换当前创建对象列表字段中指定索引的元素（分子感知的统一写入口）
   * @description
   * amend patch 无 replace 语义：分子在途时仍 `replaceListItem` 直调
   * （实例快照由 endMol 收取）；molId 确认中按序缓冲，避免先于未补发的
   * append 到达内核（索引越界会被内核静默丢弃）。
   * @param {Object} interaction - 当前交互上下文
   * @param {string} key - 列表字段名
   * @param {number} index - 目标索引
   * @param {*} item - 新元素
   * @returns {void}
   * @protected
   */
  _replaceCreatedObjectItem(interaction, key, index, item) {
    const boardApi = interaction?.context?.services?.boardApi;
    if (!boardApi || this.objectId == null) return;

    if (this._molPending !== null) {
      this._molPending.queue.push({ key, index, item });
      return;
    }
    boardApi.replaceListItem(this.objectId, key, index, item);
  }

  /**
   * 定稿当前创建分子：amend 流折叠物化为 add-object 记录
   * @description
   * 无在途分子时为空操作；molId 确认中（Worker 模式）时标记延迟闭合，
   * 确认后由 `_resolveCreateMol` 补发缓冲并执行 endMol。
   * 与 autoCommit 无关：handoff 场景同样物化，后续 commitObjects 凭水位跳过重复 add。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   * @protected
   */
  _endCreatedMol(context = {}) {
    if (this._molPending !== null) {
      const pending = this._molPending;
      this._molPending = null;
      pending.closing = "end";
      return;
    }
    if (this._molId === null) return;
    const molId = this._molId;
    this._molId = null;
    const endResult = context?.services?.boardApi?.endMol?.(molId);
    if (typeof endResult?.then === "function") {
      this._lastFinalizePromise = endResult.catch(() => {});
    }
  }

  /**
   * 中止当前创建分子：丢弃 amend 流，暂存对象随分子移除
   * @description
   * 无在途分子时返回 false（调用方走旧 discardActiveObjects 路径）；
   * molId 确认中（Worker 模式）时标记延迟中止并立即与当前手势解绑
   * （`_molPending` 置空，新手势可重新 beginMol），
   * 确认后由 `_resolveCreateMol` 对 stale pending 走 abort 分支自决。
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {boolean} 是否有在途分子接管了本次丢弃
   * @protected
   */
  _abortCreatedMol(context = {}) {
    if (this._molPending !== null) {
      const pending = this._molPending;
      this._molPending = null;
      pending.closing = "abort";
      return true;
    }
    if (this._molId === null) return false;
    const molId = this._molId;
    this._molId = null;
    context?.services?.boardApi?.abortMol?.(molId);
    return true;
  }

  /**
   * 对象创建完成后的扩展钩子
   * @param {Object} interaction - 当前交互上下文
   * @param {{ id: number, position: Vector, property: Record<string,any>, data: Record<string,any> }} completedObject - 已完成的对象
   * @returns {void}
   * @protected
   */
  afterCompleteCreatedObject(interaction, completedObject) {}

  /**
   * 完成整个对象创建（编排钩子流程）
   * @description completeCreatedObject 是旧版入口，保持对外兼容。
   * 它将 interaction 桥接到 completeAction 后由 GestureTool 统一编排。
   * @param {Object} interaction - 当前交互上下文
   * @returns {undefined}
   */
  completeCreatedObject(interaction) {
    this._pendingActionInteraction = interaction;
    try {
      return this.completeAction(interaction?.context);
    } finally {
      this._pendingActionInteraction = null;
    }
  }

  /**
   * GestureTool 生命周期适配：完成 Creator 动作
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} context - 设备图处理器上下文
   * @returns {undefined}
   */
  completeAction(context = {}) {
    this.clearOverlayState(context);
    this.isActionActive = false;

    if (!this._entry || this.isObjectCreationCompleted) {
      return undefined;
    }

    const interaction = this._pendingActionInteraction ?? {
      context,
      signalPacket: SignalPacket.from({ signals: [] }),
      signals: [],
      position: null,
    };

    // finalize 总是执行
    this.finalizeCreatedObject(interaction);

    // handoff wrapper 通过将 autoCommit 置为 false 阻止提前 commit
    // 除此之外通过 beforeCommitCreatedObject 判断
    const shouldCommit =
      this.autoCommit !== false &&
      this.beforeCommitCreatedObject(interaction) !== false;

    this._lastFinalizePromise = null;

    if (this._molPending !== null) {
      // molId 确认前已完成手势：立即解绑 _molPending，避免下一手势误写入旧挂起对象
      const pending = this._molPending;
      this._molPending = null;
      pending.closing = "end";
      pending.commit = shouldCommit;
      this._lastFinalizePromise = new Promise((resolve) => {
        pending.resolveFinalize = resolve;
      });
      if (shouldCommit) {
        this.clearContextObjects(interaction?.context ?? context);
      }
    } else {
      // 物化创建分子（add-object 记录）；commitObjects 凭物化水位跳过重复 add
      this._endCreatedMol(interaction?.context ?? context);
      if (shouldCommit) {
        this.commitCreatedObject(interaction);
      }
    }

    this.afterCompleteCreatedObject(interaction, this._entry);
    super.afterAction(context, this._entry);
    return undefined;
  }

  /**
   * 取消整个对象创建
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   */
  cancelCreatedObject(interaction) {
    this.cancelAction(interaction?.context ?? {});
    return undefined;
  }

  /**
   * GestureTool 生命周期适配：丢弃当前创建对象
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} context - 设备图处理器上下文
   * @returns {void}
   * @protected
   */
  discardAction(context) {
    this.discardCreatedObjects(context);
    this.clearContextObjects(context);
    this.reset();
    this.objectId = null;
    this.isObjectCreationCompleted = false;
    this._pendingActionInteraction = null;
  }

  /**
   * GestureTool 生命周期适配：处理单手势 end
   * @param {Object} interaction - 当前交互上下文
   * @returns {undefined}
   * @protected
   */
  _onEnd(interaction) {
    this._hasCreationFailed = false;

    if (this.isGestureActive) {
      this.completeGesture(interaction);
      this.isGestureActive = false;
      this._emit("gesture:end", interaction);
    }

    if (!this.autoActionOnGestureEnd) {
      return undefined;
    }

    this._pendingActionInteraction = interaction;
    try {
      this.completeCreatedObject(interaction);
      return undefined;
    } finally {
      this._pendingActionInteraction = null;
    }
  }

  /**
   * 创建当前手势使用的本地状态对象
   * @param {Vector} position - 新对象的位置
   * @param {string} id - 新对象的 id
   * @description
   * 子类应初始化 this._entry 为纯数据对象，遵循 LightweightObjectEntry 协议。
   * 其中 `type` 字段应与 {@link getCreatedObjectType} 的返回值一致。
   * 不再创建 BasicObject 子类实例——手势期几何读写仅需纯数据。
   * Worker 侧真实对象通过 RPC fire-and-forget 平行维护。
   * @abstract
   */
  create(position, id) {
    throw new Error("Method not implemented.");
  }

  /**
   * 工具节点被卸载时撤销未提交对象
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  umount(context = {}) {
    this.isActionActive = false;
    this.discardCreatedObjects(context);
    this.clearContextObjects(context);
    this.objectId = null;
    this.isGestureActive = false;
    this.isObjectCreationCompleted = false;
    this._pendingActionInteraction = null;
    this._hasCreationFailed = false;
    super.umount(context);
  }
}

/**
 * 单手势对象创建工具
 * @class
 * @abstract
 * @extends ObjectCreatorTool
 * @description
 * 一次对象创建只对应一个手势。手势结束即对象结束，手势取消即对象取消。
 */
class SingleGestureObjectCreatorTool extends ObjectCreatorTool {}

/**
 * 多手势对象创建工具
 * @class
 * @abstract
 * @extends ObjectCreatorTool
 * @description
 * 一个对象由多个手势逐步完成。`end/cancel` 仅作用于当前手势，
 * `object-end/object-cancel` 才作用于整个对象。
 */
class MultiGestureObjectCreatorTool extends ObjectCreatorTool {
  /**
   * 处理多手势中的 end 信号
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   * @protected
   */
  _onEnd(interaction) {
    this._hasCreationFailed = false;

    if (!this.isGestureActive) {
      return;
    }

    this.completeGesture(interaction);
    this.isGestureActive = false;
    this._emit("gesture:end", interaction);
  }

  /**
   * 处理多手势中的 cancel 信号
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   * @protected
   */
  _onCancel(interaction) {
    if (!this.isGestureActive) {
      return;
    }

    this.cancelGesture(interaction);
    this.isGestureActive = false;
    this._emit("gesture:cancel", interaction);
  }

  /**
   * 处理多手势中的 object-end 信号
   * @param {Object} interaction - 当前交互上下文
   * @returns {undefined}
   * @protected
   */
  _onObjectEnd(interaction) {
    if (this.isGestureActive) {
      this.completeGesture(interaction);
      this.isGestureActive = false;
      this._emit("gesture:end", interaction);
    }

    this._pendingActionInteraction = interaction;
    try {
      this.completeCreatedObject(interaction);
      return undefined;
    } finally {
      this._pendingActionInteraction = null;
    }
  }

  /**
   * 处理多手势中的 object-cancel 信号
   * @param {Object} interaction - 当前交互上下文
   * @returns {void}
   * @protected
   */
  _onObjectCancel(interaction) {
    if (this.isGestureActive) {
      this.cancelGesture(interaction);
      this.isGestureActive = false;
      this._emit("gesture:cancel", interaction);
    }

    this.cancelCreatedObject(interaction);
  }
}

export {
  ObjectCreatorTool,
  SingleGestureObjectCreatorTool,
  MultiGestureObjectCreatorTool,
};
