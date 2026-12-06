import { log } from "../log";
import { runHidden } from "../proc";

export interface WatchdogOptions {
  delayMs?: number;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "win32") {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
  }
  try {
    const out = runHidden(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]).stdout;
    // 无匹配时 tasklist 输出 INFO: No tasks...（无引号 CSV 行）；有匹配时首列为映像名、次列 PID
    for (const line of out.split(/\r?\n/)) {
      const cols = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
      if (Number(cols[1]) === pid) return true;
    }
    return false;
  } catch { return false; }
}
export function killPidTree(pid: number): void {
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
    return;
  }
  try { runHidden(["taskkill", "/PID", String(pid), "/T", "/F"]); } catch { /* ignore */ }
}

export class Watchdog {
  private pids = new Map<string, number>();
  private delayMs: number;
  private isAlive: (pid: number) => boolean;
  private kill: (pid: number) => void;
  constructor(opts: WatchdogOptions = {}) {
    this.delayMs = opts.delayMs ?? 2000;
    this.isAlive = opts.isAlive ?? isPidAlive;
    this.kill = opts.kill ?? killPidTree;
  }
  noteClaude(sessionId: string, claudePid: number): void {
    if (Number.isInteger(claudePid) && claudePid > 0) this.pids.set(sessionId, claudePid);
  }
  noteHostEnded(sessionId: string): void { this.pids.delete(sessionId); }
  forget(sessionId: string): void { this.pids.delete(sessionId); }
  get(sessionId: string): number | undefined { return this.pids.get(sessionId); }

  /** 宿主异常断开：等待 delayMs 后若 claude 仍存活则 taskkill /T /F。返回是否执行了 kill */
  async handleCrash(sessionId: string, claudePid?: number): Promise<boolean> {
    const pid = claudePid ?? this.pids.get(sessionId);
    this.pids.delete(sessionId);
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    if (this.delayMs > 0) await Bun.sleep(this.delayMs);
    try {
      if (!this.isAlive(pid)) return false;
      this.kill(pid);
      log("warn", "watchdog", "killed orphan claude", { pid });
      return true;
    } catch (e) { log("warn", "watchdog", "kill failed", { pid, error: String(e).slice(0, 120) }); return false; }
  }
}

/** 独立helper：等待后回收孤儿 claude 进程 */
export async function reapOrphanClaude(pid: number, delayMs = 2000): Promise<boolean> {
  const wd = new Watchdog({ delayMs });
  return wd.handleCrash("__orphan__", pid);
}
