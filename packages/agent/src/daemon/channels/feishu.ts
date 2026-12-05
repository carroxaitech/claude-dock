/**
 * 飞书传输（P19-S9）：企业自建应用 + 长连接（WebSocket，无需公网地址）+ 消息卡片按钮。
 * 协议取自官方 Go SDK（ws/client_transport.go、client_session.go、client_message.go、model.go），未引入 SDK：
 * - POST {apiBase}/callback/ws/endpoint，body {"AppID","AppSecret"}，返回 data.URL 与 data.ClientConfig（PingInterval 等）；
 *   URL 的 service_id 查询参数用于 ping 帧；
 * - 帧为 protobuf（pbframe.ts）；method 0 控制（ping / pong，pong 负载是新的 ClientConfig），1 数据；
 * - 数据帧按 sum / seq / message_id 重组，处理后回 ack：原帧加 biz_rt 头，负载 {"code":200,"headers":null,"data":base64(响应 JSON)}；
 * - 消息事件 im.message.receive_v1；卡片按钮回调 card.action.trigger（类型头为 event 或 card 都处理），
 *   回调须在 3 秒内应答，响应里可带 toast；卡片内容随后用"更新应用发送的消息卡片"接口改写。
 * - 发送与改写用 tenant_access_token（/open-apis/auth/v3/tenant_access_token/internal，提前 60 秒刷新）。
 * 应用密钥与访问凭证不写日志。
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { log } from "../../log";
import { guessMime, isImageFile } from "../files/mime";
import { decodeFrame, encodeFrame, FrameAssembler, FRAME_CONTROL, FRAME_DATA, header, type PbFrame } from "./pbframe";
import type { ChatEvent, ChatFileAttachment, ChatMessage, ChatTransport } from "./types";

export interface FeishuOptions {
  appId: string;
  appSecret: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
  /** 卡片回调等待桥给出 toast 的最长时间（默认 2000 ms，须小于飞书的 3 秒） */
  cardAckWaitMs?: number;
}
interface ClientConfig { PingInterval?: number; ReconnectInterval?: number }
interface PendingCard { frame: PbFrame; timer: ReturnType<typeof setTimeout>; startedAt: number }

const te = new TextEncoder();
const td = new TextDecoder();

/**
 * 飞书消息卡片（JSON 2.0 结构，已在飞书开放平台 POST + PATCH 实测通过）：
 * - codeBlock 不使用 ``` 代码块（飞书移动端会强制折叠为 5 行），改用分割线 + plain_text 全量直出；
 * - 多按钮行（>=2）使用 column_set + flex_mode="none" 在移动端横向并排（如 2×4 TUI 按键栏）；
 * - 统一使用 schema: "2.0" + config.update_multi: true，保证 PATCH 原地更新前后 schema 一致。
 */
export function feishuCard(m: ChatMessage): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    { tag: "div", text: { tag: "plain_text", content: m.text || " " } },
  ];
  if (m.codeBlock !== undefined) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "div", text: { tag: "plain_text", content: m.codeBlock || " " } });
    if (m.buttons?.length) elements.push({ tag: "hr" });
  }
  for (const row of m.buttons ?? []) {
    if (row.length >= 2) {
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "small",
        columns: row.map((b) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: b.text },
              type: "default",
              width: "fill",
              size: "small",
              behaviors: [{ type: "callback", value: { d: b.data } }],
            },
          ],
        })),
      });
    } else if (row.length === 1) {
      const b = row[0]!;
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: b.text },
        type: "default",
        width: "fill",
        behaviors: [{ type: "callback", value: { d: b.data } }],
      });
    }
  }
  return { schema: "2.0", config: { update_multi: true }, body: { elements } };
}

export class FeishuTransport implements ChatTransport {
  readonly name = "feishu" as const;
  readonly maxText = 3000;
  readonly maxSendFileBytes = 30 * 1024 * 1024;
  readonly maxRecvFileBytes = 50 * 1024 * 1024;
  private o: FeishuOptions;
  private running = false;
  private ws: WebSocket | null = null;
  private serviceId = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingIntervalSec = 120;
  private assembler = new FrameAssembler();
  private seenEvents = new Map<string, number>();
  private pendingCards = new Map<string, PendingCard>();
  private token: { value: string; expiresAt: number } | null = null;
  private onEvent: ((e: ChatEvent) => void) | null = null;
  private cardSeq = 0;

