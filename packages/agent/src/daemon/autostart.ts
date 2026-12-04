import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEnv } from "../env";
import { selfCommand } from "../self-command";
import { homeDir } from "../paths";
import { loadProduct } from "../product";

/** 启动文件夹：CLAUDEDOCK_STARTUP_DIR 覆盖，否则 %APPDATA%\...\Startup */
export function startupDir(): string {
  const override = getEnv().startupDir;
  if (override) return override;
  const appData = process.env.APPDATA ?? join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

/** 自启文件名：通用包 ClaudeDock.cmd；产品模式 <product.id>.cmd（P19-S2，多个产品装在同一台电脑也不冲突） */
export function autostartFileName(home: string = homeDir()): string {
  try { const lp = loadProduct(home); if (lp) return `${lp.product.id}.cmd`; } catch { /* product.json 损坏时按通用包处理 */ }
  return "ClaudeDock.cmd";
}
export function autostartFile(dir: string = startupDir(), home?: string): string {
  return join(dir, autostartFileName(home));
}

function isNonAscii(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7F]/.test(s);
}

/** ClaudeDock.cmd 内容：CRLF；路径含非 ASCII 时先 chcp 65001 并按 UTF-8 写 */
export function buildAutostartContent(selfCmd: string[]): string {
  const line = `${selfCmd.map((c) => `"${c}"`).join(" ")} daemon --spawn-hidden`;
  const lines = ["@echo off"];
  if (selfCmd.some(isNonAscii)) lines.push("chcp 65001 >nul");
  lines.push(line);
  return lines.join("\r\n") + "\r\n";
}

export function autostartOn(opts: { dir?: string; selfCmd?: string[] } = {}): { path: string; content: string } {
  const dir = opts.dir ?? startupDir();
  mkdirSync(dir, { recursive: true });
  const path = autostartFile(dir);
  const content = buildAutostartContent(opts.selfCmd ?? selfCommand());
  writeFileSync(path, content, "utf8");
  return { path, content };
}

export function autostartOff(opts: { dir?: string } = {}): { path: string; removed: boolean } {
  const path = autostartFile(opts.dir ?? startupDir());
  const existed = existsSync(path);
  if (existed) rmSync(path, { force: true });
  return { path, removed: existed };
}

export function autostartStatus(opts: { dir?: string } = {}): { enabled: boolean; path: string } {
  const path = autostartFile(opts.dir ?? startupDir());
  return { enabled: existsSync(path), path };
}

export function readAutostart(opts: { dir?: string } = {}): string | null {
  const path = autostartFile(opts.dir ?? startupDir());
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}
