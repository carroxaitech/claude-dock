/**
 * 上传收件箱管理（R12 / D22）：
 * - 默认落盘在 <home>/state/uploads/<YYYYMMDD>/<HHmmss>_<rand4>_<安全文件名>，不污染用户项目仓库；
 * - 目标为指定工作目录/关联目录时，重名自动追加 (1)/(2) 避免误覆盖源码；
 * - 提供统一的附件提示文案，将手机/TG/飞书发来的图片或文件自然喂给 Claude Code 会话。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { uploadsDir } from "../../paths";
import { guessMime } from "./mime";

const BAD_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function sanitizeFileName(raw: string, fallback = "file.bin"): string {
  const base = basename(raw.replace(/\\/g, "/")).replace(BAD_CHARS, "_").trim().replace(/^\.+/, "");
  let clean = base || fallback;
  if (WIN_RESERVED.test(clean)) clean = `_${clean}`;
  if (clean.length > 140) {
    const ext = extname(clean).slice(0, 24);
    clean = clean.slice(0, 140 - ext.length) + ext;
  }
  return clean || fallback;
}

function dateStamp(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function timeStamp(now: Date): string {
  const h = String(now.getHours()).padStart(2, "0");
  const m = String(now.getMinutes()).padStart(2, "0");
  const s = String(now.getSeconds()).padStart(2, "0");
  return `${h}${m}${s}`;
}

/** 在 state/uploads/<YYYYMMDD>/ 分配唯一落盘路径 */
export function allocateInboxPath(home: string, rawName: string, now = new Date()): string {
  const dir = join(uploadsDir(home), dateStamp(now));
  mkdirSync(dir, { recursive: true });
  const safe = sanitizeFileName(rawName);
  const rand = randomBytes(2).toString("hex");
  return join(dir, `${timeStamp(now)}_${rand}_${safe}`);
}

/** 在指定目标目录分配不冲突的落盘路径（同名自动加 (1)、(2)...） */
export function allocateTargetPath(targetDir: string, rawName: string): string {
  mkdirSync(targetDir, { recursive: true });
  const safe = sanitizeFileName(rawName);
  const first = join(targetDir, safe);
  if (!existsSync(first)) return first;
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  for (let i = 1; i < 1000; i++) {
    const candidate = join(targetDir, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(targetDir, `${stem}_${randomBytes(3).toString("hex")}${ext}`);
}

/** 清理超过保留天数的旧上传日期目录 */
export function cleanupOldUploads(home: string, retentionDays: number, nowMs = Date.now()): number {
  if (retentionDays <= 0) return 0;
  const root = uploadsDir(home);
  if (!existsSync(root)) return 0;
  const cutoff = nowMs - retentionDays * 86_400_000;
  let removed = 0;
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, ent.name);
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoff) {
          rmSync(full, { recursive: true, force: true });
          removed++;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return removed;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export interface UploadedFileRef {
  path: string;
  name?: string;
  size?: number;
  mime?: string;
}

/** 默认提示：手机/聊天软件只发文件或图片不配文字时，自动附带的分析提示（D22） */
export const DEFAULT_UPLOAD_INSTRUCTION = "请查看以上上传的文件并告知你的分析或等待我进一步指示。";

/** 将上传到本地的一个或多个文件与用户指令拼装为发给 Claude Code 的提示文本 */
export function formatUploadPrompt(files: UploadedFileRef[], caption?: string): string {
  const lines = ["[已上传文件，已保存到本机，请使用 Read 工具直接读取查看]"];
  for (const f of files) {
    const meta: string[] = [];
    const mime = f.mime || guessMime(f.path);
    if (mime && mime !== "application/octet-stream") meta.push(mime.split(";")[0]!);
    if (typeof f.size === "number" && f.size >= 0) meta.push(formatBytes(f.size));
    lines.push(`- ${f.path}${meta.length ? ` (${meta.join(", ")})` : ""}`);
  }
  const note = (caption ?? "").trim() || DEFAULT_UPLOAD_INSTRUCTION;
  return `${lines.join("\n")}\n\n${note}`;
}
