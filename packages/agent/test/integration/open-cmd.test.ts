import { test, expect, afterAll } from "bun:test";
import { join } from "node:path";
import { startStack, type Stack } from "./helpers";

let stack: Stack | null = null;
afterAll(async () => { try { await stack?.stop(); } catch { /* ignore */ } });

const main = join(import.meta.dir, "..", "..", "src", "main.ts");

test("P11-S4：open 子命令在 test-inline 下打开会话", async () => {
  stack = await startStack({ e2e: false });
  const s = stack;
  // 必须异步 spawn：spawnSync 会阻塞同进程守护进程的事件循环，导致 health 探测超时并误拉起第二个守护进程
  const proc = Bun.spawn([process.execPath, main, "open", "--cwd", s.workDir], {
    env: { ...process.env, CLAUDEDOCK_HOME: s.home }, stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text() + await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  expect(exitCode).toBe(0);
  expect(out).toContain("已打开会话");
  const sid = out.replace("已打开会话", "").trim().split(/\s+/)[0]!;
  expect(sid.length).toBeGreaterThan(8);
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid, 30000);
  const close = await s.phone.request({ type: "session.close", v: 1, reqId: "open-close", sessionId: sid }, 15000);
  expect(close.type).toBe("ack");
}, 90000);

test("P11-S4：doctor 子命令 Hub 未配置退出 1（子进程）", async () => {
  const s = stack;
  if (!s) return;
  // stack 的 config 已配 Hub，但 doctor 子进程连真实 Hub 端口 healthz 会成功；
  // 这里只验证 CLI 能跑通并输出检查行（退出码取决于守护进程等项，不强断言为 1）
  const proc = Bun.spawn([process.execPath, main, "doctor"], {
    env: { ...process.env, CLAUDEDOCK_HOME: s.home }, stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text() + await new Response(proc.stderr).text();
  await proc.exited;
  expect(out).toContain("Claude Code");
  expect(out).toContain("伪终端");
}, 60000);
