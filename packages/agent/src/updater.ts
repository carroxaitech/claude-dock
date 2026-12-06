/**
 * 双轨自更新（v1.3.0）：
 * - 核心引擎（claude-dock）与产品配件（如 yy-claude）分仓库独立检查、独立更新；
 * - 直接请求公开 GitHub Release 固定直链 /releases/latest/download/latest.json，免登录、无 API 限流；
 * - 强制校验 SHA-256；Windows 下将旧 exe 改名移入备份目录实现无痛热替换；
 * - 严格保护用户配置（profiles/*.cfg、data/config.json、data/state/、launcher.config.ini、core/terminal/）永不覆盖。
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { isHubConfigured, loadConfig, type DockConfig } from "./config";
import { autostartStatus } from "./daemon/autostart";
import { ensureDaemon, stopDaemon } from "./daemon/daemon";
import { probeDaemon } from "./daemon/local-server";
import { APP_VERSION } from "./main-shared";
import { isCompiled } from "./paths";
import { loadProduct, type LoadedProduct } from "./product";

export const DEFAULT_CORE_REPO = "carroxaitech/claude-dock";

export interface ReleaseAssetInfo {
  name: string;
  url: string;
  size?: number;
  sha256: string;
}

export interface ReleaseManifest {
  schema: 1;
  kind: "core" | "product";
  version: string;
  tag?: string;
  publishedAt?: string;
  notes?: string;
  coreRepo?: string;
  /** 标记本次发布为重要强制更新（方案 A：启动时免确认自动升级） */
  required?: boolean;
  /** 最低要求版本号：当前版本低于该值时自动触发强制升级 */
  minVersion?: string;
  assets: {
    core?: ReleaseAssetInfo;
    agentLinux?: ReleaseAssetInfo;
    config?: ReleaseAssetInfo;
    standard?: ReleaseAssetInfo;
    wt?: ReleaseAssetInfo;
  };
}

export interface TrackCheck {
  repo: string;
  current: string;
  latest?: string;
  hasUpdate: boolean;
  /** 是否触发免确认强制升级（manifest.required 或 current < manifest.minVersion） */
  required?: boolean;
  via?: "hub" | "mirror" | "github";
  notes?: string;
  asset?: ReleaseAssetInfo;
  error?: string;
}

export interface UpdateCheckResult {
  core: TrackCheck;
  product?: TrackCheck;
}

export interface UpdateDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  mirror?: string;
  proxy?: string;
  stopDaemonFn?: (home: string) => Promise<unknown>;
  startDaemonFn?: (home: string) => Promise<unknown>;
  onProgress?: (msg: string) => void;
}

/** 规范化版本号并比较：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.trim().replace(/^v/i, "").split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function applyMirror(url: string, mirror?: string): string {
  const m = (mirror ?? "").trim();
  if (!m) return url;
  const prefix = m.endsWith("/") ? m : `${m}/`;
  return `${prefix}${url}`;
}

export function latestManifestUrl(repo: string, mirror?: string): string {
  const clean = repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/^\/+|\/+$/g, "");
  return applyMirror(`https://github.com/${clean}/releases/latest/download/latest.json`, mirror);
}

/** 从已配置的 hubUrl（wss://host/agent）推导出 Hub 的 HTTPS 基址与设备令牌；未配置返回 null */
export function hubRelayFromConfig(cfg: Pick<DockConfig, "hubUrl" | "deviceToken">): { baseUrl: string; token: string } | null {
  if (!isHubConfigured(cfg) || !cfg.deviceToken?.trim()) return null;
  try {
    const u = new URL(cfg.hubUrl.trim());
    const proto = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
    if (proto !== "https:" && proto !== "http:") return null;
    return { baseUrl: `${proto}//${u.host}`, token: cfg.deviceToken.trim() };
  } catch {
    return null;
  }
}

export function hubManifestUrl(hubBaseUrl: string, repo: string): string {
  const clean = repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/^\/+|\/+$/g, "");
  return `${hubBaseUrl.replace(/\/+$/, "")}/updates/${clean}/latest.json`;
}

