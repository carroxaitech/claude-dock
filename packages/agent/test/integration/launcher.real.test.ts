import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive } from "../../src/session/pty";
import { startStack, type Stack } from "./helpers";
import { waitFor } from "../util";

// 真实窗口冒烟：日常 verify 跳过；P11 完成时与 P15 须 CLAUDEDOCK_REAL_WINDOW=1 实际运行
const gated = process.env.CLAUDEDOCK_REAL_WINDOW !== "1";
let stack: Stack | null = null;
afterAll(async () => {
  delete process.env.CLAUDEDOCK_LAUNCHER;
  delete process.env.CLAUDEDOCK_HOME;
  try { await stack?.stop(); } catch { /* ignore */ }
});

function parentPid(pid: number): number | null {
  try {
    const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`]);
    const n = Number(new TextDecoder().decode(r.stdout).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

test.skipIf(gated)("真实窗口冒烟：wt 与 pwsh 拉起、关闭回收、关窗回收", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  // 窗口模式下宿主靠 cmdText 的 $env:CLAUDEDOCK_HOME 找到本测试的守护进程
  process.env.CLAUDEDOCK_HOME = s.home;
  const weird = join(s.workDir, "目录 测试'1");
  mkdirSync(weird, { recursive: true });

  // 1) wt 模式
  process.env.CLAUDEDOCK_LAUNCHER = "wt";
  const ack1 = await s.phone.request({ type: "session.open", v: 1, reqId: "real-wt", cwd: weird, continueLast: false }, 60000);
  if (ack1.type !== "ack" || !ack1.ok) throw new Error(`wt open failed ${JSON.stringify(ack1)}`);
  const sid1 = (ack1 as { sessionId?: string }).sessionId!;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid1 && m.session.state.phase === "idle", 60000);
  expect(s.daemon.registry.has(sid1)).toBe(true);
  const hostPid1 = s.daemon.registry.getHostPid(sid1)!;
  const claudePid1 = s.daemon.registry.getClaudePid(sid1)!;
  expect(isPidAlive(hostPid1)).toBe(true);
  expect(isPidAlive(claudePid1)).toBe(true);
  // env 传入 wt 标签的证据：fake-claude 写出了 JSONL（否则会去跑真实 claude）
  await waitFor(() => existsSync(s.fakeProjects) && readdirSync(s.fakeProjects).some((f) => f.endsWith(".jsonl")), 15000);
  await s.phone.request({ type: "session.close", v: 1, reqId: "real-wt-close", sessionId: sid1 }, 15000);
  await waitFor(() => !isPidAlive(hostPid1) && !isPidAlive(claudePid1), 10000);

  // 2) pwsh 模式重复
  process.env.CLAUDEDOCK_LAUNCHER = "pwsh";
  const ack2 = await s.phone.request({ type: "session.open", v: 1, reqId: "real-pwsh", cwd: weird, continueLast: false }, 60000);
  if (ack2.type !== "ack" || !ack2.ok) throw new Error(`pwsh open failed ${JSON.stringify(ack2)}`);
  const sid2 = (ack2 as { sessionId?: string }).sessionId!;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid2 && m.session.state.phase === "idle", 60000);
  const hostPid2 = s.daemon.registry.getHostPid(sid2)!;
  const claudePid2 = s.daemon.registry.getClaudePid(sid2)!;
  expect(isPidAlive(hostPid2)).toBe(true);

  // 3) 模拟点窗口关闭按钮：对宿主父进程（pwsh）CloseMainWindow
  const ppid = parentPid(hostPid2);
  expect(ppid).not.toBeNull();
  const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", `(Get-Process -Id ${ppid}).CloseMainWindow()`]);
  expect(r.exitCode).toBe(0);
  await waitFor(() => !isPidAlive(hostPid2) && !isPidAlive(claudePid2), 10000);
}, 240000);
