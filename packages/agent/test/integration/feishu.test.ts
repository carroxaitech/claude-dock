import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { startStack, type Stack } from "./helpers";
import { createBindCode, loadChannelsState } from "../../src/daemon/channels/store";
import { decodeFrame, encodeFrame, header, type PbFrame } from "../../src/daemon/channels/pbframe";
import { waitFor } from "../util";

const APP_ID = "cli_fake_app_0001";
const APP_SECRET = "fake-app-secret-0123456789abcdef";
const OWNER = "ou_owner_1"; const OWNER_CHAT = "oc_owner_chat";
const STRANGER = "ou_stranger"; const STRANGER_CHAT = "oc_stranger_chat";

interface ApiCall { method: string; path: string; body: Record<string, any>; auth: string; at: number }
/** 本地模拟的飞书：长连接地址、访问凭证、发消息 / 改卡片接口 + WebSocket（protobuf 帧） */
function fakeFeishu() {
  const api: ApiCall[] = [];
  const acks: PbFrame[] = []; const pings: PbFrame[] = [];
  let sock: ServerWebSocket<unknown> | null = null;
  let msgN = 0; let seq = 100n; let evN = 0;
  let port = 0;
  const server: { port?: number; stop: (force?: boolean) => void } = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req, srv): Promise<Response | undefined> {
      const u = new URL(req.url);
      if (u.pathname === "/ws") { if (srv.upgrade(req)) return undefined; return new Response("no", { status: 400 }); }
      const body = req.method === "GET" ? {} : await req.json().catch(() => ({})) as Record<string, any>;
      if (u.pathname === "/callback/ws/endpoint") {
        if (body.AppID !== APP_ID || body.AppSecret !== APP_SECRET) return Response.json({ code: 514, msg: "auth failed" });
        return Response.json({ code: 0, data: { URL: `ws://127.0.0.1:${port}/ws?device_id=d1&service_id=7`, ClientConfig: { PingInterval: 1, ReconnectCount: -1, ReconnectInterval: 2, ReconnectNonce: 0 } } });
      }
      if (u.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        if (body.app_id !== APP_ID || body.app_secret !== APP_SECRET) return Response.json({ code: 10014, msg: "app secret invalid" });
        return Response.json({ code: 0, tenant_access_token: "t-fake-tenant-token", expire: 7200 });
      }
      api.push({ method: req.method, path: u.pathname + u.search, body, auth: req.headers.get("authorization") ?? "", at: Date.now() });
      if (req.method === "POST" && u.pathname === "/open-apis/im/v1/messages") return Response.json({ code: 0, data: { message_id: `om_${++msgN}` } });
      if (req.method === "PATCH" && u.pathname.startsWith("/open-apis/im/v1/messages/")) return Response.json({ code: 0, data: {} });
      return Response.json({ code: 404 });
    },
    websocket: {
      open(ws) { sock = ws; },
      message(_ws, data) {
        const f = decodeFrame(typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));
        if (header(f, "type") === "ping") pings.push(f); else acks.push(f);
      },
      close() { sock = null; },
    },
  });
  port = server.port ?? 0;
  const sendFrames = (payload: object, opts: { type?: string; split?: number } = {}): bigint => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const parts = opts.split ?? 1;
    const id = `msg-${++evN}`;
    const firstSeq = seq + 1n;
    for (let i = 0; i < parts; i++) {
      const chunk = bytes.subarray(Math.floor((bytes.length * i) / parts), Math.floor((bytes.length * (i + 1)) / parts));
      sock!.send(encodeFrame({ seqId: ++seq, logId: 900n + seq, service: 7, method: 1, headers: [
        { key: "type", value: opts.type ?? "event" }, { key: "message_id", value: id }, { key: "sum", value: String(parts) }, { key: "seq", value: String(i) }, { key: "trace_id", value: `t${evN}` },
      ], payload: chunk }));
    }
    return firstSeq;
  };
  return {
    url: `http://127.0.0.1:${port}`, api, acks, pings,
    connected: () => sock !== null,
    text: (user: string, chat: string, text: string, opts: { split?: number; eventId?: string } = {}) => sendFrames({
      schema: "2.0", header: { event_id: opts.eventId ?? `ev-${++evN}`, event_type: "im.message.receive_v1" },
      event: { sender: { sender_id: { open_id: user }, sender_type: "user" }, message: { message_id: `om_in_${evN}`, chat_id: chat, chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) } },
    }, opts),
    press: (user: string, chat: string, d: string, messageId: string, type = "event") => sendFrames({
      schema: "2.0", header: { event_id: `ev-${++evN}`, event_type: "card.action.trigger" },
      event: { operator: { open_id: user }, action: { value: { d }, tag: "button" }, context: { open_message_id: messageId, open_chat_id: chat } },
    }, { type }),
    menu: (user: string, eventKey: string) => sendFrames({
      schema: "2.0", header: { event_id: `ev-${++evN}`, event_type: "application.bot.menu_v6" },
      event: { operator: { operator_id: { open_id: user } }, event_key: eventKey },
    }),
    stop: () => server.stop(true),
  };
}
type Fake = ReturnType<typeof fakeFeishu>;
const cardOf = (c: ApiCall) => JSON.parse(String(c.body.content)) as { schema?: string; body?: { elements: Record<string, any>[] }; elements?: Record<string, any>[] };
const cardElements = (c: ApiCall) => cardOf(c).body?.elements ?? cardOf(c).elements ?? [];
const textOf = (c: ApiCall) => String(cardElements(c)[0]?.text?.content ?? "");
const buttonsOf = (c: ApiCall) => {
  const out: Array<{ text: { content: string }; value: { d: string } }> = [];
  const collect = (els: Record<string, any>[]) => {
    for (const e of els) {
      if (e.tag === "button") {
        const d = e.behaviors?.[0]?.value?.d ?? e.value?.d;
        if (typeof d === "string") out.push({ text: e.text, value: { d } });
      } else if (e.tag === "action" && Array.isArray(e.actions)) {
        for (const a of e.actions) out.push(a);
      } else if (e.tag === "column_set" && Array.isArray(e.columns)) {
        for (const col of e.columns) if (Array.isArray(col.elements)) collect(col.elements);
      }
    }
  };
  collect(cardElements(c));
  return out;
};
const posts = (f: Fake, chat: string) => f.api.filter((c) => c.method === "POST" && c.body.receive_id === chat);
const msgIdOf = (f: Fake, c: ApiCall) => `om_${f.api.filter((x) => x.method === "POST" && x.path.startsWith("/open-apis/im/v1/messages")).indexOf(c) + 1}`;
async function waitPost(f: Fake, chat: string, pred: (t: string) => boolean, ms = 20000): Promise<ApiCall> {
  let found: ApiCall | undefined;
  await waitFor(() => { found = posts(f, chat).find((c) => pred(textOf(c))); return !!found; }, ms);
  return found!;
}
const ackFor = (f: Fake, seqId: bigint) => f.acks.find((a) => a.seqId === seqId);
const ackData = (a: PbFrame) => { const j = JSON.parse(new TextDecoder().decode(a.payload!)) as { code: number; data: string | null }; return { code: j.code, data: j.data ? JSON.parse(Buffer.from(j.data, "base64").toString("utf8")) as Record<string, any> : null }; };

