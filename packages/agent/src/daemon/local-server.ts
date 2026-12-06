import { ensureLocal, loadIdentity, saveLocal } from "../identity";
import { log } from "../log";
import { APP_VERSION } from "../main-shared";

export type HubState = "connected" | "connecting" | "error";
export interface LocalHealthInfo { hub: HubState; sessions: number }
export type FileSendTarget = "auto" | "web" | "feishu" | "telegram" | "all";
export interface FileSendRequest {
  sessionId?: string;
  paths: string[];
  target?: FileSendTarget;
  note?: string;
}
export interface FileSendItemResult {
  path: string;
  ok: boolean;
  name?: string;
  size?: number;
  webAdded: boolean;
  error?: string;
  channels: Array<{ channel: string; ok: boolean; reason?: string }>;
}
export interface FileSendResponse {
  ok: boolean;
  source?: string;
  target: FileSendTarget;
  results: FileSendItemResult[];
  message?: string;
}

export interface LocalServerHandlers {
  getHealth: () => LocalHealthInfo;
  getSessions?: () => unknown[];
  onHostMessage?: (ws: HostWs, msg: unknown) => void;
  onHostClose?: (ws: HostWs) => void;
  onOpen?: (body: { cwd: string; continueLast: boolean; origin: string }) => Promise<{ ok: boolean; code?: string; sessionId?: string; message?: string }>;
  onFileSend?: (body: FileSendRequest) => Promise<FileSendResponse>;
  onReloadIdentity?: () => Promise<void> | void;
  onPtyWrite?: (body: { sessionId: string; data: string }) => Promise<boolean> | boolean;
  onSessionTest?: (sessionId: string) => { hostPid?: number; claudePid?: number } | null;
  enablePtyWrite?: boolean;
  /** POST /local/stop：回复后结束守护进程（daemon stop / restart，P17-S2） */
  onStop?: () => void;
}
export type HostWs = import("bun").ServerWebSocket<{ kind: "host" }>;

function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function secretOk(req: Request, url: URL, secret: string): boolean {
  return req.headers.get("x-cd-secret") === secret || url.searchParams.get("secret") === secret;
}

export interface LocalServerHandle { port: number; url: string; stop: () => void }

