/**
 * P18-S17：调用命令行小工具（reg、whoami、where、tasklist、taskkill、claude --version）一律走这里。
 * 守护进程以 detached + windowsHide 启动，没有控制台；它再启动控制台程序时若不加 windowsHide，
 * Windows 会为每次调用新开一个控制台窗口，用户看到的就是"闪一下"。windowsHide 只隐藏窗口，不影响输出捕获。
 * 会话窗口（wt / start）本身要显示，不走这里。
 */
export interface HiddenRunResult { exitCode: number | null; stdout: string }

export function runHidden(cmd: string[], timeoutMs?: number): HiddenRunResult {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", windowsHide: true, ...(timeoutMs ? { timeout: timeoutMs } : {}) });
  return { exitCode: r.exitCode, stdout: new TextDecoder().decode(r.stdout) };
}
