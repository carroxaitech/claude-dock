// 生成 PWA 图标：深色底 + 白色 CD 字母块（简单几何）。用法：bun tools/icons/make-icons.ts
import { PNG } from "pngjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(SRC, "packages", "web", "public", "icons");
mkdirSync(OUT, { recursive: true });

// 5x7 点阵字形 C / D
const C = ["01110", "10001", "10000", "10000", "10000", "10001", "01110"];
const D = ["11110", "10001", "10001", "10001", "10001", "10001", "11110"];

function make(size: number): Buffer {
  const png = new PNG({ width: size, height: size });
  const bg = [17, 24, 39, 255]; const fg = [125, 255, 162, 255];
  // 两字母横排：每字 5 列，间距 1 列，总宽 11 列
  const cell = Math.floor(size / 14);
  const x0 = Math.floor((size - 11 * cell) / 2);
  const y0 = Math.floor((size - 7 * cell) / 2);
  const glyphs = [C, D];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let on = false;
    const gx = Math.floor((x - x0) / cell); const gy = Math.floor((y - y0) / cell);
    if (gy >= 0 && gy < 7 && gx >= 0 && gx < 11) {
      const gi = gx < 5 ? 0 : gx === 5 ? -1 : 1;
      const col = gx < 5 ? gx : gx - 6;
      if (gi >= 0 && glyphs[gi]![gy]![col] === "1") on = true;
    }
    const i = (y * size + x) * 4;
    const c = on ? fg : bg;
    png.data[i] = c[0]!; png.data[i + 1] = c[1]!; png.data[i + 2] = c[2]!; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

for (const size of [192, 512]) {
  writeFileSync(join(OUT, `icon-${size}.png`), make(size));
  console.log(`icon-${size}.png ok`);
}
