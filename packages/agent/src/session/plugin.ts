import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginDir, runDir, stateDir } from "../paths";
import { selfCommand } from "../self-command";

export const HOOK_EVENTS = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionRequest", "PermissionDenied", "Notification", "SubagentStart", "SubagentStop",
  "PreCompact", "PostCompact", "Stop", "StopFailure", "SessionEnd",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

const MATCHER_EVENTS = new Set<string>(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "Notification"]);

export function newHookToken(): string {
  return randomBytes(32).toString("hex");
}
export function hookBase(port: number, token: string): string {
  return `http://127.0.0.1:${port}/hook/${token}`;
}
function quoteCmdPart(s: string): string {
  return `"${s.replace(/"/g, '\\"')}"`;
}
/** SessionStart 的 command 转发命令（实测修订：http hook 被跳过，须经 hook-forward） */
export function buildForwardCommand(selfCmd: string[], url: string): string {
  return [...selfCmd.map(quoteCmdPart), "hook-forward", "--url", url].join(" ");
}

export function buildHooksJson(base: string, selfCmd: string[] = selfCommand()): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    const timeout = event === "PermissionRequest" ? 600 : 10;
    const hook = event === "SessionStart"
      ? { type: "command", command: buildForwardCommand(selfCmd, `${base}/SessionStart`), timeout }
      : { type: "http", url: `${base}/${event}`, timeout };
    const entry: Record<string, unknown> = { hooks: [hook] };
    if (MATCHER_EVENTS.has(event)) entry.matcher = "*";
    hooks[event] = [entry];
  }
  return { hooks };
}

export const PLUGIN_JSON = {
  name: "claude-dock-bridge",
  version: "1.0.0",
  description: "Claude Dock session bridge (temporary, this session only)",
} as const;

export interface SessionPlugin { dir: string; pluginJsonPath: string; hooksJsonPath: string }

/** 在 state/run/<sessionId>/plugin/ 下生成临时插件 */
export function createSessionPlugin(opts: { sessionId: string; home: string; hookBase: string; selfCmd?: string[] }): SessionPlugin {
  const dir = pluginDir(opts.sessionId, opts.home);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, "hooks"), { recursive: true });
  const pluginJsonPath = join(dir, ".claude-plugin", "plugin.json");
  const hooksJsonPath = join(dir, "hooks", "hooks.json");
  writeFileSync(pluginJsonPath, JSON.stringify(PLUGIN_JSON, null, 2), "utf8");
  writeFileSync(hooksJsonPath, JSON.stringify(buildHooksJson(opts.hookBase, opts.selfCmd), null, 2), "utf8");
  return { dir, pluginJsonPath, hooksJsonPath };
}

/** 在 state/run/<sessionId>/ 下生成临时 MCP 配置（供 --mcp-config 加载 send_file 工具，会话结束随 run 目录删除） */
export function createSessionMcpConfig(opts: { sessionId: string; home: string; selfCmd?: string[] }): string {
  const base = runDir(opts.sessionId, opts.home);
  mkdirSync(base, { recursive: true });
  const cmd = opts.selfCmd ?? selfCommand();
  const mcpPath = join(base, "mcp.json");
  const config = {
    mcpServers: {
      claudedock: {
        type: "stdio",
        command: cmd[0]!,
        args: [...cmd.slice(1), "mcp-bridge", "--session-id", opts.sessionId, "--home", opts.home],
      },
    },
  };
  writeFileSync(mcpPath, JSON.stringify(config, null, 2), "utf8");
  return mcpPath;
}

/** 会话结束时删除整个 state/run/<sessionId>/ */
export function removeSessionRun(sessionId: string, home: string): void {
  try { rmSync(runDir(sessionId, home), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
}

/** 守护进程启动时清理没有对应活动宿主的残留目录，返回被清理的 sessionId 列表 */
export function cleanupOrphanRuns(home: string, activeSessionIds: ReadonlySet<string>): string[] {
  const base = join(stateDir(home), "run");
  if (!existsSync(base)) return [];
  const removed: string[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(base); } catch { return []; }
  for (const id of entries) {
    if (activeSessionIds.has(id)) continue;
    try { rmSync(join(base, id), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); removed.push(id); } catch { /* ignore */ }
  }
  return removed;
}