/** 将 GitHub Release 下载直链转为 Hub /updates/ 中转地址；非标准 GitHub 下载链返回 null */
export function hubAssetUrlFromGitHub(hubBaseUrl: string, assetUrl: string): string | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/i.exec(assetUrl.trim());
  if (!m) return null;
  return `${hubBaseUrl.replace(/\/+$/, "")}/updates/${m[1]}/download/${m[2]}/${m[3]}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 受保护的用户文件与目录：产品配置更新时绝对不覆盖 */
export function isProtectedUserPath(relRaw: string): boolean {
  const rel = relRaw.replace(/\\/g, "/").replace(/^\/+/, "");
  const low = rel.toLowerCase();
  if (!low || low.includes("..") || /^[a-z]:/i.test(low)) return true;
  if (low === "launcher.config.ini") return true;
  if (low === "data/config.json") return true;
  if (low.startsWith("data/state/") || low === "data/state") return true;
  if (low.startsWith("core/") || low === "core") return true;
  if (low.startsWith("temp/") || low === "temp") return true;
  if (low.startsWith("history/") || low === "history") return true;
  if (low.startsWith("release/") || low === "release") return true;
  if (low.startsWith("profiles/") && low.endsWith(".cfg")) return true;
  return false;
}

/** 解析 Windows 注册表 Internet Settings 的 ProxyServer 字符串，返回可供 fetch 使用的代理 URL */
export function parseWindowsProxyServer(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  let picked = s;
  if (s.includes("=")) {
    const map = new Map<string, string>();
    for (const part of s.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
    }
    picked = map.get("https") || map.get("http") || map.get("socks") || "";
    if (!picked) return undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(picked)) return picked;
  return `http://${picked}`;
}

/** 解析更新请求应使用的代理：优先环境变量，其次 Windows 系统代理（WinINET 注册表） */
export function resolveUpdateProxy(): { url?: string; fromWinReg: boolean } {
  const envProxy = (
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || ""
  ).trim();
  if (envProxy) return { url: envProxy, fromWinReg: false };
  if (process.platform !== "win32") return { fromWinReg: false };
  try {
    const r = Bun.spawnSync(
      ["reg", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { stdout: "pipe", stderr: "ignore", windowsHide: true },
    );
    if (r.exitCode !== 0) return { fromWinReg: false };
    const out = new TextDecoder().decode(r.stdout);
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    if (!enabled || Number.parseInt(enabled[1]!, 16) === 0) return { fromWinReg: false };
    const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
    const parsed = server ? parseWindowsProxyServer(server[1]!) : undefined;
    return parsed ? { url: parsed, fromWinReg: true } : { fromWinReg: false };
  } catch {
    return { fromWinReg: false };
  }
}

async function fetchWithProxyAndTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>,
  proxyOpt?: { url?: string; fromWinReg: boolean },
): Promise<Response> {
  const attempt = async (proxyUrl?: string): Promise<Response> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const init: Record<string, unknown> = { redirect: "follow", headers, signal: ctl.signal };
      if (proxyUrl) init.proxy = proxyUrl;
      const r = await fetchFn(url, init as RequestInit);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      if (ctl.signal.aborted) {
        throw new Error("请求超时（请检查网络/代理，或按 h 设置国内更新镜像）");
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
  if (proxyOpt?.url) {
    try {
      return await attempt(proxyOpt.url);
    } catch (e) {
      // 若注册表残留已关闭的本地代理（秒拒连接），自动回退直连再试一次
      if (proxyOpt.fromWinReg && !String((e as Error).message ?? e).includes("请求超时")) {
        return await attempt(undefined);
      }
      throw e;
    }
  }
  return await attempt(undefined);
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
  extraHeaders?: Record<string, string>,
): Promise<unknown> {
  const r = await fetchWithProxyAndTimeout(
    url,
    fetchFn,
    timeoutMs,
    { "user-agent": `claudedock/${APP_VERSION}`, accept: "application/json", ...(extraHeaders ?? {}) },
    proxyOpt,
  );
  return await r.json();
}

async function fetchBytesWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
  extraHeaders?: Record<string, string>,
): Promise<Uint8Array> {
  const r = await fetchWithProxyAndTimeout(
    url,
    fetchFn,
    timeoutMs,
    { "user-agent": `claudedock/${APP_VERSION}`, ...(extraHeaders ?? {}) },
    proxyOpt,
  );
  return new Uint8Array(await r.arrayBuffer());
}

function parseManifest(raw: unknown): ReleaseManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest 不是有效对象");
  const o = raw as Record<string, unknown>;
  if (o.schema !== 1 || (o.kind !== "core" && o.kind !== "product") || typeof o.version !== "string" || !o.version.trim()) {
    throw new Error("manifest 字段不合法");
  }
  const assets = (o.assets && typeof o.assets === "object" ? o.assets : {}) as ReleaseManifest["assets"];
  return {
    schema: 1,
    kind: o.kind,
    version: o.version.trim(),
    ...(typeof o.tag === "string" ? { tag: o.tag } : {}),
    ...(typeof o.publishedAt === "string" ? { publishedAt: o.publishedAt } : {}),
    ...(typeof o.notes === "string" ? { notes: o.notes } : {}),
    ...(typeof o.coreRepo === "string" ? { coreRepo: o.coreRepo } : {}),
    ...(o.required === true ? { required: true } : {}),
    ...(typeof o.minVersion === "string" && o.minVersion.trim() ? { minVersion: o.minVersion.trim() } : {}),
    assets,
  };
}

