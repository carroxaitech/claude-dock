import { createHash } from "node:crypto";
import type { AgentMsg, ArtifactItem, BrowserMsg, SessionSummary } from "@claudedock/shared";
import { SessionCloseCoordinator } from "./session-close";
import { log } from "../log";

export type PushKind = "decision" | "done" | "error";
export type HostEndedReason = "closed" | "exited" | string;

export type HostToDaemonMsg =
  | { t: "host.hello"; sessionId: string; cwd: string; origin: "pc" | "phone"; hostPid: number; startedAt: number }
  | { t: "host.claude"; sessionId?: string; claudePid: number }
  | { t: "host.summary"; sessionId?: string; session: SessionSummary }
  | { t: "host.out"; sessionId?: string; to: string; msg: AgentMsg }
  | { t: "host.artifacts"; sessionId?: string; reset: boolean; items: ArtifactItem[] }
  | { t: "host.push"; sessionId?: string; kind: PushKind }
  | { t: "host.ended"; sessionId?: string; reason: HostEndedReason; exitCode?: number };

export type DaemonToHostMsg =
  | { t: "daemon.in"; from: string; msg: BrowserMsg }
  | { t: "daemon.presence"; browser: string; state: "join" | "leave" }
  | { t: "daemon.sync"; browser: string; lastSeq: number }
  | { t: "daemon.close" }
  | { t: "daemon.testPcInput"; data: string };

export interface HostSocket { send(data: string): void }

export interface RegistryOptions {
  device: { name: string; workDirs: string[]; allowAnyDir: boolean };
  notify?: { decision: boolean; done: boolean; error: boolean; doneMinSeconds?: number };
  sendToBrowser: (to: string, msg: AgentMsg) => void | Promise<void>;
  sendPush?: (kind: PushKind, tag: string) => void;
  onCrash?: (sessionId: string, claudePid: number | undefined) => void | Promise<void>;
  onSessionOpen?: (from: string, msg: Extract<BrowserMsg, { type: "session.open" }>) => Promise<{ ok: boolean; code?: string; message?: string; sessionId?: string }> | { ok: boolean; code?: string; message?: string; sessionId?: string };
  onArtifacts?: (sessionId: string, items: ArtifactItem[], reset: boolean) => void;
  onSessionRemoved?: (sessionId: string) => void;
  onFileMsg?: (from: string, msg: BrowserMsg) => Promise<boolean> | boolean;
  onBrowserLeave?: (browser: string) => void;
  onBrowserHello?: (browser: string) => void;
  onSessionSource?: (sessionId: string, source: SessionInputSource) => void;
}

interface HostEntry {
  sessionId: string; ws: HostSocket; cwd: string; origin: "pc" | "phone";
  hostPid: number; startedAt: number; claudePid?: number;
  summary?: SessionSummary; ended?: { reason: string; exitCode?: number };
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
function fallbackSummary(e: HostEntry): SessionSummary {
  return {
    sessionId: e.sessionId, title: `${basename(e.cwd)} · ${e.sessionId.slice(0, 8)}`,
    cwd: e.cwd, origin: e.origin, startedAt: e.startedAt,
    state: { phase: "starting", since: e.startedAt, activeTools: 0 },
    pendingDecisions: 0, lastSeq: 0,
  };
}
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null; }

export type SessionInputSource = "feishu" | "telegram" | "web" | "pc";

export class Registry {
  private hosts = new Map<string, HostEntry>();
  private wsSession = new Map<HostSocket, string>();
  private lastSource = new Map<string, SessionInputSource>();
  private pendingOpens: Array<{ source: SessionInputSource; cwd: string; at: number }> = [];
  private opts: RegistryOptions;
  private readonly closes: SessionCloseCoordinator;
  constructor(opts: RegistryOptions) {
    this.opts = opts;
    this.closes = new SessionCloseCoordinator((to, ack) => this.opts.sendToBrowser(to, ack));
  }

  private sourceFromBrowser(from: string): SessionInputSource {
    if (from === "im:feishu") return "feishu";
    if (from === "im:telegram") return "telegram";
    return "web";
  }

  private setSessionSource(sessionId: string, source: SessionInputSource): void {
    this.lastSource.set(sessionId, source);
    try { this.opts.onSessionSource?.(sessionId, source); } catch { /* ignore */ }
  }

  getSession(sessionId: string): SessionSummary | undefined {
    const e = this.hosts.get(sessionId);
    return e ? (e.summary ?? fallbackSummary(e)) : undefined;
  }
  getSessionSource(sessionId: string): SessionInputSource {
    return this.lastSource.get(sessionId) ?? "pc";
  }
  noteSessionSource(sessionId: string, source: SessionInputSource): void {
    this.setSessionSource(sessionId, source);
  }

