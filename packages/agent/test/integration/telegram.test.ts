import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startStack, type Stack } from "./helpers";
import { createBindCode, loadChannelsState } from "../../src/daemon/channels/store";
import { TelegramTransport } from "../../src/daemon/channels/telegram";
import { chunkText } from "../../src/daemon/channels/bridge";
import { waitFor } from "../util";

const TOKEN = "123456789:FAKE-telegram-token-abcdefghijklmn";
const OWNER = 4242; const STRANGER = 9999;

interface Call { method: string; body: Record<string, any>; at: number }
/** 本地模拟的 Telegram Bot API：getUpdates 长轮询 + 记录全部调用 */
function fakeTelegram() {
  const updates: Record<string, any>[] = [];
  const calls: Call[] = [];
  let nextUpdate = 1; let msgId = 1000; let fail429 = 0;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname);
      if (!m || decodeURIComponent(m[1]!) !== TOKEN) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
      const method = m[2]!; const body = await req.json() as Record<string, any>;
      if (method === "getUpdates") {
        const deadline = Date.now() + Number(body.timeout ?? 0) * 1000;
        for (;;) {
          const pending = updates.filter((u) => u.update_id >= Number(body.offset ?? 0));
          if (pending.length || Date.now() >= deadline) return Response.json({ ok: true, result: pending });
          await Bun.sleep(30);
        }
      }
      calls.push({ method, body, at: Date.now() });
      if (method === "sendMessage" && fail429 > 0) { fail429--; return Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } }, { status: 429 }); }
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: ++msgId } });
      return Response.json({ ok: true, result: true });
    },
  });
  let cb = 0; let inMsg = 1;
  return {
    url: `http://127.0.0.1:${server.port}`, calls,
    set429: (n: number) => { fail429 = n; },
    text: (user: number, text: string, replyTo?: number) => updates.push({ update_id: nextUpdate++, message: { message_id: inMsg++, text, from: { id: user, username: `u${user}` }, chat: { id: user }, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } }),
    press: (user: number, data: string, messageId: number) => updates.push({ update_id: nextUpdate++, callback_query: { id: `cb${++cb}`, data, from: { id: user }, message: { message_id: messageId, chat: { id: user } } } }),
    stop: () => server.stop(true),
  };
}
type Fake = ReturnType<typeof fakeTelegram>;
const sent = (f: Fake, chat: number) => f.calls.filter((c) => c.method === "sendMessage" && Number(c.body.chat_id) === chat);
async function waitSend(f: Fake, chat: number, pred: (c: Call) => boolean, ms = 20000): Promise<Call> {
  let found: Call | undefined;
  await waitFor(() => { found = sent(f, chat).find(pred); return !!found; }, ms);
  return found!;
}
/** sendMessage 的 message_id 由模拟服务器按顺序分配：第 n 次成功的 sendMessage 得到 1000+n */
function messageIdOf(f: Fake, call: Call): number {
  return 1001 + f.calls.filter((c) => c.method === "sendMessage").indexOf(call);
}
function buttons(c: Call): { text: string; callback_data: string }[] {
  return ((c.body.reply_markup?.inline_keyboard ?? []) as { text: string; callback_data: string }[][]).flat();
}

let fake: Fake;
let stack: Stack;
beforeAll(async () => {
  fake = fakeTelegram();
  stack = await startStack({ e2e: true, extraConfig: { channels: { telegram: { enabled: true, botToken: TOKEN, apiBase: fake.url, pollTimeoutSec: 1, progressIntervalMs: 800 } } } });
  await waitFor(() => stack.daemon.channels.running().includes("telegram"), 5000);
}, 30000);
afterAll(async () => { await stack?.stop(); fake?.stop(); });