export function resolveUpdateRepos(home: string): {
  lp: LoadedProduct | null;
  coreRepo: string;
  productRepo: string;
  productVersion: string;
  mirror: string;
  hubRelay: { baseUrl: string; token: string } | null;
} {
  let lp: LoadedProduct | null = null;
  try { lp = loadProduct(home); } catch { lp = null; }
  let cfgMirror = "";
  let hubRelay: { baseUrl: string; token: string } | null = null;
  try {
    const cfg = loadConfig(home);
    cfgMirror = cfg.updateMirror ?? "";
    hubRelay = hubRelayFromConfig(cfg);
  } catch { /* ignore */ }
  const u = lp?.product.update;
  return {
    lp,
    coreRepo: u?.coreRepo?.trim() || DEFAULT_CORE_REPO,
    productRepo: u?.productRepo?.trim() || "",
    productVersion: lp?.product.version?.trim() || APP_VERSION,
    mirror: cfgMirror.trim() || u?.mirror?.trim() || "",
    hubRelay,
  };
}

/** 并发检查核心与（若在产品模式）产品配置的最新版本（已配 Hub 时优先经 Hub 鉴权中转，失败自动回退直连 GitHub） */
export async function checkForUpdates(home: string, deps: UpdateDeps = {}): Promise<UpdateCheckResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const info = resolveUpdateRepos(home);
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  const checkOne = async (
    repo: string,
    current: string,
    pickAsset: (m: ReleaseManifest) => ReleaseAssetInfo | undefined,
  ): Promise<TrackCheck> => {
    try {
      let raw: unknown;
      let via: "hub" | "mirror" | "github" = mirror ? "mirror" : "github";
      if (!mirror && info.hubRelay) {
        try {
          raw = await fetchJsonWithTimeout(
            hubManifestUrl(info.hubRelay.baseUrl, repo),
            fetchFn,
            timeoutMs,
            undefined,
            { authorization: `Bearer ${info.hubRelay.token}` },
          );
          via = "hub";
        } catch {
          // 旧版 Hub 未开启 /updates/ 或仓库不在白名单时，自动回退直连 GitHub
          raw = await fetchJsonWithTimeout(latestManifestUrl(repo, ""), fetchFn, timeoutMs, proxyOpt);
          via = "github";
        }
      } else {
        raw = await fetchJsonWithTimeout(latestManifestUrl(repo, mirror), fetchFn, timeoutMs, proxyOpt);
      }
      const m = parseManifest(raw);
      const asset = pickAsset(m);
      const hasUpdate = compareVersions(m.version, current) > 0 && Boolean(asset?.url && asset?.sha256);
      const required = hasUpdate && (m.required === true || (Boolean(m.minVersion) && compareVersions(current, m.minVersion!) < 0));
      return {
        repo,
        current,
        latest: m.version,
        hasUpdate,
        ...(required ? { required: true } : {}),
        via,
        ...(m.notes ? { notes: m.notes } : {}),
        ...(asset ? { asset } : {}),
      };
    } catch (e) {
      return { repo, current, hasUpdate: false, error: String((e as Error).message ?? e).slice(0, 120) };
    }
  };

  const corePromise = checkOne(
    info.coreRepo,
    APP_VERSION,
    (m) => (process.platform === "linux" ? (m.assets.agentLinux ?? m.assets.core) : (m.assets.core ?? m.assets.standard)),
  );
  const productPromise = info.productRepo
    ? checkOne(info.productRepo, info.productVersion, (m) => m.assets.config)
    : Promise.resolve(undefined);

  const [core, product] = await Promise.all([corePromise, productPromise]);
  return { core, ...(product ? { product } : {}) };
}

function buildCoreVersionFile(productId: string, version: string, files: Array<{ name: string; sha256: string }>): string {
  return [`product ${productId}`, `core ${version}`, `built ${new Date().toISOString()}`, "", ...files.map((f) => `${f.sha256}  ${f.name}`), ""].join("\r\n");
}

/** 清理超过 24 小时且不再被占用的旧内核热替换备份 */
export function cleanupOldCoreBackups(baseDir: string): void {
  if (!existsSync(baseDir)) return;
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let entries: string[] = [];
  try { entries = readdirSync(baseDir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith("old-core-")) continue;
    const full = join(baseDir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
    } catch { /* 仍被旧会话窗口占用时静默跳过 */ }
  }
}

