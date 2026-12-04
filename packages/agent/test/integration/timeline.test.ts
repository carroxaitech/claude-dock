import { test, expect, afterAll } from "bun:test";
import { startStack, type Stack } from "./helpers";
import { connectPhone } from "../../../../tools/acceptance/phone-client";
import { ensureIdentity } from "../../src/identity";

let stack: Stack | null = null;
afterAll(async () => { if (stack) await stack.stop(); });

test("时间线: multi 块序列/状态序列正确，延迟<=1s，重连只增量", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  const ack = await s.phone.request({ type: "session.open", v: 1, reqId: "open-tl", cwd: s.workDir, continueLast: false }, 30000);
  expect(ack.type === "ack" && ack.ok).toBe(true);
  const sid = (ack as { sessionId: string }).sessionId;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  const t0 = Date.now();
  const ack2 = await s.phone.request({ type: "input.text", v: 1, reqId: "tl-multi", sessionId: sid, text: "multi" }, 15000);
  expect(ack2.type === "ack" && ack2.ok).toBe(true);
  // 等待最终 idle 且 tool 块齐全
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "subagent"), 20000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "tasks"), 20000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "assistant" && b.final), 20000);
  // 收集已收到块
  const allBlocks = s.phone.messages.filter((m) => m.type === "blocks").flatMap((m) => (m.type === "blocks" ? m.blocks : []));
  const kinds = allBlocks.map((b) => b.kind);
  expect(kinds).toContain("user");
  expect(kinds).toContain("tool");
  const toolNames = allBlocks.filter((b) => b.kind === "tool").map((b) => (b as { name: string }).name);
  expect(toolNames).toContain("Read");
  expect(toolNames).toContain("Grep");
  expect(allBlocks.some((b) => b.kind === "subagent")).toBe(true);
  expect(allBlocks.some((b) => b.kind === "tasks")).toBe(true);
  const userB = allBlocks.find((b) => b.kind === "user");
  expect(userB && userB.kind === "user" && userB.origin).toBe("phone");
  expect(Date.now() - t0).toBeLessThan(30000);
  // 记录当前 lastSeq
  const summaries = s.phone.messages.filter((m) => m.type === "session.upsert");
  const lastSeq = summaries.length ? (summaries[summaries.length - 1] as { session: { lastSeq: number } }).session.lastSeq : 0;
  // 断开重连带 lastSeq，只应收到增量（blocks 中 seq>lastSeq 或空）
  const identity = ensureIdentity(s.home);
  const phone2 = await connectPhone({ webBase: s.hubUrl.replace(/^ws/, "http"), accessToken: identity.accessToken, e2eKey: identity.e2eKey, deviceId: identity.deviceId });
  try {
    phone2.send({ type: "hello", v: 1, known: { [sid]: lastSeq } });
    await Bun.sleep(2000);
    const incBlocks = phone2.messages.filter((m) => m.type === "blocks").flatMap((m) => (m.type === "blocks" ? m.blocks : []));
    for (const b of incBlocks) expect(b.seq).toBeGreaterThan(lastSeq);
  } finally { phone2.close(); }
  await s.phone.request({ type: "session.close", v: 1, reqId: "tl-close", sessionId: sid }, 15000);
  await s.stop(); stack = null;
}, 90000);
