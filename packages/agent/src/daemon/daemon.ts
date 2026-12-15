import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { hostname } from "node:os";
import type { BrowserMsg } from "@claudedock/shared";
import { loadConfig, writeAccessUrl, type DockConfig } from "../config";
import { getEnv } from "../env";
import { ensureIdentity, ensureLocal, loadIdentity } from "../identity";
import { initLog, log } from "../log";
import { configPath, homeDir } from "../paths";
import { selfCommand } from "../self-command";
import { HubLink } from "./hub-link";
import { Launcher } from "./launcher";
import { claimLocalServer, probeDaemon, type HostWs } from "./local-server";
import { Registry, type RegistryOptions } from "./registry";
import { Watchdog } from "./watchdog";
import { cleanupOrphanRuns } from "../session/plugin";
import { loadProduct, productStamp } from "../product";
import { ChannelManager } from "./channels/manager";
import { FileService } from "./files/service";

export interface DaemonDeps {
  onSessionOpen?: RegistryOptions["onSessionOpen"];
  onOpen?: (body: { cwd: string; continueLast: boolean; origin: string }) => Promise<{ ok: boolean; code?: string; sessionId?: string; message?: string }>;
  watchdogDelayMs?: number;
  /** 测试用：替换聊天通道的传输实现 */
  channelTransportFactory?: import("./channels/manager").ChannelManagerOptions["transportFactory"];
}

export type DaemonHandle = {
  alreadyRunning: false; home: string; port: number; url: string;
  registry: Registry; hubLink: HubLink; watchdog: Watchdog; launcher: Launcher; channels: ChannelManager; files: FileService;
  stop: () => void;
} | { alreadyRunning: true; home: string };

export function deviceName(cfg: DockConfig): string {
  return cfg.deviceName || process.env.COMPUTERNAME || hostname() || "Claude Dock";
}

/** 热加载判据：config.json 的修改时间；产品模式再加 product.json 与 ini（P19-S2） */
function configMtime(home: string): string {
  let m = 0;
  try { m = statSync(configPath(home)).mtimeMs; } catch { m = 0; }
  return `${m}|${productStamp(home)}`;
}
/** 手机端新建会话可选的目录：常用目录 + 只允许本身的目录（产品模式的"Agent 默认"放在最后） */
export function phoneWorkDirs(cfg: DockConfig): string[] {
  const out = [...cfg.workDirs];
  for (const d of cfg.workDirsExact ?? []) if (!out.some((x) => x.toLowerCase() === d.toLowerCase())) out.push(d);
  return out;
}