async function downloadAssetBytes(
  assetUrl: string,
  info: { mirror: string; hubRelay: { baseUrl: string; token: string } | null },
  mirror: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
): Promise<Uint8Array> {
  if (!mirror && info.hubRelay) {
    const relayUrl = hubAssetUrlFromGitHub(info.hubRelay.baseUrl, assetUrl);
    if (relayUrl) {
      try {
        return await fetchBytesWithTimeout(relayUrl, fetchFn, timeoutMs, undefined, {
          authorization: `Bearer ${info.hubRelay.token}`,
        });
      } catch {
        // 中转不可用时静默回退直连 GitHub
      }
    }
  }
  return await fetchBytesWithTimeout(applyMirror(assetUrl, mirror), fetchFn, timeoutMs, proxyOpt);
}

/** 下载并热替换核心引擎（claudedock.exe / <product.exeName> + ConPTY），不触碰任何用户配置 */
export async function applyCoreUpdate(
  home: string,
  targetVersion: string,
  asset: ReleaseAssetInfo,
  deps: UpdateDeps = {},
): Promise<{ updatedFiles: string[]; backupDir: string }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const info = resolveUpdateRepos(home);
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  deps.onProgress?.(`正在下载核心 ${targetVersion}（${asset.name}）…`);
  const zipBytes = await downloadAssetBytes(asset.url, info, mirror, fetchFn, deps.timeoutMs ?? 180_000, proxyOpt);
  const actualSha = sha256Hex(zipBytes);
  if (actualSha.toLowerCase() !== asset.sha256.trim().toLowerCase()) {
    throw new Error(`核心包 SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`);
  }

  const entries = unzipSync(zipBytes);
  const findEntry = (suffix: string): Uint8Array | null => {
    const low = suffix.toLowerCase();
    for (const [k, v] of Object.entries(entries)) {
      if (k.endsWith("/")) continue;
      const norm = k.replace(/\\/g, "/").toLowerCase();
      if (norm === low || norm.endsWith(`/${low}`)) return v;
    }
    return null;
  };

  const isPosix = process.platform !== "win32";
  const exeName = isPosix
    ? (isCompiled() ? basename(process.execPath) : "claudedock")
    : (info.lp?.product.exeName || "claudedock.exe");
  const exeBytes = isPosix
    ? (findEntry(exeName) ?? findEntry("claudedock") ?? findEntry("claudedock-agent"))
    : (findEntry(exeName) ?? findEntry("claudedock.exe"));
  if (!exeBytes) throw new Error("核心更新包中缺少主程序可执行文件");
  const conptyBytes = isPosix ? null : findEntry("conpty.dll");
  const openConsoleBytes = isPosix ? null : findEntry("OpenConsole.exe");
  const noticeBytes = findEntry("THIRD_PARTY_NOTICES.txt");

  const coreDir = info.lp
    ? join(info.lp.root, "core")
    : (isPosix && isCompiled() ? dirname(process.execPath) : home);
  const backupBase = info.lp ? join(info.lp.root, "temp") : join(home, "state", "temp");
  cleanupOldCoreBackups(backupBase);
  const backupDir = join(backupBase, `old-core-${targetVersion}-${Date.now().toString(36)}`);
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const toSwap: Array<{ name: string; data: Uint8Array }> = [{ name: exeName, data: exeBytes }];
  if (conptyBytes) toSwap.push({ name: "conpty.dll", data: conptyBytes });
  if (openConsoleBytes) toSwap.push({ name: "OpenConsole.exe", data: openConsoleBytes });
  if (noticeBytes) toSwap.push({ name: "THIRD_PARTY_NOTICES.txt", data: noticeBytes });

  const updatedFiles: string[] = [];
  const versionHashes: Array<{ name: string; sha256: string }> = [];
  if (isPosix) {
    // POSIX 下先在同目录原子 rename 替换二进制，再重启守护进程，确保 systemd 自动拉起时直接进入新版
    deps.onProgress?.("正在原子替换核心程序并重启守护进程…");
    for (const item of toSwap) {
      const target = join(coreDir, item.name);
      const tmp = join(coreDir, `.${item.name}.new-${Date.now().toString(36)}`);
      writeFileSync(tmp, item.data);
      if (item.name === exeName) {
        try { chmodSync(tmp, 0o755); } catch { /* ignore */ }
      }
      renameSync(tmp, target);
      updatedFiles.push(item.name);
      versionHashes.push({ name: item.name, sha256: sha256Hex(item.data) });
    }
    await (deps.stopDaemonFn ?? stopDaemon)(home);
  } else {
    deps.onProgress?.("正在停止后台守护进程并热替换核心…");
    await (deps.stopDaemonFn ?? stopDaemon)(home);
    // Windows 下允许把正在运行的 exe / dll 重命名移到备份目录，避免破坏已打开的会话窗口
    for (const item of toSwap) {
      const target = join(coreDir, item.name);
      if (existsSync(target)) {
        renameSync(target, join(backupDir, item.name));
      }
    }
    for (const item of toSwap) {
      writeFileSync(join(coreDir, item.name), item.data);
      updatedFiles.push(item.name);
      versionHashes.push({ name: item.name, sha256: sha256Hex(item.data) });
    }
  }
  if (info.lp) {
    writeFileSync(join(coreDir, "CORE_VERSION.txt"), buildCoreVersionFile(info.lp.product.id, targetVersion, versionHashes), "utf8");
    updatedFiles.push("CORE_VERSION.txt");
  }

  deps.onProgress?.("正在启动新版后台守护进程…");
  if (isPosix && !deps.startDaemonFn && autostartStatus().enabled) {
    // Linux systemd 托管时优先等待 systemd 自动拉起新版，避免起出脱离 systemd 的重复进程
    let backUp = false;
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(450);
      if (await probeDaemon(home, 800)) { backUp = true; break; }
    }
    if (!backUp) {
      try { await ensureDaemon(home); } catch { /* 启动失败不影响文件落盘 */ }
    }
  } else {
    try { await (deps.startDaemonFn ?? ensureDaemon)(home); } catch { /* 启动失败不影响文件落盘 */ }
  }
  return { updatedFiles, backupDir };
}

