import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getEnv } from "../env";
import { selfCommand } from "../self-command";
import { homeDir } from "../paths";
import { loadProduct } from "../product";
import { runHidden } from "../proc";

export const LINUX_SERVICE_NAME = "claudedock-agent.service";

function isRootUser(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** 启动目录：CLAUDEDOCK_STARTUP_DIR 覆盖；Windows 为 Startup 文件夹；Linux 为 systemd unit 目录 */
export function startupDir(platform: NodeJS.Platform = process.platform): string {
  const override = getEnv().startupDir;
  if (override) return override;
  if (platform !== "win32") {
    return isRootUser() ? "/etc/systemd/system" : join(homedir(), ".config", "systemd", "user");
  }
  const appData = process.env.APPDATA ?? join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

/** 自启文件名：Windows 通用包 ClaudeDock.cmd / 产品 <id>.cmd；Linux 为 claudedock-agent.service */
export function autostartFileName(home: string = homeDir(), platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return LINUX_SERVICE_NAME;
  try { const lp = loadProduct(home); if (lp) return `${lp.product.id}.cmd`; } catch { /* product.json 损坏时按通用包处理 */ }
  return "ClaudeDock.cmd";
}
export function autostartFile(dir: string = startupDir(), home?: string, platform: NodeJS.Platform = process.platform): string {
  return join(dir, autostartFileName(home, platform));
}

function isNonAscii(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7F]/.test(s);
}

/** Windows ClaudeDock.cmd 内容：CRLF；路径含非 ASCII 时先 chcp 65001 并按 UTF-8 写 */
export function buildAutostartContent(selfCmd: string[]): string {
  const line = `${selfCmd.map((c) => `"${c}"`).join(" ")} daemon --spawn-hidden`;
  const lines = ["@echo off"];
  if (selfCmd.some(isNonAscii)) lines.push("chcp 65001 >nul");
  lines.push(line);
  return lines.join("\r\n") + "\r\n";
}

/** Linux systemd unit 内容 */
export function buildSystemdUnit(selfCmd: string[], home: string): string {
  const execStart = [...selfCmd.map((c) => (/\s/.test(c) ? `"${c}"` : c)), "daemon"].join(" ");
  const wantedBy = isRootUser() ? "multi-user.target" : "default.target";
  const pathEnv = process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return [
    "[Unit]",
    "Description=Claude Dock Agent Daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `Environment="CLAUDEDOCK_HOME=${home}"`,
    `Environment="PATH=${pathEnv}"`,
    `ExecStart=${execStart}`,
    "Restart=always",
    "RestartSec=3",
    "",
    "[Install]",
    `WantedBy=${wantedBy}`,
    "",
  ].join("\n");
}

function systemctlArgs(args: string[]): string[] {
  return isRootUser() ? ["systemctl", ...args] : ["systemctl", "--user", ...args];
}

export function autostartOn(opts: { dir?: string; selfCmd?: string[]; home?: string; platform?: NodeJS.Platform; skipSystemctl?: boolean } = {}): { path: string; content: string } {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homeDir();
  const dir = opts.dir ?? startupDir(platform);
  mkdirSync(dir, { recursive: true });
  const path = autostartFile(dir, home, platform);
  const selfCmd = opts.selfCmd ?? selfCommand();
  const content = platform === "win32" ? buildAutostartContent(selfCmd) : buildSystemdUnit(selfCmd, home);
  writeFileSync(path, content, "utf8");
  if (platform !== "win32" && !opts.skipSystemctl) {
    try { runHidden(systemctlArgs(["daemon-reload"]), 10_000); } catch { /* ignore */ }
    try { runHidden(systemctlArgs(["enable", "--now", LINUX_SERVICE_NAME]), 10_000); } catch { /* ignore */ }
  }
  return { path, content };
}

export function autostartOff(opts: { dir?: string; home?: string; platform?: NodeJS.Platform; skipSystemctl?: boolean } = {}): { path: string; removed: boolean } {
  const platform = opts.platform ?? process.platform;
  const path = autostartFile(opts.dir ?? startupDir(platform), opts.home, platform);
  if (platform !== "win32" && !opts.skipSystemctl) {
    try { runHidden(systemctlArgs(["disable", "--now", LINUX_SERVICE_NAME]), 10_000); } catch { /* ignore */ }
  }
  const existed = existsSync(path);
  if (existed) rmSync(path, { force: true });
  if (platform !== "win32" && !opts.skipSystemctl) {
    try { runHidden(systemctlArgs(["daemon-reload"]), 10_000); } catch { /* ignore */ }
  }
  return { path, removed: existed };
}

export function autostartStatus(opts: { dir?: string; home?: string; platform?: NodeJS.Platform } = {}): { enabled: boolean; path: string } {
  const platform = opts.platform ?? process.platform;
  const path = autostartFile(opts.dir ?? startupDir(platform), opts.home, platform);
  if (existsSync(path)) return { enabled: true, path };
  // Linux 下若未显式指定目录，额外探测系统级 systemd 服务（如以 claudedock 非 root 用户运行时查看 /etc/systemd/system）
  if (platform !== "win32" && !opts.dir && !getEnv().startupDir) {
    const sysPath = join("/etc/systemd/system", LINUX_SERVICE_NAME);
    if (existsSync(sysPath)) return { enabled: true, path: sysPath };
  }
  return { enabled: false, path };
}

export function readAutostart(opts: { dir?: string; home?: string; platform?: NodeJS.Platform } = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const path = autostartFile(opts.dir ?? startupDir(platform), opts.home, platform);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}
