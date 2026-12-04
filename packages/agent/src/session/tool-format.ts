import { basename, relative, isAbsolute } from "node:path";
import { truncateBytes, tailLines } from "@claudedock/shared";

export type ToolCategory = "shell" | "file" | "search" | "web" | "mcp" | "agent" | "task" | "other";
export interface ToolFormat { category: ToolCategory; title: string; mcpServer?: string; inputPreview: string; diff?: { path: string; before: string; after: string }[] }

function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function str(v: unknown): string | undefined { return typeof v === "string" ? v : undefined; }
function firstString(input: unknown): string | undefined {
  if (!isRec(input)) return undefined;
  for (const v of Object.values(input)) if (typeof v === "string" && v) return v;
  return undefined;
}
function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return p;
  try { const r = relative(cwd, p); return r || p; } catch { return p; }
}
function truncateChars(s: string, n: number): string { return s.length > n ? s.slice(0, n) : s; }

export function makeInputPreview(input: unknown): string {
  try {
    const s = JSON.stringify(input ?? null, null, 2) ?? "null";
    return truncateBytes(s, 4096);
  } catch { return truncateBytes(String(input ?? ""), 4096); }
}
export function makeResultPreview(response: unknown): string {
  let text = "";
  if (typeof response === "string") text = response;
  else if (isRec(response)) {
    let found: string | undefined;
    for (const k of ["stdout", "stderr", "content", "output", "result"]) { const v = response[k]; if (typeof v === "string") { found = v; break; } }
    if (found !== undefined) text = found;
    else { try { text = JSON.stringify(response); } catch { text = String(response); } }
  } else if (response !== undefined && response !== null) {
    try { text = JSON.stringify(response) ?? String(response); } catch { text = String(response); }
  }
  return truncateBytes(tailLines(text, 40), 2048);
}
export function fullResultText(response: unknown): string {
  if (typeof response === "string") return response;
  try { return JSON.stringify(response ?? null, null, 2) ?? ""; } catch { return String(response ?? ""); }
}
function diffFor(name: string, input: Record<string, unknown>, cwd?: string): ToolFormat["diff"] {
  try {
    if (name === "Edit") {
      const p = str(input.file_path) ?? ""; const b = str(input.old_string) ?? ""; const a = str(input.new_string) ?? "";
      return [{ path: relPath(p, cwd), before: truncateBytes(b, 20480), after: truncateBytes(a, 20480) }];
    }
    if (name === "MultiEdit") {
      const p = str(input.file_path) ?? ""; const edits = Array.isArray(input.edits) ? input.edits : [];
      return edits.map((e) => { const r = isRec(e) ? e : {}; return { path: relPath(p, cwd), before: truncateBytes(str(r.old_string) ?? "", 20480), after: truncateBytes(str(r.new_string) ?? "", 20480) }; });
    }
    if (name === "Write") {
      const p = str(input.file_path) ?? "";
      return [{ path: relPath(p, cwd), before: "", after: truncateBytes(str(input.content) ?? "", 20480) }];
    }
  } catch { return undefined; }
  return undefined;
}

export function formatTool(nameRaw: unknown, inputRaw: unknown, cwd?: string): ToolFormat {
  const name = typeof nameRaw === "string" && nameRaw ? nameRaw : "unknown";
  const input: Record<string, unknown> = isRec(inputRaw) ? inputRaw : {};
  const inputPreview = makeInputPreview(inputRaw);
  let category: ToolCategory = "other";
  let title = name;
  let mcpServer: string | undefined;
  try {
    if (name === "AskUserQuestion") {
      // P18-S5：提问与计划工具用易懂的标题（参数已在选择卡片中展示）
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const first = isRec(qs[0]) ? str(qs[0].question) : undefined;
      title = first ? `提问：${truncateChars(first, 60)}${qs.length > 1 ? `（共 ${qs.length} 题）` : ""}` : "提问";
    } else if (name === "ExitPlanMode") {
      title = "提交计划，等待批准";
    } else if (name === "Bash" || name === "PowerShell") {
      category = "shell";
      title = truncateChars((str(input.command) ?? "").split(/\r?\n/)[0] ?? "", 120) || name;
    } else if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) {
      category = "file";
      const p = str(input.file_path) ?? str(input.path) ?? "";
      title = p ? relPath(p, cwd) : name;
    } else if (name === "Grep" || name === "Glob") {
      category = "search";
      const pat = str(input.pattern) ?? ""; const p = str(input.path);
      title = p ? `${pat} ${p}` : (pat || name);
    } else if (name === "WebSearch") { category = "web"; title = str(input.query) ?? name; }
    else if (name === "WebFetch") { category = "web"; title = str(input.url) ?? name; }
    else if (name === "Task" || name === "Agent") { category = "agent"; title = str(input.description) ?? str(input.subagent_type) ?? name; }
    else if (name === "TodoWrite" || (name.startsWith("Task") && name !== "Task")) { category = "task"; title = "任务清单"; }
    else if (name === "mcp__claudedock__send_file" || name === "send_file") {
      category = "file";
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : (typeof input.path === "string" && input.path.trim() ? [input.path.trim()] : []);
      const names = paths.map((p) => basename(p.trim()) || p.trim());
      title = names.length === 0
        ? "发送文件"
        : names.length === 1
          ? `发送文件：${truncateChars(names[0]!, 80)}`
          : `发送 ${names.length} 个文件：${truncateChars(names[0]!, 60)} 等`;
    }
    else if (name.startsWith("mcp__")) {
      category = "mcp";
      const rest = name.slice(5); const idx = rest.indexOf("__");
      const server = idx >= 0 ? rest.slice(0, idx) : rest; const tool = idx >= 0 ? rest.slice(idx + 2) : "";
      mcpServer = server;
      const fs = firstString(input);
      title = `${server} · ${tool}${fs ? ` ${truncateChars(fs, 60)}` : ""}`;
    } else {
      category = "other";
      const fs = firstString(input);
      title = fs ? `${name} ${truncateChars(fs, 120)}` : name;
    }
  } catch { category = "other"; title = name; }
  const diff = diffFor(name, input, cwd);
  return { category, title, ...(mcpServer ? { mcpServer } : {}), inputPreview, ...(diff ? { diff } : {}) };
}
export function isTaskTool(name: string): boolean { return name === "TodoWrite" || (name.startsWith("Task") && name !== "Task"); }
