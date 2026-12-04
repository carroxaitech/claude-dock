import { test, expect, afterAll } from "bun:test";
import { Watchdog, isPidAlive } from "../src/daemon/watchdog";
import { assertNoProcess } from "./util";

const pids: number[] = [];
afterAll(() => { for (const p of pids) { try { Bun.spawnSync(["taskkill", "/PID", String(p), "/T", "/F"]); } catch { /* ignore */ } } });

test("注入版：延迟后存活才 kill，已退出不 kill，note/forget", async () => {
  const killed: number[] = [];
  let alive = true;
  const wd = new Watchdog({ delayMs: 10, isAlive: () => alive, kill: (p) => killed.push(p) });
  wd.noteClaude("s1", 4321);
  expect(wd.get("s1")).toBe(4321);
  expect(await wd.handleCrash("s1")).toBe(true);
  expect(killed).toEqual([4321]);
  alive = false;
  expect(await wd.handleCrash("s2", 5555)).toBe(false);
  expect(killed).toEqual([4321]);
  expect(await wd.handleCrash("s3")).toBe(false);
});

test("真实进程：ping -n 60 作为假 claude，断开后 5 秒内消失", async () => {
  const proc = Bun.spawn(["ping", "-n", "60", "127.0.0.1"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  const pid = proc.pid;
  pids.push(pid);
  expect(isPidAlive(pid)).toBe(true);
  const wd = new Watchdog({ delayMs: 100 });
  wd.noteClaude("sx", pid);
  const killed = await wd.handleCrash("sx");
  expect(killed).toBe(true);
  // 等待进程真正退出
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(100);
  expect(isPidAlive(pid)).toBe(false);
  assertNoProcess(pid);
  await proc.exited.catch(() => undefined);
});
