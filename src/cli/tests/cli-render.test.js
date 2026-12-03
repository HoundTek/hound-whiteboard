/**
 * @file CLI 渲染出图端到端测试
 * @description 验证 render 的取景尺寸、PNG/JPEG/WebP 输出、透明背景、stdout 与错误路径。
 * @author Zhou Chenyu
 */

import fs from "node:fs/promises";
import path from "node:path";
import { jest } from "@jest/globals";
import { createCanvas, loadImage } from "@napi-rs/canvas";

import {
  runCli,
  runCliBuffer,
  runCliJson,
  setupCliTestEnv,
  startTestDaemon,
  tempBoardDir,
} from "./cli-test-helper.js";

setupCliTestEnv();

/**
 * 统计图片中非白像素数量
 * @param {string} file - 图片路径
 * @param {number} width - 画布宽度
 * @param {number} height - 画布高度
 * @returns {Promise<number>} 非白像素数量
 */
async function countInkPixels(file, width, height) {
  const image = await loadImage(file);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] !== 255 || data[index + 1] !== 255 || data[index + 2] !== 255) {
      count++;
    }
  }
  return count;
}

/**
 * 读取图片角像素
 * @param {string} file - 图片路径
 * @returns {Promise<{width: number, height: number, rgba: number[]}>} 尺寸与左上角像素
 */
async function readCornerPixel(file) {
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  return {
    width: image.width,
    height: image.height,
    rgba: [...ctx.getImageData(0, 0, 1, 1).data],
  };
}

describe("CLI 渲染出图", () => {
  jest.setTimeout(90000);

  test("render --rect/--zoom 输出正确尺寸与内容", async () => {
    const { dir, cleanup } = tempBoardDir();
    const out = path.join(dir, "..", "render.png");
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("render-test", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "render-test", "--type", "StrokeObject",
        "--data", '{"points":[{"x":10,"y":10},{"x":80,"y":60},{"x":160,"y":20}]}',
        "--position", "20,20",
      ]);
      await runCli([
        "add", "--daemon", "render-test", "--type", "CircleObject",
        "--data", "{radius: 40}", "--position", "100,100",
      ]);

      const meta = await runCliJson([
        "render", "--daemon", "render-test",
        "--rect", "0,0,200,150", "--zoom", "2", "--out", out,
      ]);
      expect(meta).toMatchObject({
        format: "png",
        width: 400,
        height: 300,
        zoom: 2,
      });
      const image = await readCornerPixel(out);
      expect(image.width).toBe(400);
      expect(image.height).toBe(300);
      expect(await countInkPixels(out, 400, 300)).toBeGreaterThan(100);

      // 小数取景尺寸按 ceil 计算
      const decimal = await runCliJson([
        "render", "--path", dir,
        "--rect", "0.5,0.5,10.2,10.2", "--zoom", "1.5",
        "--out", path.join(dir, "..", "decimal.png"),
      ]);
      expect(decimal.width).toBe(16);
      expect(decimal.height).toBe(16);
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("透明背景、JPEG/WebP 与 stdout 输出", async () => {
    const { dir, cleanup } = tempBoardDir();
    const transparent = path.join(dir, "..", "transparent.png");
    const jpeg = path.join(dir, "..", "render.jpg");
    const webp = path.join(dir, "..", "render.webp");
    let daemon = null;
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      daemon = await startTestDaemon("render-format", dir, { source: "cli" });
      await runCli([
        "add", "--daemon", "render-format", "--type", "CircleObject",
        "--data", "{radius: 20}", "--position", "50,50",
      ]);

      await runCli([
        "render", "--path", dir, "--rect", "0,0,200,150",
        "--out", transparent, "--background", "transparent",
      ]);
      const corner = await readCornerPixel(transparent);
      expect(corner.rgba[3]).toBe(0);

      await runCli([
        "render", "--path", dir, "--rect", "0,0,200,150",
        "--out", jpeg, "--format", "jpeg", "--quality", "80",
      ]);
      const jpegBytes = await fs.readFile(jpeg);
      expect(jpegBytes.subarray(0, 3).toString("hex")).toBe("ffd8ff");

      await runCli([
        "render", "--path", dir, "--rect", "0,0,200,150",
        "--out", webp, "--format", "webp", "--quality", "80",
      ]);
      const webpBytes = await fs.readFile(webp);
      expect(webpBytes.subarray(0, 4).toString()).toBe("RIFF");
      expect(webpBytes.subarray(8, 12).toString()).toBe("WEBP");

      const { stdout } = await runCliBuffer([
        "render", "--path", dir, "--rect", "0,0,200,150", "--out", "-",
      ]);
      expect(stdout.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,200,150",
          "--out", path.join(dir, "..", "bad.jpg"),
          "--format", "jpeg", "--background", "transparent",
        ]),
      ).rejects.toMatchObject({ code: 2 });
    } finally {
      if (daemon) await daemon.close();
      cleanup();
    }
  });

  test("render 错误路径与多区块取景", async () => {
    const { dir, cleanup } = tempBoardDir();
    try {
      await runCli(["create", "--path", dir, "--chunk-width", "800", "--chunk-height", "600"]);
      await runCli([
        "add", "--path", dir, "--autonomous", "--type", "CircleObject",
        "--data", "{radius: 20}", "--position", "50,50",
      ]);
      await runCli([
        "add", "--path", dir, "--autonomous", "--type", "CircleObject",
        "--data", "{radius: 20}", "--position", "1700,50",
      ]);

      const out = path.join(dir, "..", "multi.png");
      const meta = await runCliJson([
        "render", "--path", dir, "--rect", "0,0,2000,200",
        "--zoom", "0.5", "--out", out,
      ]);
      expect(meta.width).toBe(1000);
      expect(meta.height).toBe(100);
      expect(await countInkPixels(out, 1000, 100)).toBeGreaterThan(100);

      await expect(
        runCli(["render", "--out", path.join(dir, "..", "x.png"), "--rect", "0,0,10,10"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli(["render", "--path", dir, "--out", path.join(dir, "..", "x.png")]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli(["render", "--path", dir, "--rect", "0,0,10,10"]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,0,10",
          "--out", path.join(dir, "..", "x.png"),
        ]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,10,10", "--zoom", "0",
          "--out", path.join(dir, "..", "x.png"),
        ]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,9000,10",
          "--out", path.join(dir, "..", "x.png"),
        ]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,10,10",
          "--out", "-", "--json",
        ]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,10,10",
          "--out", path.join(dir, "..", "x.png"), "--format", "gif",
        ]),
      ).rejects.toMatchObject({ code: 2 });
      await expect(
        runCli([
          "render", "--path", dir, "--rect", "0,0,10,10",
          "--out", path.join(dir, "..", "x.webp"),
          "--format", "webp", "--quality", "101",
        ]),
      ).rejects.toMatchObject({ code: 2 });
    } finally {
      cleanup();
    }
  });
});
