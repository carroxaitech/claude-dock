import { z } from "zod";

/** 具名按键（P18-S3 增加 insert、delete、f1–f12） */
export const KeyNameSchema = z.enum([
  "up", "down", "left", "right", "enter", "esc", "tab", "shift_tab", "space", "backspace",
  "ctrl_c", "page_up", "page_down", "home", "end", "insert", "delete",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
]);
export type KeyName = z.infer<typeof KeyNameSchema>;

/** 单个可打印 ASCII 字符（字母、数字、符号），用于电脑键盘面板 */
export const KeyCharSchema = z.string().regex(/^[\x20-\x7e]$/);

/**
 * 一次按键（P18-S3，手机端电脑键盘）：具名按键或单个字符，可带 Ctrl / Alt / Shift 修饰。
 * 也可以直接写具名按键字符串（旧格式，兼容）。
 */
export const KeySpecSchema = z.union([
  KeyNameSchema,
  z.object({
    key: z.union([KeyNameSchema, KeyCharSchema]),
    ctrl: z.boolean().optional(),
    alt: z.boolean().optional(),
    shift: z.boolean().optional(),
  }),
]);
export type KeySpec = z.infer<typeof KeySpecSchema>;
