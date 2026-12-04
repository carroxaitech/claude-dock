import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

export function withSecurityHeaders(res: Response): Response {
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}
function text(status: number, body: string): Response {
  return withSecurityHeaders(new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
}

/** 返回 Response；文件不存在且不适用 SPA 回退时返回 null。非法编码/NUL 返回 400。 */
export function serveStatic(webRoot: string, urlPath: string): Response | null {
  let rel: string;
  try { rel = decodeURIComponent(urlPath.split("?")[0] || "/"); } catch { return text(400, "bad path encoding"); }
  if (rel.includes("\0")) return text(400, "bad path");
  if (!existsSync(webRoot)) return null;
  if (rel === "/") rel = "/index.html";
  const root = normalize(webRoot);
  const full = normalize(join(webRoot, rel));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  if (full !== root && !full.startsWith(rootPrefix)) return text(404, "not found");
  const isFile = existsSync(full) && statSync(full).isFile();
  if (!isFile) {
    const index = join(webRoot, "index.html");
    if (existsSync(index) && !extname(rel)) {
      return withSecurityHeaders(new Response(readFileSync(index), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
      }));
    }
    return text(404, "not found");
  }
  const headers: Record<string, string> = { "Content-Type": MIME[extname(full)] ?? "application/octet-stream" };
  if (rel.startsWith("/assets/")) headers["Cache-Control"] = "public, max-age=31536000, immutable";
  // 首页与 Service Worker 每次都向服务器确认，保证发布新版后能更新
  else if (rel === "/index.html" || rel === "/sw.js") headers["Cache-Control"] = "no-cache";
  return withSecurityHeaders(new Response(readFileSync(full), { headers }));
}
