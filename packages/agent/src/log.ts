import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { logsDir } from "./paths";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
/** 禁止记录的敏感字段（§4.3）：提示词/助手文本/工具输入输出/token/密钥等一律丢弃 */
const DENY = new Set([
  "text", "prompt", "assistant", "content", "message", "messages", "input", "output",
  "tool_input", "tool_response", "toolinput", "toolresponse", "stdout", "stderr",
  "token", "accesstoken", "access_token", "devicekey", "device_key", "e2ekey", "e2e_key",
  "secret", "password", "apikey", "api_key", "key", "authorization", "plan", "answers",
  "transcript", "markdown", "resultpreview", "inputpreview",
  // P19：模型档案的 Key、聊天通道的令牌与密钥、Hub 设备令牌
  "bottoken", "appsecret", "devicetoken", "bot_token", "app_secret",
]);
export function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (DENY.has(k.toLowerCase())) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) out[k] = sanitizeMeta(v as Record<string, unknown>);
    else if (Array.isArray(v)) out[k] = v.map((x) => (x && typeof x === "object" ? sanitizeMeta(x as Record<string, unknown>) : x));
    else out[k] = v;
  }
  return out;
}
export function formatLogLine(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): string {
  return JSON.stringify({ ts: Date.now(), level, scope, msg, ...sanitizeMeta(meta) });
}
let sink: ((line: string) => void) | null = null;
let minLevel: LogLevel = (process.env.CLAUDEDOCK_LOG_LEVEL as LogLevel) || "info";
if (!ORDER[minLevel as LogLevel]) minLevel = "info";
let fileProc: string | null = null;
let fileHome: string | undefined;
export function setLogSink(fn: ((line: string) => void) | null): void { sink = fn; }
export function setLogLevel(l: LogLevel): void { minLevel = l; }
/** 初始化文件日志：state/logs/<proc>-<yyyymmdd>.log，>5MiB 轮转 */
export function initLog(procName: string, home?: string): string {
  fileProc = procName; fileHome = home;
  const dir = logsDir(home); mkdirSync(dir, { recursive: true });
  return logFilePath();
}
/** 关闭文件日志，回到控制台输出（测试用：避免之后的日志写回已删除的测试目录，P19-S1） */
export function closeLog(): void { fileProc = null; fileHome = undefined; }
export function logFilePath(): string {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return join(logsDir(fileHome), `${fileProc ?? "agent"}-${ymd}.log`);
}
function writeFile(line: string): void {
  try {
    const dir = logsDir(fileHome); mkdirSync(dir, { recursive: true });
    const f = logFilePath();
    if (existsSync(f) && statSync(f).size > 5 * 1024 * 1024) renameSync(f, `${f}.1`);
    appendFileSync(f, line + "\n", "utf8");
  } catch { /* 日志失败不影响主流程 */ }
}
export function log(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[minLevel]) return;
  const line = formatLogLine(level, scope, msg, meta);
  if (sink) { try { sink(line); } catch { /* ignore */ } return; }
  if (fileProc) writeFile(line); else console.log(line);
}