export async function startDaemon(opts: { home?: string; config?: DockConfig; configPollMs?: number; onStopRequest?: () => void } & DaemonDeps = {}): Promise<DaemonHandle> {
  const home = opts.home ?? homeDir();
  let cfg = opts.config ?? loadConfig(home);
  let cfgMtime = configMtime(home);
  const identity = ensureIdentity(home);
  try { writeAccessUrl(home, cfg, identity); } catch { /* ignore */ }
  try { cleanupOrphanRuns(home, new Set<string>()); } catch { /* ignore */ }
  const watchdog = new Watchdog(opts.watchdogDelayMs !== undefined ? { delayMs: opts.watchdogDelayMs } : {});
  let hubLink: HubLink;
  let launcher: Launcher;
  // P19-S8：聊天软件通道（本机虚拟浏览器 im:<通道>，D18）；Hub 不参与
  let channels: ChannelManager | null = null;
  let files!: FileService;
  const registry = new Registry({
    device: { name: deviceName(cfg), workDirs: phoneWorkDirs(cfg), allowAnyDir: cfg.allowAnyDir },
    notify: cfg.notify,
    sendToBrowser: (to, msg) => {
      let outMsg = msg;
      // 浏览器重连 sync 时，若宿主发送了 reset=true 的产物清单，合并守护进程中通过 send_file 登记的共享文件，避免被覆盖丢失
      if (outMsg.type === "artifacts" && outMsg.reset && files) {
        const merged = files.listArtifacts(outMsg.sessionId);
        if (merged.length > 0) outMsg = { ...outMsg, items: merged };
      }
      try { channels?.deliver(to, outMsg); } catch { /* ignore */ }
      if (to.startsWith("im:")) return;
      return hubLink?.sendToBrowser(to, outMsg);
    },
    sendPush: (kind, tag) => hubLink?.sendPush(kind, tag),
    onCrash: async (sessionId, claudePid) => { await watchdog.handleCrash(sessionId, claudePid); },
    onSessionOpen: opts.onSessionOpen ?? ((_from, msg) => { refreshConfig(); return launcher.open({ cwd: msg.cwd, continueLast: msg.continueLast, origin: "phone" }); }),
    onArtifacts: (sessionId, items, reset) => files.ingestArtifacts(sessionId, items, reset),
    onSessionRemoved: (sessionId) => files.noteSessionEnded(sessionId),
    onFileMsg: (from, msg) => { refreshConfig(); return files.handleBrowserMsg(from, msg); },
    onBrowserLeave: (browser) => files.handleBrowserLeave(browser),
    onBrowserHello: (browser) => {
      if (browser.startsWith("im:")) {
        for (const s of registry.listSessions()) channels?.noteSessionSource(s.sessionId, registry.getSessionSource(s.sessionId));
        return;
      }
      for (const s of registry.listSessions()) {
        const list = files.listArtifacts(s.sessionId);
        if (list.length > 0) {
          void hubLink?.sendToBrowser(browser, { type: "artifacts", v: 1, sessionId: s.sessionId, reset: false, items: list });
        }
      }
    },
    onSessionSource: (sessionId, source) => channels?.noteSessionSource(sessionId, source),
  });
  files = new FileService({
    home,
    getConfig: () => cfg,
    getSessions: () => registry.listSessions(),
    sendToBrowser: (to, msg) => {
      let outMsg = msg;
      // 浏览器重连 sync 时，若宿主发送了 reset=true 的产物清单，合并守护进程中通过 send_file 登记的共享文件，避免被覆盖丢失
      if (outMsg.type === "artifacts" && outMsg.reset && files) {
        const merged = files.listArtifacts(outMsg.sessionId);
        if (merged.length > 0) outMsg = { ...outMsg, items: merged };
      }
      try { channels?.deliver(to, outMsg); } catch { /* ignore */ }
      if (to.startsWith("im:")) return;
      return hubLink?.sendToBrowser(to, outMsg);
    },
  });
  launcher = new Launcher({ home, config: cfg, hasSession: (id) => registry.has(id) });
  hubLink = new HubLink({
    hubUrl: cfg.hubUrl, deviceId: identity.deviceId, deviceToken: cfg.deviceToken, deviceKey: identity.deviceKey,
    accessToken: identity.accessToken, e2eKey: identity.e2eKey, e2e: cfg.e2e, name: deviceName(cfg),
    onBrowserMsg: (from: string, msg: BrowserMsg) => { if (msg.type === "hello") refreshConfig(); return registry.handleBrowserMsg(from, msg); },
    onPresence: (browser, state) => registry.handlePresence(browser, state),
  });

  /** 配置热加载（P17-S2）：config.json 修改时间变化时重新读取；解析失败保留旧配置 */
  function refreshConfig(): boolean {
    const m = configMtime(home);
    if (m === cfgMtime) return false;
    cfgMtime = m;
    let next: DockConfig;
    try { next = loadConfig(home); } catch (e) {
      log("warn", "daemon", "config reload failed, keep previous", { error: String(e).slice(0, 160) });
      return false;
    }
    const prev = cfg;
    cfg = next;
    launcher.setConfig(next);
    registry.setNotify(next.notify);
    registry.setDevice({ name: deviceName(next), workDirs: phoneWorkDirs(next), allowAnyDir: next.allowAnyDir });
    registry.broadcastSnapshot();
    if (prev.hubUrl !== next.hubUrl || prev.deviceToken !== next.deviceToken || prev.e2e !== next.e2e || deviceName(prev) !== deviceName(next)) {
      try { writeAccessUrl(home, next, ensureIdentity(home)); } catch { /* ignore */ }
      hubLink.reconfigure({ hubUrl: next.hubUrl, deviceToken: next.deviceToken, e2e: next.e2e, name: deviceName(next) });
    }
    try { channels?.apply(next); } catch (e) { log("warn", "daemon", "channels apply failed", { error: String(e).slice(0, 160) }); }
    log("info", "daemon", "config reloaded", { workDirs: next.workDirs.length });
    return true;
  }
  const env = getEnv();
  const effectiveLauncher = env.launcher ?? cfg.launcher;
  const claimed = await claimLocalServer(home, {
    getHealth: () => ({ hub: hubLink.state, sessions: registry.sessionCount }),
    getSessions: () => registry.listSessions(),
    onHostMessage: (ws: HostWs, msg: unknown) => {
      // 同步看门狗的 claudePid 记录（宿主显式或 ws 绑定）
      try {
        const m = msg as { t?: unknown; claudePid?: unknown; sessionId?: unknown };
        if (m?.t === "host.claude" && typeof m.claudePid === "number") {
          const sid = typeof m.sessionId === "string" ? m.sessionId : registry.sessionIdForWs(ws);
          if (sid) watchdog.noteClaude(sid, m.claudePid);
        }
        if (m?.t === "host.ended") {
          const sid = typeof m.sessionId === "string" ? m.sessionId : registry.sessionIdForWs(ws);
          if (sid) watchdog.noteHostEnded(sid);
        }
      } catch { /* ignore */ }
      registry.handleHostMessage(ws, msg);
    },
    onHostClose: (ws: HostWs) => registry.handleHostClose(ws),
    onOpen: opts.onOpen ?? (async (body) => { refreshConfig(); return launcher.open({ cwd: body.cwd, continueLast: body.continueLast, origin: body.origin === "phone" ? "phone" : "pc" }); }),
    onFileSend: async (body) => {
      refreshConfig();
      const target = body.target ?? "auto";
      const sid = body.sessionId || "shared";
      const session = body.sessionId ? registry.getSession(body.sessionId) : undefined;
      const source = body.sessionId ? registry.getSessionSource(body.sessionId) : "pc";
      const imTargets: Array<"feishu" | "telegram"> =
        target === "web" ? []
          : target === "feishu" ? ["feishu"]
          : target === "telegram" ? ["telegram"]
          : target === "all" ? (channels?.boundChannels() ?? [])
          : (source === "feishu" ? ["feishu"] : source === "telegram" ? ["telegram"] : []);
      const results: import("./local-server").FileSendItemResult[] = [];
      for (const rawPath of body.paths) {
        const reg = files.registerSharedFile(sid, rawPath, {
          ...(session ? { sessionTitle: session.title, cwd: session.cwd } : {}),
        });
        if (!reg.ok) {
          results.push({ path: rawPath, ok: false, webAdded: false, error: reg.message, channels: [] });
          continue;
        }
        const chRes: Array<{ channel: string; ok: boolean; reason?: string }> = [];
        for (const ch of imTargets) {
          try {
            const pushed = channels
              ? await channels.pushFile(reg.item.path, ch, { ...(body.sessionId ? { sessionId: body.sessionId } : {}), ...(body.note ? { note: body.note } : {}) })
              : [{ channel: ch, ok: false, reason: "聊天通道未初始化" }];
            chRes.push(...(pushed.length ? pushed : [{ channel: ch, ok: false, reason: "聊天通道未返回投递结果" }]));
          } catch (e) {
            chRes.push({ channel: ch, ok: false, reason: String((e as Error)?.message ?? e) });
          }
        }
        results.push({
          path: reg.item.path,
          ok: chRes.every((r) => r.ok),
          name: reg.item.name,
          size: reg.item.size,
          webAdded: true,
          channels: chRes,
        });
      }
      return {
        ok: results.length > 0 && results.every((r) => r.ok),
        source,
        target,
        results,
      };
    },
    onStop: () => { try { opts.onStopRequest?.(); } catch { /* ignore */ } },
    onReloadIdentity: () => {
      const id = ensureIdentity(home);
      try { writeAccessUrl(home, loadConfig(home), id); } catch { /* ignore */ }
      hubLink.reconnectWith(id.accessToken, id.e2eKey);
    },
    onPtyWrite: ({ sessionId, data }) => registry.sendTestPcInput(sessionId, data),
    onSessionTest: (sessionId) => {
      const hostPid = registry.getHostPid(sessionId);
      const claudePid = registry.getClaudePid(sessionId);
      if (hostPid === undefined && claudePid === undefined) return null;
      return { ...(hostPid !== undefined ? { hostPid } : {}), ...(claudePid !== undefined ? { claudePid } : {}) };
    },
    enablePtyWrite: effectiveLauncher === "test-inline" || process.env.CLAUDEDOCK_ACCEPTANCE === "1",
  });
  if (claimed.alreadyRunning) return { alreadyRunning: true, home };
  hubLink.connect();
  let productName: string | undefined;
  try { productName = loadProduct(home)?.product.name; } catch { productName = undefined; }
  channels = new ChannelManager({
    home, deviceName: () => deviceName(cfg), ...(productName ? { productName } : {}),
    files,
    onSessionActivated: (sessionId, ch) => registry.noteSessionSource(sessionId, ch),
    ...(opts.channelTransportFactory ? { transportFactory: opts.channelTransportFactory } : {}),
    sendToDaemon: (from, msg) => registry.handleBrowserMsg(from, msg),
  });
  try { channels.apply(cfg); } catch (e) { log("warn", "daemon", "channels apply failed", { error: String(e).slice(0, 160) }); }
  const configTimer = opts.config ? null : setInterval(() => { try { refreshConfig(); } catch { /* ignore */ } }, opts.configPollMs ?? 3000);
  (configTimer as unknown as { unref?: () => void } | null)?.unref?.();
  log("info", "daemon", "started", { port: claimed.port, pid: process.pid });
  return {
    alreadyRunning: false, home, port: claimed.port, url: claimed.url, registry, hubLink, watchdog, launcher, channels, files,
    stop: () => {
      if (configTimer) clearInterval(configTimer);
      try { files.dispose(); } catch { /* ignore */ }
      try { channels?.stop(); } catch { /* ignore */ }
      try { launcher.stopAll(); } catch { /* ignore */ } try { hubLink.stop(); } catch { /* ignore */ } try { claimed.stop(); } catch { /* ignore */ }
    },
  };
}

