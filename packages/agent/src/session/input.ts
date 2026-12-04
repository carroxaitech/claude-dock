import type { KeyName, KeySpec } from "@claudedock/shared";

/** 按键 → 终端序列（方向键在应用光标键模式下用 \x1bO 前缀，沿用旧项目语义） */
export const KEY_SEQUENCES: Record<KeyName, string> = {
  up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D",
  enter: "\r", esc: "\x1b", tab: "\t", shift_tab: "\x1b[Z", space: " ", backspace: "\x7f",
  ctrl_c: "\x03", page_up: "\x1b[5~", page_down: "\x1b[6~", home: "\x1b[H", end: "\x1b[F",
  insert: "\x1b[2~", delete: "\x1b[3~",
  f1: "\x1bOP", f2: "\x1bOQ", f3: "\x1bOR", f4: "\x1bOS",
  f5: "\x1b[15~", f6: "\x1b[17~", f7: "\x1b[18~", f8: "\x1b[19~", f9: "\x1b[20~", f10: "\x1b[21~", f11: "\x1b[23~", f12: "\x1b[24~",
  "0": "0", "1": "1", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7", "8": "8", "9": "9",
};

const ARROW_FINAL: Record<string, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
const TILDE_CODE: Record<string, number> = { insert: 2, delete: 3, page_up: 5, page_down: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
const SS3_F: Record<string, string> = { f1: "P", f2: "Q", f3: "R", f4: "S" };
const CTRL_SYMBOL: Record<string, string> = { "@": "\x00", " ": "\x00", "[": "\x1b", "\\": "\x1c", "]": "\x1d", "^": "\x1e", "_": "\x1f", "?": "\x7f" };

/**
 * 一次按键 → 终端输入序列（xterm 约定，P18-S3）：
 * - 修饰参数 m = 1 + Shift(1) + Alt(2) + Ctrl(4)，用于方向键、Home/End、F1–F12、PgUp/PgDn、Ins/Del；
 * - Ctrl+字母 → 控制字符；Alt+任意键 → 前缀 ESC；Shift+字母 → 大写；Shift+Tab → \x1b[Z。
 */
export function keySequence(spec: KeySpec, applicationCursor = false): string {
  const s = typeof spec === "string" ? { key: spec } : spec;
  const key = s.key;
  const ctrl = !!("ctrl" in s && s.ctrl), alt = !!("alt" in s && s.alt), shift = !!("shift" in s && s.shift);
  const m = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);

  if (key in ARROW_FINAL) {
    const f = ARROW_FINAL[key]!;
    if (m === 1) return (key === "home" || key === "end") ? `\x1b[${f}` : `${applicationCursor ? "\x1bO" : "\x1b["}${f}`;
    return `\x1b[1;${m}${f}`;
  }
  if (key in TILDE_CODE) return m === 1 ? `\x1b[${TILDE_CODE[key]}~` : `\x1b[${TILDE_CODE[key]};${m}~`;
  if (key in SS3_F) return m === 1 ? `\x1bO${SS3_F[key]}` : `\x1b[1;${m}${SS3_F[key]}`;

  const altPrefix = alt ? "\x1b" : "";
  switch (key) {
    case "tab": return shift ? "\x1b[Z" : `${altPrefix}\t`;
    case "shift_tab": return "\x1b[Z";
    case "enter": return `${altPrefix}\r`;
    case "esc": return `${altPrefix}\x1b`;
    case "backspace": return ctrl ? "\x08" : `${altPrefix}\x7f`;
    case "ctrl_c": return "\x03";
    case "space": return ctrl ? "\x00" : `${altPrefix} `;
    default: break;
  }
  // 单个字符（含具名数字 0–9）
  let ch = key.length === 1 ? key : "";
  if (!ch) return "";
  if (shift && /[a-z]/.test(ch)) ch = ch.toUpperCase();
  if (ctrl) {
    if (/[a-z]/i.test(ch)) ch = String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);
    else if (ch in CTRL_SYMBOL) ch = CTRL_SYMBOL[ch]!;
  }
  return `${altPrefix}${ch}`;
}

export interface InputHandlerOptions {
  write: (s: string) => void;
  submitDelayMs?: number;
  getApplicationCursorKeys?: () => boolean;
}

/** 手机输入（P10-S3 完整版）：pc_typing 由宿主在调用前判定；此处处理 / 特例与多行括号粘贴 */
export class InputHandler {
  private writeFn: (s: string) => void;
  private submitDelayMs: number;
  private getApp: () => boolean;
  /** 手机发出的文字队列（供 P8 origin 判定） */
  readonly phoneTexts: string[] = [];

  constructor(opts: InputHandlerOptions) {
    this.writeFn = opts.write;
    this.submitDelayMs = opts.submitDelayMs ?? 80;
    this.getApp = opts.getApplicationCursorKeys ?? (() => false);
  }

  /** submit=false：只把文字送进终端、不回车（键盘面板的输入法页，P18-S3） */
  async handleText(text: string, submit = true): Promise<void> {
    if (!submit) {
      this.writeFn(text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text);
      return;
    }
    this.phoneTexts.push(text);
    if (this.phoneTexts.length > 50) this.phoneTexts.splice(0, this.phoneTexts.length - 50);
    // 只输入 "/" 时不追加回车：Claude 的命令补全列表出现在终端面板里
    if (text === "/") { this.writeFn("/"); return; }
    // 多行用括号粘贴写入（P1-S7 已验证多行可用）
    this.writeFn(text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text);
    await Bun.sleep(this.submitDelayMs);
    this.writeFn("\r");
  }

  handleKeys(keys: KeySpec[]): void {
    const app = this.getApp();
    for (const k of keys) this.writeFn(keySequence(k, app));
  }
}
