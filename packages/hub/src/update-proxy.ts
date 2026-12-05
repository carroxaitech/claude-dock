/**
 * Hub 内置 GitHub Release 更新中转（v1.3.3，通用功能）：
 * - 默认要求携带与 Hub 一致的 DEVICE_TOKEN（Authorization: Bearer <token> 或 X-Device-Token），
 *   因此所有获得分发授权连入此 Hub 的设备均可走中转无代理拉取更新，陌生请求直接返回 401；
 * - 严格限制白名单仓库（默认 carroxaitech/claude-dock、carroxaitech/yy-claude，可通过 UPDATE_ALLOW_REPOS 自定义），
 *   绝不充当通用开放代理，防止 SSRF 与流量滥用；
 * - latest.json 内存缓存 60 秒；二进制 zip 流式透传不占内存与磁盘；客户端本地继续强制校验 SHA-256。
 */
import { APP_VERSION } from "@claudedock/shared";
import { secretEquals } from "./auth-store";
import { log } from "./log";

export const DEFAULT_UPDATE_ALLOW_REPOS = [
  "carroxaitech/claude-dock",
  "carroxaitech/yy-claude",
] as const;

const REPO_SEG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const TAG_RE = /^[A-Za-z0-9._+-]{1,100}$/;
const FILE_RE = /^[A-Za-z0-9._-]{1,160}$/;
const MANIFEST_TTL_MS = 60_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const ASSET_TIMEOUT_MS = 180_000;

export interface UpdateProxyOptions {
  deviceToken: string;
  /** 允许中转的仓库清单（逗号分隔或数组；传 "none"/"off" 关闭中转） */
  allowRepos?: string | readonly string[];
  /** 是否允许免令牌公开访问（默认 false，对应方案 B：需要 DEVICE_TOKEN） */
  allowPublic?: boolean;
  /** 测试注入用 */
  fetchFn?: typeof fetch;
  now?: () => number;
}

export function parseAllowRepos(raw?: string | readonly string[]): Set<string> {
  if (raw === undefined) return new Set(DEFAULT_UPDATE_ALLOW_REPOS);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return new Set(DEFAULT_UPDATE_ALLOW_REPOS);
    if (/^(none|off|false|0)$/i.test(trimmed)) return new Set();
    return new Set(
      trimmed
        .split(",")
        .map((s) => s.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/^\/+|\/+$/g, "").toLowerCase())
        .filter((s) => {
          const parts = s.split("/");
          return parts.length === 2 && REPO_SEG_RE.test(parts[0]!) && REPO_SEG_RE.test(parts[1]!);
        }),
    );
  }
  return new Set(raw.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function jsonResp(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...(extraHeaders ?? {}) },
  });
}

function extractRequestToken(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (m) return m[1]!;
  return (req.headers.get("x-device-token") ?? "").trim();
}

export interface UpdateProxy {
  handle(req: Request, url: URL): Promise<Response | null>;
}

export function createUpdateProxy(opts: UpdateProxyOptions): UpdateProxy {
  const allowRepos = parseAllowRepos(opts.allowRepos);
  const allowPublic = opts.allowPublic === true;
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const cache = new Map<string, { body: string; expiresAt: number }>();

  async function upstreamFetch(targetUrl: string, timeoutMs: number, accept?: string): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await fetchFn(targetUrl, {
        redirect: "follow",
        headers: {
          "user-agent": `claudedock-hub/${APP_VERSION}`,
          ...(accept ? { accept } : {}),
        },
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async handle(req: Request, url: URL): Promise<Response | null> {
      if (!url.pathname.startsWith("/updates/")) return null;
      if (req.method !== "GET" && req.method !== "HEAD") return jsonResp(405, { error: "method_not_allowed" });
      if (allowRepos.size === 0) return jsonResp(404, { error: "updates_disabled" });

      if (!allowPublic) {
        const tok = extractRequestToken(req);
        if (!tok || !secretEquals(tok, opts.deviceToken)) {
          return jsonResp(401, { error: "unauthorized" });
        }
      }

      // 路径格式：
      // 1) /updates/<owner>/<repo>/latest.json
      // 2) /updates/<owner>/<repo>/download/<tag>/<file>
      const segs = url.pathname.slice("/updates/".length).split("/").filter(Boolean);
      if (segs.length < 3) return jsonResp(400, { error: "bad_path" });
      const [owner, repo, action] = segs;
      if (!owner || !repo || !REPO_SEG_RE.test(owner) || !REPO_SEG_RE.test(repo)) {
        return jsonResp(400, { error: "invalid_repo" });
      }
      const repoKey = `${owner}/${repo}`.toLowerCase();
      if (!allowRepos.has(repoKey)) {
        return jsonResp(403, { error: "repo_not_allowed" });
      }

      if (action === "latest.json" && segs.length === 3) {
        const hit = cache.get(repoKey);
        if (hit && hit.expiresAt > now()) {
          return new Response(req.method === "HEAD" ? null : hit.body, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, max-age=60",
              "X-Update-Cache": "HIT",
            },
          });
        }
        try {
          const upstreamUrl = `https://github.com/${owner}/${repo}/releases/latest/download/latest.json`;
          const r = await upstreamFetch(upstreamUrl, MANIFEST_TIMEOUT_MS, "application/json");
          if (!r.ok) return jsonResp(r.status === 404 ? 404 : 502, { error: "upstream_failed", status: r.status });
          const body = await r.text();
          // 校验确为 JSON，避免缓存错误 HTML 页
          JSON.parse(body);
          if (cache.size >= 64) cache.clear();
          cache.set(repoKey, { body, expiresAt: now() + MANIFEST_TTL_MS });
          return new Response(req.method === "HEAD" ? null : body, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, max-age=60",
              "X-Update-Cache": "MISS",
            },
          });
        } catch (e) {
          log("warn", "updates", "manifest proxy failed", { repo: repoKey, error: String((e as Error).message ?? e).slice(0, 120) });
          return jsonResp(502, { error: "upstream_error" });
        }
      }

      if (action === "download" && segs.length === 5) {
        const tag = segs[3]!;
        const file = segs[4]!;
        if (!TAG_RE.test(tag) || !FILE_RE.test(file) || file.includes("..")) {
          return jsonResp(400, { error: "invalid_asset" });
        }
        try {
          const upstreamUrl = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`;
          const r = await upstreamFetch(upstreamUrl, ASSET_TIMEOUT_MS);
          if (!r.ok) return jsonResp(r.status === 404 ? 404 : 502, { error: "upstream_failed", status: r.status });
          const headers = new Headers();
          headers.set("Content-Type", r.headers.get("content-type") || "application/octet-stream");
          const len = r.headers.get("content-length");
          if (len) headers.set("Content-Length", len);
          headers.set("Cache-Control", "private, max-age=3600");
          return new Response(req.method === "HEAD" ? null : r.body, { status: 200, headers });
        } catch (e) {
          log("warn", "updates", "asset proxy failed", { repo: repoKey, tag, file, error: String((e as Error).message ?? e).slice(0, 120) });
          return jsonResp(502, { error: "upstream_error" });
        }
      }

      return jsonResp(404, { error: "not_found" });
    },
  };
}
