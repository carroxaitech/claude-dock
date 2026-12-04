import type { KeyName, KeySpec } from "@claudedock/shared";

/** 修饰键状态（电脑键盘页） */
export interface Mods { ctrl: boolean; shift: boolean; alt: boolean }
export const NO_MODS: Mods = { ctrl: false, shift: false, alt: false };

/** 纯函数：按当前修饰键生成一次按键；Shift 对符号键选上档字符（不再带 shift 标记），对字母与具名键作为修饰 */
export function buildKeySpec(key: KeyName | string, mods: Mods, shifted?: string): KeySpec {
  const useShifted = mods.shift && shifted !== undefined;
  const k = useShifted ? shifted! : key;
  const spec: { key: string; ctrl?: boolean; alt?: boolean; shift?: boolean } = { key: k };
  if (mods.ctrl) spec.ctrl = true;
  if (mods.alt) spec.alt = true;
  if (mods.shift && !useShifted) spec.shift = true;
  return spec as KeySpec;
}

/**
 * 纯函数：按完一个普通键后的修饰键状态。
 * 组合键模式：修饰键保持按下，直到再次点击它；普通模式：按完一个键自动松开（一次性）。
 */
export function modsAfterKey(mods: Mods, comboMode: boolean): Mods {
  return comboMode ? mods : { ...NO_MODS };
}

export interface Shortcut { label: string; hint: string; spec: KeySpec }

/** 快捷键页：Claude 终端里常用的键（只发给该会话的终端，不控制整台电脑） */
// 每行 5 个（P18-S10）：常用控制键 / 方向键与退格 / 组合键 / 翻页与答复 / 选项
export const SHORTCUTS: Shortcut[] = [
  { label: "Esc", hint: "取消 / 中断", spec: "esc" },
  { label: "Ctrl+C", hint: "中断 / 退出", spec: "ctrl_c" },
  { label: "Shift+Tab", hint: "切换模式", spec: "shift_tab" },
  { label: "Tab", hint: "补全", spec: "tab" },
  { label: "Enter", hint: "确认", spec: "enter" },
  { label: "↑", hint: "上", spec: "up" },
  { label: "↓", hint: "下", spec: "down" },
  { label: "←", hint: "左", spec: "left" },
  { label: "→", hint: "右", spec: "right" },
  { label: "⌫", hint: "退格", spec: "backspace" },
  { label: "Space", hint: "空格", spec: "space" },
  { label: "Ctrl+O", hint: "展开详情", spec: { key: "o", ctrl: true } },
  { label: "Ctrl+R", hint: "搜索历史", spec: { key: "r", ctrl: true } },
  { label: "Ctrl+L", hint: "重绘屏幕", spec: { key: "l", ctrl: true } },
  { label: "Ctrl+D", hint: "退出", spec: { key: "d", ctrl: true } },
  { label: "PgUp", hint: "上翻", spec: "page_up" },
  { label: "PgDn", hint: "下翻", spec: "page_down" },
  { label: "y", hint: "是", spec: { key: "y" } },
  { label: "n", hint: "否", spec: { key: "n" } },
  { label: "1", hint: "选项 1", spec: "1" },
  { label: "2", hint: "选项 2", spec: "2" },
  { label: "3", hint: "选项 3", spec: "3" },
];

export interface PcKey { label: string; key: KeyName | string; shifted?: string; wide?: number }

/** 电脑键盘第 1 页：数字与字母 */
export const PC_PAGE_1: PcKey[][] = [
  "1234567890".split("").map((c) => ({ label: c, key: c })),
  "qwertyuiop".split("").map((c) => ({ label: c.toUpperCase(), key: c })),
  [...("asdfghjkl".split("").map((c) => ({ label: c.toUpperCase(), key: c }))), { label: "⌫", key: "backspace" }],
  [...("zxcvbnm".split("").map((c) => ({ label: c.toUpperCase(), key: c }))), { label: "Space", key: "space", wide: 2 }, { label: "Enter", key: "enter", wide: 2 }],
];

/** 电脑键盘第 2 页：符号、功能键、编辑与方向键 */
export const PC_PAGE_2: PcKey[][] = [
  [
    { label: "- _", key: "-", shifted: "_" }, { label: "= +", key: "=", shifted: "+" }, { label: "[ {", key: "[", shifted: "{" },
    { label: "] }", key: "]", shifted: "}" }, { label: "\\ |", key: "\\", shifted: "|" }, { label: "; :", key: ";", shifted: ":" },
    { label: "' \"", key: "'", shifted: "\"" }, { label: ", <", key: ",", shifted: "<" }, { label: ". >", key: ".", shifted: ">" },
    { label: "/ ?", key: "/", shifted: "?" },
  ],
  [
    { label: "F1", key: "f1" }, { label: "F2", key: "f2" }, { label: "F3", key: "f3" }, { label: "F4", key: "f4" },
    { label: "Esc", key: "esc" }, { label: "Tab", key: "tab" }, { label: "` ~", key: "`", shifted: "~" },
    { label: "Ins", key: "insert" }, { label: "Home", key: "home" }, { label: "PgUp", key: "page_up" },
  ],
  [
    { label: "F5", key: "f5" }, { label: "F6", key: "f6" }, { label: "F7", key: "f7" }, { label: "F8", key: "f8" },
    { label: "Del", key: "delete" }, { label: "End", key: "end" }, { label: "PgDn", key: "page_down" },
    { label: "", key: "" }, { label: "▲", key: "up" }, { label: "", key: "" },
  ],
  [
    { label: "F9", key: "f9" }, { label: "F10", key: "f10" }, { label: "F11", key: "f11" }, { label: "F12", key: "f12" },
    { label: "", key: "" }, { label: "", key: "" }, { label: "", key: "" },
    { label: "◀", key: "left" }, { label: "▼", key: "down" }, { label: "▶", key: "right" },
  ],
];
