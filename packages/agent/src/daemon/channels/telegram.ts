/**
 * Telegram 传输（P19-S8 / R12）：
 * - Bot API 长轮询（getUpdates）、sendMessage、editMessageText、answerCallbackQuery、inline keyboard；
 * - R12 双向文件：接收 photo/document/audio/voice/video（含 caption），通过 getFile 下载（上限 20 MiB）；
 *   发送通过 sendPhoto / sendDocument（上限 50 MiB）；
 * - 机器人令牌只出现在请求地址里，任何日志都不记录地址和令牌，只记方法名与错误码；
 * - proxy 非空时 fetch 走代理（国内访问 Telegram 需要）；
 * - 出错按 1、2、4…最长 60 秒退避；429 按返回的 retry_after 等待；
 * - 文本一律纯文本发送（不用 parse_mode），避免 Markdown 转义问题。
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { log } from "../../log";
import { guessMime, isImageFile } from "../files/mime";
import type { ChatEvent, ChatFileAttachment, ChatMessage, ChatTransport } from "./types";

export interface TelegramOptions {
  botToken: string;
  proxy?: string;
  apiBase?: string;
  /** 长轮询等待秒数（默认 25；测试可调小） */
  pollTimeoutSec?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface TgResponse<T> { ok: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } }
interface TgPhotoSize { file_id: string; file_size?: number; width?: number; height?: number }
interface TgDocLike { file_id: string; file_name?: string; mime_type?: string; file_size?: number }
interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    caption?: string;
    photo?: TgPhotoSize[];
    document?: TgDocLike;
    audio?: TgDocLike;
    voice?: TgDocLike;
    video?: TgDocLike;
    from?: { id: number; username?: string; first_name?: string };
    chat: { id: number };
    reply_to_message?: { message_id: number };
  };
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number; chat: { id: number } } };
}

export class TelegramError extends Error {
  constructor(readonly method: string, readonly code: number, readonly retryAfter?: number) { super(`telegram ${method} failed: ${code}`); }
}

const TG_MAX_SEND_BYTES = 50 * 1024 * 1024;
const TG_MAX_RECV_BYTES = 20 * 1024 * 1024;
const TG_MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** 启动时通过 setMyCommands 注册到 Telegram 原生菜单与 / 补全列表 */
export const TELEGRAM_BOT_COMMANDS = [
  { command: "list", description: "查看并切换会话" },
  { command: "new", description: "在常用目录新建会话" },
  { command: "files", description: "查看并拉取产出文件" },
  { command: "get", description: "按序号或路径拉取文件" },
  { command: "screen", description: "查看并操控终端界面" },
  { command: "esc", description: "打断会话或退出弹窗" },
  { command: "menu", description: "打开快捷命令面板" },
  { command: "close", description: "关闭当前会话" },
] as const;

export class TelegramTransport implements ChatTransport {
  readonly name = "telegram" as const;
  readonly maxText = 4096;
  readonly maxSendFileBytes = TG_MAX_SEND_BYTES;
  readonly maxRecvFileBytes = TG_MAX_RECV_BYTES;
  private o: TelegramOptions;
  private offset = 0;
  private running = false;
  private abort: AbortController | null = null;
  constructor(o: TelegramOptions) { this.o = o; }

  private apiRoot(): string { return (this.o.apiBase || "https://api.telegram.org").replace(/\/+$/, ""); }
  private url(method: string): string { return `${this.apiRoot()}/bot${this.o.botToken}/${method}`; }
  private fileUrl(filePath: string): string { return `${this.apiRoot()}/file/bot${this.o.botToken}/${filePath.replace(/^\/+/, "")}`; }
  private sleep(ms: number): Promise<void> { return this.o.sleep ? this.o.sleep(ms) : Bun.sleep(ms); }
  private fetchImpl(): typeof fetch { return this.o.fetchFn ?? fetch; }

