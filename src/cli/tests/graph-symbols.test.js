/**
 * @file 历史图终端字形探测测试
 * @description 验证 detectGraphSymbols 的终端识别、版本门槛与 HWB_GRAPH_SYMBOLS 覆盖。
 * @author Frank-Steven
 * SPDX-License-Identifier: MIT
 */

import { detectGraphSymbols } from "../graph-symbols.js";

describe("detectGraphSymbols", () => {
  test("HWB_GRAPH_SYMBOLS 强制覆盖终端探测", () => {
    expect(detectGraphSymbols({ HWB_GRAPH_SYMBOLS: "branch" })).toBe("branch");
    expect(detectGraphSymbols({ HWB_GRAPH_SYMBOLS: "box", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.0" })).toBe("box");
    expect(detectGraphSymbols({ HWB_GRAPH_SYMBOLS: "wat" })).toBe("box");
  });

  test("ghostty 按 TERM_PROGRAM 与版本门槛判定", () => {
    expect(detectGraphSymbols({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.0.0" })).toBe("branch");
    expect(detectGraphSymbols({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.1" })).toBe("branch");
    expect(detectGraphSymbols({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "0.9.9" })).toBe("box");
    expect(detectGraphSymbols({ TERM_PROGRAM: "ghostty" })).toBe("box");
  });

  test("kitty 经 KITTY_WINDOW_ID 或 TERM 兜底识别（无版本来源视为支持）", () => {
    expect(detectGraphSymbols({ TERM_PROGRAM: "kitty", TERM_PROGRAM_VERSION: "0.36.2" })).toBe("branch");
    expect(detectGraphSymbols({ TERM_PROGRAM: "kitty", TERM_PROGRAM_VERSION: "0.36.1" })).toBe("box");
    expect(detectGraphSymbols({ KITTY_WINDOW_ID: "1", TERM: "xterm-kitty" })).toBe("branch");
    expect(detectGraphSymbols({ TERM: "xterm-kitty" })).toBe("branch");
  });

  test("未知终端回退 box", () => {
    expect(detectGraphSymbols({})).toBe("box");
    expect(detectGraphSymbols({ TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.5" })).toBe("box");
    expect(detectGraphSymbols({ TERM_PROGRAM: "tmux", TERM_PROGRAM_VERSION: "3.4" })).toBe("box");
    expect(detectGraphSymbols({ TERM: "xterm-256color" })).toBe("box");
  });
});
