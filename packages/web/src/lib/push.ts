import type { AuthInfo } from "./auth";

/** 纯函数：VAPID base64url 公钥 -> Uint8Array（pushManager.subscribe 的 applicationServerKey）。 */
export function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** 纯函数：是否 iOS 且未从主屏幕启动（需提示先添加到主屏幕）。 */
export function needsIosInstall(ua: string, standalone: boolean): boolean {
  const ios = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && /mobile/i.test(ua));
  return ios && !standalone;
}

export function isStandalone(): boolean {
  try {
    return window.matchMedia("(display-mode: standalone)").matches
      || (navigator as unknown as { standalone?: boolean }).standalone === true;
  } catch { return false; }
}

export interface PushDeps {
  fetchFn?: typeof fetch;
  registration?: ServiceWorkerRegistration;
}

async function getRegistration(deps?: PushDeps): Promise<ServiceWorkerRegistration | undefined> {
  if (deps?.registration) return deps.registration;
  if (!("serviceWorker" in navigator)) return undefined;
  try { return await navigator.serviceWorker.ready; } catch { return undefined; }
}

function bearer(auth: AuthInfo): Record<string, string> {
  return { Authorization: `Bearer ${auth.t}`, "Content-Type": "application/json" };
}

/** 完整订阅流程：权限 -> SW -> vapid -> subscribe -> POST。返回状态文本（供设置页显示）。 */
export async function subscribePush(auth: AuthInfo, deps?: PushDeps): Promise<{ ok: boolean; message: string }> {
  if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    return { ok: false, message: "当前浏览器不支持推送" };
  }
  if (needsIosInstall(navigator.userAgent, isStandalone())) {
    return { ok: false, message: "请先添加到主屏幕后再开启推送" };
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, message: "通知权限未授予" };
  const reg = await getRegistration(deps);
  if (!reg) return { ok: false, message: "Service Worker 未就绪" };
  const fetchFn = deps?.fetchFn ?? fetch;
  const vapidRes = await fetchFn("/api/push/vapid", { headers: bearer(auth) });
  if (!vapidRes.ok) return { ok: false, message: `获取推送公钥失败（${vapidRes.status}）` };
  const { publicKey } = (await vapidRes.json()) as { publicKey: string };
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource });
  }
  const res = await fetchFn("/api/push/subscribe", { method: "POST", headers: bearer(auth), body: JSON.stringify({ subscription: sub.toJSON() }) });
  if (!res.ok) return { ok: false, message: `订阅上报失败（${res.status}）` };
  return { ok: true, message: "推送已开启" };
}

/** 注销：POST unsubscribe（带 endpoint）+ 本地 unsubscribe。退出登录时调用，失败不抛。 */
export async function unsubscribePush(auth: AuthInfo | null, deps?: PushDeps): Promise<void> {
  try {
    const reg = await getRegistration(deps);
    const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
    if (sub) {
      if (auth) {
        const fetchFn = deps?.fetchFn ?? fetch;
        await fetchFn("/api/push/unsubscribe", { method: "POST", headers: bearer(auth), body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => undefined);
      }
      await sub.unsubscribe().catch(() => undefined);
    }
  } catch { /* 注销失败不阻断退出 */ }
}

export async function isPushSubscribed(deps?: PushDeps): Promise<boolean> {
  try {
    const reg = await getRegistration(deps);
    if (!reg) return false;
    return (await reg.pushManager.getSubscription()) !== null;
  } catch { return false; }
}

/** 注册 Service Worker（应用外壳缓存 + 推送）。不支持时静默跳过。 */
export async function registerServiceWorker(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  try { await navigator.serviceWorker.register("/sw.js"); return true; } catch { return false; }
}