  sessionIdForWs(ws: HostSocket): string | undefined { return this.wsSession.get(ws); }
  /** 配置热加载后更新设备信息与通知开关（P17-S2） */
  setDevice(device: RegistryOptions["device"]): void { this.opts.device = { ...device }; }
  setNotify(notify: RegistryOptions["notify"]): void { this.opts.notify = notify; }
  /** 向全部浏览器广播最新快照（设备信息或常用目录变化时） */
  broadcastSnapshot(): void {
    void this.opts.sendToBrowser("*", { type: "snapshot", v: 1, device: { ...this.opts.device }, sessions: this.listSessions() });
  }
  get sessionCount(): number { return this.hosts.size; }
  listSessions(): SessionSummary[] {
    return [...this.hosts.values()].map((e) => e.summary ?? fallbackSummary(e));
  }
  getClaudePid(sessionId: string): number | undefined { return this.hosts.get(sessionId)?.claudePid; }
  getHostPid(sessionId: string): number | undefined { return this.hosts.get(sessionId)?.hostPid; }
  has(sessionId: string): boolean { return this.hosts.has(sessionId); }

  sendToHost(sessionId: string, msg: DaemonToHostMsg): boolean {
    const e = this.hosts.get(sessionId);
    if (!e) return false;
    try { e.ws.send(JSON.stringify(msg)); return true; } catch { return false; }
  }
  sendTestPcInput(sessionId: string, data: string): boolean {
    return this.sendToHost(sessionId, { t: "daemon.testPcInput", data });
  }
  handlePresence(browser: string, state: "join" | "leave"): void {
    if (state === "leave") {
      try { this.opts.onBrowserLeave?.(browser); } catch { /* ignore */ }
    }
    for (const e of this.hosts.values()) {
      try { e.ws.send(JSON.stringify({ t: "daemon.presence", browser, state } satisfies DaemonToHostMsg)); } catch { /* ignore */ }
    }
  }

  handleHostMessage(ws: HostSocket, raw: unknown): void {
    try {
      if (!isRecord(raw) || typeof raw.t !== "string") return;
      const msg = raw as unknown as HostToDaemonMsg & Record<string, unknown>;
      if (msg.t === "host.hello") {
        if (typeof msg.sessionId !== "string") return;
        const entry: HostEntry = {
          sessionId: msg.sessionId, ws, cwd: String(msg.cwd ?? ""), origin: msg.origin === "phone" ? "phone" : "pc",
          hostPid: Number(msg.hostPid ?? 0), startedAt: Number(msg.startedAt ?? Date.now()),
        };
        const prev = this.hosts.get(msg.sessionId);
        if (prev) {
          entry.summary = prev.summary;
          if (prev.ws !== ws) this.closes.finish(msg.sessionId, "宿主已重新连接，请重新确认关闭目标");
        }
        this.hosts.set(msg.sessionId, entry);
        this.wsSession.set(ws, msg.sessionId);
        if (!this.lastSource.has(msg.sessionId)) {
          const now = Date.now();
          this.pendingOpens = this.pendingOpens.filter((p) => now - p.at < 20_000);
          const normCwd = entry.cwd.replace(/[\\/]+$/, "").toLowerCase();
          const idx = this.pendingOpens.findIndex((p) => p.cwd === normCwd);
          if (idx >= 0) {
            const matched = this.pendingOpens.splice(idx, 1)[0]!;
            this.setSessionSource(msg.sessionId, matched.source);
          } else {
            this.setSessionSource(msg.sessionId, entry.origin === "phone" ? "web" : "pc");
          }
        }
        return;
      }
      // 其余消息需先定位会话：优先显式 sessionId，其次 ws 绑定
      const sid = typeof msg.sessionId === "string" ? msg.sessionId : (typeof (msg as { session?: unknown }).session === "object" && isRecord((msg as { session: unknown }).session) ? String(((msg as { session: Record<string, unknown> }).session).sessionId ?? "") : this.wsSession.get(ws) ?? "");
      const entry = sid ? this.hosts.get(sid) : undefined;
      if (msg.t === "host.claude") {
        if (entry && typeof msg.claudePid === "number") entry.claudePid = msg.claudePid;
        return;
      }
      if (msg.t === "host.summary") {
        const session = (msg as { session?: SessionSummary }).session;
        if (!session || typeof session.sessionId !== "string") return;
        let e = this.hosts.get(session.sessionId);
        if (!e) {
          e = { sessionId: session.sessionId, ws, cwd: session.cwd, origin: session.origin, hostPid: 0, startedAt: session.startedAt };
          this.hosts.set(session.sessionId, e); this.wsSession.set(ws, session.sessionId);
        }
        e.summary = session; e.ws = ws;
        void this.opts.sendToBrowser("*", { type: "session.upsert", v: 1, session });
        return;
      }
      if (msg.t === "host.out") {
        const m = msg as { to?: unknown; msg?: AgentMsg };
        if (typeof m.to === "string" && m.msg) {
          // 若用户在电脑端直接发出了新一轮提问，更新最近来源为 pc（须在广播给聊天桥之前触发，避免漏推噪声）
          if (sid && m.msg.type === "blocks" && !m.msg.reset) {
            for (const b of m.msg.blocks) {
              if (b.kind === "user" && b.origin === "pc") this.setSessionSource(sid, "pc");
            }
          }
          void this.opts.sendToBrowser(m.to, m.msg);
        }
        return;
      }
      if (msg.t === "host.artifacts") {
        const m = msg as { reset?: unknown; items?: unknown };
        if (sid && Array.isArray(m.items)) {
          const items = m.items as ArtifactItem[];
          const reset = m.reset === true;
          try { this.opts.onArtifacts?.(sid, items, reset); } catch { /* ignore */ }
          void this.opts.sendToBrowser("*", { type: "artifacts", v: 1, sessionId: sid, reset, items });
        }
        return;
      }
      if (msg.t === "host.push") {
        const kind = (msg as { kind?: unknown }).kind as PushKind;
        if (kind !== "decision" && kind !== "done" && kind !== "error") return;
        const notify = this.opts.notify ?? { decision: true, done: true, error: true };
        if (!notify[kind]) return;
        const tag = createHash("sha256").update(sid).digest("hex").slice(0, 16);
        this.opts.sendPush?.(kind, tag);
        return;
      }
      if (msg.t === "host.ended") {
        if (entry && entry.ws === ws) entry.ended = { reason: String((msg as { reason?: unknown }).reason ?? "exited"), exitCode: typeof (msg as { exitCode?: unknown }).exitCode === "number" ? (msg as { exitCode: number }).exitCode : undefined };
        return;
      }
    } catch (e) { log("warn", "registry", "host message error", { error: String(e).slice(0, 120) }); }
  }

