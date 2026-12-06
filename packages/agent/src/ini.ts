/**
 * launcher.config.ini 的读写（P19-S4，REQUIREMENTS R10 / D16），逐行照搬 yy-agent-launcher 原版 start.bat：
 *   Read-IniFile / Get-WorkDirs / Add-WorkDir / Save-LastWorkDir 以及缺文件时的种子内容。
 * PowerShell 的 -eq / -match 不区分大小写，这里同样按不区分大小写比较。本文件不依赖配置模块。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** yy 原版缺少 ini 时写入的种子内容（逐行） */
export const INI_SEED_LINES = [
  "# yy-agent-launcher 启动器配置（与 start.bat 同级，可手动编辑）",
  "",
  "[work_dirs]",
  "1 = D:\\Project",
  "",
  "[state]",
  "last_work_dir = D:\\Project",
];

const ieq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 等价于 [IO.File]::ReadAllLines：去掉 UTF-8 BOM，按 \r\n / \n / \r 分行，末尾换行不产生空行 */
export function readAllLines(path: string): string[] {
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (text === "") return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines[lines.length - 1] === "" && /(\r\n|\n|\r)$/.test(text)) lines.pop();
  return lines;
}
/** 等价于 [IO.File]::WriteAllLines(path, lines, UTF8 无 BOM)：每行后加 CRLF */
export function writeAllLines(path: string, lines: string[]): void {
  writeFileSync(path, lines.map((l) => l + "\r\n").join(""), "utf8");
}

export function ensureIni(path: string): void {
  if (!existsSync(path)) writeAllLines(path, INI_SEED_LINES);
}

export type IniData = Map<string, Map<string, string>>;
/** Read-IniFile：节名与键名不区分大小写，后出现的同名键覆盖值但保留首次出现的位置；同名节再次出现时清空重来 */
export function parseIni(lines: string[]): IniData {
  const data: IniData = new Map();
  let sec = "";
  for (const line of lines) {
    const t = line.trim();
    if (t === "" || t.startsWith("#") || t.startsWith(";")) continue;
    const m = /^\[(.+)\]$/.exec(t);
    if (m) { sec = m[1]!.toLowerCase(); data.set(sec, new Map()); continue; }
    const i = t.indexOf("=");
    if (i >= 1 && sec !== "") {
      const k = t.slice(0, i).trim();
      const map = data.get(sec)!;
      const existing = [...map.keys()].find((x) => ieq(x, k));
      map.set(existing ?? k, t.slice(i + 1).trim());
    }
  }
  return data;
}

export interface IniWorkDir { id: string; path: string }
export function iniWorkDirs(data: IniData): IniWorkDir[] {
  const wd = data.get("work_dirs");
  return wd ? [...wd.entries()].map(([id, path]) => ({ id, path })) : [];
}
export function iniLastWorkDir(data: IniData): string {
  const st = data.get("state");
  if (!st) return "";
  const k = [...st.keys()].find((x) => ieq(x, "last_work_dir"));
  return k ? st.get(k)! : "";
}

/** Add-WorkDir：编号为 [work_dirs] 中最大数字编号 + 1，插在第一个 [state] 行之前，没有则追加到末尾 */
export function iniAddWorkDirLines(lines: string[], path: string): string[] {
  const out = [...lines];
  let inWD = false; let maxId = 0;
  for (const l of out) {
    const t = l.trim();
    const m = /^\[(.+)\]$/.exec(t);
    if (m) { inWD = ieq(m[1]!, "work_dirs"); continue; }
    const n = /^(\d+)\s*=/.exec(t);
    if (inWD && n) { const v = Number.parseInt(n[1]!, 10); if (v > maxId) maxId = v; }
  }
  const entry = `${maxId + 1} = ${path}`;
  const idx = out.findIndex((l) => ieq(l.trim(), "[state]"));
  if (idx >= 0) out.splice(idx, 0, entry); else out.push(entry);
  return out;
}

/** 从 [work_dirs] 段移除与 targetPath 匹配的条目（不区分大小写） */
export function iniRemoveWorkDirLines(lines: string[], targetPath: string): string[] {
  const out: string[] = [];
  let inWD = false;
  for (const l of lines) {
    const t = l.trim();
    const m = /^\[(.+)\]$/.exec(t);
    if (m) {
      inWD = ieq(m[1]!, "work_dirs");
      out.push(l);
      continue;
    }
    if (inWD && !t.startsWith("#") && !t.startsWith(";")) {
      const i = t.indexOf("=");
      if (i >= 1 && ieq(t.slice(i + 1).trim(), targetPath.trim())) {
        continue;
      }
    }
    out.push(l);
  }
  return out;
}

/** Save-LastWorkDir：[state] 段中的 last_work_dir 行全部替换；没有则插在最后一个 [state] 行之后；没有 [state] 则追加整段 */
export function iniSetLastLines(lines: string[], path: string): string[] {
  const out = [...lines];
  let inState = false; let set = false; let stateIdx = -1;
  for (let i = 0; i < out.length; i++) {
    const t = out[i]!.trim();
    const m = /^\[(.+)\]$/.exec(t);
    if (m) { inState = ieq(m[1]!, "state"); if (inState) stateIdx = i; continue; }
    if (inState && /^last_work_dir\s*=/i.test(t)) { out[i] = `last_work_dir = ${path}`; set = true; }
  }
  if (!set) {
    if (stateIdx >= 0) out.splice(stateIdx + 1, 0, `last_work_dir = ${path}`);
    else out.push("", "[state]", `last_work_dir = ${path}`);
  }
  return out;
}
