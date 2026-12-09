import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { isHubConfigured, isRemoteEnabled, loadConfig, saveConfig, writeAccessUrl } from "../config";
import { ensureIdentity, rotateIdentity, ensureLocal } from "../identity";
import { homeDir, identityPath } from "../paths";
import { APP_VERSION } from "../main-shared";
import { ensureDaemon, deviceName } from "../daemon/daemon";
import { openLocalDirect } from "../daemon/launcher";
import { autostartOn, autostartOff, autostartStatus } from "../daemon/autostart";
import { runDoctor } from "../doctor";
import { showQrInConsole } from "../qr";

export interface MenuIO {
  print: (line: string) => void;
  readLine: (prompt: string) => Promise<string | null>;
}

export type MenuAction =
  | { action: "open"; index: number }
  | { action: "add" } | { action: "inputPath" } | { action: "continueLast" }
  | { action: "hub" } | { action: "update" }
  | { action: "qr" } | { action: "rotate" } | { action: "autostart" }
  | { action: "doctor" } | { action: "channels" } | { action: "exit" } | { action: "noop"; raw: string };

/** 菜单输入解析（纯函数，可测） */
export function parseMenuChoice(raw: string, workDirsCount: number): MenuAction {
  const s = raw.trim().toLowerCase();
  if (!s) return { action: "noop", raw };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= 1 && n <= workDirsCount) return { action: "open", index: n - 1 };
    return { action: "noop", raw };
  }
  switch (s) {
    case "a": return { action: "add" };
    case "p": return { action: "inputPath" };
    case "c": return { action: "continueLast" };
    case "h": return { action: "hub" };
    case "u": return { action: "update" };
    case "q": return { action: "qr" };
    case "r": return { action: "rotate" };
    case "s": return { action: "autostart" };
    case "d": return { action: "doctor" };
    case "m": return { action: "channels" };
    case "x": return { action: "exit" };
    default: return { action: "noop", raw };
  }
}

export interface MenuDeps {
  home?: string;
  io?: MenuIO;
  ensureDaemonFn?: (home: string) => Promise<boolean>;
  openSession?: (home: string, cwd: string, continueLast: boolean) => Promise<{ ok: boolean; code?: string; sessionId?: string; message?: string }>;
  /** 测试用：替代二维码绘制，返回要打印的文字（默认在控制台中临时换字体绘制，见 qr.ts） */
  qrTextFn?: (url: string, home: string) => Promise<string>;
  isFirstRun?: boolean;
}

/** readline 中菜单用到的部分（便于注入假实现测试） */
export interface LineInterface {
  question(prompt: string, cb: (answer: string) => void): void;
  on(event: "close" | "SIGINT", fn: () => void): unknown;
}

/**
 * 基于同一个 readline 接口的逐行读取（P17 用户实测修正）：
 * - 只注册一次 close / SIGINT 监听器（之前每读一行注册一次，第 11 次触发 MaxListeners 警告）；
 * - Ctrl+C 只取消当前这一行（返回空字符串并提示用 x 退出），不关闭接口（readline 默认在没有 SIGINT 监听器时直接关闭）；
 * - 接口关闭（输入结束）后 readLine 一律返回 null，不再抛出 ERR_USE_AFTER_CLOSE。
 */
export function createLineReader(rl: LineInterface, print: (line: string) => void): MenuIO["readLine"] {
  let closed = false;
  let pending: ((v: string | null) => void) | null = null;
  rl.on("close", () => { closed = true; const p = pending; pending = null; p?.(null); });
  rl.on("SIGINT", () => {
    const p = pending; pending = null;
    print("");
    print("（已取消；退出请输入 x 后回车）");
    p?.("");
  });
  return (prompt) => new Promise((resolve) => {
    if (closed) { resolve(null); return; }
    pending = resolve;
    try {
      rl.question(prompt, (ans) => { if (pending === resolve) { pending = null; resolve(ans); } });
    } catch { pending = null; closed = true; resolve(null); }
  });
}