  handleHostClose(ws: HostSocket): void {
    const sid = this.wsSession.get(ws);
    this.wsSession.delete(ws);
    if (!sid) return;
    const entry = this.hosts.get(sid);
    if (!entry || entry.ws !== ws) return;
    this.hosts.delete(sid);
    this.lastSource.delete(sid);
    try { this.opts.onSessionRemoved?.(sid); } catch { /* ignore */ }
    if (entry.ended) {
      const reason = entry.ended.reason === "closed" ? "closed" : "exited";
      this.closes.finish(sid);
      void this.opts.sendToBrowser("*", { type: "session.removed", v: 1, sessionId: sid, reason });
    } else {
      void this.opts.sendToBrowser("*", { type: "session.removed", v: 1, sessionId: sid, reason: "crashed" });
      this.closes.finish(sid, "宿主连接中断，未确认进程退出");
      // 看门狗回调（不等待，避免阻塞 close 处理；调用方内部自行延迟）
      try { void this.opts.onCrash?.(sid, entry.claudePid); } catch { /* ignore */ }
    }
  }

  async handleBrowserMsg(from: string, msg: BrowserMsg): Promise<void> {
    try {
      if (msg.type === "hello") {
        await this.opts.sendToBrowser(from, { type: "snapshot", v: 1, device: { ...this.opts.device }, sessions: this.listSessions() });
        for (const e of this.hosts.values()) {
          const lastSeq = msg.known[e.sessionId] ?? 0;
          try { e.ws.send(JSON.stringify({ t: "daemon.sync", browser: from, lastSeq } satisfies DaemonToHostMsg)); } catch { /* ignore */ }
        }
        try { this.opts.onBrowserHello?.(from); } catch { /* ignore */ }
        return;
      }
      if (msg.type === "session.open") {
        if (!this.opts.onSessionOpen) {
          await this.opts.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "launch_failed", message: "launcher not ready" });
          return;
        }
        const src = this.sourceFromBrowser(from);
        const pendingItem = { source: src, cwd: msg.cwd.replace(/[\\/]+$/, "").toLowerCase(), at: Date.now() };
        this.pendingOpens.push(pendingItem);
        const r = await this.opts.onSessionOpen(from, msg);
        if (r.ok && r.sessionId) {
          this.setSessionSource(r.sessionId, src);
        } else {
          const i = this.pendingOpens.indexOf(pendingItem);
          if (i >= 0) this.pendingOpens.splice(i, 1);
        }
        await this.opts.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: r.ok, ...(r.code ? { code: r.code } : {}), ...(r.message ? { message: r.message } : {}), ...(r.sessionId ? { sessionId: r.sessionId } : {}) });
        return;
      }
      if (msg.type === "session.close") {
        this.closes.request(msg.sessionId, from, msg.reqId, () => this.sendToHost(msg.sessionId, { t: "daemon.close" }));
        return;
      }
      // R12：文件与产物消息统一由守护进程 FileService 处理（必须在 sessionId 路由之前截获）
      if (msg.type.startsWith("file.") && this.opts.onFileMsg) {
        const handled = await this.opts.onFileMsg(from, msg);
        if (handled) return;
      }
      // 其余带 sessionId 的消息
      const sid = (msg as { sessionId?: unknown }).sessionId;
      if (typeof sid === "string") {
        if (msg.type === "input.text") this.setSessionSource(sid, this.sourceFromBrowser(from));
        const ok = this.sendToHost(sid, { t: "daemon.in", from, msg });
        if (!ok) {
          const reqId = (msg as { reqId?: unknown }).reqId;
          if (typeof reqId === "string") await this.opts.sendToBrowser(from, { type: "ack", v: 1, reqId, ok: false, code: "not_found" });
        }
      }
    } catch (e) { log("warn", "registry", "browser message error", { error: String(e).slice(0, 120) }); }
  }
}

export function pushTag(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}
