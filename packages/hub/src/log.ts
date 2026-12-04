export type LogLevel = "debug" | "info" | "warn" | "error";
let sink: (line: string) => void = (line) => console.log(line);
export function setLogSink(fn: ((line: string) => void) | null): void {
  sink = fn ?? ((line) => console.log(line));
}
export function log(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): void {
  try { sink(JSON.stringify({ ts: Date.now(), level, scope, msg, ...(meta ?? {}) })); } catch { /* 日志失败不影响主流程 */ }
}
