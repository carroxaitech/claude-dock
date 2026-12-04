import { expect, test } from "bun:test";
import { KeySpecSchema } from "@claudedock/shared";
import { InputHandler, keySequence } from "../src/session/input";

test("P18-S3：按键序列（xterm 约定）—— 修饰键、功能键、控制字符", () => {
  // 旧格式（具名字符串）兼容
  expect(keySequence("up")).toBe("\x1b[A");
  expect(keySequence("up", true)).toBe("\x1bOA");
  expect(keySequence("shift_tab")).toBe("\x1b[Z");
  expect(keySequence("ctrl_c")).toBe("\x03");
  // 方向键 / Home / End 带修饰
  expect(keySequence({ key: "up", shift: true })).toBe("\x1b[1;2A");
  expect(keySequence({ key: "left", ctrl: true })).toBe("\x1b[1;5D");
  expect(keySequence({ key: "right", alt: true })).toBe("\x1b[1;3C");
  expect(keySequence({ key: "home" })).toBe("\x1b[H");
  expect(keySequence({ key: "end", ctrl: true })).toBe("\x1b[1;5F");
  // PgUp / Del / Ins / F 键
  expect(keySequence({ key: "page_up" })).toBe("\x1b[5~");
  expect(keySequence({ key: "delete", ctrl: true })).toBe("\x1b[3;5~");
  expect(keySequence({ key: "insert" })).toBe("\x1b[2~");
  expect(keySequence({ key: "f1" })).toBe("\x1bOP");
  expect(keySequence({ key: "f4", shift: true })).toBe("\x1b[1;2S");
  expect(keySequence({ key: "f5" })).toBe("\x1b[15~");
  expect(keySequence({ key: "f12", ctrl: true })).toBe("\x1b[24;5~");
  // Tab / Enter / Esc / Backspace / Space
  expect(keySequence({ key: "tab", shift: true })).toBe("\x1b[Z");
  expect(keySequence({ key: "enter", alt: true })).toBe("\x1b\r");
  expect(keySequence({ key: "backspace", ctrl: true })).toBe("\x08");
  expect(keySequence({ key: "space", ctrl: true })).toBe("\x00");
  // 字符：Ctrl+字母 → 控制字符；Shift+字母 → 大写；Alt → ESC 前缀
  expect(keySequence({ key: "c", ctrl: true })).toBe("\x03");
  expect(keySequence({ key: "O", ctrl: true })).toBe("\x0f");
  expect(keySequence({ key: "a", shift: true })).toBe("A");
  expect(keySequence({ key: "v", alt: true })).toBe("\x1bv");
  expect(keySequence({ key: "[", ctrl: true })).toBe("\x1b");
  expect(keySequence({ key: "s" })).toBe("s");
  expect(keySequence({ key: "7" })).toBe("7");
  expect(keySequence({ key: "~" })).toBe("~");
});

test("P18-S3：KeySpec 校验——只接受单个可打印 ASCII 字符或具名按键", () => {
  expect(KeySpecSchema.safeParse({ key: "a", ctrl: true }).success).toBe(true);
  expect(KeySpecSchema.safeParse({ key: "f12" }).success).toBe(true);
  expect(KeySpecSchema.safeParse("delete").success).toBe(true);
  expect(KeySpecSchema.safeParse({ key: "ab" }).success).toBe(false);
  expect(KeySpecSchema.safeParse({ key: "\x03" }).success).toBe(false);
  expect(KeySpecSchema.safeParse({ key: "中" }).success).toBe(false);
});

test("P18-S3：只输入不回车（submit=false），不登记为手机提问", async () => {
  const out: string[] = [];
  const h = new InputHandler({ write: (s) => out.push(s), submitDelayMs: 1 });
  await h.handleText("hello", false);
  expect(out).toEqual(["hello"]);
  expect(h.phoneTexts).toEqual([]);
  await h.handleText("a\nb", false);
  expect(out[1]).toBe("\x1b[200~a\nb\x1b[201~");
  await h.handleText("go");
  expect(out.slice(2)).toEqual(["go", "\r"]);
  expect(h.phoneTexts).toEqual(["go"]);
});
