import type { AgentMsg, ArtifactItem, BrowserMsg, SessionSummary } from "@claudedock/shared";
import { ensureLocal } from "../identity";
import { log } from "../log";
import type { DaemonToHostMsg, HostToDaemonMsg, PushKind } from "../daemon/registry";

export interface DaemonLinkHandlers {
  onDaemonIn?: (from: string, msg: BrowserMsg) => void;
  onPresence?: (browser: string, state: "join" | "leave") => void;
  onSync?: (browser: string, lastSeq: number) => void;
  onClose?: () => void;
  onTestPcInput?: (data: string) => void;
  onConnected?: () => void;
}

export interface DaemonLinkOptions {
  home: string;
  sessionId: string;
  cwd: string;
  origin: "pc" | "phone";
  startedAt: number;
  handlers: DaemonLinkHandlers;
  reconnectMs?: number;
}

/** 宿主 → 守护进程的本地 WebSocket 链路；守护进程不可用时每 5 秒重试，宿主照常运行 */
export class DaemonLink {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private opts: DaemonLinkOptions;
  private pendingClaudePid: number | undefined;
  private lastSummary: SessionSummary | undefined;
  private lastArtifacts: ArtifactItem[] | undefined;

  constructor(opts: DaemonLinkOptions) {
    this.opts = opts;
  }
  get connected(): boolean { return this.ws !== null; }

  connect(): void {
    if (this.stopped || this.ws) return;
    let local;
    try { local = ensureLocal(this.opts.home); } catch { this.scheduleReconnect(); return; }
    if (!local.port) { this.scheduleReconnect(); return; }
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${local.port}/local/host?secret=${encodeURIComponent(local.secret)}`);
    } catch { this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.sendRaw({ t: "host.hello", sessionId: this.opts.sessionId, cwd: this.opts.cwd, origin: this.opts.origin, hostPid: process.pid, startedAt: this.opts.startedAt });
      if (this.pendingClaudePid !== undefined) this.sendRaw({ t: "host.claude", sessionId: this.opts.sessionId, claudePid: this.pendingClaudePid });
      if (this.lastSummary) this.sendRaw({ t: "host.summary", sessionId: this.opts.sessionId, session: this.lastSummary });
      if (this.lastArtifacts?.length) this.sendRaw({ t: "host.artifacts", sessionId: this.opts.sessionId, reset: true, items: this.lastArtifacts });
      try { this.opts.handlers.onConnected?.(); } catch { /* ignore */ }
    };
    ws.onmessage = (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : "";
        if (!text) return;
        const msg = JSON.parse(text) as DaemonToHostMsg;
        if (msg.t === "daemon.in") this.opts.handlers.onDaemonIn?.(msg.from, msg.msg);
        else if (msg.t === "daemon.presence") this.opts.handlers.onPresence?.(msg.browser, msg.state);
        else if (msg.t === "daemon.sync") this.opts.handlers.onSync?.(msg.browser, msg.lastSeq);
        else if (msg.t === "daemon.close") this.opts.handlers.onClose?.();
        else if (msg.t === "daemon.testPcInput") this.opts.handlers.onTestPcInput?.(msg.data);
      } catch (e) { log("warn", "daemon-link", "message error", { error: String(e).slice(0, 120) }); }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (!this.stopped) this.scheduleReconnect();
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.opts.reconnectMs ?? 5000);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private sendRaw(msg: HostToDaemonMsg): boolean {
    if (!this.ws) return false;
    try { this.ws.send(JSON.stringify(msg)); return true; } catch { return false; }
  }
  sendClaude(claudePid: number): void {
    this.pendingClaudePid = claudePid;
    this.sendRaw({ t: "host.claude", sessionId: this.opts.sessionId, claudePid });
  }
  sendSummary(session: SessionSummary): void {
    this.lastSummary = session;
    this.sendRaw({ t: "host.summary", sessionId: this.opts.sessionId, session });
  }
  sendOut(to: string, msg: AgentMsg): void {
    this.sendRaw({ t: "host.out", sessionId: this.opts.sessionId, to, msg });
  }
  sendArtifacts(items: ArtifactItem[], reset: boolean, allSnapshot?: ArtifactItem[]): void {
    if (allSnapshot) this.lastArtifacts = allSnapshot;
    else if (reset) this.lastArtifacts = [...items];
    this.sendRaw({ t: "host.artifacts", sessionId: this.opts.sessionId, reset, items });
  }
  sendPush(kind: PushKind): void {
    this.sendRaw({ t: "host.push", sessionId: this.opts.sessionId, kind });
  }
  sendEnded(reason: string, exitCode?: number): void {
    this.sendRaw({ t: "host.ended", sessionId: this.opts.sessionId, reason, ...(exitCode !== undefined ? { exitCode } : {}) });
  }
  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { try { this.ws.close(1000, "host stop"); } catch { /* ignore */ } this.ws = null; }
  }
}
