/**
 * @file demo 板管理、同步配置与导出 PNG 侧栏面板
 * @description 包装 window.hwb 与视口画布导出，让用户在侧栏直接查看状态、切换板目录/身份/中继、重连与导出 PNG。
 * @module demo/config/board-panel
 * @author Zhou Chenyu
 */

/**
 * 将当前视口画布合成为白底 PNG 并触发下载
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {string} [filename] - 输出文件名
 * @returns {Promise<boolean>} 是否成功触发下载
 */
async function exportViewportPng(
  viewport,
  filename = `hound-whiteboard-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
) {
  const sourceCanvas = viewport?.canvas;
  if (!sourceCanvas || typeof document === "undefined") {
    throw new Error("画布未就绪，无法导出 PNG");
  }
  const width = sourceCanvas.width || sourceCanvas.clientWidth || 0;
  const height = sourceCanvas.height || sourceCanvas.clientHeight || 0;
  if (width <= 0 || height <= 0) {
    throw new Error("视口尺寸无效，无法导出 PNG");
  }
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext("2d");
  if (!ctx) {
    throw new Error("无法创建 2D 导出画布上下文");
  }
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(sourceCanvas, 0, 0, width, height);

  const blob = await new Promise((resolve, reject) => {
    if (typeof outCanvas.toBlob !== "function") {
      reject(new Error("当前环境不支持 PNG 导出"));
      return;
    }
    outCanvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error("PNG 编码失败"));
    }, "image/png");
  });

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/**
 * 校验中继地址格式（留空表示离线，非空必须以 ws:// 或 wss:// 开头）
 * @param {string} relay - 中继地址文本
 * @returns {string|null} 错误信息；合法返回 null
 */
function validateRelayUrl(relay) {
  const trimmed = relay.trim();
  if (trimmed === "") return null;
  if (!/^wss?:\/\/\S+$/i.test(trimmed)) {
    return "中继地址须以 ws:// 或 wss:// 开头，或留空以离线运行";
  }
  return null;
}

/**
 * 绑定侧栏「板与同步 + 导出 PNG」面板适配器
 * @param {import("../../ui/components/orchestration/board.js").Board} board - 白板实例
 * @param {import("../../ui/components/orchestration/viewport.js").Viewport} viewport - 视口实例
 * @param {{ tauriAvailable?: boolean, fallbackToMemory?: boolean }} [options={}] - 运行环境状态
 * @returns {{ refreshStatus: () => void, cleanup: () => void }} 面板控制句柄
 */
function attachBoardPanelAdapter(board, viewport, options = {}) {
  const statusEl = document.getElementById("board-status-summary");
  const errorEl = document.getElementById("board-panel-error");
  const boardInput = document.getElementById("board-path-input");
  const sourceInput = document.getElementById("board-source-input");
  const relayInput = document.getElementById("board-relay-input");
  const applyBtn = document.getElementById("board-apply-btn");
  const offBtn = document.getElementById("board-off-btn");
  const reconnectBtn = document.getElementById("board-reconnect-btn");
  const exportBtn = document.getElementById("board-export-png-btn");

  /** @type {Array<() => void>} */
  const unbinds = [];

  /**
   * 展示或清空面板内联错误提示
   * @param {string} [message=""] - 错误文案
   * @returns {void}
   */
  const setError = (message = "") => {
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = message === "";
  };

  /**
   * 刷新面板状态展示与输入框默认值
   * @param {boolean} [syncInputs=false] - 是否同步填充输入框
   * @returns {void}
   */
  const refreshStatus = (syncInputs = false) => {
    const status = globalThis.hwb?.getStatus?.() ?? {
      board: null,
      source: null,
      relay: null,
      effectiveBoard: board?.rootPath ?? null,
      effectiveSource: board?.idSource ?? null,
      effectiveRelay: board?.syncUrl ?? null,
      online: Boolean(board?.syncUrl),
    };
    if (syncInputs) {
      if (boardInput) boardInput.value = status.board ?? "";
      if (sourceInput) sourceInput.value = status.source ?? "";
      if (relayInput) relayInput.value = status.relay ?? "";
    }
    if (statusEl) {
      const storageMode =
        options.tauriAvailable && !options.fallbackToMemory && status.effectiveBoard
          ? `持久化（${status.effectiveBoard}）`
          : "内存模式（未落盘）";
      const syncState = status.online
        ? `在线中继（${status.effectiveRelay}）`
        : "离线单机";
      const identity = status.effectiveSource ?? "默认身份";
      statusEl.textContent = `${storageMode} · ${syncState} · 身份 ${identity}`;
    }
    if (reconnectBtn) {
      reconnectBtn.disabled = !status.online;
    }
  };

  const bindClick = (el, handler) => {
    if (!el) return;
    el.addEventListener("click", handler);
    unbinds.push(() => el.removeEventListener("click", handler));
  };

  /**
   * 切换配置按钮组禁用态，防止销毁刷新前重复点击
   * @param {boolean} disabled - 是否禁用
   * @returns {void}
   */
  const setConfigButtonsDisabled = (disabled) => {
    if (applyBtn) applyBtn.disabled = disabled;
    if (offBtn) offBtn.disabled = disabled;
  };

  bindClick(applyBtn, async () => {
    setError("");
    const relayText = relayInput?.value ?? "";
    const relayErr = validateRelayUrl(relayText);
    if (relayErr !== null) {
      setError(relayErr);
      return;
    }
    setConfigButtonsDisabled(true);
    try {
      await globalThis.hwb?.applyConfig?.({
        board: boardInput?.value ?? "",
        source: sourceInput?.value ?? "",
        relay: relayText,
      });
    } catch (error) {
      setError(`应用配置失败：${error?.message ?? error}`);
      setConfigButtonsDisabled(false);
    }
  });

  bindClick(offBtn, async () => {
    setError("");
    if (relayInput) relayInput.value = "";
    setConfigButtonsDisabled(true);
    try {
      if (typeof globalThis.hwb?.applyConfig === "function") {
        await globalThis.hwb.applyConfig({ relay: "" });
      } else {
        globalThis.hwb?.off?.();
      }
    } catch (error) {
      setError(`切换离线模式失败：${error?.message ?? error}`);
      setConfigButtonsDisabled(false);
    }
  });

  bindClick(reconnectBtn, () => {
    setError("");
    try {
      globalThis.hwb?.reconnect?.();
    } catch (error) {
      setError(`重连失败：${error?.message ?? error}`);
    }
  });

  bindClick(exportBtn, async () => {
    setError("");
    if (exportBtn) exportBtn.disabled = true;
    try {
      await exportViewportPng(viewport);
    } catch (error) {
      setError(`导出 PNG 失败：${error?.message ?? error}`);
    } finally {
      if (exportBtn) exportBtn.disabled = false;
    }
  });

  refreshStatus(true);

  return {
    refreshStatus: () => refreshStatus(false),
    cleanup: () => unbinds.forEach((fn) => fn()),
  };
}

export {
  attachBoardPanelAdapter,
  exportViewportPng,
  validateRelayUrl,
};
