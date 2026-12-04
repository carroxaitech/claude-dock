export interface AuthInfo { t: string; k?: string }
export const AUTH_KEY = "cd.auth";

/** 纯函数：解析配对 fragment（不带或带 # 均可）。无 t 返回 null。 */
export function parsePairFragment(hash: string): AuthInfo | null {
  const raw = hash.replace(/^#/, "").trim();
  if (!raw) return null;
  let params: URLSearchParams;
  try { params = new URLSearchParams(raw); } catch { return null; }
  const t = params.get("t")?.trim();
  if (!t) return null;
  const k = params.get("k")?.trim();
  return k ? { t, k } : { t };
}

export function loadAuth(storage: Pick<Storage, "getItem"> = localStorage): AuthInfo | null {
  try {
    const raw = storage.getItem(AUTH_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as AuthInfo;
    return v && typeof v.t === "string" && v.t ? { t: v.t, ...(v.k ? { k: v.k } : {}) } : null;
  } catch { return null; }
}

export function saveAuth(auth: AuthInfo, storage: Pick<Storage, "setItem"> = localStorage): void {
  try { storage.setItem(AUTH_KEY, JSON.stringify(auth)); } catch { /* 存储不可用时忽略 */ }
}

export function clearAuth(storage: Pick<Storage, "removeItem"> = localStorage): void {
  try { storage.removeItem(AUTH_KEY); } catch { /* ignore */ }
}

/** 页面加载时消费 fragment：有配对参数则保存并返回；否则读 localStorage。需在浏览器调用。 */
export function consumePairFragment(): AuthInfo | null {
  const fromHash = parsePairFragment(window.location.hash);
  if (fromHash) {
    saveAuth(fromHash);
    try { window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`); } catch { /* ignore */ }
    return fromHash;
  }
  return loadAuth();
}