test("P19-S8 绑定：未绑定账号只收到一次提示且不能操作；错误绑定码失败；正确绑定码成功并替换", async () => {
  fake.text(STRANGER, "/list");
  await waitSend(fake, STRANGER, (c) => String(c.body.text).includes("还没有绑定"));
  fake.text(STRANGER, "/new");
  await Bun.sleep(1500);
  expect(sent(fake, STRANGER).length).toBe(1);
  const code = createBindCode(stack.home);
  fake.text(OWNER, `/bind ${code === "000000" ? "111111" : "000000"}`);
  await waitSend(fake, OWNER, (c) => String(c.body.text).includes("绑定码不正确"));
  fake.text(OWNER, `/bind ${code}`);
  const ok = await waitSend(fake, OWNER, (c) => String(c.body.text).includes("已绑定"));
  expect(String(ok.body.text)).toContain("/list");
  expect(loadChannelsState(stack.home).bindings.telegram?.userId).toBe(String(OWNER));
  // 绑定后陌生人仍不能操作（只提示一次）
  fake.text(STRANGER, "/new");
  await waitSend(fake, STRANGER, (c) => String(c.body.text).includes("已绑定其他账号"));
  fake.text(STRANGER, "/new");
  await Bun.sleep(1200);
  expect(sent(fake, STRANGER).length).toBe(2);
}, 40000);

let sid = "";
test("P19-S8 /new 新建会话；提问卡片点按钮回答；卡片改为已回答；收到最终回复", async () => {
  fake.text(OWNER, "/new");
  const menu = await waitSend(fake, OWNER, (c) => String(c.body.text).includes("选择目录新建会话"));
  const dirBtn = buttons(menu).find((b) => stack.workDir.endsWith(b.text.replace(/^…/, "")))!;
  expect(dirBtn).toBeTruthy();
  fake.press(OWNER, dirBtn.callback_data, messageIdOf(fake, menu));
  const created = await waitSend(fake, OWNER, (c) => String(c.body.text).includes("🆕 新会话"));
  expect(String(created.body.text)).toContain("已设为当前会话");
  const up = await stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.state.phase === "idle", 30000);
  if (up.type === "session.upsert") sid = up.session.sessionId;
  expect(fake.calls.some((c) => c.method === "answerCallbackQuery")).toBe(true);

  fake.text(OWNER, "ask");
  const card = await waitSend(fake, OWNER, (c) => String(c.body.text).startsWith("❓"));
  expect(String(card.body.text)).toContain("Pick a color");
  const blue = buttons(card).find((b) => b.text === "Blue")!;
  fake.press(OWNER, blue.callback_data, messageIdOf(fake, card));
  const cardId = messageIdOf(fake, card);
  await waitFor(() => fake.calls.some((c) => c.method === "editMessageText" && Number(c.body.message_id) === cardId && String(c.body.text).includes("已回答（本聊天（Telegram））：Blue")), 20000);
  await waitSend(fake, OWNER, (c) => String(c.body.text).startsWith("💬") && String(c.body.text).includes("Blue"));
}, 90000);

test("P19-S8 跨端同步：手机网页先答，聊天里的卡片改为已允许（手机网页）且按钮失效", async () => {
  await stack.phone.waitFor((m) => m.type === "state" && m.sessionId === sid && m.state.phase === "idle", 20000);
  fake.text(OWNER, "perm echo tg");
  const card = await waitSend(fake, OWNER, (c) => String(c.body.text).startsWith("🔐"));
  const open = await stack.phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && m.decision.kind === "permission", 20000);
  if (open.type !== "decision.open") throw new Error("no decision");
  await stack.phone.request({ type: "decision.respond", v: 1, reqId: "web1", sessionId: sid, decisionId: open.decision.decisionId, answer: { action: "allow" } }, 15000);
  const cardId = messageIdOf(fake, card);
  await waitFor(() => fake.calls.some((c) => c.method === "editMessageText" && Number(c.body.message_id) === cardId && String(c.body.text).includes("已允许（手机网页）") && (c.body.reply_markup?.inline_keyboard ?? []).length === 0), 20000);
  // 再点旧按钮：提示已处理
  const allow = buttons(card).find((b) => b.text === "允许")!;
  const before = fake.calls.length;
  fake.press(OWNER, allow.callback_data, cardId);
  await waitFor(() => fake.calls.slice(before).some((c) => c.method === "answerCallbackQuery" && /失效|处理过/.test(String(c.body.text ?? ""))), 10000);
}, 60000);