  constructor(o: FeishuOptions) { this.o = o; }
  private base(): string { return (this.o.apiBase || "https://open.feishu.cn").replace(/\/+$/, ""); }
  private f(): typeof fetch { return this.o.fetchFn ?? fetch; }

  start(onEvent: (e: ChatEvent) => void): void {
    if (this.running) return;
    this.running = true;
    this.onEvent = onEvent;
    void this.connectLoop();
  }
  stop(): void {
    this.running = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const p of this.pendingCards.values()) clearTimeout(p.timer);
    this.pendingCards.clear();
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }

  private async connectLoop(): Promise<void> {
    let backoff = 2;
    while (this.running) {
      try {
        const ep = await this.fetchEndpoint();
        await this.runSocket(ep.url, ep.config);
        backoff = 2;
      } catch (e) {
        log("warn", "feishu", "connect failed", { error: String((e as Error).message ?? e).slice(0, 120), backoffSec: backoff });
      }
      if (!this.running) break;
      await Bun.sleep(backoff * 1000);
      backoff = Math.min(60, backoff * 2);
    }
  }

  private async fetchEndpoint(): Promise<{ url: string; config: ClientConfig }> {
    const r = await this.f()(`${this.base()}/callback/ws/endpoint`, {
      method: "POST", headers: { "content-type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: this.o.appId, AppSecret: this.o.appSecret }),
    });
    if (!r.ok) throw new Error(`endpoint http ${r.status}`);
    const j = await r.json() as { code?: number; msg?: string; data?: { URL?: string; ClientConfig?: ClientConfig } };
    if (j.code !== 0 || !j.data?.URL) throw new Error(`endpoint code ${j.code ?? "?"}`);
    return { url: j.data.URL, config: j.data.ClientConfig ?? {} };
  }

  /** 连接并运行到断开为止 */
  private runSocket(url: string, config: ClientConfig): Promise<void> {
    return new Promise((resolve) => {
      try { this.serviceId = Number.parseInt(new URL(url).searchParams.get("service_id") ?? "0", 10) || 0; } catch { this.serviceId = 0; }
      this.applyConfig(config);
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      let lastFrame = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - lastFrame > (2 * this.pingIntervalSec + 5) * 1000) { try { ws.close(); } catch { /* ignore */ } }
      }, 5000);
      ws.onopen = () => {
        log("info", "feishu", "connected", {});
        this.sendPing();
        this.restartPing();
      };
      ws.onmessage = (ev) => {
        lastFrame = Date.now();
        try {
          const data = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : typeof ev.data === "string" ? te.encode(ev.data) : new Uint8Array(ev.data as ArrayBuffer);
          this.onFrame(decodeFrame(data));
        } catch (e) { log("warn", "feishu", "bad frame", { error: String(e).slice(0, 120) }); }
      };
      const done = () => { clearInterval(watchdog); if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; } if (this.ws === ws) this.ws = null; resolve(); };
      ws.onclose = () => { log("info", "feishu", "disconnected", {}); done(); };
      ws.onerror = () => { /* onclose 随后触发 */ };
    });
  }

  private applyConfig(c: ClientConfig): void {
    if (typeof c.PingInterval === "number" && c.PingInterval > 0) this.pingIntervalSec = c.PingInterval;
  }
  private restartPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.sendPing(), Math.max(1, this.pingIntervalSec) * 1000);
  }
  private sendPing(): void {
    this.write({ seqId: 0n, logId: 0n, service: this.serviceId, method: FRAME_CONTROL, headers: [{ key: "type", value: "ping" }] });
  }
  private write(f: PbFrame): void {
    try { this.ws?.send(encodeFrame(f) as Uint8Array<ArrayBuffer>); } catch { /* ignore */ }
  }

  private onFrame(f: PbFrame): void {
    const type = header(f, "type") ?? "";
    if (f.method === FRAME_CONTROL) {
      if (type === "pong" && f.payload?.length) {
        try {
          const before = this.pingIntervalSec;
          this.applyConfig(JSON.parse(td.decode(f.payload)) as ClientConfig);
          if (before !== this.pingIntervalSec) this.restartPing();
        } catch { /* ignore */ }
      }
      return;
    }
    if (f.method !== FRAME_DATA) return;
    const startedAt = Date.now();
    const payload = this.assembler.push(f);
    if (!payload) return;
    let body: Record<string, any>;
    try { body = JSON.parse(td.decode(payload)) as Record<string, any>; } catch { this.ack(f, startedAt, null); return; }
    const eventType = String(body.header?.event_type ?? body.type ?? "");
    if (eventType === "card.action.trigger" || type === "card") { this.onCard(f, body, startedAt); return; }
    this.ack(f, startedAt, null);
    if (eventType === "im.message.receive_v1") this.onMessage(body);
    else if (eventType === "im.chat.access_event.bot_p2p_chat_entered_v1") this.onChatEntered(body);
    else if (eventType === "application.bot.menu_v6") this.onBotMenu(body);
  }

  /** ack：原帧（SeqID、LogID、service、method 不变）+ biz_rt 头，负载为响应 JSON；data 为响应内容的 base64 */
  private ack(f: PbFrame, startedAt: number, response: Record<string, unknown> | null): void {
    const resp = { code: 200, headers: null, data: response ? Buffer.from(JSON.stringify(response), "utf8").toString("base64") : null };
    this.write({ ...f, headers: [...f.headers, { key: "biz_rt", value: String(Date.now() - startedAt) }], payload: te.encode(JSON.stringify(resp)) });
  }

  private dedup(id: string): boolean {
    if (!id) return false;
    const t = Date.now();
    if (this.seenEvents.has(id)) return true;
    this.seenEvents.set(id, t);
    if (this.seenEvents.size > 1000) for (const [k, v] of this.seenEvents) { if (t - v > 30 * 60 * 1000 || this.seenEvents.size > 800) this.seenEvents.delete(k); else break; }
    return false;
  }

  private onChatEntered(body: Record<string, any>): void {
    if (this.dedup(String(body.header?.event_id ?? ""))) return;
    const ev = body.event ?? {};
    const chatId = String(ev.chat_id ?? "");
    const userId = String(ev.operator_id?.open_id ?? ev.operator_id?.user_id ?? "");
    if (!chatId || !userId) return;
    this.onEvent?.({ kind: "chat_entered", chatId, userId });
  }

  /** 飞书机器人底部自定义菜单点击事件（application.bot.menu_v6）：event_key 通用映射为 /命令 */
  private onBotMenu(body: Record<string, any>): void {
    if (this.dedup(String(body.header?.event_id ?? ""))) return;
    const ev = body.event ?? {};
    const userId = String(ev.operator?.operator_id?.open_id ?? ev.operator?.operator_id?.user_id ?? "");
    const rawKey = String(ev.event_key ?? "").trim();
    if (!userId || !rawKey) return;
    const text = rawKey.startsWith("/") ? rawKey : `/${rawKey}`;
    this.onEvent?.({ kind: "text", chatId: "", userId, text });
  }

  private onMessage(body: Record<string, any>): void {
    if (this.dedup(String(body.header?.event_id ?? ""))) return;
    const ev = body.event ?? {};
    if (ev.sender?.sender_type === "app") return;
    const msg = ev.message ?? {};
    const userId = String(ev.sender?.sender_id?.open_id ?? "");
    const chatId = String(msg.chat_id ?? "");
    const messageId = String(msg.message_id ?? "");
    if (!userId || !chatId) return;
    const replyTo = msg.parent_id ? String(msg.parent_id) : undefined;
    const msgType = String(msg.message_type ?? "");
    let contentObj: Record<string, any> = {};
    try { contentObj = JSON.parse(String(msg.content ?? "{}")) as Record<string, any>; } catch { contentObj = {}; }

    if (msgType === "text") {
      const text = String(contentObj.text ?? "").replace(/@_user_\d+/g, "").trim();
      if (!text) return;
      this.onEvent?.({ kind: "text", chatId, userId, text, ...(replyTo ? { replyTo } : {}) });
      return;
    }

    if (msgType === "image" && typeof contentObj.image_key === "string" && messageId) {
      const key = contentObj.image_key;
      const files: ChatFileAttachment[] = [{
        name: `feishu_img_${key.slice(-8)}.png`,
        mime: "image/png",
        isImage: true,
        download: () => this.downloadResource(messageId, key, "image"),
      }];
      this.onEvent?.({ kind: "file", chatId, userId, files, ...(replyTo ? { replyTo } : {}) });
      return;
    }

    if ((msgType === "file" || msgType === "audio" || msgType === "media") && typeof contentObj.file_key === "string" && messageId) {
      const key = contentObj.file_key;
      const fallbackExt = msgType === "audio" ? ".ogg" : msgType === "media" ? ".mp4" : ".bin";
      const name = typeof contentObj.file_name === "string" && contentObj.file_name.trim()
        ? contentObj.file_name.trim()
        : `feishu_${msgType}_${key.slice(-8)}${fallbackExt}`;
      const files: ChatFileAttachment[] = [{
        name,
        mime: guessMime(name),
        isImage: isImageFile(name),
        download: () => this.downloadResource(messageId, key, "file"),
      }];
      this.onEvent?.({ kind: "file", chatId, userId, files, ...(replyTo ? { replyTo } : {}) });
      return;
    }

    // 飞书图文混发常为 post（富文本）：同时提取文字与内嵌图片
    if (msgType === "post") {
      const postRoot = (contentObj.zh_cn || contentObj.en_us || contentObj) as { title?: string; content?: unknown[][] };
      const textParts: string[] = [];
      if (typeof postRoot.title === "string" && postRoot.title.trim()) textParts.push(postRoot.title.trim());
      const files: ChatFileAttachment[] = [];
      const rows = Array.isArray(postRoot.content) ? postRoot.content : [];
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const lineParts: string[] = [];
        for (const el of row) {
          if (!el || typeof el !== "object") continue;
          const node = el as Record<string, unknown>;
          if (node.tag === "text" && typeof node.text === "string") lineParts.push(node.text);
          else if (node.tag === "img" && typeof node.image_key === "string" && messageId) {
            const key = node.image_key;
            files.push({
              name: `feishu_img_${key.slice(-8)}.png`,
              mime: "image/png",
              isImage: true,
              download: () => this.downloadResource(messageId, key, "image"),
            });
          }
        }
        const line = lineParts.join("").replace(/@_user_\d+/g, "").trim();
        if (line) textParts.push(line);
      }
      const caption = textParts.join("\n").trim();
      if (files.length) {
        this.onEvent?.({ kind: "file", chatId, userId, files, ...(caption ? { caption } : {}), ...(replyTo ? { replyTo } : {}) });
      } else if (caption) {
        this.onEvent?.({ kind: "text", chatId, userId, text: caption, ...(replyTo ? { replyTo } : {}) });
      }
    }
  }

  private onCard(f: PbFrame, body: Record<string, any>, startedAt: number): void {
    const ev = body.event ?? body;
    const data = ev.action?.value?.d;
    const userId = String(ev.operator?.open_id ?? ev.open_id ?? "");
    const messageId = String(ev.context?.open_message_id ?? ev.open_message_id ?? "");
    const chatId = String(ev.context?.open_chat_id ?? ev.open_chat_id ?? "");
    if (typeof data !== "string" || !userId) { this.ack(f, startedAt, {}); return; }
    const callbackId = `card-${++this.cardSeq}`;
    // 3 秒内必须应答：最多等桥给出 toast 文字，到时间还没有就先空应答
    const timer = setTimeout(() => {
      const p = this.pendingCards.get(callbackId);
      if (p) { this.pendingCards.delete(callbackId); this.ack(p.frame, p.startedAt, {}); }
    }, this.o.cardAckWaitMs ?? 2000);
    this.pendingCards.set(callbackId, { frame: f, timer, startedAt });
    this.onEvent?.({ kind: "button", chatId, userId, data, callbackId, messageId });
  }

  async ackButton(callbackId: string, text?: string): Promise<void> {
    const p = this.pendingCards.get(callbackId);
    if (!p) return;
    this.pendingCards.delete(callbackId);
    clearTimeout(p.timer);
    this.ack(p.frame, p.startedAt, text ? { toast: { type: "info", content: text } } : {});
  }

  // ---------------- 发送与改写 ----------------
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const r = await this.f()(`${this.base()}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: this.o.appId, app_secret: this.o.appSecret }),
    });
    const j = await r.json() as { code?: number; tenant_access_token?: string; expire?: number };
    if (j.code !== 0 || !j.tenant_access_token) throw new Error(`token code ${j.code ?? "?"}`);
    this.token = { value: j.tenant_access_token, expiresAt: Date.now() + Math.max(60, (j.expire ?? 7200) - 60) * 1000 };
    return this.token.value;
  }
  private async api(method: "POST" | "PATCH", path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const r = await this.f()(`${this.base()}${path}`, { method, headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({})) as Record<string, any>;
      // 99991663 / 99991664：访问凭证无效或过期，刷新后重试一次
      if ((j.code === 99991663 || j.code === 99991664) && attempt === 0) { this.token = null; continue; }
      if (j.code !== 0) throw new Error(`feishu ${path.split("?")[0]} code ${j.code ?? r.status} ${String(j.msg ?? "").slice(0, 80)}`);
      return j;
    }
    throw new Error("unreachable");
  }
  async send(chatId: string, m: ChatMessage): Promise<string | null> {
    try {
      const j = await this.api("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(feishuCard(m)) });
      return j.data?.message_id ? String(j.data.message_id) : null;
    } catch (e) { log("warn", "feishu", "send failed", { error: String((e as Error).message).slice(0, 100) }); return null; }
  }
  async edit(_chatId: string, messageId: string, m: ChatMessage): Promise<void> {
    try { await this.api("PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(feishuCard(m)) }); }
    catch (e) { log("debug", "feishu", "edit failed", { error: String((e as Error).message).slice(0, 100) }); }
  }

  /** 下载飞书消息中的图片或文件资源 */
  async downloadResource(messageId: string, fileKey: string, type: "image" | "file"): Promise<Uint8Array> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const url = `${this.base()}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`;
      const r = await this.f()(url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
      if (r.status === 401 && attempt === 0) { this.token = null; continue; }
      if (!r.ok) throw new Error(`feishu resource http ${r.status}`);
      const ab = await r.arrayBuffer();
      return new Uint8Array(ab);
    }
    throw new Error("unreachable");
  }

  /** 上传 FormData 到飞书开放接口（im/v1/images 或 im/v1/files） */
  private async apiMultipart(path: string, buildForm: () => FormData): Promise<Record<string, any>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const r = await this.f()(`${this.base()}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: buildForm() });
      const j = await r.json().catch(() => ({})) as Record<string, any>;
      if ((j.code === 99991663 || j.code === 99991664 || r.status === 401) && attempt === 0) { this.token = null; continue; }
      if (j.code !== 0) throw new Error(`feishu ${path} code ${j.code ?? r.status}`);
      return j;
    }
    throw new Error("unreachable");
  }

  async sendFile(chatId: string, filePath: string, opts: { name?: string; caption?: string; isImage?: boolean } = {}): Promise<string | null> {
    try {
      const bytes = readFileSync(filePath);
      const name = opts.name || basename(filePath);
      const mime = guessMime(name).split(";")[0] || "application/octet-stream";
      const asImage = (opts.isImage ?? isImageFile(name)) && bytes.byteLength <= 10 * 1024 * 1024;
      if (asImage) {
        const up = await this.apiMultipart("/open-apis/im/v1/images", () => {
          const fd = new FormData();
          fd.append("image_type", "message");
          fd.append("image", new Blob([bytes], { type: mime }), name);
          return fd;
        });
        const imageKey = String(up.data?.image_key ?? "");
        if (!imageKey) return null;
        const sent = await this.api("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
          receive_id: chatId, msg_type: "image", content: JSON.stringify({ image_key: imageKey }),
        });
        return sent.data?.message_id ? String(sent.data.message_id) : null;
      }
      const up = await this.apiMultipart("/open-apis/im/v1/files", () => {
        const fd = new FormData();
        fd.append("file_type", "stream");
        fd.append("file_name", name);
        fd.append("file", new Blob([bytes], { type: mime }), name);
        return fd;
      });
      const fileKey = String(up.data?.file_key ?? "");
      if (!fileKey) return null;
      const sent = await this.api("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
        receive_id: chatId, msg_type: "file", content: JSON.stringify({ file_key: fileKey }),
      });
      return sent.data?.message_id ? String(sent.data.message_id) : null;
    } catch (e) {
      log("warn", "feishu", "sendFile failed", { error: String((e as Error).message).slice(0, 120) });
      return null;
    }
  }
}
