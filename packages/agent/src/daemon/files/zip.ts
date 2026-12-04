/**
 * 安全 ZIP 打包器（R12）：复用项目已安装的 fflate，支持多文件或文件夹打包拉取，
 * 每条进入压缩包的文件均经过策略校验，并受条目数与总体积上限保护。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { zipSync, type Zippable } from "fflate";
import { FILE_LIMITS } from "@claudedock/shared";
import { checkReadAccess, type PolicyContext } from "./policy";

export interface BuildZipOptions {
  paths: string[];
  ctx: PolicyContext;
  maxBytes?: number;
  maxEntries?: number;
}

export type BuildZipResult =
  | { ok: true; data: Uint8Array; fileCount: number }
  | { ok: false; code: string; message: string };

export function buildZipArchive(opts: BuildZipOptions): BuildZipResult {
  const maxBytes = opts.maxBytes ?? FILE_LIMITS.MAX_FILE_BYTES;
  const maxEntries = opts.maxEntries ?? FILE_LIMITS.MAX_ZIP_ENTRIES;
  const files: Zippable = {};
  let totalRaw = 0;
  let count = 0;
  const usedNames = new Set<string>();

  const uniqueZipPath = (rel: string): string => {
    const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!usedNames.has(norm.toLowerCase())) {
      usedNames.add(norm.toLowerCase());
      return norm;
    }
    const dot = norm.lastIndexOf(".");
    const slash = norm.lastIndexOf("/");
    const hasExt = dot > slash;
    const stem = hasExt ? norm.slice(0, dot) : norm;
    const ext = hasExt ? norm.slice(dot) : "";
    for (let i = 1; i < 1000; i++) {
      const cand = `${stem}_${i}${ext}`;
      if (!usedNames.has(cand.toLowerCase())) {
        usedNames.add(cand.toLowerCase());
        return cand;
      }
    }
    return `${stem}_${Date.now()}${ext}`;
  };

  const addFile = (absPath: string, zipRel: string): { ok: true } | { ok: false; code: string; message: string } => {
    const check = checkReadAccess(absPath, opts.ctx);
    if (!check.ok || !check.resolved) return { ok: false, code: check.code ?? "forbidden", message: check.message ?? "无权读取文件" };
    let st;
    try { st = statSync(check.resolved); } catch { return { ok: false, code: "not_found", message: `文件不存在：${basename(absPath)}` }; }
    if (!st.isFile()) return { ok: true };
    count++;
    if (count > maxEntries) return { ok: false, code: "too_many_files", message: `打包文件数超过上限（最多 ${maxEntries} 个）` };
    totalRaw += st.size;
    if (totalRaw > maxBytes) return { ok: false, code: "too_large", message: `待打包文件总大小超过上限（${Math.round(maxBytes / 1048576)} MiB）` };
    const buf = readFileSync(check.resolved);
    files[uniqueZipPath(zipRel)] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    return { ok: true };
  };

  const walk = (absPath: string, prefix: string, depth: number): { ok: true } | { ok: false; code: string; message: string } => {
    if (depth > 16) return { ok: true };
    const check = checkReadAccess(absPath, opts.ctx);
    if (!check.ok || !check.resolved) return { ok: false, code: check.code ?? "forbidden", message: check.message ?? "无权读取路径" };
    let st;
    try { st = statSync(check.resolved); } catch { return { ok: false, code: "not_found", message: `路径不存在：${basename(absPath)}` }; }
    if (st.isFile()) return addFile(check.resolved, prefix || basename(check.resolved));
    if (!st.isDirectory()) return { ok: true };
    let ents;
    try { ents = readdirSync(check.resolved, { withFileTypes: true }); } catch { return { ok: true }; }
    for (const ent of ents) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const child = join(check.resolved, ent.name);
      const nextPrefix = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        const r = walk(child, nextPrefix, depth + 1);
        if (!r.ok) return r;
      } else if (ent.isFile()) {
        const r = addFile(child, nextPrefix);
        if (!r.ok) return r;
      }
    }
    return { ok: true };
  };

  for (const p of opts.paths) {
    const r = walk(p, basename(p.replace(/[\\/]+$/, "")) || "files", 0);
    if (!r.ok) return r;
  }
  if (count === 0) return { ok: false, code: "empty", message: "没有可打包的文件" };
  const zipped = zipSync(files, { level: 6 });
  if (zipped.byteLength > maxBytes) {
    return { ok: false, code: "too_large", message: `压缩包体积超过上限（${Math.round(maxBytes / 1048576)} MiB）` };
  }
  return { ok: true, data: zipped, fileCount: count };
}
