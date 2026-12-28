/**
 * @file 数据对象擦除工具
 * @description 通过修改对象 data 实现擦除的对象擦除工具。
 * @module ui/devices-dag/tools/eraser/data-object-eraser
 * @author Zhou Chenyu
 */

import { Vector } from "../../../../kernel/utils/math.js";
import { ObjectEraserTool } from "./object-eraser.js";

/**
 * 数据对象擦除工具
 * @class
 * @extends ObjectEraserTool
 * @description
 * FD（For Data）橡皮：采用原子橡皮会话模型：
 * - `beginGesture` 经 `boardApi.beginEraseSession` 开启草稿会话（不写日志）
 * - `applyTrailSegment` 经 `boardApi.appendEraseTrail` 累积轨迹并刷新本机区段级条纹预览
 * - `completeGesture` / `umount` 经 `boardApi.commitEraseSession` 抬笔一次性原子落盘
 * - `cancelGesture` 经 `boardApi.cancelEraseSession` 丢弃草稿、零残留回滚
 * @author Zhou Chenyu
 */
class DataObjectEraserTool extends ObjectEraserTool {
  /**
   * 当前进行中的橡皮会话 Promise（解析为 sessionId）
   * @type {?Promise<?string>}
   * @private
   */
  #sessionPromise = null;

  /**
   * 最近一次 appendEraseTrail 的 Promise（闭合前等待其兑现，保证轨迹段先于提交/取消）
   * @type {?Promise}
   * @private
   */
  #lastTrail = null;

  /**
   * 手势开始：开启原子橡皮会话（不提前开 supraKey，不写正式记录）
   * @param {import("../gesture-tool.js").GestureInteraction} interaction - 当前手势交互上下文
   * @returns {void}
   */
  beginGesture(interaction) {
    const services = interaction?.context?.services;
    const boardApi = services?.boardApi;
    if (typeof boardApi?.beginEraseSession === "function") {
      this.#sessionPromise = Promise.resolve()
        .then(() =>
          boardApi.beginEraseSession({
            source: services?.board?.idSource ?? "",
            radius: this.eraserSize / 2,
          }),
        )
        .then((res) => res?.sessionId ?? null)
        .catch((error) => {
          console.error("[Eraser] Failed to begin erase session:", error);
          return null;
        });
    } else {
      this.#sessionPromise = null;
    }
    this.#lastTrail = null;
    super.beginGesture(interaction);
  }

  /**
   * 手势完成：待排队轨迹全部兑现后一次性原子提交
   * @param {import("../gesture-tool.js").GestureInteraction} interaction - 当前手势交互上下文
   * @returns {void}
   */
  completeGesture(interaction) {
    super.completeGesture(interaction);
    this.#finishSession(interaction, "commit");
  }

  /**
   * 手势取消：丢弃草稿并清理条纹预览，零残留回滚
   * @param {import("../gesture-tool.js").GestureInteraction} interaction - 当前手势交互上下文
   * @returns {void}
   */
  cancelGesture(interaction) {
    super.cancelGesture(interaction);
    this.#finishSession(interaction, "cancel");
  }

  /**
   * 工具卸载时兜底提交已擦内容（避免切工具意外丢失）
   * @param {import("../../dag-type.js").DevicesDAGHandlerContext} [context={}] - 设备图处理器上下文
   * @returns {void}
   */
  umount(context = {}) {
    this.#finishSession({ context }, "commit");
    super.umount(context);
  }

  /**
   * 结束当前橡皮会话（提交或取消）
   * @param {import("../gesture-tool.js").GestureInteraction|{ context: Object }} interaction - 当前手势交互上下文
   * @param {"commit"|"cancel"} mode - 结束模式
   * @returns {void}
   * @private
   */
  #finishSession(interaction, mode) {
    if (this.#sessionPromise === null) return;
    const sessionPromise = this.#sessionPromise;
    const lastTrail = this.#lastTrail;
    this.#sessionPromise = null;
    this.#lastTrail = null;

    const boardApi = interaction?.context?.services?.boardApi;
    const methodName =
      mode === "cancel" ? "cancelEraseSession" : "commitEraseSession";
    if (typeof boardApi?.[methodName] !== "function") return;

    Promise.resolve(lastTrail)
      .catch(() => {})
      .then(() => sessionPromise)
      .then((sessionId) => {
        if (!sessionId) return;
        return boardApi[methodName]({ sessionId });
      })
      .catch((error) => {
        console.error(`[Eraser] Failed to ${mode} erase session:`, error);
      });
  }

  /**
   * 把一段橡皮轨迹追加到当前橡皮会话（仅更新草稿与预览）
   * @param {Vector} from - 段起点（世界坐标）
   * @param {Vector} to - 段终点（世界坐标）
   * @param {import("../gesture-tool.js").GestureInteraction} interaction - 当前手势交互上下文
   * @returns {void}
   */
  applyTrailSegment(from, to, interaction) {
    const services = interaction?.context?.services;
    const boardApi = services?.boardApi;
    if (
      this.#sessionPromise === null ||
      typeof boardApi?.appendEraseTrail !== "function"
    ) {
      return;
    }

    const points = Vector.nearlyEq(from, to)
      ? [{ x: from.x, y: from.y }]
      : [
          { x: from.x, y: from.y },
          { x: to.x, y: to.y },
        ];
    const radius = this.eraserSize / 2;
    const prevTrail = this.#lastTrail;
    const sessionPromise = this.#sessionPromise;

    const nextTrail = Promise.resolve(prevTrail)
      .catch(() => {})
      .then(() => sessionPromise)
      .then((sessionId) => {
        if (!sessionId) return null;
        return boardApi.appendEraseTrail({
          sessionId,
          points,
          radius,
        });
      })
      .catch((error) => {
        console.error("[Eraser] Failed to append erase trail:", error);
      });
    this.#lastTrail = nextTrail;
  }
}

export { DataObjectEraserTool };
