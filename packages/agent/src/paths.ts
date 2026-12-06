import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_DATA_DIR, productRootForExeDir } from "./product";

export function isCompiled(): boolean {
  const base = (process.execPath.split(/[\\/]/).pop() ?? "").toLowerCase();
  return base !== "bun.exe" && base !== "bunx.exe" && base !== "bun" && base !== "bunx";
}
/**
 * 包根目录 CLAUDEDOCK_HOME：env 覆盖 > 编译后且 exe 上一级有 product.json 时为 <上一级>\data（P19-S2 产品模式）
 * > Windows 编译后为 exe 目录；Linux/macOS 编译后若 exe 目录已有 config.json(.example) 则用 exe 目录（便携安装），否则 ~/.claudedock
 * > 开发模式 ROOT/tmp/dev-home
 */
export function homeDir(): string {
  const env = process.env.CLAUDEDOCK_HOME;
  if (env && env.trim()) return resolve(env);
  if (isCompiled()) {
    const exeDir = dirname(process.execPath);
    const root = productRootForExeDir(exeDir);
    if (root) return join(root, PRODUCT_DATA_DIR);
    if (process.platform !== "win32") {
      if (existsSync(join(exeDir, "config.json")) || existsSync(join(exeDir, "config.json.example"))) return exeDir;
      return join(homedir(), ".claudedock");
    }
    return exeDir;
  }
  // here = src/packages/agent/src → agent → packages → src → 项目根，上溯 4 级（P18-S17 修正：原来 5 级，落到了项目的上一级）
  const here = dirname(fileURLToPath(import.meta.url));
  return join(devProjectRoot(here), "tmp", "dev-home");
}
/** 从源码运行时的项目根目录（导出供测试核对） */
export function devProjectRoot(here: string = dirname(fileURLToPath(import.meta.url))): string {
  return resolve(here, "..", "..", "..", "..");
}
export function stateDir(home: string = homeDir()): string { return join(home, "state"); }
export function logsDir(home: string = homeDir()): string { return join(stateDir(home), "logs"); }
export function runDir(sessionId: string, home: string = homeDir()): string {
  return join(stateDir(home), "run", sessionId);
}
export function pluginDir(sessionId: string, home: string = homeDir()): string {
  return join(runDir(sessionId, home), "plugin");
}
export function identityPath(home: string = homeDir()): string { return join(stateDir(home), "identity.json"); }
export function localPath(home: string = homeDir()): string { return join(stateDir(home), "local.json"); }
export function uploadsDir(home: string = homeDir()): string { return join(stateDir(home), "uploads"); }
export function configPath(home: string = homeDir()): string { return join(home, "config.json"); }
export function accessUrlPath(home: string = homeDir()): string { return join(stateDir(home), "access-url.txt"); }
