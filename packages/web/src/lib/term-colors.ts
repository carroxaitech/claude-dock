/**
 * P18-S9：手机终端画面随页面主题。屏幕模型送来的是深色终端的颜色（Claude 按深色主题输出）；
 * 页面为浅色时把每个颜色的亮度反转（色相、饱和度不变）：白字变深字、深色底变浅灰底、橙色仍是橙色（略深），
 * 默认前景/背景直接换成页面的文字色/背景色。深色页面原样使用。
 */

/** 屏幕模型的默认颜色（agent screen-model.ts：未设置颜色的单元格） */
export const TERM_DEFAULT_FG = "#e8eaed";
export const TERM_DEFAULT_BG = "#090c12";

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function toHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** 亮度反转（HSL 的 L → 1-L），色相与饱和度保持 */
export function invertLightness(hex: string): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const [r, g, b] = rgb.map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0, s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const L = 1 - l;
  if (s === 0) return toHex(L * 255, L * 255, L * 255);
  const q = L < 0.5 ? L * (1 + s) : L + s - L * s;
  const p = 2 * L - q;
  const hue = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return toHex(hue(h + 1 / 3) * 255, hue(h) * 255, hue(h - 1 / 3) * 255);
}

export interface TermTheme { light: boolean; pageBg: string; pageFg: string }

const cache = new Map<string, string>();
/** 把屏幕模型的颜色换成当前主题下的颜色 */
export function themeColor(hex: string, kind: "fg" | "bg", theme: TermTheme): string {
  if (!theme.light) return hex;
  const h = hex.toLowerCase();
  if (kind === "bg" && h === TERM_DEFAULT_BG) return theme.pageBg;
  if (kind === "fg" && h === TERM_DEFAULT_FG) return theme.pageFg;
  let v = cache.get(h);
  if (!v) { v = invertLightness(h); if (cache.size > 2000) cache.clear(); cache.set(h, v); }
  return v;
}
