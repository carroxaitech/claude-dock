/* Claude Dock Service Worker：应用外壳 cache-first + Web Push */
const CACHE = "claudedock-shell-v2";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) return;
  // 导航与首页：网络优先，离线时回退缓存（否则发布新版后已安装的 PWA 会一直用旧首页）
  const isShellPage = e.request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html";
  if (isShellPage) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put("/index.html", copy)); }
        return res;
      }).catch(() => caches.match("/index.html").then((hit) => hit || Promise.reject(new Error("offline")))),
    );
    return;
  }
  // 带哈希的静态资源与图标：缓存优先
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit) return hit;
      return fetch(e.request).then((res) => {
        if (res.ok && (url.pathname.startsWith("/assets/") || SHELL.includes(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      });
    }),
  );
});
self.addEventListener("push", (e) => {
  let data = { title: "Claude Dock", body: "Claude 需要你确认", tag: undefined, url: "/" };
  try { if (e.data) data = { ...data, ...e.data.json() }; } catch { /* 非 JSON 载荷用默认文案 */ }
  e.waitUntil(self.registration.showNotification(data.title, { body: data.body, tag: data.tag, icon: "/icons/icon-192.png" }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) if ("focus" in c) return c.focus();
      return self.clients.openWindow("/");
    }),
  );
});
