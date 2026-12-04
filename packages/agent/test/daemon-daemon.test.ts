import { test, expect, afterAll } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDaemon, startDaemon } from "../src/daemon/daemon";
import { probeDaemon } from "../src/daemon/local-server";
import { ensureLocal } from "../src/identity";
import { tmpDir, cleanupDir, waitFor } from "./util";

const dirs: string[] = [];
let daemonPid: number | undefined;
afterAll(async () => {
  if (daemonPid) { try { Bun.spawnSync(["taskkill", "/PID", String(daemonPid), "/T", "/F"]); } catch { /* ignore */ } await Bun.sleep(300); }
  dirs.forEach(cleanupDir);
});

function makeHome(): string {
  const h = tmpDir("daemon-cmd"); dirs.push(h);
  mkdirSync(h, { recursive: true });
  writeFileSync(join(h, "config.json"), JSON.stringify({ hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24), deviceName: "test-pc", workDirs: [], allowAnyDir: false, launcher: "test-inline", e2e: false }), "utf8");
  return h;
}
async function health(h: string): Promise<{ ok: boolean; pid: number; hub: string; sessions: number }> {
  const local = JSON.parse(readFileSync(join(h, "state", "local.json"), "utf8")) as { port: number; secret: string };
  const r = await fetch(`http://127.0.0.1:${local.port}/local/health`, { headers: { "x-cd-secret": local.secret } });
  return (await r.json()) as { ok: boolean; pid: number; hub: string; sessions: number };
}

test("startDaemon 单实例：第二次返回 alreadyRunning，health 可达", async () => {
  const h = makeHome();
  const first = await startDaemon({ home: h });
  expect(first.alreadyRunning).toBe(false);
  if (first.alreadyRunning) return;
  try {
    const second = await startDaemon({ home: h });
    expect(second.alreadyRunning).toBe(true);
    const body = await health(h);
    expect(body.ok).toBe(true); expect(body.sessions).toBe(0); expect(body.pid).toBe(process.pid);
  } finally { first.stop(); }
  await waitFor(async () => !(await probeDaemon(h, 500)), 5000);
});

test("CLI daemon --spawn-hidden 立即退出且守护进程存活", async () => {
  const h = makeHome();
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const r = Bun.spawnSync([process.execPath, main, "daemon", "--spawn-hidden"], { env: { ...process.env, CLAUDEDOCK_HOME: h } });
  expect(r.exitCode).toBe(0);
  await waitFor(() => probeDaemon(h, 800), 8000);
  const body = await health(h);
  expect(body.ok).toBe(true);
  daemonPid = body.pid;
  try { Bun.spawnSync(["taskkill", "/PID", String(daemonPid), "/T", "/F"]); } catch { /* ignore */ }
  await waitFor(async () => !(await probeDaemon(h, 500)), 8000);
  daemonPid = undefined;
});

test("ensureDaemon 后台拉起：health 确认存活，清理后退出", async () => {
  const h = makeHome();
  const prev = process.env.CLAUDEDOCK_HOME;
  process.env.CLAUDEDOCK_HOME = h;
  try {
    expect(await ensureDaemon(h, 8000)).toBe(true);
    expect(await probeDaemon(h)).toBe(true);
    const body = await health(h);
    expect(body.ok).toBe(true);
    expect(body.pid).not.toBe(process.pid); // 后台独立进程
    daemonPid = body.pid;
    // 再次 ensure 应直接命中已有实例
    expect(await ensureDaemon(h, 2000)).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEDOCK_HOME; else process.env.CLAUDEDOCK_HOME = prev;
    if (daemonPid) { try { Bun.spawnSync(["taskkill", "/PID", String(daemonPid), "/T", "/F"]); } catch { /* ignore */ } }
  }
  await waitFor(async () => !(await probeDaemon(h, 500)), 8000);
  daemonPid = undefined;
  ensureLocal(h); // 确保 state 可读
});

test("P17-S2：daemon stop / restart（CLI）——停止后 health 不可达，未运行时再停也退出码 0，restart 后 pid 改变", async () => {
  const h = makeHome();
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const env = { ...process.env, CLAUDEDOCK_HOME: h };
  const spawned = Bun.spawnSync([process.execPath, main, "daemon", "--spawn-hidden"], { env });
  expect(spawned.exitCode).toBe(0);
  await waitFor(() => probeDaemon(h, 800), 8000);
  const pid1 = (await health(h)).pid;
  daemonPid = pid1;
  try {
    const restart = Bun.spawnSync([process.execPath, main, "daemon", "restart"], { env, timeout: 30000 });
    expect(restart.exitCode).toBe(0);
    expect(await probeDaemon(h, 1000)).toBe(true);
    const pid2 = (await health(h)).pid;
    expect(pid2).not.toBe(pid1);
    daemonPid = pid2;
    const stop = Bun.spawnSync([process.execPath, main, "daemon", "stop"], { env, timeout: 20000 });
    expect(stop.exitCode).toBe(0);
    expect(new TextDecoder().decode(stop.stdout)).toContain("已停止");
    expect(await probeDaemon(h, 500)).toBe(false);
    daemonPid = undefined;
    const again = Bun.spawnSync([process.execPath, main, "daemon", "stop"], { env, timeout: 20000 });
    expect(again.exitCode).toBe(0);
    expect(new TextDecoder().decode(again.stdout)).toContain("未运行");
  } finally {
    if (daemonPid) { try { Bun.spawnSync(["taskkill", "/PID", String(daemonPid), "/T", "/F"]); } catch { /* ignore */ } daemonPid = undefined; }
  }
}, 60000);
