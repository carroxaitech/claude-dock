import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive } from "../../src/session/pty";
import { waitFor } from "../util";
import { startStack, type Stack } from "./helpers";

let stack: Stack | null = null;
afterAll(async () => { if (stack) await stack.stop(); });

function fakeJsonlContains(fakeProjects: string, needle: string): boolean {
  if (!existsSync(fakeProjects)) return false;
  return readdirSync(fakeProjects).some((f) => f.endsWith(".jsonl") && readFileSync(join(fakeProjects, f), "utf8").includes(needle));
}

test("startStack: session.open -> idle，手机 input.text/keys 到达 fake，close 后无残留", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  const sidFromAck = await s.phone.request({ type: "session.open", v: 1, reqId: "open-1", cwd: s.workDir, continueLast: false }, 30000);
  expect(sidFromAck.type).toBe("ack");
  if (sidFromAck.type !== "ack") return;
  expect(sidFromAck.ok).toBe(true);
  expect(typeof sidFromAck.sessionId).toBe("string");
  const sid = sidFromAck.sessionId!;
  // 30 秒内收到 session.upsert 且最终 idle
  const up = await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid, 30000);
  expect(up.type).toBe("session.upsert");
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  const claudePid = s.daemon.registry.getClaudePid(sid);
  expect(typeof claudePid).toBe("number");

  const ackText = await s.phone.request({ type: "input.text", v: 1, reqId: "t1", sessionId: sid, text: "hello" }, 15000);
  expect(ackText.type === "ack" && ackText.ok).toBe(true);
  await waitFor(() => fakeJsonlContains(s.fakeProjects, "echo: hello"), 15000);

  const ackKeys = await s.phone.request({ type: "input.keys", v: 1, reqId: "k1", sessionId: sid, keys: ["2", "enter"] }, 15000);
  expect(ackKeys.type === "ack" && ackKeys.ok).toBe(true);
  await waitFor(() => fakeJsonlContains(s.fakeProjects, "echo: 2"), 15000);

  // bad_cwd
  const badAck = await s.phone.request({ type: "session.open", v: 1, reqId: "open-bad", cwd: join(s.workDir, "..", "nope"), continueLast: false }, 15000);
  expect(badAck.type === "ack" && badAck.ok === false && badAck.code === "bad_cwd").toBe(true);

  const closeAck = await s.phone.request({ type: "session.close", v: 1, reqId: "c1", sessionId: sid }, 15000);
  expect(closeAck.type === "ack" && closeAck.ok).toBe(true);
  await s.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
  await waitFor(() => !s.daemon.registry.has(sid), 8000);
  if (claudePid) {
    await waitFor(() => !isPidAlive(claudePid), 8000);
    expect(isPidAlive(claudePid)).toBe(false);
  }
  await s.stop();
  stack = null;
}, 90000);