/** 下载并更新产品配置层（模板、product.json、文档、*.example），严格跳过所有用户实际配置文件 */
export async function applyProductUpdate(
  home: string,
  targetVersion: string,
  asset: ReleaseAssetInfo,
  deps: UpdateDeps = {},
): Promise<{ updatedFiles: string[]; skippedProtected: string[] }> {
  const info = resolveUpdateRepos(home);
  if (!info.lp) throw new Error("当前不是产品模式，无法更新产品配置包");
  const fetchFn = deps.fetchFn ?? fetch;
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  deps.onProgress?.(`正在下载产品配置 ${targetVersion}（${asset.name}）…`);
  const zipBytes = await downloadAssetBytes(asset.url, info, mirror, fetchFn, deps.timeoutMs ?? 90_000, proxyOpt);
  const actualSha = sha256Hex(zipBytes);
  if (actualSha.toLowerCase() !== asset.sha256.trim().toLowerCase()) {
    throw new Error(`产品包 SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`);
  }

  const entries = unzipSync(zipBytes);
  const rootReal = resolve(info.lp.root);
  const updatedFiles: string[] = [];
  const skippedProtected: string[] = [];

  for (const [rawName, data] of Object.entries(entries)) {
    if (rawName.endsWith("/")) continue;
    const rel = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (isProtectedUserPath(rel)) {
      skippedProtected.push(rel);
      continue;
    }
    const dest = resolve(rootReal, ...rel.split("/"));
    if (!dest.toLowerCase().startsWith(rootReal.toLowerCase())) {
      skippedProtected.push(rel);
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    updatedFiles.push(rel);
  }
  return { updatedFiles, skippedProtected };
}

/** 判断检查结果中是否包含需要免确认强制升级的更新（方案 A） */
export function hasRequiredUpdate(res: UpdateCheckResult | null): boolean {
  if (!res) return false;
  const needCore = Boolean(res.core.hasUpdate && res.core.required && res.core.asset && res.core.latest);
  const needProd = Boolean(res.product?.hasUpdate && res.product.required && res.product.asset && res.product.latest);
  return needCore || needProd;
}

/** 格式化顶部状态栏的一行更新提示（无更新返回空字符串） */
export function formatUpdateBanner(res: UpdateCheckResult | null): string {
  if (!res) return "";
  const parts: string[] = [];
  if (res.core.hasUpdate && res.core.latest) parts.push(`核心 ${res.core.latest}`);
  if (res.product?.hasUpdate && res.product.latest) parts.push(`配置 ${res.product.latest}`);
  if (parts.length === 0) return "";
  return `发现新版本（${parts.join(" / ")}），按 [u] 更新`;
}

export function shortAssetLabel(asset?: ReleaseAssetInfo): string {
  if (!asset) return "";
  const mb = typeof asset.size === "number" && asset.size > 0 ? ` · ${(asset.size / 1048576).toFixed(1)} MB` : "";
  return `${basename(asset.name)}${mb}`;
}
