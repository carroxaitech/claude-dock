import { test, expect, afterAll } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { validateCwd } from "../src/daemon/launcher";
import { InputHandler, KEY_SEQUENCES, keySequence } from "../src/session/input";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

test("validateCwd：不存在/非目录/范围外 bad_cwd，范围内与 allowAnyDir 通过", () => {
  const root = tmpDir("launcher"); dirs.push(root);
  const inside = join(root, "proj");
  const sub = join(inside, "sub");
  mkdirSync(sub, { recursive: true });
  const file = join(root, "f.txt");
  Bun.write(file, "x");
  expect(validateCwd(join(root, "nope"), [inside], false).ok).toBe(false);
  expect(validateCwd(file, [inside], true).ok).toBe(false);
  expect(validateCwd(sub, [inside], false)).toEqual({ ok: true, cwd: sub });
  expect(validateCwd(inside, [inside], false).ok).toBe(true);
  expect(validateCwd(root, [inside], false).ok).toBe(false);
  expect(validateCwd(root, [inside], true).ok).toBe(true);
  const bad = validateCwd(root, [inside], false);
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.code).toBe("bad_cwd");
  // 前缀陷阱：proj2 不在 proj 内
  const proj2 = join(root, "proj2");
  mkdirSync(proj2, { recursive: true });
  expect(validateCwd(proj2, [inside], false).ok).toBe(false);
});

test("InputHandler 第一版：text 写入+80ms 后回车并登记，keys 映射", async () => {
  const writes: string[] = [];
  const h = new InputHandler({ write: (s) => writes.push(s), submitDelayMs: 10 });
  await h.handleText("hello");
  expect(writes).toEqual(["hello", "\r"]);
  expect(h.phoneTexts).toEqual(["hello"]);
  h.handleKeys(["2", "enter"]);
  expect(writes).toEqual(["hello", "\r", "2", "\r"]);
  expect(keySequence("up")).toBe("\x1b[A");
  expect(keySequence("shift_tab")).toBe("\x1b[Z");
  expect(keySequence("ctrl_c")).toBe("\x03");
  expect(KEY_SEQUENCES.space).toBe(" ");
});

test("InputHandler P10-S3：/ 不追加回车、多行括号粘贴、应用光标键", async () => {
  const writes: string[] = [];
  const h = new InputHandler({ write: (s) => writes.push(s), submitDelayMs: 10 });
  await h.handleText("/");
  expect(writes).toEqual(["/"]);
  await h.handleText("one\ntwo");
  expect(writes).toEqual(["/", "\x1b[200~one\ntwo\x1b[201~", "\r"]);
  // 停止按钮 = esc（P1-S7 实测 Esc 有效）
  const esc: string[] = [];
  const he = new InputHandler({ write: (s) => esc.push(s), submitDelayMs: 1 });
  he.handleKeys(["esc"]);
  expect(esc).toEqual(["\x1b"]);
  // 应用光标键模式下方向键用 \x1bO 前缀
  const app: string[] = [];
  const ha = new InputHandler({ write: (s) => app.push(s), getApplicationCursorKeys: () => true });
  ha.handleKeys(["up", "down", "left", "right", "enter"]);
  expect(app).toEqual(["\x1bOA", "\x1bOB", "\x1bOD", "\x1bOC", "\r"]);
  expect(keySequence("up", true)).toBe("\x1bOA");
  expect(keySequence("enter", true)).toBe("\r");
});
