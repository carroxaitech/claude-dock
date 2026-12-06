import { log } from "../log";
import { runHidden } from "../proc";
import { resolveConptyDir, spawnConpty } from "./conpty";

export interface PtyProcess {
  pid: number;
  write(d: string | Uint8Array): void;
  resize(c: number, r: number): void;
  kill(): void;
  onData(cb: (s: string) => void): void;
  onExit(cb: (code: number) => void): void;
}

interface BunTerminal {
  write(d: string | Uint8Array): void;
  resize(c: number, r: number): void;
  close(): void;
}

function isPidAlive(pid: number): boolean {
  if (process.platform !== "win32") {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
  }
  try {
    const out = runHidden(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]).stdout;
    for (const line of out.split(/\r?\n/)) {
      const cols = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
      if (Number(cols[1]) === pid) return true;
    }
  } catch { /* ignore */ }
  return false;
}

export type PtyBackend = "conpty" | "system";
let lastBackend: PtyBackend = "system";
let conptyFailures = 0;
/** 最近一次 spawnPty 实际使用的伪终端（doctor / 日志用） */
export function ptyBackend(): PtyBackend { return lastBackend; }

/**
 * 伪终端（P18-S7）：优先用随包分发的新版 ConPTY（conpty.dll + OpenConsole.exe，显示与直接在 Windows Terminal 中运行一致）；
 * 文件不存在、CLAUDEDOCK_PTY=system 或创建失败时退回 Bun.Terminal（Windows 自带 ConPTY）。
 */
export function spawnPty(cmd: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }): PtyProcess {
  if (process.platform === "win32" && process.env.CLAUDEDOCK_PTY !== "system" && conptyFailures < 3) {
    const dir = resolveConptyDir();
    if (dir) {
      try {
        const p = spawnConpty(cmd, opts, dir);
        lastBackend = "conpty";
        return p;
      } catch (e) {
        conptyFailures++;
        log("warn", "pty", "conpty failed, fallback to system", { err: String((e as Error)?.message ?? e) });
      }
    }
  }
  lastBackend = "system";
  return spawnPtySystem(cmd, opts);
}

/** 基于 Bun.Terminal（Windows 自带 ConPTY）的伪终端实现（P0-S3 实测可用） */
export function spawnPtySystem(cmd: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }): PtyProcess {
  const dataCbs: Array<(s: string) => void> = [];
  const exitCbs: Array<(code: number) => void> = [];
  const decoder = new TextDecoder();
  let exited = false;
  let exitCode = 0;
  let killed = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    terminal: {
      cols: Math.max(1, Math.floor(opts.cols) || 120),
      rows: Math.max(1, Math.floor(opts.rows) || 40),
      data: (_term: unknown, chunk: Uint8Array) => {
        const s = decoder.decode(chunk, { stream: true });
        if (!s) return;
        for (const cb of [...dataCbs]) { try { cb(s); } catch { /* ignore */ } }
      },
    },
  });
  const term = (proc as unknown as { terminal?: BunTerminal }).terminal;
  const pid = proc.pid;

  void proc.exited.then((code) => {
    exited = true;
    exitCode = code;
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    for (const cb of [...exitCbs]) { try { cb(code); } catch { /* ignore */ } }
  }).catch(() => { exited = true; });

  return {
    pid,
    write(d: string | Uint8Array): void {
      if (exited) return;
      try { term?.write(d); } catch { /* ignore */ }
    },
    resize(c: number, r: number): void {
      if (exited) return;
      try { term?.resize(Math.max(1, Math.floor(c)), Math.max(1, Math.floor(r))); } catch { /* ignore */ }
    },
    kill(): void {
      if (exited || killed) return;
      killed = true;
      try { term?.close(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        killTimer = null;
        if (!exited && isPidAlive(pid)) {
          if (process.platform !== "win32") {
            try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
            try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
          } else {
            try { runHidden(["taskkill", "/PID", String(pid), "/T", "/F"]); } catch { /* ignore */ }
          }
        }
      }, 2000);
      // 不让定时器拖住进程退出
      (killTimer as unknown as { unref?: () => void }).unref?.();
    },
    onData(cb: (s: string) => void): void { dataCbs.push(cb); },
    onExit(cb: (code: number) => void): void {
      if (exited) { try { cb(exitCode); } catch { /* ignore */ } return; }
      exitCbs.push(cb);
    },
  };
}

export { isPidAlive };
export function logPtySpawn(cmd: string[], pid: number): void {
  log("info", "pty", "spawned", { pid, cmd0: cmd[0] ?? "" });
}
