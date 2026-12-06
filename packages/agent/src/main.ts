import { loadConfig, writeAccessUrl, ConfigError } from "./config";
import { ensureIdentity, rotateIdentity } from "./identity";
import { homeDir } from "./paths";
import { APP_VERSION } from "./main-shared";
export { APP_VERSION };
export const COMMANDS = [
  "daemon",
  "session",
  "menu",
  "launch",
  "open",
  "sessions",
  "workdir",
  "hub",
  "channel",
  "pair",
  "doctor",
  "selftest",
  "autostart",
  "hook-forward",
  "mcp-bridge",
  "update",
] as const;
export type Command = (typeof COMMANDS)[number];

export function helpText(): string {
  return [
    `claudedock ${APP_VERSION}`,
    "Usage: claudedock [command] [args]（交互终端直接运行 claudedock 将打开菜单）",
    "Commands:",
    "  menu         交互菜单（终端无参运行默认进入）",
    "  launch       产品启动界面（产品模式的 start.bat 调用；通用包等同 menu）",
    "  workdir      常用工作目录管理（list | add <path> [--create] | remove <path|index>）",
    "  hub          远程 Hub 与设备配置（status | set --url ... --token ... --name ... --launcher ...）",
    "  channel      飞书 / Telegram 通道管理（status | set-feishu | set-telegram | disable | bind-code | unbind）",
    "  pair         显示/轮换配对链接（pair [--qr] [--rotate]）",
    "  open         打开会话（open --cwd <dir> [--continue]）",
    "  sessions     查看当前活动会话列表（sessions [--json]）",
    "  daemon       常驻守护进程（daemon | daemon stop | daemon restart）",
    "  autostart    开机自启管理（autostart on|off|status）",
    "  update       检查或执行自更新（update [--check] [--core] [--product] [--all] [--mirror <url>]）",
    "  doctor       全面诊断（Hub / Claude / 通道 / 守护进程）",
    "  selftest     快速自检（不连网）",
    "  session      会话宿主（内部调用）",
    "  hook-forward SessionStart command hook 转发（内部调用）",
    "  mcp-bridge   会话内置 MCP stdio 桥接（内部调用）",
    "  --version    显示版本",
  ].join("\n");
}
const BOOLEAN_FLAGS = new Set([
  "create",
  "json",
  "rotate",
  "qr",
  "continue",
  "check",
  "core",
  "product",
  "all",
  "clear-mirror",
  "spawn-hidden",
]);
export function parseArgs(argv: string[]): { command: string; args: string[]; flags: Record<string, string | boolean> } {
  const [command = "", ...rest] = argv;
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        if (!BOOLEAN_FLAGS.has(key) && rest[i + 1] && !rest[i + 1]!.startsWith("--")) flags[key] = rest[++i]!;
        else flags[key] = true;
      }
    } else args.push(a);
  }
  return { command, args, flags };
}
async function hookForward(flags: Record<string, string | boolean>): Promise<number> {
  const url = typeof flags.url === "string" ? flags.url : "";
  const input = await new Response(Bun.stdin.stream()).text();
  if (!url) { process.stdout.write("{}"); return 0; }
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: input });
    process.stdout.write(await r.text());
  } catch { process.stdout.write("{}"); }
  return 0;
}
async function cmdPair(flags: Record<string, string | boolean>): Promise<number> {
  const home = homeDir();
  try {
    const cfg = loadConfig(home);
    const id = flags.rotate ? rotateIdentity(home) : ensureIdentity(home);
    const url = writeAccessUrl(home, cfg, id);
    console.log(flags.rotate ? `rotated: ${url}` : url);
    if (flags.rotate) {
      // 身份已改写：通知守护进程重连（未运行时跳过）
      try {
        const { ensureLocal } = await import("./identity");
        const local = ensureLocal(home);
        if (local.port) await fetch(`http://127.0.0.1:${local.port}/local/reload-identity`, { method: "POST", headers: { "x-cd-secret": local.secret } });
      } catch { /* ignore */ }
    }
    if (flags.qr) {
      // 交互式控制台中临时换字体绘制，按回车后恢复字体并清屏；非交互（管道）时直接输出（P17）
      const { showQrInConsole } = await import("./qr");
      const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
      await showQrInConsole(url, (s) => console.log(s), interactive ? async (prompt) => {
        process.stdout.write(prompt);
        for await (const _line of console) break;
      } : null);
    }
    return 0;
  } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); return 2; }
    throw e;
  }
}

