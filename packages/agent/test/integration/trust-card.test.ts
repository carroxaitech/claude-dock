import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentMsg } from "@claudedock/shared";
import { TRUST_NO, TRUST_YES } from "../../src/session/host";
import { startStack, type Stack } from "./helpers";

let stack: Stack;
const prev = process.env.FAKE_TRUST_PROMPT;
beforeAll(async () => { stack = await startStack({ e2e: true }); }, 30000);
afterAll(async () => {
  if (prev === undefined) delete process.env.FAKE_TRUST_PROMPT; else process.env.FAKE_TRUST_PROMPT = prev;
  await stack?.stop();
});

/** 以 FAKE_TRUST_PROMPT=1 打开会话，等到手机收到信任卡片 */
async function openWithTrustPrompt(tag: string): Promise<{ sid: string; decision: Extract<AgentMsg, { type: "decision.open" }>["decision"] }> {
  process.env.FAKE_TRUST_PROMPT = "1"; // test-inline 宿主继承守护进程环境
  const ack = await stack.phone.request({ type: "session.open", v: 1, reqId: `open-${tag}`, cwd: stack.workDir, continueLast: false }, 30000);
  delete process.env.FAKE_TRUST_PROMPT;
  if (ack.type !== "ack" || !ack.ok || !ack.sessionId) throw new Error(`open failed ${JSON.stringify(ack)}`);
  const sid = ack.sessionId;
  const open = await stack.phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && m.decision.toolName === "TrustFolder", 10000);
  if (open.type !== "decision.open") throw new Error("no trust card");
  return { sid, decision: open.decision };
}
const idle = (sid: string) => stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 20000);

test("P17-S8：信任提示变成手机卡片；启动阶段手机文字输入被拒绝；点\"信任此目录\"后宿主按键选中并进入空闲", async () => {
  const { sid, decision } = await openWithTrustPrompt("yes");
  expect(decision.kind).toBe("question");
  expect(decision.questions?.[0]?.options.map((o) => o.label)).toEqual([TRUST_YES, TRUST_NO]);
  const busy = await stack.phone.request({ type: "input.text", v: 1, reqId: "busy-1", sessionId: sid, text: "hello" }, 10000);
  expect(busy.type === "ack" && !busy.ok && busy.code === "busy").toBe(true);
  const r = await stack.phone.request({ type: "decision.respond", v: 1, reqId: "trust-yes", sessionId: sid, decisionId: decision.decisionId, answer: { action: "answer", answers: { [decision.questions![0]!.question]: [TRUST_YES] } } }, 10000);
  expect(r.type === "ack" && r.ok).toBe(true);
  const closed = await stack.phone.waitFor((m) => m.type === "decision.closed" && m.decisionId === decision.decisionId, 5000);
  expect(closed.type === "decision.closed" && closed.by === "phone" && closed.outcome === "answered").toBe(true);
  await idle(sid);
  await stack.phone.request({ type: "session.close", v: 1, reqId: "close-yes", sessionId: sid }, 10000);
  await stack.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
}, 60000);

test("P17-S8：点\"不信任，退出\"后 Claude 退出、会话移除", async () => {
  const { sid, decision } = await openWithTrustPrompt("no");
  await stack.phone.request({ type: "decision.respond", v: 1, reqId: "trust-no", sessionId: sid, decisionId: decision.decisionId, answer: { action: "answer", answers: { q: [TRUST_NO] } } }, 10000);
  const removed = await stack.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
  expect(removed.type === "session.removed" && removed.reason).toBe("exited");
}, 60000);

test("P17-S8：在电脑上先选择信任 → 手机卡片撤销（by=pc），会话进入空闲", async () => {
  const { sid, decision } = await openWithTrustPrompt("pc");
  stack.daemon.registry.sendTestPcInput(sid, "\x1b[B");
  await Bun.sleep(400);
  stack.daemon.registry.sendTestPcInput(sid, "\r");
  const closed = await stack.phone.waitFor((m) => m.type === "decision.closed" && m.decisionId === decision.decisionId, 8000);
  expect(closed.type === "decision.closed" && closed.by).toBe("pc");
  await idle(sid);
  await stack.phone.request({ type: "session.close", v: 1, reqId: "close-pc", sessionId: sid }, 10000);
  await stack.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
}, 60000);
