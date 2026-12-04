import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { getEnv } from "./env";
import { runHidden } from "./proc";

export const CLAUDE_INSTALL_HINT = "irm https://claude.ai/install.ps1 | iex";
export class ClaudeNotFoundError extends Error {
  readonly code = "claude_not_found";
  readonly installHint = CLAUDE_INSTALL_HINT;
  constructor() { super(`claude_not_found: Claude Code not found. Install: ${CLAUDE_INSTALL_HINT}`); this.name = "ClaudeNotFoundError"; }
}
export interface ClaudePathDeps {
  claudeCmd?: string[];
  configClaudePath?: string;
  where?: (name: string) => string[];
  exists?: (p: string) => boolean;
  userProfile?: string;
  runVersion?: (cmd: string[]) => string | undefined;
}
function defaultWhere(name: string): string[] {
  try {
    const r = runHidden(["where.exe", name]);
    if (r.exitCode !== 0) return [];
    return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}
function defaultRunVersion(cmd: string[]): string | undefined {
  try {
    const r = runHidden([...cmd, "--version"], 10_000);
    if (r.exitCode !== 0) return undefined;
    const out = r.stdout.trim();
    return out || undefined;
  } catch { return undefined; }
}
function withVersion(cmd: string[], runVersion: (c: string[]) => string | undefined): { cmd: string[]; version?: string } {
  const version = runVersion(cmd);
  return version ? { cmd, version } : { cmd };
}
/** 解析顺序（§P4-S3）：env > config.claudePath > where claude.exe > where claude.cmd 转 exe > ~/.local/bin/claude.exe */
export function resolveClaude(deps: ClaudePathDeps = {}): { cmd: string[]; version?: string } {
  const where = deps.where ?? defaultWhere;
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const envCmd = deps.claudeCmd ?? getEnv().claudeCmd;
  if (envCmd && envCmd.length > 0) return withVersion([...envCmd], runVersion);
  if (deps.configClaudePath && deps.configClaudePath.trim()) return withVersion([deps.configClaudePath], runVersion);
  const exeHits = where("claude.exe");
  if (exeHits[0]) return withVersion([exeHits[0]], runVersion);
  const cmdHits = where("claude.cmd");
  if (cmdHits[0]) {
    const converted = join(dirname(cmdHits[0]), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (exists(converted)) return withVersion([converted], runVersion);
  }
  const profile = deps.userProfile ?? process.env.USERPROFILE ?? "";
  if (profile) {
    const local = join(profile, ".local", "bin", "claude.exe");
    if (exists(local)) return withVersion([local], runVersion);
  }
  throw new ClaudeNotFoundError();
}
