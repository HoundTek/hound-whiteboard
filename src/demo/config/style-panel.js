/**
 * @file demo 工具属性侧栏面板适配器
 * @description 绑定颜色预设、取色器、线宽与橡皮大小控件，实时同步到新绘制工具默认属性。
 * @module demo/config/style-panel
 * @author Zhou Chenyu
 */

/**
 * 绑定工具属性面板适配器
 * @param {{ getStyle: () => { color: string, strokeWidth: number, eraserSize: number }, setColor: (c: string) => void, setStrokeWidth: (w: number) => void, setEraserSize: (s: number) => void } | null} styleController - 工具样式控制器
 * @returns {() => void} 解绑函数
 */
function attachStylePanelAdapter(styleController) {
  if (!styleController) return () => {};
  const colorButtons = document.querySelectorAll(".style-color-btn[data-color]");
  const colorInput = document.getElementById("style-color-input");
  const widthButtons = document.querySelectorAll(".style-width-btn[data-width]");
  const widthLabel = document.getElementById("style-width-value");
  const eraserButtons = document.querySelectorAll(".style-eraser-btn[data-eraser-size]");
  const eraserLabel = document.getElementById("style-eraser-value");

  /** @type {Array<() => void>} */
  const unbinds = [];

  const syncUi = () => {
    const { color, strokeWidth, eraserSize } = styleController.getStyle();
    const normColor = String(color).toLowerCase();
    colorButtons.forEach((btn) => {
      btn.classList.toggle("active", String(btn.dataset.color).toLowerCase() === normColor);
    });
    if (colorInput && /^#[0-9a-f]{6}$/i.test(color)) {
      colorInput.value = color;
    }
    widthButtons.forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.width) === strokeWidth);
    });
    if (widthLabel) widthLabel.textContent = `${strokeWidth}px`;
    eraserButtons.forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.eraserSize) === eraserSize);
    });
    if (eraserLabel) eraserLabel.textContent = `${eraserSize}px`;
  };

  for (const btn of colorButtons) {
    const onClick = () => {
      styleController.setColor(btn.dataset.color);
      syncUi();
    };
    btn.addEventListener("click", onClick);
    unbinds.push(() => btn.removeEventListener("click", onClick));
  }

  if (colorInput) {
    const onInput = () => {
      styleController.setColor(colorInput.value);
      syncUi();
    };
    colorInput.addEventListener("input", onInput);
    unbinds.push(() => colorInput.removeEventListener("input", onInput));
  }

  for (const btn of widthButtons) {
    const onClick = () => {
      styleController.setStrokeWidth(Number(btn.dataset.width));
      syncUi();
    };
    btn.addEventListener("click", onClick);
    unbinds.push(() => btn.removeEventListener("click", onClick));
  }

  for (const btn of eraserButtons) {
    const onClick = () => {
      styleController.setEraserSize(Number(btn.dataset.eraserSize));
      syncUi();
    };
    btn.addEventListener("click", onClick);
    unbinds.push(() => btn.removeEventListener("click", onClick));
  }

  syncUi();

  return () => unbinds.forEach((fn) => fn());
}

export { attachStylePanelAdapter };
