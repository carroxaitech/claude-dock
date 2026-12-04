import { afterAll, expect, test } from "bun:test";
import type { Block } from "@claudedock/shared";
import { startStack, type Stack } from "./helpers";

let stack: Stack | null = null;
const prevLag = process.env.FAKE_JSONL_LAG_MS;
afterAll(async () => {
  if (prevLag === undefined) delete process.env.FAKE_JSONL_LAG_MS; else process.env.FAKE_JSONL_LAG_MS = prevLag;
  if (stack) await stack.stop();
});

test("P17-S4：JSONL 比 Stop 晚 800ms 写入时，最终回复在时间线中只出现一次", async () => {
  stack = await startStack({ e2e: true });
  const s = stack;
  process.env.FAKE_JSONL_LAG_MS = "800"; // test-inline 宿主继承守护进程环境，fake 因此延迟写 JSONL
  const ack = await s.phone.request({ type: "session.open", v: 1, reqId: "lag-open", cwd: s.workDir, continueLast: false }, 30000);
  // 宿主已继承该变量，立即还原，避免影响同一进程里后续运行的测试文件
  if (prevLag === undefined) delete process.env.FAKE_JSONL_LAG_MS; else process.env.FAKE_JSONL_LAG_MS = prevLag;
  expect(ack.type === "ack" && ack.ok).toBe(true);
  const sid = (ack as { sessionId: string }).sessionId;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  await s.phone.request({ type: "input.text", v: 1, reqId: "lag-1", sessionId: sid, text: "hello lag" }, 15000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.sessionId === sid && m.blocks.some((b) => b.kind === "assistant" && b.final), 20000);
  await Bun.sleep(3000); // 覆盖 150/500/1500ms 补读与每秒轮询
  const latest = new Map<string, Block>();
  for (const m of s.phone.messages) if (m.type === "blocks" && m.sessionId === sid) for (const b of m.blocks) { const p = latest.get(b.id); if (!p || b.seq >= p.seq) latest.set(b.id, b); }
  const replies = [...latest.values()].filter((b) => b.kind === "assistant" && b.markdown === "echo: hello lag");
  expect(replies).toHaveLength(1);
  expect(replies[0]!.kind === "assistant" && replies[0]!.final).toBe(true);
  await s.phone.request({ type: "session.close", v: 1, reqId: "lag-close", sessionId: sid }, 10000);
  await s.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
}, 90000);