function defaultIO(): MenuIO {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const print = (line: string) => console.log(line);
  return { print, readLine: createLineReader(rl, print) };
}

export async function defaultOpen(home: string, cwd: string, continueLast: boolean) {
  const local = ensureLocal(home);
  try {
    const r = await fetch(`http://127.0.0.1:${local.port}/local/open`, {
      method: "POST", headers: { "content-type": "application/json", "x-cd-secret": local.secret },
      body: JSON.stringify({ cwd, continueLast, origin: "pc" }),
    });
    return await r.json() as { ok: boolean; code?: string; sessionId?: string; message?: string };
  } catch (e) { return { ok: false, code: "daemon_unreachable", message: String(e).slice(0, 120) }; }
}

export async function localHealth(home: string): Promise<{ pid?: number; hub?: string; sessions?: number } | null> {
  const local = ensureLocal(home);
  if (!local.port) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${local.port}/local/health`, { headers: { "x-cd-secret": local.secret } });
    if (!r.ok) return null;
    return await r.json() as { pid?: number; hub?: string; sessions?: number };
  } catch { return null; }
}

export async function reloadIdentity(home: string): Promise<void> {
  const local = ensureLocal(home);
  if (!local.port) return;
  try {
    await fetch(`http://127.0.0.1:${local.port}/local/reload-identity`, { method: "POST", headers: { "x-cd-secret": local.secret } });
  } catch { /* 守护进程未运行时跳过 */ }
}

