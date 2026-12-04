import { afterAll, expect, test } from "bun:test";
import type { Block, Decision, SessionSummary } from "@claudedock/shared";
import { ChannelBridge } from "../src/daemon/channels/bridge";
import { saveChannelsState } from "../src/daemon/channels/store";
import { TelegramTransport } from "../src/daemon/channels/telegram";
import type { ChatEvent, ChatMessage, ChatTransport } from "../src/daemon/channels/types";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

class FakeTransport implements ChatTransport {
  readonly name: "feishu" | "telegram";
  readonly maxText = 3000;
  sent: Array<{ chatId: string; m: ChatMessage }> = [];
  edited: Array<{ chatId: string; id: string; m: ChatMessage }> = [];
  private cb: ((e: ChatEvent) => void) | null = null;
  private seq = 0;
  constructor(name: "feishu" | "telegram") { this.name = name; }
  start(onEvent: (e: ChatEvent) => void): void { this.cb = onEvent; }
  stop(): void { this.cb = null; }
  emit(e: ChatEvent): void { this.cb?.(e); }
  async send(chatId: string, m: ChatMessage): Promise<string | null> {
    this.sent.push({ chatId, m });
    return `m-${++this.seq}`;
  }
  async edit(chatId: string, id: string, m: ChatMessage): Promise<void> {
    this.edited.push({ chatId, id, m });
  }
  async ackButton(): Promise<void> { /* no-op */ }
}

function mkSummary(sid: string, topic?: string): SessionSummary {
  return {
    sessionId: sid,
    title: `proj · ${sid.slice(0, 8)}`,
    ...(topic ? { topic } : {}),
    cwd: "D:\\proj",
    origin: "pc",
    startedAt: 1000,
    state: { phase: "idle", since: 1000, activeTools: 0 },
    pendingDecisions: 0,
    lastSeq: 0,
  };
}

function mkUser(id: string, text: string, seq: number): Block {
  return { id, seq, order: seq, ts: 1000 + seq, kind: "user", text, origin: "pc" };
}
function mkTool(id: string, name: string, seq: number): Block {
  return { id, seq, order: seq, ts: 1000 + seq, kind: "tool", toolUseId: id, name, category: "file", title: `${name} file.ts`, inputPreview: "{}", hasFull: false, status: "ok", startedAt: 1000, endedAt: 1100, durationMs: 100 };
}
function mkAssistant(id: string, markdown: string, seq: number): Block {
  return { id, seq, order: seq, ts: 1000 + seq, kind: "assistant", markdown, final: true };
}

test("飞书按活跃端静默 + 点开聊天窗（chat_entered）零命令自动补齐最近 3 轮与待选卡片 + 切回电脑重新静默", async () => {
  const home = tmpDir("ch-feishu-quiet");
  dirs.push(home);
  saveChannelsState(home, { bindings: { feishu: { chatId: "oc_1", userId: "ou_owner", boundAt: 1000 } } });

  let fakeNow = 10_000;
  const activated: Array<{ sid: string; ch: string }> = [];
  const transport = new FakeTransport("feishu");
  const bridge = new ChannelBridge({
    home,
    transport,
    sendToDaemon: () => undefined,
    deviceName: () => "PC",
    onSessionActivated: (sid, ch) => activated.push({ sid, ch }),
    catchupDebounceMs: 3000,
    now: () => fakeNow,
  });
  bridge.start();
  bridge.deliver({ type: "snapshot", v: 1, device: { name: "PC", workDirs: [], allowAnyDir: false }, sessions: [] });

  const sid = "sess-web-1234";
  bridge.noteSessionSource(sid, "web");
  bridge.deliver({ type: "session.upsert", v: 1, session: mkSummary(sid, "排查部署问题") });

  // 在网页连续执行 4 轮对话（含工具与最终回复），以及 1 个未关闭的待审批卡片
  let seq = 1;
  for (let round = 1; round <= 4; round++) {
    bridge.deliver({ type: "blocks", v: 1, sessionId: sid, reset: false, blocks: [
      mkUser(`u${round}`, `问题 ${round}`, seq++),
      mkTool(`t${round}`, "Read", seq++),
      mkAssistant(`a${round}`, `回答 ${round}`, seq++),
    ] });
  }
  const dec: Decision = {
    decisionId: "dec-1", kind: "permission", toolName: "Bash",
    title: "执行命令", inputPreview: "echo hi", canAllowSession: true, createdAt: fakeNow,
  };
  bridge.deliver({ type: "decision.open", v: 1, sessionId: sid, decision: dec });
  await Bun.sleep(50);

  // 网页工作期间：飞书必须 0 消息、0 打扰
  expect(transport.sent).toHaveLength(0);

  // 陌生人触发 chat_entered：忽略
  transport.emit({ kind: "chat_entered", chatId: "oc_other", userId: "ou_stranger" });
  await Bun.sleep(30);
  expect(transport.sent).toHaveLength(0);

  // 机主点开飞书聊天窗：自动补最近 3 轮（问题 2/3/4）+ 提示更早 1 轮 + 补发待审批卡片 + 激活飞书
  transport.emit({ kind: "chat_entered", chatId: "oc_1", userId: "ou_owner" });
  await Bun.sleep(50);
  expect(activated).toEqual([{ sid, ch: "feishu" }]);
  expect(transport.sent.length).toBeGreaterThanOrEqual(2);
  const catchupMsg = transport.sent[0]!.m.text;
  expect(catchupMsg).toContain("排查部署问题");
  expect(catchupMsg).toContain("更早还有 1 轮");
  expect(catchupMsg).not.toContain("问题 1");
  expect(catchupMsg).toContain("问题 2");
  expect(catchupMsg).toContain("回答 4");
  expect(transport.sent.some((x) => x.m.text.startsWith("🔐") && x.m.text.includes("Bash"))).toBe(true);

  // 再次进入飞书（无新内容）：不刷屏
  const countAfterCatchup = transport.sent.length;
  fakeNow += 5000;
  transport.emit({ kind: "chat_entered", chatId: "oc_1", userId: "ou_owner" });
  await Bun.sleep(30);
  expect(transport.sent).toHaveLength(countAfterCatchup);

  // 此时飞书已是活跃端：新回复直接实时推到飞书
  bridge.deliver({ type: "blocks", v: 1, sessionId: sid, reset: false, blocks: [mkAssistant("a5", "飞书实时回复 5", seq++)] });
  await Bun.sleep(30);
  expect(transport.sent.at(-1)?.m.text).toContain("飞书实时回复 5");

  // 切回电脑工作后：飞书立刻重新静音
  const countBeforePc = transport.sent.length;
  bridge.noteSessionSource(sid, "pc");
  bridge.deliver({ type: "blocks", v: 1, sessionId: sid, reset: false, blocks: [
    mkUser("u6", "电脑上问 6", seq++),
    mkTool("t6", "Grep", seq++),
    mkAssistant("a6", "电脑上答 6", seq++),
  ] });
  await Bun.sleep(50);
  expect(transport.sent).toHaveLength(countBeforePc);
  bridge.stop();
});