let fake: Fake;
let stack: Stack;
beforeAll(async () => {
  fake = fakeFeishu();
  stack = await startStack({ e2e: true, extraConfig: { channels: { feishu: { enabled: true, appId: APP_ID, appSecret: APP_SECRET, apiBase: fake.url, progressIntervalMs: 800 } } } });
  await waitFor(() => fake.connected(), 10000);
}, 30000);
afterAll(async () => { await stack?.stop(); fake?.stop(); });

test("P19-S9 长连接：ping 带 service_id；事件帧收到 ack（原 SeqID、加 biz_rt、code 200）；未绑定只提示一次；重复事件只处理一次", async () => {
  await waitFor(() => fake.pings.length > 0, 5000);
  expect(fake.pings[0]!.service).toBe(7);
  expect(fake.pings[0]!.method).toBe(0);
  const s1 = fake.text(STRANGER, STRANGER_CHAT, "/list", { eventId: "dup-1" });
  await waitPost(fake, STRANGER_CHAT, (t) => t.includes("还没有绑定"));
  const a = ackFor(fake, s1)!;
  expect(a).toBeTruthy();
  expect(a.logId).toBe(900n + s1);
  expect(header(a, "biz_rt")).toMatch(/^\d+$/);
  expect(ackData(a).code).toBe(200);
  expect(posts(fake, STRANGER_CHAT)[0]!.auth).toBe("Bearer t-fake-tenant-token");
  fake.text(STRANGER, STRANGER_CHAT, "/list", { eventId: "dup-1" });
  fake.text(STRANGER, STRANGER_CHAT, "/new");
  await Bun.sleep(1200);
  expect(posts(fake, STRANGER_CHAT).length).toBe(1);
}, 30000);

