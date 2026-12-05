import { APP_VERSION, parseTransport } from "@claudedock/shared";
import { AuthStore, secretEquals } from "./auth-store";
import { FormatErrorCounter, FrameRateLimiter, HUB_LIMITS } from "./limits";
import { log } from "./log";
import { createPushService, type PushService } from "./push";
import { serveStatic, withSecurityHeaders } from "./static";
import { createUpdateProxy } from "./update-proxy";

export interface HubOptions {
  port: number; host: string; dataDir: string; webRoot: string;
  deviceToken: string; publicUrl?: string;
  /** 允许 /updates/ 中转的 GitHub 仓库白名单（逗号分隔或数组；传 "none" 关闭） */
  updateAllowRepos?: string | readonly string[];
  /** 是否允许免 DEVICE_TOKEN 公开访问 /updates/（默认 false，必须携带设备令牌） */
  updatePublic?: boolean;
  /** 测试注入用：替换更新中转的上游 fetch */
  updateFetchFn?: typeof fetch;
  onFrame?: (direction: "in" | "out", connKind: "agent" | "browser", data: string) => void;
  /** 连接建立后必须在此时间内完成 auth / hello，否则以 4408 关闭（默认 10 秒，P17-S5；P18-S10 由 1008 改为 4408） */
  authTimeoutMs?: number;
  onPush?: (deviceId: string, kind: "decision" | "done" | "error", tag: string) => void | Promise<void>;
  handleHttp?: (req: Request, url: URL, authStore: AuthStore) => Promise<Response | null> | Response | null;
}
export interface HubHandle { url: string; port: number; authStore: AuthStore; pushService: PushService; stop: () => void }

interface WsData {
  kind: "agent" | "browser";
  deviceId?: string; browserId?: string; authed: boolean;
  errors: FormatErrorCounter; limiter: FrameRateLimiter; lastSeen: number;
}
type Ws = import("bun").ServerWebSocket<WsData>;

function json(status: number, body: unknown): Response {
  return withSecurityHeaders(new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" },
  }));
}
function frameBytes(m: string | Buffer | ArrayBuffer): number {
  if (typeof m === "string") return new TextEncoder().encode(m).length;
  if (m instanceof ArrayBuffer) return m.byteLength;
  return m.byteLength;
}
function frameText(m: string | Buffer | ArrayBuffer): string {
  if (typeof m === "string") return m;
  return new TextDecoder().decode(m instanceof ArrayBuffer ? m : m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength));
}

