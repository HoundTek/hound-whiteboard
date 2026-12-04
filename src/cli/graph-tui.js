/**
 * @file 历史图交互式终端视图
 * @description history graph --tui 的终端界面：定时轮询刷新历史图，支持键盘与鼠标滚轮滚动，渲染采用行级双缓存（离屏组帧后只写差异行）。
 * @module cli/graph-tui
 * @author Frank-Steven
 */

/**
 * 默认刷新间隔（毫秒）
 * @type {number}
 */
const DEFAULT_REFRESH_MS = 1000;

/**
 * 鼠标滚轮一次滚动的行数
 * @type {number}
 */
const WHEEL_SCROLL_LINES = 3;

/**
 * 终端控制序列：进入/退出备用屏幕、隐藏/显示光标、启用/禁用鼠标滚轮上报（SGR 模式）
 * @type {{enter: string, exit: string}}
 */
const TERMINAL_MODE = {
  enter: "\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h",
  exit: "\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l",
};

/**
 * 判宽字符（东亚宽/全角与图内符号计 2 列）
 * @param {number} codePoint - Unicode 码点
 * @returns {boolean} 是否占两列
 */
function isWideCodePoint(codePoint) {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

/**
 * 计算字符串的终端显示宽度
 * @param {string} text - 文本
 * @returns {number} 显示列数
 */
function displayWidth(text) {
  let width = 0;
  for (const char of text) {
    width += isWideCodePoint(char.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

/**
 * 按显示宽度截断字符串（不截断宽字符中间）
 * @param {string} text - 文本
 * @param {number} width - 最大显示列数
 * @returns {string} 截断后的文本
 */
function truncateToWidth(text, width) {
  let used = 0;
  let result = "";
  for (const char of text) {
    const charWidth = isWideCodePoint(char.codePointAt(0)) ? 2 : 1;
    if (used + charWidth > width) break;
    used += charWidth;
    result += char;
  }
  return result;
}

/**
 * 输入动作匹配式
 * @description 依次匹配 SGR 鼠标事件（按钮 64/65 为滚轮上下）、方向键、翻页键、
 * 首尾跳转键与单键命令（Ctrl-C 为 \x03）；未识别的字节忽略。
 * @type {RegExp}
 */
const INPUT_TOKEN =
  /\x1b\[<(\d+);\d+;\d+[mM]|\x1b\[[AB]|\x1b\[[56]~|\x1b\[[HF]|\x1b\[[14]~|[jkqQgG\x03]/g;

/**
 * 输入动作
 * @description page 为 true 时 delta 的绝对值无效，按一屏翻页。
 * @typedef {Object} TuiInputAction
 * @property {"scroll"|"top"|"bottom"|"quit"} type - 动作类型
 * @property {number} [delta] - 滚动行数（带方向）
 * @property {boolean} [page] - 是否按整页滚动
 */

/**
 * 解析终端输入块为动作序列
 * @param {string|Buffer} chunk - stdin 数据块
 * @returns {TuiInputAction[]} 动作列表
 */
function parseTuiInput(chunk) {
  const text = String(chunk);
  if (text === "\x1b") return [{ type: "quit" }];
  const actions = [];
  for (const match of text.matchAll(INPUT_TOKEN)) {
    const token = match[0];
    if (token.startsWith("\x1b[<")) {
      // SGR 鼠标：M 为按下（m 为抬起忽略），按钮 64 滚轮上、65 滚轮下
      if (!token.endsWith("M")) continue;
      const button = Number(match[1]);
      if (button === 64) actions.push({ type: "scroll", delta: -WHEEL_SCROLL_LINES });
      else if (button === 65) actions.push({ type: "scroll", delta: WHEEL_SCROLL_LINES });
    } else if (token === "\x1b[A" || token === "k") {
      actions.push({ type: "scroll", delta: -1 });
    } else if (token === "\x1b[B" || token === "j") {
      actions.push({ type: "scroll", delta: 1 });
    } else if (token === "\x1b[5~") {
      actions.push({ type: "scroll", delta: -1, page: true });
    } else if (token === "\x1b[6~") {
      actions.push({ type: "scroll", delta: 1, page: true });
    } else if (token === "\x1b[H" || token === "\x1b[1~" || token === "g") {
      actions.push({ type: "top" });
    } else if (token === "\x1b[F" || token === "\x1b[4~" || token === "G") {
      actions.push({ type: "bottom" });
    } else if (token === "q" || token === "Q" || token === "\x03") {
      actions.push({ type: "quit" });
    }
  }
  return actions;
}

/**
 * 组合一帧画面（行数组，长度恒等于 rows）
 * @param {Object} frame - 帧输入
 * @param {string} frame.header - 固定首行（分组与游标信息）
 * @param {string} frame.hint - 固定末行（按键提示）
 * @param {string[]} frame.body - 可滚动正文（图与重做栈）
 * @param {number} frame.offset - 正文滚动偏移
 * @param {number} frame.rows - 终端行数
 * @param {number} frame.cols - 终端列数
 * @returns {string[]} 恰好 rows 行的画面
 */
function composeGraphFrame({ header, hint, body, offset, rows, cols }) {
  const bodyRows = Math.max(0, rows - 2);
  const lines = [header, ...body.slice(offset, offset + bodyRows), hint];
  while (lines.length < rows) lines.splice(lines.length - 1, 0, "");
  return lines.map((line) => truncateToWidth(line, cols));
}

/**
 * 运行历史图交互式终端视图
 * @param {Object} options - 运行参数
 * @param {() => Promise<{header: string, body: string[]}>} options.load - 拉取最新视图（首行与正文行）
 * @param {string} options.hint - 底部按键提示
 * @param {number} [options.refreshMs=1000] - 轮询刷新间隔
 * @param {Object} [options.input=process.stdin] - 输入流（需 TTY）
 * @param {Object} [options.output=process.stdout] - 输出流（需 TTY）
 * @returns {Promise<void>} 用户退出时兑现；拉取失败时拒绝
 *
 * @description
 * 渲染采用行级双缓存：每次把整帧组入离屏行数组（back），与屏幕上的上一帧（front）
 * 逐行比较，只把差异行定位写入终端后交换。轮询进行中跳过并发刷新。
 */
async function runGraphTui({ load, hint, refreshMs = DEFAULT_REFRESH_MS, input = process.stdin, output = process.stdout }) {
  /** 当前视图状态与上一帧画面 @type {{header: string, body: string[], offset: number, front: ?string[], closed: boolean, loading: boolean}} */
  const state = {
    header: "",
    body: [],
    offset: 0,
    front: null,
    closed: false,
    loading: false,
  };
  const rows = () => output.rows || 24;
  const cols = () => output.columns || 80;
  /** 正文可见行数（扣除首行头部与末行提示） @returns {number} 正文行数 */
  const bodyRows = () => Math.max(1, rows() - 2);
  /** 把滚动偏移夹到合法范围 @returns {void} */
  const clampOffset = () => {
    state.offset = Math.min(Math.max(0, state.offset), Math.max(0, state.body.length - bodyRows()));
  };
  /** 组帧并与上一帧比较，只写差异行 @returns {void} */
  const render = () => {
    const back = composeGraphFrame({
      header: state.header,
      hint,
      body: state.body,
      offset: state.offset,
      rows: rows(),
      cols: cols(),
    });
    const front = state.front;
    const writes = [];
    for (let i = 0; i < back.length; i++) {
      if (!front || front[i] !== back[i]) {
        writes.push(`\x1b[${i + 1};1H${back[i]}\x1b[K`);
      }
    }
    if (front && front.length > back.length) {
      for (let i = back.length; i < front.length; i++) {
        writes.push(`\x1b[${i + 1};1H\x1b[K`);
      }
    }
    if (writes.length > 0) output.write(writes.join(""));
    state.front = back;
  };

  /** @type {(value: void) => void} */
  let resolveDone;
  /** @type {(error: Error) => void} */
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  /** 退出并恢复终端 @param {?Error} [error] - 非空时以错误结束 @returns {void} */
  const close = (error) => {
    if (state.closed) return;
    state.closed = true;
    clearInterval(timer);
    input.off("data", onData);
    if (typeof output.off === "function") output.off("resize", onResize);
    if (typeof input.setRawMode === "function") input.setRawMode(false);
    input.pause();
    output.write(TERMINAL_MODE.exit);
    if (error) rejectDone(error);
    else resolveDone();
  };
  /** 轮询拉取并重绘；拉取失败即退出 @returns {Promise<void>} */
  const refresh = async () => {
    if (state.loading || state.closed) return;
    state.loading = true;
    try {
      const view = await load();
      if (state.closed) return;
      state.header = view.header;
      state.body = view.body;
      clampOffset();
      render();
    } catch (error) {
      close(error);
    } finally {
      state.loading = false;
    }
  };
  /** 处理输入动作 @param {string|Buffer} chunk - stdin 数据块 @returns {void} */
  const onData = (chunk) => {
    for (const action of parseTuiInput(chunk)) {
      if (action.type === "quit") {
        close();
        return;
      }
      if (action.type === "top") {
        state.offset = 0;
      } else if (action.type === "bottom") {
        state.offset = Infinity;
      } else if (action.page === true) {
        state.offset += Math.sign(action.delta) * bodyRows();
      } else {
        state.offset += action.delta;
      }
      clampOffset();
      render();
    }
  };
  /** 终端尺寸变化时全量重绘 @returns {void} */
  const onResize = () => {
    clampOffset();
    state.front = null;
    render();
  };

  if (typeof input.setRawMode === "function") input.setRawMode(true);
  input.resume();
  output.write(TERMINAL_MODE.enter);
  input.on("data", onData);
  if (typeof output.on === "function") output.on("resize", onResize);
  const timer = setInterval(refresh, refreshMs);
  await refresh();
  return done;
}

export {
  DEFAULT_REFRESH_MS,
  WHEEL_SCROLL_LINES,
  displayWidth,
  truncateToWidth,
  parseTuiInput,
  composeGraphFrame,
  runGraphTui,
};
