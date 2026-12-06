/**
 * 会话产物自动追踪器（R12 / D21）：
 * - 强信号：Write / Edit / MultiEdit / NotebookEdit 工具调用中的 file_path；
 * - 弱信号：Bash / PowerShell / MCP 输出与 Stop 最终回复中提取到的本地绝对路径，
 *   经 existsSync + statSync 校验真实存在且为文件后自动收录；
 * - 无论文件落在当前项目 cwd 还是任意外部文件夹，均自动归类并实时推送。
 */
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, normalize, relative, resolve } from "node:path";
import type { ArtifactAction, ArtifactItem, ArtifactScope } from "@claudedock/shared";
import { isHardBlocked, isSameOrInside, resolveSafeRealPath } from "../daemon/files/policy";
import { uploadsDir } from "../paths";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
// 匹配 Windows 盘符绝对路径（含常见扩展名），兼容带空格或中文的路径片段（遇到引号/反引号/尖括号/换行/竖线停止）
const WIN_PATH_RE = /[A-Za-z]:[\\/][^<>:"|?*\r\n`()\[\]]+?\.[A-Za-z0-9]{1,12}(?=[\s"'`)\],;，。！？：；]|$)/g;
// 匹配 POSIX 绝对路径（Linux/macOS，至少两级目录如 /home/user/report.md）
const POSIX_PATH_RE = /(?:^|[\s"'`(\[,;，。！？：；])(\/(?:[^<>:"|?*\s\r\n`()\[\],;，。！？：；]+\/)+[^<>:"|?*\s\r\n`()\[\],;，。！？：；]+\.[A-Za-z0-9]{1,12})(?=[\s"'`)\],;，。！？：；]|$)/g;
// 忽略系统目录里偶然出现在错误堆栈中的系统文件
const SYSTEM_PREFIXES = [
  "c:\\windows\\", "c:\\program files\\", "c:\\program files (x86)\\",
  "/usr/", "/bin/", "/sbin/", "/lib/", "/lib64/", "/etc/", "/proc/", "/sys/", "/dev/",
];

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normKey(p: string): string {
  const n = normalize(resolve(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export interface ArtifactTrackerOptions {
  home: string;
  cwd: string;
  sessionId: string;
  sessionTitle: string;
  onChange?: (changed: ArtifactItem[]) => void;
}

export class ArtifactTracker {
  private opts: ArtifactTrackerOptions;
  private items = new Map<string, ArtifactItem>();

  constructor(opts: ArtifactTrackerOptions) {
    this.opts = opts;
  }

  all(): ArtifactItem[] {
    return [...this.items.values()].sort((a, b) => b.mtime - a.mtime);
  }

  /** 刷新已记录条目的文件元信息（size / mtime / exists） */
  refreshAll(): ArtifactItem[] {
    for (const [k, item] of this.items.entries()) {
      try {
        const st = statSync(item.path);
        if (st.isFile()) {
          this.items.set(k, { ...item, size: st.size, mtime: st.mtimeMs, exists: true });
        } else {
          this.items.set(k, { ...item, exists: false });
        }
      } catch {
        this.items.set(k, { ...item, exists: false });
      }
    }
    return this.all();
  }

  private classifyScope(absPath: string): { scope: ArtifactScope; dirLabel: string } {
    const dir = dirname(absPath);
    const upRoot = resolveSafeRealPath(uploadsDir(this.opts.home)) ?? normalize(resolve(uploadsDir(this.opts.home)));
    if (isSameOrInside(absPath, upRoot)) {
      return { scope: "uploads", dirLabel: "上传收件箱" };
    }
    const cwdReal = resolveSafeRealPath(this.opts.cwd) ?? normalize(resolve(this.opts.cwd));
    if (isSameOrInside(absPath, cwdReal)) {
      const relDir = relative(cwdReal, dir);
      return { scope: "cwd", dirLabel: relDir ? `./${relDir.replace(/\\/g, "/")}` : "项目根目录" };
    }
    return { scope: "external", dirLabel: basename(dir) || dir };
  }

  recordFile(rawPath: string, action: ArtifactAction, toolName?: string): ArtifactItem | null {
    const candidate = rawPath.trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!candidate) return null;
    const abs = isAbsolute(candidate) ? candidate : resolve(this.opts.cwd, candidate);
    const resolved = resolveSafeRealPath(abs);
    if (!resolved) return null;
    if (isHardBlocked(resolved, this.opts.home)) return null;
    const low = resolved.toLowerCase();
    if (action === "mentioned" && SYSTEM_PREFIXES.some((p) => low.startsWith(p))) return null;
    if (!existsSync(resolved)) return null;
    let st;
    try { st = statSync(resolved); } catch { return null; }
    if (!st.isFile()) return null;

    const key = normKey(resolved);
    const prev = this.items.get(key);
    // 强信号（created / modified）优先级高于 mentioned，不被弱信号降级
    const mergedAction: ArtifactAction = prev
      ? (prev.action === "created" ? "created" : (action === "mentioned" ? prev.action : action))
      : action;
    const { scope, dirLabel } = this.classifyScope(resolved);
    const item: ArtifactItem = {
      path: resolved,
      name: basename(resolved),
      dir: dirname(resolved),
      dirLabel,
      ext: extname(resolved).toLowerCase(),
      size: st.size,
      mtime: st.mtimeMs,
      action: mergedAction,
      scope,
      ...(toolName ? { toolName } : prev?.toolName ? { toolName: prev.toolName } : {}),
      sessionId: this.opts.sessionId,
      sessionTitle: this.opts.sessionTitle,
      exists: true,
    };
    const changed = !prev || prev.size !== item.size || prev.mtime !== item.mtime || prev.action !== item.action || prev.scope !== item.scope;
    this.items.set(key, item);
    if (this.items.size > 300) {
      // 最多保留最近 300 条产物
      const sorted = this.all();
      this.items.clear();
      for (const s of sorted.slice(0, 250)) this.items.set(normKey(s.path), s);
    }
    return changed ? item : null;
  }

  /** 从任意文本中提取真实存在的本地绝对路径（用于 Bash / MCP / 最终回复） */
  extractFromText(text: string, toolName?: string): ArtifactItem[] {
    if (!text) return [];
    const changed: ArtifactItem[] = [];
    const seen = new Set<string>();
    const sample = text.length > 65536 ? text.slice(0, 65536) : text;
    let m: RegExpExecArray | null;
    const tryAdd = (raw: string) => {
      const k = process.platform === "win32" ? raw.toLowerCase() : raw;
      if (seen.has(k)) return;
      seen.add(k);
      const item = this.recordFile(raw, "mentioned", toolName);
      if (item) changed.push(item);
    };
    WIN_PATH_RE.lastIndex = 0;
    while ((m = WIN_PATH_RE.exec(sample)) !== null && changed.length < 20) {
      tryAdd(m[0].trim());
    }
    if (process.platform !== "win32" && changed.length < 20) {
      POSIX_PATH_RE.lastIndex = 0;
      while ((m = POSIX_PATH_RE.exec(sample)) !== null && changed.length < 20) {
        if (m[1]) tryAdd(m[1].trim());
      }
    }
    if (changed.length) {
      try { this.opts.onChange?.(changed); } catch { /* ignore */ }
    }
    return changed;
  }

  /** 在 PostToolUse 阶段捕获工具写入/修改/生成的产物 */
  observeToolResult(toolName: string, toolInput: unknown, toolResponse: unknown): ArtifactItem[] {
    const changed: ArtifactItem[] = [];
    const input = isRec(toolInput) ? toolInput : {};
    if (WRITE_TOOLS.has(toolName)) {
      const fp = typeof input.file_path === "string" ? input.file_path : (typeof input.path === "string" ? input.path : "");
      if (fp) {
        const action: ArtifactAction = toolName === "Write" ? "created" : "modified";
        const item = this.recordFile(fp, action, toolName);
        if (item) changed.push(item);
      }
      if (changed.length) {
        try { this.opts.onChange?.(changed); } catch { /* ignore */ }
      }
      return changed;
    }
    // Bash / PowerShell / MCP 等工具：检查输出中提及的真实本地文件路径
    if (toolName === "Bash" || toolName === "PowerShell" || toolName.startsWith("mcp__")) {
      const textParts: string[] = [];
      if (typeof toolResponse === "string") textParts.push(toolResponse);
      else if (isRec(toolResponse)) {
        for (const k of ["stdout", "output", "result", "content", "path", "file_path", "filePath", "savedPath"]) {
          const v = toolResponse[k];
          if (typeof v === "string") textParts.push(v);
        }
        if (textParts.length === 0) {
          try { textParts.push(JSON.stringify(toolResponse)); } catch { /* ignore */ }
        }
      }
      if (textParts.length) return this.extractFromText(textParts.join("\n"), toolName);
    }
    return changed;
  }

  /** 在 Stop 阶段扫描最终回复中提到的本地产物路径 */
  observeFinalMessage(markdown: string): ArtifactItem[] {
    return this.extractFromText(markdown);
  }
}