/** start.bat 的入口：显示状态与访问链接，循环处理菜单（打开会话后不退出） */
export async function runMenu(deps: MenuDeps = {}): Promise<number> {
  const home = deps.home ?? homeDir();
  const io = deps.io ?? defaultIO();
  const ensure = deps.ensureDaemonFn ?? ((h: string) => ensureDaemon(h));
  // 首次运行：身份文件尚不存在（必须在 ensureDaemon 之前判断，守护进程启动时会生成身份）
  const firstRun = deps.isFirstRun ?? !existsSync(identityPath(home));
  let cfg = loadConfig(home);
  let remoteMode = isRemoteEnabled(cfg);
  if (remoteMode) await ensure(home);
  const identity = ensureIdentity(home);
  const url = writeAccessUrl(home, cfg, identity);
  const health = remoteMode ? await localHealth(home) : null;
  const name = deviceName(cfg);
  const hubText = !remoteMode
    ? "本地模式（按 h/m 开启远程）"
    : health ? (health.hub === "connected" ? "已连接" : health.hub === "error" ? "错误" : "连接中") : "未知";
  const printHeader = (link: string) => {
    io.print(`Claude Dock ${APP_VERSION}  设备：${name}`);
    io.print(`守护进程：${!remoteMode ? "未启动（纯本地模式）" : health ? `运行中（${health.pid ?? "?"}）` : "未运行"}  Hub：${hubText}`);
    if (isHubConfigured(cfg)) io.print(`访问链接：${link}（已保存到 state\\access-url.txt）`);
    cfg.workDirs.forEach((d, i) => io.print(`[${i + 1}] 打开会话：${d}`));
    io.print("[a] 添加常用目录     [p] 输入路径打开（受 allowAnyDir 约束）   [c] 继续某目录上次会话   [u] 检查更新");
    io.print("[m] 绑定应用         [q] 显示二维码       [r] 更换访问链接     [h] 远程服务   [s] 开机自启   [d] 诊断   [x] 退出");
  };
  // 显示二维码：默认在控制台中临时换字体绘制，扫码后恢复字体、清屏并重新显示菜单（P17）
  const showQr = async (link: string) => {
    if (deps.qrTextFn) { io.print(await deps.qrTextFn(link, home)); return; }
    await showQrInConsole(link, (s) => io.print(s), (prompt) => io.readLine(prompt));
    printHeader(link);
  };
  printHeader(url);
  if (firstRun && isHubConfigured(cfg)) await showQr(url);

  const openSession = (h: string, cwd: string, continueLast: boolean) =>
    (!remoteMode && !deps.openSession)
      ? Promise.resolve(openLocalDirect(h, cfg, { cwd, continueLast }))
      : (deps.openSession ?? defaultOpen)(h, cwd, continueLast);
  for (;;) {
    let raw: string | null;
    try { raw = await io.readLine("> "); } catch { raw = null; }
    if (raw === null) return 0;
    const choice = parseMenuChoice(raw, cfg.workDirs.length);
    try {
      switch (choice.action) {
        case "exit": return 0;
        case "noop": if (choice.raw.trim()) io.print("未知选项"); break;
        case "open": {
          const cwd = cfg.workDirs[choice.index]!;
          const r = await openSession(home, cwd, false);
          io.print(r.ok ? `已打开会话 ${r.sessionId ?? ""}` : `打开失败：${r.code ?? "unknown"} ${r.message ?? ""}`);
          break;
        }
        case "add": {
          const p = await io.readLine("目录路径：");
          if (p && p.trim()) {
            cfg.workDirs.push(p.trim());
            saveConfig(home, cfg);
            io.print(`已添加：${p.trim()}（编号 ${cfg.workDirs.length}）`);
          }
          break;
        }
        case "inputPath": {
          const p = await io.readLine("目录路径：");
          if (p && p.trim()) {
            const r = await openSession(home, p.trim(), false);
            io.print(r.ok ? `已打开会话 ${r.sessionId ?? ""}` : `打开失败：${r.code ?? "unknown"} ${r.message ?? ""}`);
          }
          break;
        }
        case "continueLast": {
          const p = await io.readLine("目录路径（或编号）：");
          if (p && p.trim()) {
            const t = p.trim();
            const cwd = /^\d+$/.test(t) && cfg.workDirs[Number(t) - 1] ? cfg.workDirs[Number(t) - 1]! : t;
            const r = await openSession(home, cwd, true);
            io.print(r.ok ? `已打开会话 ${r.sessionId ?? ""}` : `打开失败：${r.code ?? "unknown"} ${r.message ?? ""}`);
          }
          break;
        }
        case "qr": await showQr(writeAccessUrl(home, loadConfig(home), ensureIdentity(home))); break;
        case "rotate": {
          const id = rotateIdentity(home);
          const next = writeAccessUrl(home, loadConfig(home), id);
          await reloadIdentity(home);
          io.print(`新访问链接：${next}`);
          break;
        }
        case "autostart": {
          const st = autostartStatus();
          if (st.enabled) { autostartOff(); io.print("开机自启：已关闭"); }
          else { autostartOn(); io.print("开机自启：已开启"); }
          break;
        }
        case "hub": {
          const { runHubSetup } = await import("./update-hub-ui");
          await runHubSetup(home, { print: (l) => io.print(l), readLine: (p) => io.readLine(p) });
          cfg = loadConfig(home);
          if (!remoteMode && isRemoteEnabled(cfg)) { remoteMode = true; await ensure(home); }
          break;
        }
        case "update": {
          const { runUpdateMenu } = await import("./update-hub-ui");
          await runUpdateMenu(home, { print: (l) => io.print(l), readLine: (p) => io.readLine(p) });
          break;
        }
        case "channels": {
          const { runChannelSetup } = await import("./channel-setup");
          await runChannelSetup(home, { print: (l) => io.print(l), readLine: (p) => io.readLine(p) });
          cfg = loadConfig(home);
          if (!remoteMode && isRemoteEnabled(cfg)) { remoteMode = true; await ensure(home); }
          break;
        }
        case "doctor": {
          const d = await runDoctor(home);
          d.lines.forEach((l) => io.print(l));
          break;
        }
      }
    } catch (e) { io.print(`操作失败：${String(e).slice(0, 160)}`); }
  }
}