let sid = "";
test("P19-S9 分片的 /bind 重组后绑定成功；/new 卡片按钮新建会话，回调 ack 带 toast", async () => {
  const code = createBindCode(stack.home);
  fake.text(OWNER, OWNER_CHAT, `/bind ${code}`, { split: 3 });
  await waitPost(fake, OWNER_CHAT, (t) => t.includes("已绑定"));
  expect(loadChannelsState(stack.home).bindings.feishu?.userId).toBe(OWNER);
  fake.text(OWNER, OWNER_CHAT, "/new");
  const menu = await waitPost(fake, OWNER_CHAT, (t) => t.includes("选择目录新建会话"));
  const btn = buttonsOf(menu).find((b) => stack.workDir.endsWith(b.text.content.replace(/^…/, "")))!;
  const s = fake.press(OWNER, OWNER_CHAT, btn.value.d, msgIdOf(fake, menu));
  await waitFor(() => !!ackFor(fake, s), 5000);
  expect(ackData(ackFor(fake, s)!).data).toEqual({ toast: { type: "info", content: "正在打开…" } });
  await waitPost(fake, OWNER_CHAT, (t) => t.startsWith("🆕 新会话"));
  const up = await stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.state.phase === "idle", 30000);
  if (up.type === "session.upsert") sid = up.session.sessionId;
}, 60000);

test("P19-S9 提问卡片：按钮回调（类型头为 card 也处理）→ 卡片改为已回答 → 收到最终回复；日志里没有应用密钥", async () => {
  fake.text(OWNER, OWNER_CHAT, "ask");
  const card = await waitPost(fake, OWNER_CHAT, (t) => t.startsWith("❓"));
  const mid = msgIdOf(fake, card);
  const blue = buttonsOf(card).find((b) => b.text.content === "Blue")!;
  const s = fake.press(OWNER, OWNER_CHAT, blue.value.d, mid, "card");
  await waitFor(() => !!ackFor(fake, s), 5000);
  expect(ackData(ackFor(fake, s)!).data).toEqual({ toast: { type: "info", content: "已提交" } });
  await waitFor(() => fake.api.some((c) => c.method === "PATCH" && c.path.endsWith(`/${mid}`) && textOf(c).includes("已回答（本聊天（飞书））：Blue") && buttonsOf(c).length === 0), 20000);
  await waitPost(fake, OWNER_CHAT, (t) => t.startsWith("💬") && t.includes("Blue"));
  // 跨端：手机网页回答权限确认，飞书卡片同步
  await stack.phone.waitFor((m) => m.type === "state" && m.sessionId === sid && m.state.phase === "idle", 20000);
  fake.text(OWNER, OWNER_CHAT, "perm echo fs");
  const pcard = await waitPost(fake, OWNER_CHAT, (t) => t.startsWith("🔐"));
  const open = await stack.phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && m.decision.kind === "permission", 20000);
  if (open.type !== "decision.open") throw new Error("no decision");
  await stack.phone.request({ type: "decision.respond", v: 1, reqId: "fs-web", sessionId: sid, decisionId: open.decision.decisionId, answer: { action: "allow" } }, 15000);
  const pmid = msgIdOf(fake, pcard);
  await waitFor(() => fake.api.some((c) => c.method === "PATCH" && c.path.endsWith(`/${pmid}`) && textOf(c).includes("已允许（手机网页）")), 20000);
  // 机器人底部自定义菜单（application.bot.menu_v6）点击 event_key="list" 触发会话列表
  fake.menu(OWNER, "list");
  await waitPost(fake, OWNER_CHAT, (t) => t.includes("会话列表"));
  const logs = join(stack.home, "state", "logs");
  for (const f of existsSync(logs) ? readdirSync(logs) : []) {
    const t = readFileSync(join(logs, f), "utf8");
    expect(t).not.toContain(APP_SECRET);
    expect(t).not.toContain("t-fake-tenant-token");
  }
}, 90000);