export function createHub(opts: HubOptions): HubHandle {
  if (!opts.deviceToken || opts.deviceToken.length < 24) {
    throw new Error("DEVICE_TOKEN 未设置或长度小于 24");
  }
  const authStore = new AuthStore(opts.dataDir);
  authStore.load();
  const pushService = createPushService(authStore, { publicUrl: opts.publicUrl });
  const updateProxy = createUpdateProxy({
    deviceToken: opts.deviceToken,
    allowRepos: opts.updateAllowRepos,
    allowPublic: opts.updatePublic,
    fetchFn: opts.updateFetchFn,
  });
  const agents = new Map<string, Ws>();
  const browsers = new Map<string, { ws: Ws; deviceId: string }>();

  function safeSend(ws: Ws, text: string): boolean {
    try {
      const anyWs = ws as unknown as { getBufferedAmount?: () => number };
      if (typeof anyWs.getBufferedAmount === "function" && anyWs.getBufferedAmount() > HUB_LIMITS.SEND_BUFFER_BYTES) {
        ws.close(1013, "backpressure");
        return false;
      }
      ws.send(text);
      return true;
    } catch { return false; }
  }
  function broadcastDevice(deviceId: string, online: boolean): void {
    const text = JSON.stringify({ t: "device", online });
    for (const b of browsers.values()) if (b.deviceId === deviceId) safeSend(b.ws, text);
  }
  function closeDeviceBrowsers(deviceId: string, code: number, reason: string): void {
    for (const [id, b] of [...browsers.entries()]) {
      if (b.deviceId === deviceId) { browsers.delete(id); try { b.ws.close(code, reason); } catch { /* ignore */ } }
    }
  }

  const server = Bun.serve<WsData>({
    port: opts.port, hostname: opts.host,
    async fetch(req, srv) {
      try {
        const url = new URL(req.url);
        if (url.pathname === "/healthz") return json(200, { ok: true, version: APP_VERSION, time: Date.now() });
        if (url.pathname === "/agent" || url.pathname === "/ws") {
          const kind = url.pathname === "/agent" ? "agent" : "browser";
          const ok = srv.upgrade(req, {
            data: { kind, authed: false, errors: new FormatErrorCounter(), limiter: new FrameRateLimiter(), lastSeen: Date.now() } as WsData,
          });
          return ok ? undefined : new Response("websocket upgrade failed", { status: 426 });
        }
        if (url.pathname.startsWith("/api/push/")) {
          const pushRes = await pushService.handleHttp(req, url);
          if (pushRes) return withSecurityHeaders(pushRes);
        }
        if (url.pathname.startsWith("/updates/")) {
          const updRes = await updateProxy.handle(req, url);
          if (updRes) return withSecurityHeaders(updRes);
        }
        if (opts.handleHttp) {
          const extra = await opts.handleHttp(req, url, authStore);
          if (extra) return withSecurityHeaders(extra);
        }
        if (req.method !== "GET") return json(404, { error: "not_found" });
        return serveStatic(opts.webRoot, url.pathname) ?? json(404, { error: "not_found" });
      } catch (e) {
        log("error", "hub", "http error", { error: String(e).slice(0, 200) });
        return json(500, { error: "internal" });
      }
    },
    websocket: {
      open(ws) {
        ws.data.lastSeen = Date.now();
        // 未鉴权连接回收：连上后一直不发第一帧的连接也要关闭（心跳只覆盖已鉴权连接）
        const timer = setTimeout(() => {
          // P18-S10：用 4408（不是 1008）——1008 表示凭据无效，客户端会停止重连；超时只是连接问题（如手机页面在后台被冻结）
          if (!ws.data.authed) { try { ws.close(4408, "auth timeout"); } catch { /* ignore */ } }
        }, opts.authTimeoutMs ?? 10000);
        (timer as unknown as { unref?: () => void }).unref?.();
      },
      async message(ws, message) {
        try {
          ws.data.lastSeen = Date.now();
          if (frameBytes(message as never) > HUB_LIMITS.MAX_FRAME_BYTES) {
            log("warn", "hub", "frame too large", { kind: ws.data.kind });
            return;
          }
          if (ws.data.kind === "browser" && !ws.data.limiter.allow()) {
            log("warn", "hub", "browser rate limited", {});
            return;
          }
          const text = frameText(message as never);
          let parsedJson: unknown;
          try { parsedJson = JSON.parse(text); } catch {
            if (ws.data.errors.inc()) ws.close(4400, "too many bad frames");
            return;
          }
          if (ws.data.kind === "agent") await handleAgent(ws, parsedJson);
          else handleBrowser(ws, parsedJson);
        } catch (e) {
          log("error", "hub", "ws message error", { error: String(e).slice(0, 200) });
        }
      },
      close(ws) {
        try {
          if (ws.data.kind === "agent" && ws.data.deviceId) {
            if (agents.get(ws.data.deviceId) === ws) {
              agents.delete(ws.data.deviceId);
              broadcastDevice(ws.data.deviceId, false);
            }
          } else if (ws.data.kind === "browser" && ws.data.browserId) {
            const entry = browsers.get(ws.data.browserId);
            browsers.delete(ws.data.browserId);
            if (entry) {
              const agent = agents.get(entry.deviceId);
              if (agent) safeSend(agent, JSON.stringify({ t: "presence", browser: ws.data.browserId, state: "leave" }));
            }
          }
        } catch { /* ignore */ }
      },
    },
  });

  async function handleAgent(ws: Ws, parsed: unknown): Promise<void> {
    const kind: "agentToHub" = "agentToHub";
    const r = parseTransport(kind, parsed);
    if (!r.ok) {
      if (!ws.data.authed) { ws.close(1008, "first frame must be hello"); return; }
      if (ws.data.errors.inc()) ws.close(4400, "too many bad frames");
      return;
    }
    const msg = r.data as Record<string, unknown>;
    if (!ws.data.authed) {
      if (msg.t !== "hello") { ws.close(1008, "first frame must be hello"); return; }
      if (!secretEquals(String(msg.deviceToken), opts.deviceToken)) { ws.close(1008, "bad device token"); return; }
      const bind = await authStore.bindDevice({
        deviceId: String(msg.deviceId), deviceKey: String(msg.deviceKey),
        accessTokenHash: String(msg.accessTokenHash), name: String(msg.name ?? ""),
      });
      if (!bind.ok) {
        safeSend(ws, JSON.stringify({ t: "error", code: bind.code, message: "device key mismatch" }));
        ws.close(4003, "device key mismatch");
        return;
      }
      const deviceId = String(msg.deviceId);
      const old = agents.get(deviceId);
      if (old && old !== ws) { try { old.close(4009, "replaced"); } catch { /* ignore */ } }
      ws.data.authed = true; ws.data.deviceId = deviceId;
      agents.set(deviceId, ws);
      if (bind.accessTokenChanged) closeDeviceBrowsers(deviceId, 1008, "token_rotated");
      safeSend(ws, JSON.stringify({ t: "welcome", deviceId, hubVersion: APP_VERSION }));
      broadcastDevice(deviceId, true);
      log("info", "hub", "agent online", { deviceId });
      return;
    }
    if (msg.t === "ping") { safeSend(ws, JSON.stringify({ t: "pong" })); return; }
    if (msg.t === "to_browser") {
      const data = String(msg.data); const to = String(msg.to);
      const deviceId = ws.data.deviceId!;
      opts.onFrame?.("in", "agent", data);
      if (to === "*") {
        const out = JSON.stringify({ t: "from_agent", data });
        for (const b of browsers.values()) if (b.deviceId === deviceId) { safeSend(b.ws, out); opts.onFrame?.("out", "browser", data); }
      } else {
        const target = browsers.get(to);
        if (!target || target.deviceId !== deviceId) { log("warn", "hub", "to_browser target not owned", {}); return; }
        safeSend(target.ws, JSON.stringify({ t: "from_agent", data }));
        opts.onFrame?.("out", "browser", data);
      }
      return;
    }
    if (msg.t === "push") {
      if (opts.onPush) await opts.onPush(ws.data.deviceId!, msg.kind as "decision" | "done" | "error", String(msg.tag));
      else await pushService.sendPush(ws.data.deviceId!, msg.kind as "decision" | "done" | "error", String(msg.tag));
      return;
    }
    if (ws.data.errors.inc()) ws.close(4400, "too many bad frames");
  }

  function handleBrowser(ws: Ws, parsed: unknown): void {
    const r = parseTransport("browserToHub", parsed);
    if (!r.ok) {
      if (!ws.data.authed) { ws.close(1008, "first frame must be auth"); return; }
      if (ws.data.errors.inc()) ws.close(4400, "too many bad frames");
      return;
    }
    const msg = r.data as Record<string, unknown>;
    if (!ws.data.authed) {
      if (msg.t !== "auth") { ws.close(1008, "first frame must be auth"); return; }
      const deviceId = authStore.resolveAccessToken(String(msg.accessToken));
      if (!deviceId) { ws.close(1008, "bad access token"); return; }
      const browserId = crypto.randomUUID();
      ws.data.authed = true; ws.data.browserId = browserId; ws.data.deviceId = deviceId;
      browsers.set(browserId, { ws, deviceId });
      safeSend(ws, JSON.stringify({ t: "authed", deviceId, browser: browserId, deviceOnline: agents.has(deviceId) }));
      const agent = agents.get(deviceId);
      if (agent) safeSend(agent, JSON.stringify({ t: "presence", browser: browserId, state: "join" }));
      return;
    }
    if (msg.t === "ping") { safeSend(ws, JSON.stringify({ t: "pong" })); return; }
    if (msg.t === "to_agent") {
      const data = String(msg.data); const deviceId = ws.data.deviceId!;
      opts.onFrame?.("in", "browser", data);
      const agent = agents.get(deviceId);
      if (!agent) {
        safeSend(ws, JSON.stringify({ t: "error", code: "device_offline", message: "device offline" }));
        return;
      }
      safeSend(agent, JSON.stringify({ t: "from_browser", from: ws.data.browserId, data }));
      opts.onFrame?.("out", "agent", data);
      return;
    }
    if (ws.data.errors.inc()) ws.close(4400, "too many bad frames");
  }

  const heartbeat = setInterval(() => {
    const now = Date.now();
    const all: Ws[] = [...agents.values(), ...[...browsers.values()].map((b) => b.ws)];
    for (const ws of all) {
      if (now - ws.data.lastSeen > HUB_LIMITS.IDLE_TIMEOUT_MS) {
        try { ws.close(1001, "idle timeout"); } catch { /* ignore */ }
      }
    }
  }, HUB_LIMITS.HEARTBEAT_INTERVAL_MS);

  const port = server.port ?? opts.port;
  const url = `http://${opts.host}:${port}`;
  log("info", "hub", "listening", { port });
  return {
    url, port, authStore, pushService,
    stop: () => { clearInterval(heartbeat); server.stop(true); },
  };
}
