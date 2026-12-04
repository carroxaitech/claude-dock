/**
 * 访问二维码在控制台中绘制（P17）。
 *
 * 问题：中文代码页的 cmd 默认使用中文字体（如新宋体），"▀▄█"等方块字符被画成双宽或带纹理的方框，二维码无法扫描。
 * 做法：绘制前用控制台接口把当前窗口的字体临时换成 Consolas（方块字符为单宽实心），扫码后恢复原字体并清屏。
 * 在 Windows Terminal 等已使用等宽西文字体的终端中，换字体调用不产生影响，二维码本来就能正常显示。
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

const SOLID_FONTS = /^(Consolas|Lucida Console|Cascadia (Mono|Code)|Courier New)/i;

/** 生成二维码模块矩阵（纠错等级 L，使尺寸最小） */
export async function qrModules(url: string): Promise<{ size: number; dark: (x: number, y: number) => boolean }> {
  const QRCode = (await import("qrcode")).default;
  const qr = QRCode.create(url, { errorCorrectionLevel: "L" });
  const size = qr.modules.size;
  const data = qr.modules.data as ArrayLike<number | boolean>;
  return { size, dark: (x, y) => x >= 0 && y >= 0 && x < size && y < size && !!data[y * size + x] };
}

/**
 * 用"▀"加前景/背景色绘制：每个字符上半格是一行模块、下半格是下一行模块，高度减半。
 * 四周留 margin 个模块的空白（扫码需要）；白色用亮白（97/107）以提高对比度。
 */
export async function renderQr(url: string, margin = 4): Promise<string> {
  const { size, dark } = await qrModules(url);
  const lines: string[] = [];
  for (let y = -margin; y < size + margin; y += 2) {
    let line = "";
    let lastFg = -1, lastBg = -1;
    for (let x = -margin; x < size + margin; x++) {
      const fg = dark(x, y) ? 30 : 97;
      const bg = dark(x, y + 1) ? 40 : 107;
      if (fg !== lastFg || bg !== lastBg) { line += `\x1b[${fg};${bg}m`; lastFg = fg; lastBg = bg; }
      line += "▀";
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}

interface ConsoleApi {
  GetStdHandle: (n: number) => unknown;
  GetCurrentConsoleFontEx: (h: unknown, max: number, p: unknown) => number;
  SetCurrentConsoleFontEx: (h: unknown, max: number, p: unknown) => number;
  GetConsoleOutputCP: () => number;
  SetConsoleOutputCP: (cp: number) => number;
}
let api: ConsoleApi | null | undefined;
function consoleApi(): ConsoleApi | null {
  if (api !== undefined) return api;
  if (process.platform !== "win32") return (api = null);
  try {
    const lib = dlopen("kernel32.dll", {
      GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
      GetCurrentConsoleFontEx: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      SetCurrentConsoleFontEx: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      GetConsoleOutputCP: { args: [], returns: FFIType.u32 },
      SetConsoleOutputCP: { args: [FFIType.u32], returns: FFIType.i32 },
    });
    api = lib.symbols as unknown as ConsoleApi;
  } catch { api = null; }
  return api;
}

// CONSOLE_FONT_INFOEX：cbSize(4) nFont(4) dwFontSize(X,Y 各 2) FontFamily(4) FontWeight(4) FaceName(WCHAR[32]) = 84 字节
const FONT_INFO_SIZE = 84;
function faceName(buf: Uint8Array): string {
  const u16 = new Uint16Array(buf.buffer, buf.byteOffset + 20, 32);
  let s = "";
  for (const c of u16) { if (!c) break; s += String.fromCharCode(c); }
  return s;
}
function readFont(a: ConsoleApi, h: unknown): Uint8Array | null {
  const buf = new Uint8Array(FONT_INFO_SIZE);
  new DataView(buf.buffer).setUint32(0, FONT_INFO_SIZE, true);
  return a.GetCurrentConsoleFontEx(h, 0, ptr(buf)) ? buf : null;
}
function solidFontInfo(from: Uint8Array): Uint8Array {
  const buf = new Uint8Array(FONT_INFO_SIZE);
  const dv = new DataView(buf.buffer);
  const src = new DataView(from.buffer, from.byteOffset, FONT_INFO_SIZE);
  dv.setUint32(0, FONT_INFO_SIZE, true);
  dv.setUint32(4, 0, true);
  dv.setInt16(8, 0, true);                                 // 宽度由系统按高度决定
  dv.setInt16(10, src.getInt16(10, true) || 16, true);     // 保持原字号高度
  dv.setUint32(12, 54, true);                              // FF_MODERN | TrueType
  dv.setUint32(16, 400, true);                             // FW_NORMAL
  const name = "Consolas";
  for (let i = 0; i < name.length; i++) dv.setUint16(20 + i * 2, name.charCodeAt(i), true);
  return buf;
}

/**
 * 临时把控制台字体换成方块字符为单宽实心的字体。返回恢复函数；
 * 不在 Windows 控制台中（管道、测试）或调用失败时返回 null，此时直接绘制即可。
 */
export function switchConsoleFontForQr(): (() => void) | null {
  const a = consoleApi();
  if (!a || !process.stdout.isTTY) return null;
  try {
    const h = a.GetStdHandle(-11);
    const saved = readFont(a, h);
    if (!saved) return null;
    if (SOLID_FONTS.test(faceName(saved))) return () => {};   // 已经是合适的字体
    const savedCp = a.GetConsoleOutputCP();
    let cpChanged = false;
    const target = solidFontInfo(saved);
    a.SetCurrentConsoleFontEx(h, 0, ptr(target));
    let now = readFont(a, h);
    if (!now || !SOLID_FONTS.test(faceName(now))) {
      // 中文代码页下控制台可能拒绝西文字体：临时切到 UTF-8 代码页再试
      if (savedCp !== 65001 && a.SetConsoleOutputCP(65001)) cpChanged = true;
      a.SetCurrentConsoleFontEx(h, 0, ptr(target));
      now = readFont(a, h);
    }
    const restore = () => {
      try {
        if (cpChanged) a.SetConsoleOutputCP(savedCp);
        a.SetCurrentConsoleFontEx(h, 0, ptr(saved));
      } catch { /* ignore */ }
    };
    if (!now || !SOLID_FONTS.test(faceName(now))) { restore(); return null; }
    return restore;
  } catch { return null; }
}

/** 当前控制台字体名（诊断用）；不在控制台中返回 null */
export function consoleFontName(): string | null {
  const a = consoleApi();
  if (!a) return null;
  try { const f = readFont(a, a.GetStdHandle(-11)); return f ? faceName(f) : null; } catch { return null; }
}

export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

/**
 * 在控制台中显示访问二维码：换字体 → 绘制 → 等用户按回车 → 恢复字体并清屏。
 * waitEnter 为 null（非交互）时只绘制、不换字体。
 */
export async function showQrInConsole(url: string, out: (s: string) => void, waitEnter: ((prompt: string) => Promise<unknown>) | null): Promise<void> {
  const qr = await renderQr(url);
  const restore = waitEnter ? switchConsoleFontForQr() : null;
  try {
    if (restore) out(CLEAR_SCREEN);
    out(qr);
    if (waitEnter) {
      // 换成西文字体期间中文可能显示为方框，提示用英文
      await waitEnter("Scan the QR code with your phone, then press Enter to continue... ");
    }
  } finally {
    if (restore) { restore(); out(CLEAR_SCREEN); }
  }
}
