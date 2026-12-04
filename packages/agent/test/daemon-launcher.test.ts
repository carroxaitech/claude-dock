import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSessionCmdText, buildStartCommandLine, buildWtArgs, decodeCmdText, encodeCmdText,
  findTerminal, pickShell, psQuote, shellExe, windowTitle, type WindowLaunch,
} from "../src/daemon/launcher";
import type { DockConfig } from "../src/config";
import { Launcher } from "../src/daemon/launcher";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

test("P11-S1：psQuote 与 cmdText 转义（空格/中文/单引号/分号）", () => {
  expect(psQuote("C:\\a'b; c")).toBe("'C:\\a''b; c'");
  const dir = "D:\\目录 测试'1";
  const t = buildSessionCmdText({
    cwd: dir, sessionId: "11111111-2222-3333-4444-555555555555", origin: "phone", continueLast: true,
    selfCmd: ["C:\\bin\\claudedock.exe"], env: {},
  });
  expect(t.startsWith("Set-Location -LiteralPath 'D:\\目录 测试''1';")).toBe(true);
  expect(t).toContain("& 'C:\\bin\\claudedock.exe' session --host-id '11111111-2222-3333-4444-555555555555' --cwd 'D:\\目录 测试''1' --origin phone --continue");
  expect(t).toContain("if ($LASTEXITCODE -ne 0) { Read-Host '会话异常结束，按回车关闭' }");
  // selfCmd 含脚本参数时逐个加引号
  const t2 = buildSessionCmdText({ cwd: "C:\\w", sessionId: "s", origin: "pc", continueLast: false, selfCmd: ["C:\\bun.exe", "D:\\agent\\main.ts"], env: {} });
  expect(t2).toContain("& 'C:\\bun.exe' 'D:\\agent\\main.ts' session");
  expect(t2).not.toContain("--continue");
});

test("P11-S1：cmdText 环境变量前缀与 base64 往返", () => {
  const env = { CLAUDEDOCK_HOME: "C:\\h'ome", FAKE_X: "1", PATH: "skip-me", OTHER: "no" };
  const t = buildSessionCmdText({ cwd: "C:\\w", sessionId: "s", origin: "pc", continueLast: false, selfCmd: ["exe"], env });
  expect(t.startsWith("$env:CLAUDEDOCK_HOME='C:\\h''ome'; $env:FAKE_X='1'; Set-Location")).toBe(true);
  expect(t.includes("PATH")).toBe(false);
  const b64 = encodeCmdText(t);
  expect(decodeCmdText(b64)).toBe(t);
  expect(b64).toMatch(/^[A-Za-z0-9+/=]+$/);
  const empty = buildSessionCmdText({ cwd: "C:\\w", sessionId: "s", origin: "pc", continueLast: false, selfCmd: ["exe"], env: {} });
  expect(empty.startsWith("Set-Location")).toBe(true);
});

