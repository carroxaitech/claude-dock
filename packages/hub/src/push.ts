import { generateRequestDetails, sendNotification, setVapidDetails } from "web-push";
import type { AuthStore, PushSubRecord } from "./auth-store";
import { log } from "./log";

export const PUSH_TEXT: Record<"decision" | "done" | "error", string> = {
  decision: "Claude 需要你确认",
  done: "Claude 已完成本轮任务",
  error: "Claude 会话出错",
};

export type PushSender = (sub: PushSubRecord, payload: string) => Promise<void>;

export interface PushService {
  handleHttp: (req: Request, url: URL) => Promise<Response | null>;
  sendPush: (deviceId: string, kind: "decision" | "done" | "error", tag: string) => Promise<void>;
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function buildPushRequest(
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  vapid: { publicKey: string; privateKey: string },
  subject: string,
): ReturnType<typeof generateRequestDetails> {
  setVapidDetails(subject.startsWith("http") || subject.startsWith("mailto:") ? subject : "https://example.com", vapid.publicKey, vapid.privateKey);
  return generateRequestDetails(sub, payload);
}

export function createPushService(authStore: AuthStore, opts?: { publicUrl?: string; sender?: PushSender }): PushService {
  const subject = opts?.publicUrl ?? "https://example.com";
  const stamps = new Map<string, number[]>();

  const defaultSender: PushSender = async (sub, payload) => {
    const vapid = await authStore.getVapid();
    setVapidDetails(subject, vapid.publicKey, vapid.privateKey);
    await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
  };
  const sender = opts?.sender ?? defaultSender;

  function bearerDevice(req: Request): string | undefined {
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    return token ? authStore.resolveAccessToken(token) : undefined;
  }

  async function handleHttp(req: Request, url: URL): Promise<Response | null> {
    if (!url.pathname.startsWith("/api/push/")) return null;
    const deviceId = bearerDevice(req);
    if (!deviceId) return jsonRes(401, { error: "unauthorized" });
    try {
      if (url.pathname === "/api/push/vapid" && req.method === "GET") {
        const vapid = await authStore.getVapid();
        return jsonRes(200, { publicKey: vapid.publicKey });
      }
      if (url.pathname === "/api/push/subscribe" && req.method === "POST") {
        const body = await req.json() as { subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } } };
        const sub = body.subscription;
        if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return jsonRes(400, { error: "invalid subscription" });
        await authStore.addPush(deviceId, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
        return jsonRes(200, { ok: true });
      }
      if (url.pathname === "/api/push/unsubscribe" && req.method === "POST") {
        const body = await req.json() as { endpoint?: string };
        if (!body.endpoint) return jsonRes(400, { error: "invalid endpoint" });
        await authStore.removePush(deviceId, body.endpoint);
        return jsonRes(200, { ok: true });
      }
      return jsonRes(404, { error: "not_found" });
    } catch (e) {
      log("warn", "push", "http error", { error: String(e).slice(0, 120) });
      return jsonRes(400, { error: "invalid" });
    }
  }

  async function sendPush(deviceId: string, kind: "decision" | "done" | "error", tag: string): Promise<void> {
    const now = Date.now();
    const recent = (stamps.get(deviceId) ?? []).filter((t) => now - t < 10000);
    if (recent.length >= 3) { stamps.set(deviceId, recent); return; }
    recent.push(now); stamps.set(deviceId, recent);
    const payload = JSON.stringify({ title: PUSH_TEXT[kind], body: PUSH_TEXT[kind], tag, url: "/" });
    for (const sub of authStore.listPush(deviceId)) {
      try { await sender(sub, payload); } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await authStore.removePush(deviceId, sub.endpoint);
        else log("warn", "push", "send failed", { code: String(code ?? "") });
      }
    }
  }

  return { handleHttp, sendPush };
}
