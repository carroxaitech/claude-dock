import { expect, test } from "bun:test";
import { CLEAR_SCREEN, qrModules, renderQr, showQrInConsole, switchConsoleFontForQr } from "../src/qr";

const URL = `https://claude-dock.example.com/#t=${"a".repeat(64)}&k=${"B".repeat(43)}`;

/** 把 renderQr 的输出（"▀" + 前景/背景色）还原成模块矩阵 */
function decode(text: string): boolean[][] {
  const rows: boolean[][] = [];
  for (const line of text.split("\n")) {
    let fg = 97, bg = 107;
    const top: boolean[] = [], bottom: boolean[] = [];
    const re = /\x1b\[(\d+)(?:;(\d+))?m|▀/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) {
      if (m[0] === "▀") { top.push(fg === 30); bottom.push(bg === 40); continue; }
      const a = Number(m[1]); const b = m[2] !== undefined ? Number(m[2]) : undefined;
      if (a === 0) continue;
      fg = a; if (b !== undefined) bg = b;
    }
    rows.push(top, bottom);
  }
  return rows;
}

test("P17：控制台二维码逐格还原后与二维码矩阵一致（含 4 格留白），只用 ▀ 与颜色", async () => {
  const text = await renderQr(URL, 4);
  expect(text.replace(/\x1b\[[\d;]*m/g, "").replace(/\n/g, "")).toMatch(/^▀+$/);
  const { size, dark } = await qrModules(URL);
  const grid = decode(text);
  const width = size + 8;
  expect(grid[0]!.length).toBe(width);
  for (let y = 0; y < size + 8; y++) {
    for (let x = 0; x < width; x++) {
      expect(grid[y]![x]).toBe(dark(x - 4, y - 4));
    }
  }
  // 高度减半：(size+8)/2 行，默认 30 行的 cmd 窗口放得下
  expect(text.split("\n").length).toBeLessThanOrEqual(30);
});

test("P17：非控制台环境（测试、管道）中换字体调用安全返回 null；非交互显示不清屏", async () => {
  expect(() => switchConsoleFontForQr()).not.toThrow();
  const out: string[] = [];
  await showQrInConsole(URL, (s) => out.push(s), null);
  expect(out.join("")).toContain("▀");
  expect(out).not.toContain(CLEAR_SCREEN);
});
