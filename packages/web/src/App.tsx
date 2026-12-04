import { useEffect, useState } from "react";
import { APP_VERSION } from "@claudedock/shared";
import { clearAuth, consumePairFragment, loadAuth, type AuthInfo } from "./lib/auth";
import { unsubscribePush } from "./lib/push";
import { createBlockCache } from "./lib/block-cache";
import { HubClient } from "./lib/hub-client";
import { navigate, parseRoute } from "./lib/router";
import { isDesktopSiteMode } from "./lib/format";
import { applyPrefs, loadPrefs } from "./lib/settings";
import { SESSION_CACHE_KEY, parseSessionCache, serializeSessionCache, store, useStore } from "./state/store";
import Home from "./pages/Home";
import Session from "./pages/Session";
import Settings from "./pages/Settings";

let client: HubClient | null = null;
export function getClient(): HubClient {
  if (!client) client = new HubClient({ getAuth: () => consumePairFragmentCache });
  return client;
}
let consumePairFragmentCache: AuthInfo | null = null;

export default function App() {
  const state = useStore();
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  const [auth, setAuth] = useState<AuthInfo | null>(null);
  const [ready, setReady] = useState(false);
  // 手机浏览器开启"桌面版网站"时会忽略 viewport、按约 980px 排版后整体缩小（P18-S2 用户实测：字很小）
  const [desktopSite, setDesktopSite] = useState(() => isDesktopSiteMode(window.innerWidth, window.screen?.width ?? 0));

  useEffect(() => {
    const a = consumePairFragment();
    consumePairFragmentCache = a;
    setAuth(a);
    applyPrefs(loadPrefs());
    const onPop = () => setRoute(parseRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);
    // 从后台切回前台：重新同步（后台期间的消息可能丢失，P18-S6）
    const onVisible = () => { if (document.visibilityState === "visible") getClient().resumeCheck(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    // 会话摘要缓存：电脑离线时首页仍能列出会话并进入查看缓存块（R3）
    try { const sc = parseSessionCache(localStorage.getItem(SESSION_CACHE_KEY)); if (sc) store.seedSessions(sc); } catch { /* 存储不可用 */ }
    void (async () => {
      const cache = createBlockCache();
      try {
        const all = await cache.loadAll();
        for (const [sid, blocks] of Object.entries(all)) store.seedBlocks(sid, blocks);
      } catch { /* 缓存不可用退回内存 */ }
      (window as unknown as { __cdCache?: unknown }).__cdCache = cache;
      setReady(true);
      if (a) getClient().connect();
    })();
    return () => { window.removeEventListener("popstate", onPop); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("pageshow", onVisible); };
  }, []);

  // 会话列表变化时保存摘要缓存
  useEffect(() => {
    if (!ready || !state.device) return;
    try { localStorage.setItem(SESSION_CACHE_KEY, serializeSessionCache(state)); } catch { /* ignore */ }
  }, [state.device, state.sessions, state.sessionOrder, ready]);

  // 块变化时落盘缓存（保留最近 300）
  useEffect(() => {
    const cache = (window as unknown as { __cdCache?: { save: (s: string, b: never) => Promise<void> } }).__cdCache;
    if (!cache || !ready) return;
    for (const [sid, blocks] of Object.entries(state.blocks)) void cache.save(sid, blocks as never).catch(() => undefined);
  }, [state.blocks, ready]);

  if (!auth) {
    return (
      <main className="shell shell-center">
        <h1>Claude Dock</h1>
        <p>请通过电脑上的配对链接（扫码）打开本页。</p>
        <p className="muted">版本 {APP_VERSION}</p>
      </main>
    );
  }
  if (state.authError) {
    return (
      <main className="shell shell-center">
        <h1>Claude Dock</h1>
        <p>配对信息失效，请重新扫码。</p>
        <p className="muted">原因：{state.authError}</p>
        {/* P18-S11：先试重新连接（保留配对）；确认失效再清除重扫 */}
        <button type="button" className="btn btn-primary" onClick={() => { store.set({ authError: null, lastError: null }); getClient().connect(); }}>重新连接（保留配对）</button>
        <button type="button" className="btn" onClick={() => { clearAuth(); consumePairFragmentCache = null; window.location.reload(); }}>清除并重扫</button>
      </main>
    );
  }

  return (
    <div className="shell">
      {desktopSite && (
        <div className="desktop-site-banner" role="alert">
          <span>浏览器正在以"桌面版网站"显示，页面会被整体缩小、字很小。请在浏览器菜单（⋮）中取消勾选"桌面版网站"。</span>
          <button type="button" className="btn" onClick={() => setDesktopSite(false)}>知道了</button>
        </div>
      )}
      {route.name === "home" && <Home client={getClient()} />}
      {route.name === "session" && <Session sessionId={route.sessionId} client={getClient()} />}
      {route.name === "settings" && <Settings client={getClient()} onLogout={() => {
        void unsubscribePush(loadAuth()); getClient().disconnect(); clearAuth();
        // 退出登录同时清除本机缓存的会话与块
        try { localStorage.removeItem(SESSION_CACHE_KEY); } catch { /* ignore */ }
        try { void (window as unknown as { __cdCache?: { clear: () => Promise<void> } }).__cdCache?.clear().catch(() => undefined); } catch { /* ignore */ }
        consumePairFragmentCache = null; setAuth(null); navigate("/");
      }} />}
      {route.name === "notfound" && (
        <main className="shell-center"><p>页面不存在。</p><button type="button" className="btn" onClick={() => navigate("/")}>回首页</button></main>
      )}
    </div>
  );
}
