import { test, expect, afterAll } from "bun:test";
import { startStack, type Stack } from "./helpers";
import { tmpDir, cleanupDir } from "../util";

const dirs: string[] = [];
let stack: Stack | null = null;
afterAll(async () => { try { await stack?.stop(); } catch { /* ignore */ } dirs.forEach(cleanupDir); });

test("P10-S3：电脑刚按键时手机 input.text 被 pc_typing 拒绝，force 放行", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  const ack = await s.phone.request({ type: "session.open", v: 1, reqId: "open-guard", cwd: s.workDir, continueLast: false }, 30000);
  expect(ack.type).toBe("ack");
  if (ack.type !== "ack" || !ack.ok) throw new Error(`open failed: ${JSON.stringify(ack)}`);
  const sid = (ack as { sessionId?: string }).sessionId!;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  // 模拟电脑键盘输入（走与 stdin 完全相同的路径，更新 lastPcKeyAt）
  expect(s.daemon.registry.sendTestPcInput(sid, "x")).toBe(true);
  const denied = await s.phone.request({ type: "input.text", v: 1, reqId: "guard-1", sessionId: sid, text: "hello" }, 15000);
  expect(denied.type).toBe("ack");
  if (denied.type !== "ack") throw new Error("no ack");
  expect(denied.ok).toBe(false);
  expect(denied.code).toBe("pc_typing");
  // force 跳过保护
  const forced = await s.phone.request({ type: "input.text", v: 1, reqId: "guard-2", sessionId: sid, text: "hi", force: true }, 15000);
  expect(forced.type).toBe("ack");
  if (forced.type !== "ack") throw new Error("no ack");
  expect(forced.ok).toBe(true);
  await s.phone.request({ type: "session.close", v: 1, reqId: "guard-close", sessionId: sid }, 15000);
}, 90000);
