export type Route =
  | { name: "home" }
  | { name: "session"; sessionId: string }
  | { name: "settings" }
  | { name: "notfound"; path: string };

/** 纯函数：history 路由解析（hash 只放配对参数，不参与路由）。 */
export function parseRoute(pathname: string): Route {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (path === "/" || path === "") return { name: "home" };
  if (path === "/settings") return { name: "settings" };
  const m = /^\/s\/([^/]+)$/.exec(path);
  if (m) {
    try { return { name: "session", sessionId: decodeURIComponent(m[1]!) }; }
    catch { return { name: "notfound", path: pathname }; }
  }
  return { name: "notfound", path: pathname };
}

export function navigate(path: string): void {
  if (window.location.pathname !== path) window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