  /** 调用 Bot API（JSON 或 FormData）；429 时按 retry_after 等待后重试一次（最多 3 次） */
  async call<T>(method: string, body: Record<string, unknown> | FormData, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      opts.signal?.addEventListener("abort", onAbort);
      const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 30000);
      let res: Response;
      try {
        const isForm = body instanceof FormData;
        res = await this.fetchImpl()(this.url(method), {
          method: "POST",
          ...(isForm ? {} : { headers: { "content-type": "application/json" } }),
          body: isForm ? body : JSON.stringify(body),
          signal: ctl.signal,
          ...(this.o.proxy ? { proxy: this.o.proxy } : {}),
        } as RequestInit);
      } finally { clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); }
      let data: TgResponse<T>;
      try { data = await res.json() as TgResponse<T>; } catch { throw new TelegramError(method, res.status); }
      if (data.ok) return data.result as T;
      const code = data.error_code ?? res.status;
      if (code === 429 && attempt < 3) {
        const wait = Math.min(60, Math.max(1, data.parameters?.retry_after ?? 1));
        log("warn", "telegram", "rate limited", { method, retryAfter: wait });
        await this.sleep(wait * 1000);
        continue;
      }
      throw new TelegramError(method, code, data.parameters?.retry_after);
    }
  }

  /** 通过 getFile + /file/bot<token>/<file_path> 下载收到的图片/文档 */
  async downloadFile(fileId: string): Promise<Uint8Array> {
    const info = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, { timeoutMs: 30000 });
    if (!info?.file_path) throw new TelegramError("getFile", 404);
    if (typeof info.file_size === "number" && info.file_size > TG_MAX_RECV_BYTES) {
      throw new TelegramError("getFile_too_large", 413);
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120_000);
    try {
      const res = await this.fetchImpl()(this.fileUrl(info.file_path), {
        method: "GET", signal: ctl.signal, ...(this.o.proxy ? { proxy: this.o.proxy } : {}),
      } as RequestInit);
      if (!res.ok) throw new TelegramError("downloadFile", res.status);
      const ab = await res.arrayBuffer();
      return new Uint8Array(ab);
    } finally { clearTimeout(timer); }
  }

  start(onEvent: (e: ChatEvent) => void): void {
    if (this.running) return;
    this.running = true;
    void this.registerCommands();
    void this.loop(onEvent);
  }
  private async registerCommands(): Promise<void> {
    try {
      await this.call("setMyCommands", { commands: TELEGRAM_BOT_COMMANDS }, { timeoutMs: 10000 });
    } catch { /* 忽略测试 mock 或网络异常，不影响主循环 */ }
  }
  stop(): void {
    this.running = false;
    try { this.abort?.abort(); } catch { /* ignore */ }
  }

  private async loop(onEvent: (e: ChatEvent) => void): Promise<void> {
    let backoff = 1;
    const timeout = this.o.pollTimeoutSec ?? 25;
    while (this.running) {
      this.abort = new AbortController();
      try {
        const updates = await this.call<TgUpdate[]>("getUpdates", { offset: this.offset, timeout, allowed_updates: ["message", "callback_query"] }, { signal: this.abort.signal, timeoutMs: (timeout + 15) * 1000 });
        backoff = 1;
        for (const u of updates) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          const e = toEvent(u, (fid) => this.downloadFile(fid));
          if (e) { try { onEvent(e); } catch { /* ignore */ } }
        }
      } catch (e) {
        if (!this.running) break;
        const code = e instanceof TelegramError ? e.code : 0;
        // 401/404：令牌无效，不再重试频繁请求，退避到最长
        if (code === 401 || code === 404) backoff = 60;
        log("warn", "telegram", "poll failed", { code, backoffSec: backoff, error: e instanceof TelegramError ? undefined : String(e).replace(/bot[^/\s]+/g, "bot***").slice(0, 120) });
        await this.sleep(backoff * 1000);
        backoff = Math.min(60, backoff * 2);
      }
    }
  }

  async send(chatId: string, m: ChatMessage): Promise<string | null> {
    try {
      const payload = formatTgBody(m);
      const r = await this.call<{ message_id: number }>("sendMessage", {
        chat_id: chatId,
        ...payload,
        disable_web_page_preview: true,
        ...(m.silent ? { disable_notification: true } : {}),
        ...(m.buttons?.length ? { reply_markup: keyboard(m) } : {}),
      });
      return String(r.message_id);
    } catch (e) {
      log("warn", "telegram", "send failed", { code: e instanceof TelegramError ? e.code : 0 });
      return null;
    }
  }
  async edit(chatId: string, messageId: string, m: ChatMessage): Promise<void> {
    try {
      const payload = formatTgBody(m);
      await this.call("editMessageText", { chat_id: chatId, message_id: Number(messageId), ...payload, disable_web_page_preview: true, reply_markup: m.buttons?.length ? keyboard(m) : { inline_keyboard: [] } });
    } catch (e) {
      // "message is not modified" 等 400 错误忽略
      log("debug", "telegram", "edit failed", { code: e instanceof TelegramError ? e.code : 0 });
    }
  }
  async ackButton(callbackId: string, text?: string): Promise<void> {
    try { await this.call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) }); } catch { /* ignore */ }
  }
  async sendFile(chatId: string, filePath: string, opts: { name?: string; caption?: string; isImage?: boolean } = {}): Promise<string | null> {
    try {
      const bytes = readFileSync(filePath);
      const name = opts.name || basename(filePath);
      const mime = guessMime(name).split(";")[0] || "application/octet-stream";
      const asPhoto = (opts.isImage ?? isImageFile(name)) && bytes.byteLength <= TG_MAX_PHOTO_BYTES;
      const sendForm = async (method: "sendPhoto" | "sendDocument", field: "photo" | "document") => {
        const fd = new FormData();
        fd.append("chat_id", chatId);
        fd.append(field, new Blob([bytes], { type: mime }), name);
        if (opts.caption) fd.append("caption", opts.caption.slice(0, 1024));
        return this.call<{ message_id: number }>(method, fd, { timeoutMs: 120_000 });
      };
      try {
        const r = asPhoto ? await sendForm("sendPhoto", "photo") : await sendForm("sendDocument", "document");
        return String(r.message_id);
      } catch (err) {
        // sendPhoto 对极宽长图/特殊格式可能拒收，自动降级为 sendDocument
        if (asPhoto) {
          const r = await sendForm("sendDocument", "document");
          return String(r.message_id);
        }
        throw err;
      }
    } catch (e) {
      log("warn", "telegram", "sendFile failed", { code: e instanceof TelegramError ? e.code : 0 });
      return null;
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatTgBody(m: ChatMessage): { text: string; parse_mode?: "HTML" } {
  if (m.codeBlock === undefined) return { text: m.text || " " };
  const head = m.text ? `${escapeHtml(m.text)}\n` : "";
  const body = `<pre>${escapeHtml(m.codeBlock || " ")}</pre>`;
  return { text: `${head}${body}`, parse_mode: "HTML" };
}

function keyboard(m: ChatMessage): { inline_keyboard: { text: string; callback_data: string }[][] } {
  return { inline_keyboard: (m.buttons ?? []).map((row) => row.map((b) => ({ text: b.text, callback_data: b.data.slice(0, 64) }))) };
}

export function toEvent(u: TgUpdate, downloadFn?: (fileId: string) => Promise<Uint8Array>): ChatEvent | null {
  const m = u.message;
  if (m && m.from) {
    const userName = m.from.username || m.from.first_name;
    const replyTo = m.reply_to_message ? String(m.reply_to_message.message_id) : undefined;
    const files: ChatFileAttachment[] = [];
    const dl = downloadFn ?? (async () => { throw new Error("download unavailable"); });
    if (m.photo?.length) {
      const best = m.photo[m.photo.length - 1]!;
      files.push({
        name: `tg_photo_${m.message_id}.jpg`,
        mime: "image/jpeg",
        ...(best.file_size !== undefined ? { size: best.file_size } : {}),
        isImage: true,
        download: () => dl(best.file_id),
      });
    } else if (m.document) {
      const d = m.document;
      files.push({
        name: d.file_name || `tg_doc_${m.message_id}.bin`,
        ...(d.mime_type ? { mime: d.mime_type } : {}),
        ...(d.file_size !== undefined ? { size: d.file_size } : {}),
        isImage: d.mime_type?.startsWith("image/") || isImageFile(d.file_name || ""),
        download: () => dl(d.file_id),
      });
    } else if (m.video) {
      const v = m.video;
      files.push({
        name: v.file_name || `tg_video_${m.message_id}.mp4`,
        mime: v.mime_type || "video/mp4",
        ...(v.file_size !== undefined ? { size: v.file_size } : {}),
        download: () => dl(v.file_id),
      });
    } else if (m.audio) {
      const a = m.audio;
      files.push({
        name: a.file_name || `tg_audio_${m.message_id}.mp3`,
        mime: a.mime_type || "audio/mpeg",
        ...(a.file_size !== undefined ? { size: a.file_size } : {}),
        download: () => dl(a.file_id),
      });
    } else if (m.voice) {
      const vo = m.voice;
      files.push({
        name: `tg_voice_${m.message_id}.ogg`,
        mime: vo.mime_type || "audio/ogg",
        ...(vo.file_size !== undefined ? { size: vo.file_size } : {}),
        download: () => dl(vo.file_id),
      });
    }
    if (files.length) {
      return {
        kind: "file",
        chatId: String(m.chat.id),
        userId: String(m.from.id),
        files,
        ...(userName ? { userName } : {}),
        ...(m.caption?.trim() ? { caption: m.caption.trim() } : {}),
        ...(replyTo ? { replyTo } : {}),
      };
    }
    if (m.text) {
      return {
        kind: "text", chatId: String(m.chat.id), userId: String(m.from.id), text: m.text,
        ...(userName ? { userName } : {}),
        ...(replyTo ? { replyTo } : {}),
      };
    }
  }
  const cq = u.callback_query;
  if (cq?.data && cq.message) {
    return { kind: "button", chatId: String(cq.message.chat.id), userId: String(cq.from.id), data: cq.data, callbackId: cq.id, messageId: String(cq.message.message_id) };
  }
  return null;
}