export function createLocalServer(opts: {
  secret: string; preferredPort: number; handlers: LocalServerHandlers;
}): LocalServerHandle {
  const secret = opts.secret;
  const handlers = opts.handlers;
  const tryListen = (port: number) => Bun.serve<{ kind: "host" }>({
    port, hostname: "127.0.0.1",
    async fetch(req, srv) {
      try {
        const url = new URL(req.url);
        const ip = srv.requestIP(req)?.address;
        if (!isLoopback(ip)) return json(403, { ok: false, error: "forbidden" });
        if (url.pathname === "/local/host") {
          if (!secretOk(req, url, secret)) return json(403, { ok: false, error: "bad_secret" });
          const ok = srv.upgrade(req, { data: { kind: "host" } });
          return ok ? undefined : json(426, { ok: false, error: "upgrade_failed" });
        }
        if (!url.pathname.startsWith("/local/")) return json(404, { ok: false, error: "not_found" });
        if (!secretOk(req, url, secret)) return json(403, { ok: false, error: "bad_secret" });
        if (req.method === "GET" && url.pathname === "/local/health") {
          const h = handlers.getHealth();
          return json(200, { ok: true, version: APP_VERSION, pid: process.pid, hub: h.hub, sessions: h.sessions });
        }
        if (req.method === "GET" && url.pathname === "/local/sessions") {
          const sessions = handlers.getSessions ? handlers.getSessions() : [];
          return json(200, { ok: true, sessions });
        }
        if (req.method === "POST" && url.pathname === "/local/open") {
          const body = (await req.json().catch(() => null)) as { cwd?: unknown; continueLast?: unknown; origin?: unknown } | null;
          if (!body || typeof body.cwd !== "string") return json(400, { ok: false, code: "invalid" });
          if (!handlers.onOpen) return json(501, { ok: false, code: "not_implemented" });
          const r = await handlers.onOpen({ cwd: body.cwd, continueLast: body.continueLast === true, origin: typeof body.origin === "string" ? body.origin : "pc" });
          return json(r.ok ? 200 : 400, r);
        }
        if (req.method === "POST" && url.pathname === "/local/file-send") {
          const body = (await req.json().catch(() => null)) as { sessionId?: unknown; paths?: unknown; target?: unknown; note?: unknown } | null;
          const paths = Array.isArray(body?.paths) ? body.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [];
          if (paths.length === 0) return json(400, { ok: false, target: "auto", results: [], message: "paths 不能为空" });
          if (!handlers.onFileSend) return json(501, { ok: false, target: "auto", results: [], message: "file-send not implemented" });
          const rawTarget = typeof body?.target === "string" ? body.target : "auto";
          const target: FileSendTarget = (rawTarget === "web" || rawTarget === "feishu" || rawTarget === "telegram" || rawTarget === "all") ? rawTarget : "auto";
          const r = await handlers.onFileSend({
            ...(typeof body?.sessionId === "string" && body.sessionId.trim() ? { sessionId: body.sessionId.trim() } : {}),
            paths,
            target,
            ...(typeof body?.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
          });
          return json(200, r);
        }
        if (req.method === "POST" && url.pathname === "/local/stop") {
          if (!handlers.onStop) return json(501, { ok: false, code: "not_implemented" });
          const stop = handlers.onStop;
          setTimeout(() => { try { stop(); } catch { /* ignore */ } }, 50);
          return json(200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/local/reload-identity") {
          await handlers.onReloadIdentity?.();
          return json(200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/local/test/pty-write") {
          if (!handlers.enablePtyWrite || !handlers.onPtyWrite) return json(404, { ok: false, error: "not_found" });
          const body = (await req.json().catch(() => null)) as { sessionId?: unknown; data?: unknown } | null;
          if (!body || typeof body.sessionId !== "string" || typeof body.data !== "string") return json(400, { ok: false, code: "invalid" });
          const found = await handlers.onPtyWrite({ sessionId: body.sessionId, data: body.data });
          return found ? json(200, { ok: true }) : json(404, { ok: false, code: "not_found" });
        }
        if (req.method === "GET" && url.pathname === "/local/test/session") {
          if (!handlers.enablePtyWrite || !handlers.onSessionTest) return json(404, { ok: false, error: "not_found" });
          const sessionId = url.searchParams.get("sessionId") ?? "";
          if (!sessionId) return json(400, { ok: false, code: "invalid" });
          const info = handlers.onSessionTest(sessionId);
          return info ? json(200, { ok: true, ...info }) : json(404, { ok: false, code: "not_found" });
        }
        return json(404, { ok: false, error: "not_found" });
      } catch (e) {
        log("error", "local-server", "request error", { error: String(e).slice(0, 120) });
        return json(500, { ok: false, error: "internal" });
      }
    },
    websocket: {
      message(ws, message) {
        try {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message as Uint8Array);
          let parsed: unknown;
          try { parsed = JSON.parse(text); } catch { return; }
          handlers.onHostMessage?.(ws as HostWs, parsed);
        } catch { /* ignore */ }
      },
      close(ws) { try { handlers.onHostClose?.(ws as HostWs); } catch { /* ignore */ } },
    },
  });
  let server: ReturnType<typeof tryListen>;
  try { server = tryListen(opts.preferredPort); }
  catch { server = tryListen(0); }
  const port = server.port ?? 0;
  return { port, url: `http://127.0.0.1:${port}`, stop: () => server.stop(true) };
}

/** 探测已有守护进程：读 local.json 后请求 health */
export async function probeDaemon(home: string, timeoutMs = 2000): Promise<boolean> {
  const local = ensureLocal(home);
  if (!local.port) return false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const r = await fetch(`http://127.0.0.1:${local.port}/local/health`, { headers: { "x-cd-secret": local.secret }, signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return false;
    const j = (await r.json()) as { ok?: unknown };
    return j.ok === true;
  } catch { return false; }
}

export async function claimLocalServer(home: string, handlers: LocalServerHandlers): Promise<{ alreadyRunning: true } | ({ alreadyRunning: false } & LocalServerHandle)> {
  if (await probeDaemon(home)) return { alreadyRunning: true };
  const local = ensureLocal(home);
  const handle = createLocalServer({ secret: local.secret, preferredPort: local.port, handlers });
  if (handle.port !== local.port) saveLocal(home, { port: handle.port, secret: local.secret });
  return { alreadyRunning: false, ...handle };
}
export { loadIdentity };
