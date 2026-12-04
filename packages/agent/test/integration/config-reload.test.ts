import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMsg } from "@claudedock/shared";
import { startStack, type Stack } from "./helpers";

let stack: Stack;
beforeAll(async () => { stack = await startStack({ e2e: true }); }, 30000);
afterAll(async () => { await stack?.stop(); });

const ack = (m: AgentMsg) => (m.type === "ack" ? m : null);

test("P17-S2：守护进程运行中修改 config.json 的 workDirs，无需重启即可在新目录打开会话，手机收到新快照", async () => {
  const dir2 = join(stack.home, "..", "work2");
  mkdirSync(dir2, { recursive: true });
  const before = ack(await stack.phone.request({ type: "session.open", v: 1, reqId: "c1", cwd: dir2, continueLast: false }, 10000));
  expect(before?.ok).toBe(false);
  expect(before?.code).toBe("bad_cwd");

  const cfgPath = join(stack.home, "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { workDirs: string[] };
  cfg.workDirs.push(dir2);
  writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");
  const snap = await stack.phone.waitFor((m) => m.type === "snapshot" && m.device.workDirs.includes(dir2), 5000);
  expect(snap.type).toBe("snapshot");

  const after = ack(await stack.phone.request({ type: "session.open", v: 1, reqId: "c2", cwd: dir2, continueLast: false }, 30000));
  expect(after?.ok).toBe(true);
  const sid = after!.sessionId!;
  await stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  await stack.phone.request({ type: "session.close", v: 1, reqId: "c3", sessionId: sid }, 10000);
  await stack.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
}, 90000);

test("P17-S2：claude 不可用时 session.open 立即返回 launch_failed（claude_not_found），不等 30 秒", async () => {
  const prev = process.env.CLAUDEDOCK_CLAUDE_CMD;
  process.env.CLAUDEDOCK_CLAUDE_CMD = JSON.stringify([join(stack.home, "..", "nope-claude-dock", "claude.exe")]);
  try {
    const started = Date.now();
    const r = ack(await stack.phone.request({ type: "session.open", v: 1, reqId: "n1", cwd: stack.workDir, continueLast: false }, 10000));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r?.ok).toBe(false);
    expect(r?.code).toBe("launch_failed");
    expect(r?.message ?? "").toContain("claude_not_found");
  } finally {
    if (prev === undefined) delete process.env.CLAUDEDOCK_CLAUDE_CMD; else process.env.CLAUDEDOCK_CLAUDE_CMD = prev;
  }
}, 30000);