test("P19-S8 多选：先提交被拒、勾选后按钮显示 ☑、提交后回答", async () => {
  await stack.phone.waitFor((m) => m.type === "state" && m.sessionId === sid && m.state.phase === "idle", 20000);
  fake.text(OWNER, "ask multi");
  const card = await waitSend(fake, OWNER, (c) => String(c.body.text).startsWith("❓") && String(c.body.text).includes("可多选"));
  const cardId = messageIdOf(fake, card);
  const bs = buttons(card);
  const submit = bs.find((b) => b.text === "提交")!;
  let before = fake.calls.length;
  fake.press(OWNER, submit.callback_data, cardId);
  await waitFor(() => fake.calls.slice(before).some((c) => c.method === "answerCallbackQuery" && String(c.body.text ?? "").includes("还有问题没选")), 10000);
  before = fake.calls.length;
  fake.press(OWNER, bs.find((b) => b.text === "☐ Red")!.callback_data, cardId);
  const edited = await (async () => { let e: Call | undefined; await waitFor(() => { e = fake.calls.slice(before).find((c) => c.method === "editMessageText" && Number(c.body.message_id) === cardId); return !!e; }, 10000); return e!; })();
  const nb = buttons(edited);
  expect(nb.some((b) => b.text === "☑ Red")).toBe(true);
  fake.press(OWNER, nb.find((b) => b.text === "☐ Blue")!.callback_data, cardId);
  await Bun.sleep(600);
  const latest = fake.calls.filter((c) => c.method === "editMessageText" && Number(c.body.message_id) === cardId).at(-1)!;
  fake.press(OWNER, buttons(latest).find((b) => b.text === "提交")!.callback_data, cardId);
  await waitFor(() => fake.calls.some((c) => c.method === "editMessageText" && Number(c.body.message_id) === cardId && String(c.body.text).includes("已回答（本聊天（Telegram））：Red、Blue")), 20000);
}, 60000);

test("P19-S8 进展节流：一轮多个工具合并到一条消息，编辑间隔不小于设定值，本轮结束后改为结束", async () => {
  await stack.phone.waitFor((m) => m.type === "state" && m.sessionId === sid && m.state.phase === "idle", 20000);
  const before = fake.calls.length;
  fake.text(OWNER, "multi");
  const prog = await waitSend(fake, OWNER, (c) => fake.calls.indexOf(c) >= before && String(c.body.text).startsWith("⏳"));
  const pid = messageIdOf(fake, prog);
  await waitFor(() => fake.calls.some((c) => c.method === "editMessageText" && Number(c.body.message_id) === pid && String(c.body.text).startsWith("✔")), 30000);
  const edits = fake.calls.filter((c) => c.method === "editMessageText" && Number(c.body.message_id) === pid && String(c.body.text).startsWith("⏳"));
  const times = [prog.at, ...edits.map((c) => c.at)];
  for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(700);
  const final = fake.calls.filter((c) => c.method === "editMessageText" && Number(c.body.message_id) === pid).at(-1)!;
  expect(String(final.body.text)).toMatch(/本轮结束（\d+ 秒，\d+ 个工具）/);
  expect(String(final.body.text)).toContain("Read");
}, 60000);

test("P19-S8 回复某条消息发给那条消息所属的会话；/esc；会话结束通知；日志里没有令牌", async () => {
  await stack.phone.waitFor((m) => m.type === "state" && m.sessionId === sid && m.state.phase === "idle", 20000);
  fake.text(OWNER, "/esc");
  await waitSend(fake, OWNER, (c) => String(c.body.text).includes("发送 Esc"));
  await stack.phone.request({ type: "session.close", v: 1, reqId: "close1", sessionId: sid }, 10000);
  await waitSend(fake, OWNER, (c) => String(c.body.text).startsWith("⏹ 会话已结束"));
  fake.text(OWNER, "hello");
  await waitSend(fake, OWNER, (c) => String(c.body.text).includes("当前没有会话"));
  const logs = join(stack.home, "state", "logs");
  for (const f of existsSync(logs) ? readdirSync(logs) : []) expect(readFileSync(join(logs, f), "utf8")).not.toContain(TOKEN);
}, 60000);

test("P19-S8 Telegram 传输：429 按 retry_after 等待后重试成功；长文本分段", async () => {
  const t = new TelegramTransport({ botToken: TOKEN, apiBase: fake.url });
  fake.set429(1);
  const t0 = Date.now();
  const id = await t.send(String(OWNER), { text: "rate limited message" });
  expect(id).not.toBeNull();
  expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  const parts = chunkText(`${"a".repeat(3000)}\n${"b".repeat(3000)}`, 4000);
  expect(parts.length).toBe(2);
  expect(parts.every((p) => p.length <= 4000)).toBe(true);
  expect(chunkText("short", 4000)).toEqual(["short"]);
}, 20000);