async function cmdOpen(flags: Record<string, string | boolean>): Promise<number> {
  const home = homeDir();
  const cwd = typeof flags.cwd === "string" ? flags.cwd : "";
  if (!cwd) { console.error("Usage: claudedock open --cwd <dir> [--continue]"); return 2; }
  const { ensureDaemon } = await import("./daemon/daemon");
  const up = await ensureDaemon(home);
  if (!up) { console.error("守护进程启动失败"); return 1; }
  const { ensureLocal } = await import("./identity");
  const local = ensureLocal(home);
  try {
    const r = await fetch(`http://127.0.0.1:${local.port}/local/open`, {
      method: "POST", headers: { "content-type": "application/json", "x-cd-secret": local.secret },
      body: JSON.stringify({ cwd, continueLast: Boolean(flags.continue), origin: "pc" }),
    });
    const body = await r.json() as { ok: boolean; code?: string; sessionId?: string; message?: string };
    if (!body.ok) { console.error(`打开失败：${body.code ?? "unknown"} ${body.message ?? ""}`); return 1; }
    console.log(`已打开会话 ${body.sessionId ?? ""}`);
    return 0;
  } catch (e) { console.error(`打开失败：${String(e).slice(0, 160)}`); return 1; }
}
export async function run(argv: string[]): Promise<number> {
  const { command, args, flags } = parseArgs(argv);
  if (command === "--version" || command === "-v" || command === "version") { console.log(APP_VERSION); return 0; }
  if (command === "--help" || command === "-h" || command === "help") { console.log(helpText()); return 0; }
  if (command === "") {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      let hasProduct = false;
      try {
        const { loadProduct } = await import("./product");
        hasProduct = loadProduct(homeDir()) !== null;
      } catch { hasProduct = false; }
      if (hasProduct) {
        const { runLaunch } = await import("./menu/launch");
        return runLaunch();
      }
      const { runMenu } = await import("./menu/menu");
      return runMenu();
    }
    console.log(helpText());
    return 2;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) { console.error(helpText()); return 2; }
  switch (command as Command) {
    case "daemon": {
      const { runDaemonForeground, spawnDaemonHidden, ensureDaemon, stopDaemon } = await import("./daemon/daemon");
      if (flags["spawn-hidden"]) { spawnDaemonHidden(homeDir()); return 0; }
      if (args[0] === "stop" || args[0] === "restart") {
        // 停止守护进程（升级绿色包前需要先停止）；已打开的会话不受影响，会自动重连新的守护进程
        const r = await stopDaemon(homeDir());
        if (r === "timeout") { console.error("守护进程未在 8 秒内退出"); return 1; }
        console.log(r === "not_running" ? "守护进程未运行" : "守护进程已停止");
        if (args[0] === "stop") return 0;
        const up = await ensureDaemon(homeDir());
        console.log(up ? "守护进程已重新启动" : "守护进程启动失败");
        return up ? 0 : 1;
      }
      return runDaemonForeground(homeDir());
    }
    case "session": {
      try {
        const { runSessionCommand } = await import("./session/host");
        return await runSessionCommand(flags);
      } catch (e) {
        if (e instanceof ConfigError) { console.error(e.message); return 2; }
        console.error(`session failed: ${String(e).slice(0, 200)}`);
        return 1;
      }
    }
    case "hook-forward": return hookForward(flags);
    case "mcp-bridge": {
      const { runMcpBridge } = await import("./mcp-bridge");
      return runMcpBridge(flags);
    }
    case "update": {
      const { applyCoreUpdate, applyProductUpdate, checkForUpdates } = await import("./updater");
      const home = homeDir();
      const mirror = typeof flags.mirror === "string" ? flags.mirror : undefined;
      const res = await checkForUpdates(home, { ...(mirror !== undefined ? { mirror } : {}) });
      const show = (label: string, t: { repo: string; current: string; latest?: string; hasUpdate: boolean; error?: string }) => {
        if (t.error) console.log(`${label}（${t.repo}）：检查失败 — ${t.error}`);
        else console.log(`${label}（${t.repo}）：当前 ${t.current}，最新 ${t.latest ?? t.current}${t.hasUpdate ? " [可更新]" : " [已是最新]"}`);
      };
      show("核心引擎", res.core);
      if (res.product) show("产品配置", res.product);
      if (flags.check) return 0;
      const wantCore = Boolean(flags.core) || Boolean(flags.all) || (!flags.core && !flags.product);
      const wantProd = Boolean(flags.product) || Boolean(flags.all) || (!flags.core && !flags.product);
      let exitCode = 0;
      if (wantProd && res.product?.hasUpdate && res.product.asset && res.product.latest) {
        try {
          const r = await applyProductUpdate(home, res.product.latest, res.product.asset, { ...(mirror !== undefined ? { mirror } : {}), onProgress: (m) => console.log(m) });
          console.log(`产品配置已更新至 ${res.product.latest}（${r.updatedFiles.length} 个文件）`);
        } catch (e) { console.error(`产品配置更新失败：${String((e as Error).message ?? e)}`); exitCode = 1; }
      }
      if (wantCore && res.core.hasUpdate && res.core.asset && res.core.latest) {
        try {
          const r = await applyCoreUpdate(home, res.core.latest, res.core.asset, { ...(mirror !== undefined ? { mirror } : {}), onProgress: (m) => console.log(m) });
          console.log(`核心引擎已更新至 ${res.core.latest}（${r.updatedFiles.join("、")}）`);
        } catch (e) { console.error(`核心引擎更新失败：${String((e as Error).message ?? e)}`); exitCode = 1; }
      }
      return exitCode;
    }
    case "pair": return cmdPair(flags);
    case "open": return cmdOpen(flags);
    case "workdir": {
      const { cmdWorkdir } = await import("./cli-commands");
      return cmdWorkdir(args, flags);
    }
    case "hub": {
      const { cmdHub } = await import("./cli-commands");
      return cmdHub(args, flags);
    }
    case "channel": {
      const { cmdChannel } = await import("./cli-commands");
      return cmdChannel(args, flags);
    }
    case "sessions": {
      const { cmdSessions } = await import("./cli-commands");
      return cmdSessions(flags);
    }
    case "menu": {
      const { runMenu } = await import("./menu/menu");
      return runMenu();
    }
    case "launch": {
      const { runLaunch } = await import("./menu/launch");
      return runLaunch();
    }
    case "doctor": {
      const { runDoctor } = await import("./doctor");
      const d = await runDoctor(homeDir());
      d.lines.forEach((l) => console.log(l));
      return d.exitCode;
    }
    case "selftest": {
      const { runSelftest } = await import("./doctor");
      const s = await runSelftest(homeDir());
      s.lines.forEach((l) => console.log(l));
      return s.exitCode;
    }
    case "autostart": {
      const { autostartOn, autostartOff, autostartStatus } = await import("./daemon/autostart");
      const sub = args[0] ?? "status";
      if (sub === "on") { const r = autostartOn(); console.log(`autostart on: ${r.path}`); return 0; }
      if (sub === "off") { const r = autostartOff(); console.log(`autostart off: ${r.path}`); return 0; }
      if (sub === "status") { const s = autostartStatus(); console.log(s.enabled ? `autostart: on (${s.path})` : "autostart: off"); return 0; }
      console.error("Usage: claudedock autostart on|off|status");
      return 2;
    }
    default:
      console.error(`claudedock ${command}: not implemented yet`);
      return 1;
  }
}
if (import.meta.main) {
  process.exit(await run(process.argv.slice(2)));
}
