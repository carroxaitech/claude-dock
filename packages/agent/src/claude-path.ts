import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getEnv } from "./env";
import { runHidden } from "./proc";

export const CLAUDE_INSTALL_HINT = process.platform === "win32"
  ? "irm https://claude.ai/install.ps1 | iex"
  : "curl -fsSL https://claude.ai/install.sh | bash";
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
  platform?: NodeJS.Platform;
  runVersion?: (cmd: string[]) => string | undefined;
}
function defaultWhere(name: string, platform: NodeJS.Platform = process.platform): string[] {
  try {
    const r = runHidden(platform === "win32" ? ["where.exe", name] : ["which", name]);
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
/** 解析顺序（§P4-S3）：env > config.claudePath > PATH（Windows: claude.exe / claude.cmd；POSIX: which claude）> ~/.local/bin 等常见路径 */
export function resolveClaude(deps: ClaudePathDeps = {}): { cmd: string[]; version?: string } {
  const platform = deps.platform ?? process.platform;
  const where = deps.where ?? ((n: string) => defaultWhere(n, platform));
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const envCmd = deps.claudeCmd ?? getEnv().claudeCmd;
  if (envCmd && envCmd.length > 0) return withVersion([...envCmd], runVersion);
  if (deps.configClaudePath && deps.configClaudePath.trim()) return withVersion([deps.configClaudePath], runVersion);

  if (platform !== "win32") {
    const hits = where("claude");
    if (hits[0]) return withVersion([hits[0]], runVersion);
    const home = deps.userProfile ?? process.env.HOME ?? homedir();
    const candidates = [
      ...(home ? [join(home, ".local", "bin", "claude"), join(home, ".npm-global", "bin", "claude")] : []),
      "/usr/local/bin/claude",
      "/usr/bin/claude",
    ];
    for (const c of candidates) if (exists(c)) return withVersion([c], runVersion);
    throw new ClaudeNotFoundError();
  }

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
