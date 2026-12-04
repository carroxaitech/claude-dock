import { log } from "../log";
import { newHookToken } from "./plugin";

export interface HookEventRecord {
  event: string;
  body: Record<string, unknown>;
  receivedAt: number;
}
export interface HookServerOptions {
  token?: string;
  maxBodyBytes?: number;
  onEvent?: (rec: HookEventRecord) => void | Promise<void>;
  /** 返回决定 JSON（或 {} 表示无决定）；signal abort 表示电脑先答等客户端断开 */
  onPermissionRequest?: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  onPermissionAbort?: (body: Record<string, unknown>) => void;
}
export interface HookServerHandle {
  port: number;
  token: string;
  base: string;
  url: (event: string) => string;
  stop: () => void;
}

export const MAX_HOOK_BODY_BYTES = 2 * 1024 * 1024;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });
}

export function startHookServer(opts: HookServerOptions = {}): HookServerHandle {
  const token = opts.token ?? newHookToken();
  const maxBody = opts.maxBodyBytes ?? MAX_HOOK_BODY_BYTES;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      try {
        const url = new URL(req.url);
        const parts = url.pathname.split("/").filter(Boolean);
        if (req.method !== "POST" || parts[0] !== "hook" || parts.length !== 3) return jsonResponse(404, { error: "not_found" });
        if (parts[1] !== token) return jsonResponse(403, { error: "forbidden" });
        const event = decodeURIComponent(parts[2]!);
        const clen = Number(req.headers.get("content-length") ?? 0);
        if (Number.isFinite(clen) && clen > maxBody) return jsonResponse(413, { error: "too_large" });
        const text = await req.text();
        if (new TextEncoder().encode(text).length > maxBody) return jsonResponse(413, { error: "too_large" });
        let body: Record<string, unknown> = {};
        if (text.trim()) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
          } catch { body = {}; }
        }
        const rec: HookEventRecord = { event, body, receivedAt: Date.now() };
        if (event === "PermissionRequest") {
          let aborted = false;
          const onAbort = () => {
            if (aborted) return;
            aborted = true;
            try { opts.onPermissionAbort?.(body); } catch { /* ignore */ }
          };
          req.signal.addEventListener("abort", onAbort, { once: true });
          try {
            const out = opts.onPermissionRequest ? await opts.onPermissionRequest(body, req.signal) : {};
            return jsonResponse(200, out ?? {});
          } catch (e) {
            log("warn", "hook-server", "permission handler error", { error: String(e).slice(0, 120) });
            return jsonResponse(200, {});
          } finally {
            req.signal.removeEventListener("abort", onAbort);
          }
        }
        // 非 PermissionRequest：立即响应，异步分发给块引擎
        void Promise.resolve()
          .then(() => opts.onEvent?.(rec))
          .catch((e) => log("warn", "hook-server", "event handler error", { error: String(e).slice(0, 120) }));
        return jsonResponse(200, {});
      } catch (e) {
        log("warn", "hook-server", "request error", { error: String(e).slice(0, 120) });
        return jsonResponse(200, {});
      }
    },
  });
  const port = server.port ?? 0;
  const base = `http://127.0.0.1:${port}/hook/${token}`;
  return {
    port, token, base,
    url: (event: string) => `${base}/${encodeURIComponent(event)}`,
    stop: () => { try { server.stop(true); } catch { /* ignore */ } },
  };
}
