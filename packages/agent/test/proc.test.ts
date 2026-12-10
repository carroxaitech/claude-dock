import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runHidden } from "../src/proc";

const SRC = join(import.meta.dir, "..", "src");
function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(p)); else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(SRC, p).replace(/\\/g, "/");

test("P18-S17 runHidden：捕获标准输出与退出码", () => {
  const ok = runHidden(["cmd.exe", "/d", "/c", "echo dock-hidden-ok"]);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout).toContain("dock-hidden-ok");
  const miss = runHidden(["where.exe", "claudedock-no-such-tool-xyz"]);
  expect(miss.exitCode).not.toBe(0);
  expect(miss.stdout.trim()).toBe("");
});

test("P18-S17 防闪窗：客户端源码里调用命令行小工具只能经 runHidden（windowsHide），会话窗口与守护进程启动是仅有的例外", () => {
  const files = tsFiles(SRC);
  // 例外：会话窗口拉起需继承标准输入输出（launcher.ts / launch.ts），自更新解压是长耗时同步命令（updater.ts）；
  // 这三处是可见窗口/长任务入口，不是需要 windowsHide 的小型探测命令，故显式列入例外名单
  const SPAWN_SYNC_EXCEPTIONS = new Set(["daemon/launcher.ts", "menu/launch.ts", "updater.ts"]);
  const syncCalls = files.filter((f) => rel(f) !== "proc.ts" && !SPAWN_SYNC_EXCEPTIONS.has(rel(f)) && /Bun\.spawnSync\(/.test(readFileSync(f, "utf8"))).map(rel);
  expect(syncCalls).toEqual([]);
  expect(readFileSync(join(SRC, "proc.ts"), "utf8")).toContain("windowsHide: true");
  // Bun.spawn 只用于会话宿主里启动 claude（宿主在会话窗口里，有自己的控制台）
  const asyncCalls = files.filter((f) => /Bun\.spawn\(/.test(readFileSync(f, "utf8"))).map(rel);
  expect(asyncCalls).toEqual(["session/pty.ts"]);
  // node:child_process spawn：守护进程后台启动（必须隐藏）与会话窗口拉起（本来就要显示）
  const nodeSpawn = files.filter((f) => /(^|[^.\w])spawn\(/m.test(readFileSync(f, "utf8"))).map(rel).sort();
  expect(nodeSpawn).toEqual(["daemon/daemon.ts", "daemon/launcher.ts"]);
  const daemonSpawn = readFileSync(join(SRC, "daemon", "daemon.ts"), "utf8").match(/spawn\(cmd\[0\]![\s\S]*?\}\);/)?.[0] ?? "";
  expect(daemonSpawn).toContain("windowsHide: true");
});
