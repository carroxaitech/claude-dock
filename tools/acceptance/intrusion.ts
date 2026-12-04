/**
 * A7 不侵入检查：会话前后对比指定路径哈希；插件目录不得含 claude-dock-bridge。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type IntrusionSnapshot = Record<string, string | null>;

function hashFile(p: string): string | null {
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function hashDirMarker(dir: string): string | null {
  if (!existsSync(dir)) return null;
  // 只记目录是否存在 + 直接子项名排序指纹（不深扫 claude 自写内容）
  try {
    const names = readdirSync(dir).sort().join("\n");
    return createHash("sha256").update(names, "utf8").digest("hex");
  } catch {
    return null;
  }
}

/** 会话 cwd 下受保护路径 + 全局 settings 哈希 */
export function snapshotIntrusion(cwd: string): IntrusionSnapshot {
  const u = homedir();
  const claudeDir = join(cwd, ".claude");
  return {
    settings: hashFile(join(u, ".claude", "settings.json")),
    settingsLocal: hashFile(join(u, ".claude", "settings.local.json")),
    cwdClaudeDir: hashDirMarker(claudeDir),
    cwdMcp: hashFile(join(cwd, ".mcp.json")),
  };
}

export function diffIntrusion(before: IntrusionSnapshot, after: IntrusionSnapshot): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diffs: string[] = [];
  for (const k of keys) {
    if (before[k] !== after[k]) diffs.push(`${k}: ${before[k] ?? "null"} -> ${after[k] ?? "null"}`);
  }
  return diffs;
}

/** ~/.claude/plugins 下任意 json 不得含 claude-dock-bridge */
export function pluginsContainBridge(): string[] {
  const root = join(homedir(), ".claude", "plugins");
  const hits: string[] = [];
  if (!existsSync(root)) return hits;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      try {
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!name.endsWith(".json")) continue;
        const text = readFileSync(p, "utf8");
        if (text.includes("claude-dock-bridge")) hits.push(p);
      } catch { /* ignore */ }
    }
  };
  walk(root);
  return hits;
}
