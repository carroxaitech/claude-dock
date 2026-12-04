import { test, expect, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startStack, type Stack } from "./helpers";

let stack: Stack | null = null;
let sid = "";
afterAll(async () => { if (stack) await stack.stop(); });

async function ptyWrite(s: Stack, data: string): Promise<void> {
  const local = JSON.parse(readFileSync(join(s.home, "state", "local.json"), "utf8")) as { port: number; secret: string };
  const r = await fetch(`http://127.0.0.1:${local.port}/local/test/pty-write`, { method: "POST", headers: { "content-type": "application/json", "x-cd-secret": local.secret }, body: JSON.stringify({ sessionId: sid, data }) });
  expect(r.ok).toBe(true);
}
async function openDecision(s: Stack, text: string): Promise<{ decisionId: string; kind: string }> {
  const seen = new Set(s.phone.messages.filter((m) => m.type === "decision.open").map((m) => (m.type === "decision.open" ? m.decision.decisionId : "")));
  const ackP = s.phone.request({ type: "input.text", v: 1, reqId: `in-${Date.now()}-${Math.random()}`, sessionId: sid, text }, 15000);
  const open = await s.phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && !seen.has(m.decision.decisionId), 20000);
  if (open.type !== "decision.open") throw new Error("no decision");
  await ackP.catch(() => {});
  return { decisionId: open.decision.decisionId, kind: open.decision.kind };
}
async function waitIdleNew(s: Stack): Promise<void> {
  // 等状态从 waiting_decision 回到 idle：轮询最近 state 消息
  const start = Date.now();
  for (;;) {
    const states = s.phone.messages.filter((m) => m.type === "state" || (m.type === "session.upsert"));
    const last = states[states.length - 1];
    const phase = last && last.type === "state" ? last.state.phase : last && last.type === "session.upsert" ? last.session.state.phase : "";
    if (phase === "idle") return;
    if (Date.now() - start > 20000) throw new Error("wait idle timeout phase=" + phase);
    await Bun.sleep(100);
  }
}

test("P9-S1 集成: perm 手机允许/电脑先答/拒绝、ask、plan、run 无 Decision", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  const ack = await s.phone.request({ type: "session.open", v: 1, reqId: "d-open", cwd: s.workDir, continueLast: false }, 30000);
  sid = (ack as { sessionId: string }).sessionId;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);

  // 1 手机允许 perm
  let d = await openDecision(s, "perm echo hi");
  let ackR = await s.phone.request({ type: "decision.respond", v: 1, reqId: "r1", sessionId: sid, decisionId: d.decisionId, answer: { action: "allow" } }, 15000);
  expect(ackR.type === "ack" && ackR.ok).toBe(true);
  let closed = await s.phone.waitFor((m) => m.type === "decision.closed" && m.decisionId === d.decisionId, 15000);
  expect(closed.type === "decision.closed" && closed.by).toBe("phone");
  // 重复回答 decision_closed
  ackR = await s.phone.request({ type: "decision.respond", v: 1, reqId: "r1b", sessionId: sid, decisionId: d.decisionId, answer: { action: "allow" } }, 15000);
  expect(ackR.type === "ack" && ackR.ok === false && ackR.code).toBe("decision_closed");
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 2 电脑先答
  d = await openDecision(s, "perm echo pc");
  await ptyWrite(s, "1");
  closed = await s.phone.waitFor((m) => m.type === "decision.closed" && m.decisionId === d.decisionId && m.by === "pc", 15000);
  expect(closed.type === "decision.closed").toBe(true);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);
  // 电脑刚按键，P10-S3 的 pc_typing 保护会拒绝 5 秒内的手机 input.text；等窗口过去
  await Bun.sleep(6000);

  // 3 手机拒绝 -> tool denied
  d = await openDecision(s, "perm echo no");
  ackR = await s.phone.request({ type: "decision.respond", v: 1, reqId: "r3", sessionId: sid, decisionId: d.decisionId, answer: { action: "deny", message: "no" } }, 15000);
  expect(ackR.type === "ack" && ackR.ok).toBe(true);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "decision" && b.status === "denied"), 15000);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 4 ask 单选
  d = await openDecision(s, "ask");
  expect(d.kind).toBe("question");
  await s.phone.request({ type: "decision.respond", v: 1, reqId: "r4", sessionId: sid, decisionId: d.decisionId, answer: { action: "answer", answers: { "Pick a color": ["Blue"] } } }, 15000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "assistant" && b.markdown.includes("Blue")), 15000);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 5 ask multi
  d = await openDecision(s, "ask multi");
  await s.phone.request({ type: "decision.respond", v: 1, reqId: "r5", sessionId: sid, decisionId: d.decisionId, answer: { action: "answer", answers: { "Pick a color": ["Red", "Blue"] } } }, 15000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "assistant" && b.markdown.includes("Red,Blue")), 15000);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 6 plan 批准
  d = await openDecision(s, "plan");
  expect(d.kind).toBe("plan");
  await s.phone.request({ type: "decision.respond", v: 1, reqId: "r6", sessionId: sid, decisionId: d.decisionId, answer: { action: "approve_plan" } }, 15000);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 7 plan 拒绝后重提，再批准（fake 会重提一次）
  d = await openDecision(s, "plan");
  const seen7 = new Set(s.phone.messages.filter((m) => m.type === "decision.open").map((m) => (m.type === "decision.open" ? m.decision.decisionId : "")));
  await s.phone.request({ type: "decision.respond", v: 1, reqId: "r7", sessionId: sid, decisionId: d.decisionId, answer: { action: "reject_plan", message: "revise" } }, 15000);
  const d2 = await s.phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && !seen7.has(m.decision.decisionId), 20000);
  if (d2.type !== "decision.open") throw new Error("no second plan");
  await s.phone.request({ type: "decision.respond", v: 1, reqId: "r7b", sessionId: sid, decisionId: d2.decision.decisionId, answer: { action: "approve_plan" } }, 15000);
  await s.phone.waitFor((m) => m.type === "state" && m.state.phase === "idle", 15000);

  // 8 run 不产生 Decision，tool 直接 ok
  const opensBefore = s.phone.messages.filter((m) => m.type === "decision.open").length;
  await s.phone.request({ type: "input.text", v: 1, reqId: "r8", sessionId: sid, text: "run echo hi" }, 15000);
  await Bun.sleep(2500);
  expect(s.phone.messages.filter((m) => m.type === "decision.open").length).toBe(opensBefore);

  await s.phone.request({ type: "session.close", v: 1, reqId: "d-close", sessionId: sid }, 15000);
  await s.stop(); stack = null;
}, 120000);
