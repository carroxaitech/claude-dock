import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { autostartOff, autostartOn, autostartStatus, buildAutostartContent, readAutostart } from "../src/daemon/autostart";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

test("P11-S3：临时启动目录写入/状态/删除，CRLF 与内容", () => {
  const dir = tmpDir("autostart"); dirs.push(dir);
  expect(autostartStatus({ dir }).enabled).toBe(false);
  const r = autostartOn({ dir, selfCmd: ["C:\\apps\\claudedock.exe"] });
  expect(r.path).toBe(join(dir, "ClaudeDock.cmd"));
  expect(existsSync(r.path)).toBe(true);
  const raw = readFileSync(r.path, "utf8");
  expect(raw).toBe('@echo off\r\n"C:\\apps\\claudedock.exe" daemon --spawn-hidden\r\n');
  expect(readAutostart({ dir })).toBe(raw);
  expect(autostartStatus({ dir }).enabled).toBe(true);
  const off = autostartOff({ dir });
  expect(off.removed).toBe(true);
  expect(existsSync(r.path)).toBe(false);
  expect(autostartStatus({ dir }).enabled).toBe(false);
  expect(autostartOff({ dir }).removed).toBe(false);
});

test("P11-S3：非 ASCII 路径加 chcp，含脚本参数时整串加引号", () => {
  const c = buildAutostartContent(["C:\\目录\\bun.exe", "D:\\agent\\main.ts"]);
  expect(c.startsWith("@echo off\r\nchcp 65001 >nul\r\n")).toBe(true);
  expect(c).toContain('"C:\\目录\\bun.exe" "D:\\agent\\main.ts" daemon --spawn-hidden\r\n');
  const ascii = buildAutostartContent(["C:\\apps\\claudedock.exe"]);
  expect(ascii.includes("chcp")).toBe(false);
});