/** daemon stop：请求运行中的守护进程退出并等待 health 不可达。返回 "stopped" | "not_running" | "timeout" */
export async function stopDaemon(home?: string, timeoutMs = 8000): Promise<"stopped" | "not_running" | "timeout"> {
  const h = home ?? homeDir();
  if (!(await probeDaemon(h))) return "not_running";
  const local = ensureLocal(h);
  try {
    await fetch(`http://127.0.0.1:${local.port}/local/stop`, { method: "POST", headers: { "x-cd-secret": local.secret } });
  } catch { /* 连接被关闭也视为已请求 */ }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!(await probeDaemon(h, 500))) return "stopped";
    await Bun.sleep(200);
  }
  return "timeout";
}

/** 后台启动：detached spawn 自身 daemon，立即返回 */
export function spawnDaemonHidden(home?: string): void {
  const h = home ?? homeDir();
  const cmd = [...selfCommand(), "daemon"];
  const child = spawn(cmd[0]!, cmd.slice(1), {
    detached: true, stdio: "ignore",
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
    env: { ...process.env, CLAUDEDOCK_HOME: h },
  });
  child.unref();
}

export async function ensureDaemon(home?: string, timeoutMs = 8000): Promise<boolean> {
  const h = home ?? homeDir();
  if (await probeDaemon(h)) return true;
  spawnDaemonHidden(h);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await probeDaemon(h, 1000)) return true;
    await Bun.sleep(200);
  }
  return probeDaemon(h, 1000);
}

/** 前台运行守护进程（daemon 子命令）；已运行则返回 0 */
export async function runDaemonForeground(home?: string): Promise<number> {
  const h = home ?? homeDir();
  initLog("daemon", h);
  // 守护进程若是从某个 Claude Code 会话里启动的，会继承它的会话标记变量；先清掉，避免传给之后拉起的会话（P18-S1）
  const { NESTED_ENV } = await import("../session/host");
  for (const k of NESTED_ENV) delete process.env[k];
  let requestStop: () => void = () => {};
  const handle = await startDaemon({ home: h, onStopRequest: () => requestStop() });
  if (handle.alreadyRunning) { console.log("Claude Dock daemon 已在运行"); return 0; }
  await new Promise<void>((resolve) => {
    const done = () => { handle.stop(); resolve(); };
    requestStop = done;
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    // Windows 控制台关闭等信号（Bun/Node 支持时注册）
    try { process.once("SIGHUP" as never, done); } catch { /* ignore */ }
    try { process.once("SIGBREAK" as never, done); } catch { /* ignore */ }
  });
  return 0;
}
export { loadIdentity };