test("P11-S1：wt/start 组装与 shell 选择", () => {
  const enc = "QUJD";
  expect(windowTitle("C:\\proj\\目录;测\"试")).toBe("Claude · 目录测试");
  expect(buildWtArgs({ cwd: "C:\\p\\demo", shell: "C:\\pwsh\\pwsh.exe", encoded: enc })).toEqual(["-w", "0", "new-tab", "--title", "Claude · demo", "C:\\pwsh\\pwsh.exe", "-NoLogo", "-EncodedCommand", enc]);
  expect(buildStartCommandLine({ shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", encoded: enc })).toBe(`start "Claude" "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -EncodedCommand ${enc}`);
  const whichBoth = (n: string) => (n === "pwsh.exe" ? "C:\\pwsh.exe" : n === "wt.exe" ? "C:\\wt.exe" : "C:\\ps.exe");
  const whichNone = () => null;
  expect(pickShell("auto", whichBoth)).toBe("pwsh");
  expect(pickShell("auto", whichNone)).toBe("powershell");
  expect(pickShell("pwsh", whichNone)).toBe("pwsh");
  expect(pickShell("powershell", whichBoth)).toBe("powershell");
  expect(shellExe("pwsh", whichBoth)).toBe("C:\\pwsh.exe");
});

test("P11-S1：wt 模式注入执行后等到 hello 成功（不真开窗）", async () => {
  const root = tmpDir("launcher-win"); dirs.push(root);
  const inside = join(root, "proj"); mkdirSync(inside, { recursive: true });
  const cfg = { launcher: "wt", workDirs: [inside], allowAnyDir: false } as unknown as DockConfig;
  const launches: WindowLaunch[] = [];
  let hello = false;
  const launcher = new Launcher({
    home: root, config: cfg, hasSession: () => hello, helloTimeoutMs: 2000,
    which: (n) => (n === "wt.exe" ? "C:\\wt.exe" : n === "pwsh.exe" ? "C:\\pwsh.exe" : null),
    selfCmd: ["C:\\claudedock.exe"],
    checkClaude: () => null,
    execWindow: (l) => { launches.push(l); hello = true; },
  });
  const r = await launcher.open({ cwd: inside, continueLast: false, origin: "phone" });
  expect(r.ok).toBe(true);
  expect(launches).toHaveLength(1);
  expect(launches[0]!.kind).toBe("wt");
  const l = launches[0]!;
  if (l.kind !== "wt") throw new Error("not wt");
  expect(l.exe).toBe("wt.exe");
  expect(l.argv.slice(0, 5)).toEqual(["-w", "0", "new-tab", "--title", "Claude · proj"]);
  expect(l.argv[6]).toBe("-NoLogo");
  expect(l.argv[7]).toBe("-EncodedCommand");
  expect(decodeCmdText(l.argv[8]!)).toContain("session --host-id");
});

test("P18-S16：findTerminal 系统已装优先，其次程序目录 terminal\\wt.exe，都没有返回 null", () => {
  const app = "D:\\Tools\\claudedock";
  const bundled = join(app, "terminal", "wt.exe");
  const sysWhich = (n: string) => (n === "wt.exe" ? "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe" : null);
  const noWhich = () => null;
  expect(findTerminal(sysWhich, app, () => true)).toEqual({ exe: "wt.exe", source: "system" });
  expect(findTerminal(noWhich, app, (p) => p === bundled)).toEqual({ exe: bundled, source: "bundled" });
  expect(findTerminal(noWhich, app, () => false)).toBeNull();
});

test("P18-S16：auto 模式未装 Windows Terminal 时用随包便携版；都没有时退回 start 窗口", async () => {
  const root = tmpDir("launcher-bundled"); dirs.push(root);
  const inside = join(root, "proj"); mkdirSync(inside, { recursive: true });
  const app = join(root, "app"); mkdirSync(join(app, "terminal"), { recursive: true });
  writeFileSync(join(app, "terminal", "wt.exe"), "");
  const cfg = { launcher: "auto", workDirs: [inside], allowAnyDir: false } as unknown as DockConfig;
  const which = (n: string) => (n === "pwsh.exe" ? "C:\\pwsh.exe" : null);
  const mk = (appDir: string, launches: WindowLaunch[]) => new Launcher({
    home: root, config: cfg, hasSession: () => launches.length > 0, helloTimeoutMs: 1000,
    which, appDir, selfCmd: ["C:\\claudedock.exe"], checkClaude: () => null,
    execWindow: (l) => { launches.push(l); },
  });
  const a: WindowLaunch[] = [];
  expect((await mk(app, a).open({ cwd: inside, continueLast: false, origin: "phone" })).ok).toBe(true);
  const l = a[0]!;
  if (l.kind !== "wt") throw new Error("not wt");
  expect(l.exe).toBe(join(app, "terminal", "wt.exe"));
  expect(l.argv[5]).toBe("C:\\pwsh.exe");
  const b: WindowLaunch[] = [];
  expect((await mk(join(root, "empty"), b).open({ cwd: inside, continueLast: false, origin: "pc" })).ok).toBe(true);
  expect(b[0]!.kind).toBe("start");
});

test("P11-S1：pwsh(start) 模式注入执行后超时返回 launch_failed", async () => {
  const root = tmpDir("launcher-ps"); dirs.push(root);
  const inside = join(root, "proj"); mkdirSync(inside, { recursive: true });
  const cfg = { launcher: "pwsh", workDirs: [inside], allowAnyDir: false } as unknown as DockConfig;
  const launches: WindowLaunch[] = [];
  const launcher = new Launcher({
    home: root, config: cfg, hasSession: () => false, helloTimeoutMs: 300,
    which: (n) => (n === "pwsh.exe" ? "C:\\Tools\\pwsh.exe" : null),
    selfCmd: ["C:\\claudedock.exe"],
    checkClaude: () => null,
    execWindow: (l) => launches.push(l),
  });
  const r = await launcher.open({ cwd: inside, continueLast: true, origin: "pc" });
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected fail");
  expect(r.code).toBe("launch_failed");
  expect(launches[0]!.kind).toBe("start");
  const l = launches[0]!;
  if (l.kind !== "start") throw new Error("not start");
  expect(l.line.startsWith(`start "Claude" "C:\\Tools\\pwsh.exe" -NoLogo -EncodedCommand `)).toBe(true);
});
