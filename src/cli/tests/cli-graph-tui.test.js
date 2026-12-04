/**
 * @file 历史图交互式终端视图测试
 * @description 验证 graph --tui 的输入解析、帧组合与双缓存渲染循环（假流注入，不经真实终端）。
 * @author Frank-Steven
 */

import { PassThrough } from "node:stream";

import {
  composeGraphFrame,
  displayWidth,
  parseTuiInput,
  runGraphTui,
  truncateToWidth,
} from "../graph-tui.js";

/** 轮询等待条件成立 @param {() => boolean} pred - 条件 @returns {Promise<void>} */
async function waitFor(pred) {
  for (let i = 0; i < 100; i++) {
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor 超时");
}

/**
 * 构造假终端流
 * @param {number} [rows=24] - 行数
 * @param {number} [cols=80] - 列数
 * @returns {{input: PassThrough, output: PassThrough, written: () => string}} 假流
 */
function fakeTty(rows = 24, cols = 80) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  output.rows = rows;
  output.columns = cols;
  const chunks = [];
  output.on("data", (chunk) => chunks.push(String(chunk)));
  return { input, output, written: () => chunks.join("") };
}

describe("parseTuiInput", () => {
  test("方向键与 j/k 解析为逐行滚动", () => {
    expect(parseTuiInput("\x1b[B")).toEqual([{ type: "scroll", delta: 1 }]);
    expect(parseTuiInput("\x1b[A")).toEqual([{ type: "scroll", delta: -1 }]);
    expect(parseTuiInput("j")).toEqual([{ type: "scroll", delta: 1 }]);
    expect(parseTuiInput("k")).toEqual([{ type: "scroll", delta: -1 }]);
    expect(parseTuiInput("jj")).toEqual([
      { type: "scroll", delta: 1 },
      { type: "scroll", delta: 1 },
    ]);
  });

  test("翻页与首尾跳转键解析为页滚动与定位", () => {
    expect(parseTuiInput("\x1b[5~")).toEqual([{ type: "scroll", delta: -1, page: true }]);
    expect(parseTuiInput("\x1b[6~")).toEqual([{ type: "scroll", delta: 1, page: true }]);
    expect(parseTuiInput("\x1b[H")).toEqual([{ type: "top" }]);
    expect(parseTuiInput("G")).toEqual([{ type: "bottom" }]);
  });

  test("SGR 鼠标滚轮解析为多行滚动，抬起事件忽略", () => {
    expect(parseTuiInput("\x1b[<64;10;5M")).toEqual([{ type: "scroll", delta: -3 }]);
    expect(parseTuiInput("\x1b[<65;10;5M")).toEqual([{ type: "scroll", delta: 3 }]);
    expect(parseTuiInput("\x1b[<64;10;5m")).toEqual([]);
  });

  test("q、Ctrl-C 与裸 Esc 解析为退出", () => {
    expect(parseTuiInput("q")).toEqual([{ type: "quit" }]);
    expect(parseTuiInput("\x03")).toEqual([{ type: "quit" }]);
    expect(parseTuiInput("\x1b")).toEqual([{ type: "quit" }]);
  });

  test("未识别字节被忽略", () => {
    expect(parseTuiInput("abc\x1b[Z")).toEqual([]);
  });
});

describe("显示宽度与截断", () => {
  test("宽字符计两列", () => {
    expect(displayWidth("ab")).toBe(2);
    expect(displayWidth("组main")).toBe(6);
    expect(displayWidth("●│")).toBe(2);
  });

  test("按列截断且不在宽字符中间断开", () => {
    expect(truncateToWidth("abcdef", 3)).toBe("abc");
    expect(truncateToWidth("ab组cd", 4)).toBe("ab组");
    expect(truncateToWidth("ab组cd", 3)).toBe("ab");
  });
});

describe("composeGraphFrame", () => {
  test("首行固定头部、末行固定提示、正文按 offset 开窗", () => {
    const body = ["l1", "l2", "l3", "l4", "l5", "l6"];
    const frame = composeGraphFrame({ header: "H", hint: "F", body, offset: 2, rows: 5, cols: 80 });
    expect(frame).toEqual(["H", "l3", "l4", "l5", "F"]);
  });

  test("正文不足时补空行且帧行数恒等于 rows", () => {
    const frame = composeGraphFrame({ header: "H", hint: "F", body: ["l1"], offset: 0, rows: 6, cols: 80 });
    expect(frame).toEqual(["H", "l1", "", "", "", "F"]);
  });

  test("超宽行按终端列数截断", () => {
    const frame = composeGraphFrame({ header: "H", hint: "F", body: ["组".repeat(10)], offset: 0, rows: 3, cols: 5 });
    expect(frame[1]).toBe("组".repeat(2));
  });
});

describe("runGraphTui", () => {
  test("进入备用屏幕渲染内容，q 退出并恢复终端", async () => {
    const { input, output, written } = fakeTty();
    const finished = runGraphTui({
      load: async () => ({ header: "分组：main", body: ["● a/op-1"] }),
      hint: "q 退出",
      refreshMs: 1000,
      input,
      output,
    });
    await waitFor(() => written().includes("● a/op-1"));
    input.write("q");
    await finished;
    const text = written();
    expect(text.startsWith("\x1b[?1049h")).toBe(true);
    expect(text.endsWith("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l")).toBe(true);
    expect(text).toContain("分组：main");
  });

  test("内容未变化的轮询不产生任何写入（双缓存差异刷新）", async () => {
    const { input, output } = fakeTty();
    let writes = 0;
    output.on("data", () => {
      writes += 1;
    });
    const finished = runGraphTui({
      load: async () => ({ header: "H", body: ["l1", "l2"] }),
      hint: "F",
      refreshMs: 10,
      input,
      output,
    });
    await waitFor(() => writes > 0);
    await waitFor(() => writes >= 2); // 进入序列 + 首帧
    const settled = writes;
    await new Promise((resolve) => setTimeout(resolve, 55));
    expect(writes).toBe(settled);
    input.write("q");
    await finished;
  });

  test("轮询拉取到新内容后更新画面", async () => {
    const { input, output, written } = fakeTty();
    let version = 1;
    const finished = runGraphTui({
      load: async () => ({ header: "H", body: [`v${version}`] }),
      hint: "F",
      refreshMs: 10,
      input,
      output,
    });
    await waitFor(() => written().includes("v1"));
    version = 2;
    await waitFor(() => written().includes("v2"));
    input.write("q");
    await finished;
  });

  test("滚动键移动可见窗口并夹紧在正文范围", async () => {
    const { input, output, written } = fakeTty(6, 80);
    const body = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
    const finished = runGraphTui({
      load: async () => ({ header: "H", body }),
      hint: "F",
      refreshMs: 1000,
      input,
      output,
    });
    await waitFor(() => written().includes("l1"));
    input.write("G"); // 跳到底部：正文窗口 4 行，显示 l7..l10
    await waitFor(() => written().includes("l10"));
    expect(written()).toContain("l7");
    input.write("j"); // 已在底部，夹紧不动
    input.write("\x1b[5~"); // 上翻一页回到顶部
    await waitFor(() => written().includes("\x1b[2;1Hl1"));
    input.write("q");
    await finished;
  });

  test("load 抛错时以错误退出并恢复终端", async () => {
    const { input, output, written } = fakeTty();
    const failure = new Error("daemon 断开");
    const finished = runGraphTui({
      load: async () => {
        throw failure;
      },
      hint: "F",
      refreshMs: 10,
      input,
      output,
    });
    await expect(finished).rejects.toBe(failure);
    expect(written()).toContain("\x1b[?1049l");
  });
});
