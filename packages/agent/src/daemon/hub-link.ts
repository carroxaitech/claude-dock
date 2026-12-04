import { decrypt, encrypt, parseBrowserMsg, sha256Hex, type AgentMsg, type BrowserMsg, parseAgentMsg } from "@claudedock/shared";
import { log } from "../log";
import { APP_VERSION } from "../main-shared";
import type { HubState } from "./local-server";

export interface HubLinkOptions {
  hubUrl: string; deviceId: string; deviceToken: string; deviceKey: string;
  accessToken: string; e2eKey: string; e2e: boolean; name: string;
  onBrowserMsg: (from: string, msg: BrowserMsg) => void | Promise<void>;
  onPresence?: (browser: string, state: "join" | "leave") => void;
  reconnectBaseMs?: number; reconnectMaxMs?: number;
}

const STOP_CODES = new Set([4003, 1008, 4009]);

export class HubLink {
  state: HubState = "connecting";
  errorReason = "";
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private accessToken: string;
  private e2eKey: string;
  private opts: HubLinkOptions;

  constructor(opts: HubLinkOptions) {
    this.opts = opts;
    this.accessToken = opts.accessToken;
    this.e2eKey = opts.e2eKey;
  }
  get connected(): boolean { return this.state === "connected"; }

  async encode(msg: AgentMsg): Promise<string> {
    const plain = JSON.stringify(msg);
    if (!this.opts.e2e) return plain;
    return encrypt(this.e2eKey, this.opts.deviceId, plain);
  }
  async decode(data: string): Promise<BrowserMsg | null> {
    try {
      const plain = this.opts.e2e ? await decrypt(this.e2eKey, this.opts.deviceId, data) : data;
      const r = parseBrowserMsg(plain);
      if (!r.ok) { log("warn", "hub-link", "bad browser msg", { error: r.error.slice(0, 120) }); return null; }
      return r.data as BrowserMsg;
    } catch {
      log("warn", "hub-link", "decrypt failed, dropped", {});
      return null;
    }
  }
  /** 用新身份重连（reload-identity） */
  reconnectWith(accessToken: string, e2eKey: string): void {
    this.accessToken = accessToken; this.e2eKey = e2eKey;
    this.stopped = false; this.attempt = 0; this.state = "connecting";
    if (this.ws) { try { this.ws.close(1000, "reload"); } catch { /* ignore */ } this.ws = null; }
    this.connect();
  }
  /** 配置变化（hubUrl / deviceToken / e2e / 设备名）后按新参数重连（P17-S2） */
  reconfigure(p: Partial<Pick<HubLinkOptions, "hubUrl" | "deviceToken" | "e2e" | "name">>): void {
    this.opts = { ...this.opts, ...p };
    this.stopPing();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.stopped = false; this.attempt = 0; this.state = "connecting"; this.errorReason = "";
    if (this.ws) { const old = this.ws; this.ws = null; try { old.close(1000, "reconfigure"); } catch { /* ignore */ } }
    this.connect();
  }
  connect(): void {
    if (this.stopped && this.state === "error") return;
    this.stopped = false;
    this.state = this.state === "error" ? "error" : "connecting";
    if (this.state === "error") return;
    // 未配置实际 Hub 地址（示例占位符或空地址）时静默待机，避免无效重连刷日志
    const u = this.opts.hubUrl.trim();
    const isLocal = /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(u);
    if (!u || /CHANGE-ME|example\.com/i.test(u) || (!isLocal && !this.opts.deviceToken.trim())) return;
    let ws: WebSocket;
    try { ws = new WebSocket(this.opts.hubUrl); } catch { this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.onopen = async () => {
      try {
        const hash = await sha256Hex(this.accessToken);
        ws.send(JSON.stringify({ t: "hello", v: 1, deviceId: this.opts.deviceId, deviceToken: this.opts.deviceToken, deviceKey: this.opts.deviceKey, accessTokenHash: hash, name: this.opts.name, appVersion: APP_VERSION }));
      } catch { /* ignore */ }
    };
    ws.onmessage = async (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : "";
        if (!text) return;
        const m = JSON.parse(text) as Record<string, unknown>;
        if (m.t === "welcome") { this.state = "connected"; this.attempt = 0; this.startPing(); return; }
        if (m.t === "pong") return;
        if (m.t === "error") { this.errorReason = `${String(m.code)}:${String(m.message ?? "")}`; return; }
        if (m.t === "presence") { this.opts.onPresence?.(String(m.browser), m.state as "join" | "leave"); return; }
        if (m.t === "from_browser") {
          const msg = await this.decode(String(m.data));
          if (msg) await this.opts.onBrowserMsg(String(m.from), msg);
          return;
        }
      } catch (e) { log("warn", "hub-link", "message error", { error: String(e).slice(0, 120) }); }
    };
    ws.onclose = (ev) => {
      this.stopPing();
      // reload/重连时旧套接字会被 Hub 以 4009 踢掉；不得拖垮已接上的新连接
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (STOP_CODES.has(ev.code)) {
        this.state = "error"; this.errorReason = `close_${ev.code}`;
        log("error", "hub-link", "stopped reconnect", { code: ev.code });
        return;
      }
      if (this.state !== "error") { this.state = "connecting"; this.scheduleReconnect(); }
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }
  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => { try { this.ws?.send(JSON.stringify({ t: "ping" })); } catch { /* ignore */ } }, 15000);
  }
  private stopPing(): void { if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; } }
  private scheduleReconnect(): void {
    if (this.stopped || this.state === "error") return;
    if (this.reconnectTimer) return;
    const base = this.opts.reconnectBaseMs ?? 1000;
    const max = this.opts.reconnectMaxMs ?? 30000;
    const delay = Math.min(max, base * 2 ** this.attempt) * (1 + Math.random() * 0.2);
    this.attempt++;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (!this.stopped && this.state !== "error") this.connect(); }, delay);
  }
  private invalidLoggedAt = new Map<string, number>();
  private highQueue: Array<{ to: string; msg: AgentMsg; resolve: () => void }> = [];
  private lowQueue: Array<{ to: string; msg: AgentMsg; resolve: () => void }> = [];
  private flushing = false;

  /**
   * 双优先级发送队列（R12）：控制/时间线/选择卡片走高优先级，大文件分片走低优先级，
   * 确保文件传输期间不阻塞用户审批与交互。
   */
  sendToBrowser(to: string, msg: AgentMsg): Promise<void> {
    if (!this.ws || this.state !== "connected") return Promise.resolve();
    const isBulk = msg.type === "file.chunk" || msg.type === "file.chunk.ack";
    return new Promise<void>((resolve) => {
      if (isBulk) this.lowQueue.push({ to, msg, resolve });
      else this.highQueue.push({ to, msg, resolve });
      if (!this.flushing) void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.highQueue.length > 0 || this.lowQueue.length > 0) {
        const item = this.highQueue.shift() ?? this.lowQueue.shift()!;
        try {
          await this.sendNow(item.to, item.msg);
        } finally {
          item.resolve();
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private async sendNow(to: string, msg: AgentMsg): Promise<void> {
    if (!this.ws || this.state !== "connected") return;
    // P18-S11：发出前按网页同一份格式校验；不合规的消息不发（旧版网页会把它误判为解密失败而提示配对失效），记录类型与原因
    const check = parseAgentMsg(JSON.stringify(msg));
    if (!check.ok) {
      const type = (msg as { type?: string }).type ?? "?";
      const last = this.invalidLoggedAt.get(type) ?? 0;
      if (Date.now() - last > 60_000) { this.invalidLoggedAt.set(type, Date.now()); log("warn", "hub-link", "drop invalid agent msg", { type, error: (check as { error: string }).error.slice(0, 300) }); }
      return;
    }
    try { this.ws.send(JSON.stringify({ t: "to_browser", to, data: await this.encode(msg) })); } catch { /* ignore */ }
  }
  sendPush(kind: "decision" | "done" | "error", tag: string): void {
    if (!this.ws || this.state !== "connected") return;
    try { this.ws.send(JSON.stringify({ t: "push", kind, tag })); } catch { /* ignore */ }
  }
  stop(): void {
    this.stopped = true;
    this.stopPing();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { try { this.ws.close(1000, "stop"); } catch { /* ignore */ } this.ws = null; }
  }
}
export function backoffDelay(attempt: number, base = 1000, max = 30000): number {
  return Math.min(max, base * 2 ** attempt);
}