test("Telegram 方案 A：电脑/网页工作时不推进度卡、静音落盘最终回复（silent=true）；TG 发消息后恢复有声实时推送", async () => {
  const home = tmpDir("ch-tg-silent");
  dirs.push(home);
  saveChannelsState(home, { bindings: { telegram: { chatId: "1001", userId: "1001", boundAt: 1000 } } });

  const transport = new FakeTransport("telegram");
  const bridge = new ChannelBridge({
    home,
    transport,
    sendToDaemon: () => undefined,
    deviceName: () => "PC",
    progressIntervalMs: 50,
  });
  bridge.start();
  bridge.deliver({ type: "snapshot", v: 1, device: { name: "PC", workDirs: [], allowAnyDir: false }, sessions: [] });

  const sid = "sess-tg-1234";
  bridge.noteSessionSource(sid, "pc");
  bridge.deliver({ type: "session.upsert", v: 1, session: mkSummary(sid) });
  bridge.deliver({ type: "blocks", v: 1, sessionId: sid, reset: false, blocks: [
    mkUser("u1", "在电脑上分析日志", 1),
    mkTool("t1", "Read", 2),
    mkAssistant("a1", "分析完成，共 3 条错误", 3),
  ] });
  await Bun.sleep(80);

  // 非活跃期间：无「🆕 新会话」、无「⏳ 进度卡」，仅 1 条静音最终回复（附带提问上下文）
  expect(transport.sent).toHaveLength(1);
  expect(transport.sent[0]!.m.silent).toBe(true);
  expect(transport.sent[0]!.m.text).toContain("在电脑上分析日志");
  expect(transport.sent[0]!.m.text).toContain("分析完成，共 3 条错误");

  // 用户在 TG 发消息 → 切换为活跃端 → 下一轮恢复正常有声进度卡 + 有声回复
  transport.emit({ kind: "text", chatId: "1001", userId: "1001", text: "继续查原因" });
  bridge.deliver({ type: "blocks", v: 1, sessionId: sid, reset: false, blocks: [
    mkTool("t2", "Grep", 4),
    mkAssistant("a2", "已定位根因", 5),
  ] });
  await Bun.sleep(80);

  const after = transport.sent.slice(1);
  expect(after.some((x) => x.m.text.startsWith("⏳") && !x.m.silent)).toBe(true);
  expect(after.some((x) => x.m.text.includes("已定位根因") && !x.m.silent)).toBe(true);
  bridge.stop();
});

test("TelegramTransport.send 在 silent=true 时携带 disable_notification=true", async () => {
  const bodies: Record<string, unknown>[] = [];
  const t = new TelegramTransport({
    botToken: "123:ABC",
    apiBase: "http://mock.local",
    fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({ ok: true, result: { message_id: 42 } });
    }) as typeof fetch,
  });
  await t.send("999", { text: "quiet", silent: true });
  await t.send("999", { text: "loud" });
  expect(bodies[0]?.disable_notification).toBe(true);
  expect(bodies[1]?.disable_notification).toBeUndefined();
});
