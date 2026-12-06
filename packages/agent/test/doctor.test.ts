import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "../src/main-shared";
import { runDoctor, runSelftest, terminalCheckDetail } from "../src/doctor";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

function writeCfg(home: string, cfg: Record<string, unknown>) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg), "utf8");
}
const goodClaude = () => ({ cmd: ["C:\\claude.exe"], version: "2.1.322" });

test("P11-S4 doctor：Hub 未配置退出码 1 并明确提示", async () => {
  const home = tmpDir("doctor-bad"); dirs.push(home);
  writeCfg(home, {});
  const d = await runDoctor(home, { resolveClaudeFn: goodClaude, ptyCheckFn: async () => true, probeDaemonFn: async () => false, readSettingsFn: () => null });
  expect(d.exitCode).toBe(1);
  expect(d.checks.find((c) => c.name === "Hub 配置")!.ok).toBe(false);
  expect(d.lines.join("\n")).toContain("Hub 未配置");
});

test("P11-S4 doctor：全过退出 0，settings 提示不算失败", async () => {
  const home = tmpDir("doctor-ok"); dirs.push(home);
  writeCfg(home, { hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24) });
  const d = await runDoctor(home, {
    resolveClaudeFn: goodClaude, ptyCheckFn: async () => true, probeDaemonFn: async () => true,
    fetchFn: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
    readSettingsFn: () => ({ permissions: { disableBypassPermissionsMode: "disable" } }),
  });
  // 守护进程一项 deps 给 true；Hub 连通给 200
  expect(d.checks.filter((c) => !c.hint).every((c) => c.ok)).toBe(true);
  expect(d.exitCode).toBe(0);
  expect(d.checks.some((c) => c.hint && c.detail.includes("风险确认"))).toBe(true);
  expect(d.checks.some((c) => c.hint && c.detail.includes("已被设置禁用"))).toBe(true);
});

test("P18-S16 doctor：终端窗口显示已安装 / 随包便携版 / 未找到（未找到只提示，不算失败）", async () => {
  expect(terminalCheckDetail("auto", { exe: "wt.exe", source: "system" })).toEqual({ detail: "Windows Terminal（电脑上已安装）", hint: false });
  expect(terminalCheckDetail("auto", { exe: "D:\\x\\terminal\\wt.exe", source: "bundled" }).detail).toContain("随包便携版");
  expect(terminalCheckDetail("pwsh", null)).toEqual({ detail: "config.json 指定 launcher=pwsh", hint: false });
  const none = terminalCheckDetail("auto", null);
  expect(none.hint).toBe(true);
  expect(none.detail).toContain("-wt");
  const home = tmpDir("doctor-term"); dirs.push(home);
  writeCfg(home, { hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24) });
  const d = await runDoctor(home, {
    resolveClaudeFn: goodClaude, ptyCheckFn: async () => true, probeDaemonFn: async () => true,
    fetchFn: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
    readSettingsFn: () => null, findTerminalFn: () => null,
  });
  expect(d.exitCode).toBe(0);
  expect(d.lines.some((l) => l.startsWith("[提示] 终端窗口：未找到 Windows Terminal"))).toBe(true);
});

test("P11-S4 selftest：不联网自检通过/配置坏时失败", async () => {
  const home = tmpDir("selftest"); dirs.push(home);
  writeCfg(home, {});
  const ok = await runSelftest(home, { ptyCheckFn: async () => true });
  expect(ok.exitCode).toBe(0);
  expect(ok.lines.join("\n")).toContain(APP_VERSION);
  const home2 = tmpDir("selftest-bad"); dirs.push(home2);
  writeFileSync(join(home2, "config.json"), "{bad json", "utf8");
  const bad = await runSelftest(home2, { ptyCheckFn: async () => true });
  expect(bad.exitCode).toBe(1);
});
