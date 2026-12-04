/**
 * 文件路径安全守卫（R12）：
 * - 统一规范化路径并解析符号链接（realpath），防止 `..` 路径穿越；
 * - 拒绝 UNC 路径（\\server\share）与 Windows 保留设备名；
 * - 永久屏蔽 claudedock 自身含凭据配置文件与产品 profiles/*.cfg；
 * - 对 workDirsExact（如产品模式的用户主目录）禁止进入 .ssh/.claude/AppData 等敏感子目录；
 * - 统一实现三层读/写授权：本会话产出（含其直接父目录只读） + workDirs/linkedDirs/uploads + allowAnyDir。
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, normalize, resolve, sep } from "node:path";
import type { FileRoot } from "@claudedock/shared";
import { normalizeLinkedDirs, type DockConfig, type NormalizedLinkedDir } from "../../config";
import { uploadsDir } from "../../paths";
import { loadProduct } from "../../product";

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const SENSITIVE_HOME_DIRS = new Set([".ssh", ".claude", ".gnupg", ".aws", ".kube", "appdata"]);
const SENSITIVE_HOME_FILES = new Set([".claude.json", ".npmrc", ".netrc", ".git-credentials"]);

export interface PolicyContext {
  home: string;
  config: DockConfig;
  /** 活动或近期会话的目录 */
  sessionCwds?: string[];
  /** 已捕获的会话产出文件绝对路径 */
  artifactFiles?: string[];
  /** 已捕获的会话产出直接父目录绝对路径（允许只读浏览与拉取同级文件） */
  artifactDirs?: string[];
}

export interface PathCheckResult {
  ok: boolean;
  /** 规范化后的真实路径（ok=true 时提供） */
  resolved?: string;
  readOnly?: boolean;
  code?: string;
  message?: string;
}

function normKey(p: string): string {
  const n = normalize(resolve(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

/** 将路径解析到真实路径；对于尚不存在的目标（如新上传文件），逐级向上找第一个存在的父目录做 realpath */
export function resolveSafeRealPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!isAbsolute(trimmed)) return null;
  // 禁止 UNC 与设备命名空间路径（\\server\share、\\?\、\\.\）
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return null;
  const normalized = normalize(resolve(trimmed));
  // 检查各路径段是否包含 Windows 保留设备名
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i === 0 && /^[a-zA-Z]:$/.test(part)) continue;
    if (WIN_RESERVED.test(part)) return null;
  }
  try {
    if (existsSync(normalized)) return realpathSync(normalized);
  } catch {
    return null;
  }
  // 向上回溯到最近存在的祖先目录
  const tail: string[] = [];
  let cur = normalized;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return normalized;
    tail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      try {
        const realParent = realpathSync(cur);
        return resolve(realParent, ...tail);
      } catch {
        return null;
      }
    }
  }
}

export function isSameOrInside(target: string, root: string): boolean {
  const t = normKey(target);
  const r = normKey(root);
  if (t === r) return true;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return t.startsWith(prefix);
}

export function isSamePath(a: string, b: string): boolean {
  return normKey(a) === normKey(b);
}

/** 永久敏感黑名单检查：无论是否开启 allowAnyDir 都禁止通过文件接口读写 */
export function isHardBlocked(resolved: string, home: string): boolean {
  const realHome = resolveSafeRealPath(home) ?? normalize(resolve(home));
  const realUploads = resolveSafeRealPath(uploadsDir(home)) ?? normalize(resolve(uploadsDir(home)));
  // state/uploads 目录放行，但 claudedock 自身 home 下的其他目录/文件（含 config.json、state/identity.json、channels.json 等）一律屏蔽
  if (isSameOrInside(resolved, realUploads)) return false;
  if (isSameOrInside(resolved, realHome)) return true;

  // 产品模式下，屏蔽产品根目录下的 profiles/*.cfg 与 data/（除 uploads）
  try {
    const lp = loadProduct(home);
    if (lp) {
      const realProductRoot = resolveSafeRealPath(lp.root) ?? normalize(resolve(lp.root));
      const profilesDir = resolve(realProductRoot, "profiles");
      if (isSameOrInside(resolved, profilesDir)) return true;
      const cfgExt = resolved.toLowerCase().endsWith(".cfg");
      if (cfgExt && isSameOrInside(resolved, realProductRoot)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** 检查是否落入当前用户主目录下的敏感凭据目录/文件（.ssh / .aws / .gnupg / .kube / .claude 等） */
export function isSensitiveCredentialPath(resolved: string): boolean {
  const realUserHome = resolveSafeRealPath(homedir());
  if (!realUserHome || !isSameOrInside(resolved, realUserHome) || isSamePath(resolved, realUserHome)) return false;
  const rel = resolved.slice(realUserHome.length).replace(/^[\\/]+/, "");
  const firstSeg = (rel.split(/[\\/]/)[0] ?? "").toLowerCase();
  return SENSITIVE_HOME_DIRS.has(firstSeg) || SENSITIVE_HOME_FILES.has(firstSeg);
}

/** 检查是否落入 workDirsExact（用户主目录）下的敏感子目录/文件 */
function isBlockedUnderExactDir(resolved: string, exactDirs: string[]): boolean {
  for (const raw of exactDirs) {
    const realExact = resolveSafeRealPath(raw);
    if (!realExact || !isSameOrInside(resolved, realExact) || isSamePath(resolved, realExact)) continue;
    const rel = resolved.slice(realExact.length).replace(/^[\\/]+/, "");
    const firstSeg = (rel.split(/[\\/]/)[0] ?? "").toLowerCase();
    if (SENSITIVE_HOME_DIRS.has(firstSeg) || SENSITIVE_HOME_FILES.has(firstSeg)) return true;
  }
  return false;
}

function realDirs(list: string[] | undefined): string[] {
  const out: string[] = [];
  for (const p of list ?? []) {
    if (!p || !p.trim()) continue;
    const r = resolveSafeRealPath(p);
    if (r) out.push(r);
  }
  return out;
}

export function authorizedLinkedDirs(cfg: DockConfig): NormalizedLinkedDir[] {
  return normalizeLinkedDirs(cfg.linkedDirs);
}

export function checkReadAccess(rawPath: string, ctx: PolicyContext): PathCheckResult {
  const resolved = resolveSafeRealPath(rawPath);
  if (!resolved) return { ok: false, code: "bad_path", message: "路径无效或不被允许" };
  if (isHardBlocked(resolved, ctx.home)) return { ok: false, code: "forbidden", message: "禁止访问敏感配置或密钥文件" };
  if (isBlockedUnderExactDir(resolved, ctx.config.workDirsExact ?? [])) {
    return { ok: false, code: "forbidden", message: "禁止访问用户主目录下的敏感目录或凭据文件" };
  }

  // 1. 上传收件箱：可读写
  const realUploads = resolveSafeRealPath(uploadsDir(ctx.home));
  if (realUploads && isSameOrInside(resolved, realUploads)) return { ok: true, resolved, readOnly: false };

  // 2. allowAnyDir（个人通用模式显式放开，产品模式恒为 false）
  if (ctx.config.allowAnyDir) return { ok: true, resolved, readOnly: false };

  // 3. 常用工作目录与活动会话目录：可读写
  const rwRoots = [...realDirs(ctx.config.workDirs), ...realDirs(ctx.sessionCwds)];
  for (const r of rwRoots) {
    if (isSameOrInside(resolved, r)) return { ok: true, resolved, readOnly: false };
  }

  // 4. workDirsExact：只允许其本身与直接子项（非敏感）
  for (const r of realDirs(ctx.config.workDirsExact)) {
    if (isSamePath(resolved, r)) return { ok: true, resolved, readOnly: true };
    if (isSamePath(dirname(resolved), r)) return { ok: true, resolved, readOnly: true };
  }

  // 5. 手工配置的关联目录 linkedDirs
  for (const ld of authorizedLinkedDirs(ctx.config)) {
    const r = resolveSafeRealPath(ld.path);
    if (r && isSameOrInside(resolved, r)) return { ok: true, resolved, readOnly: ld.readOnly };
  }

  // 6. 本会话/近期会话自动捕获的产出文件（精确文件）
  for (const f of ctx.artifactFiles ?? []) {
    const rf = resolveSafeRealPath(f);
    if (rf && isSamePath(resolved, rf)) return { ok: true, resolved, readOnly: true };
  }

  // 7. 产出文件所在的直接父目录（允许只读浏览与下载该目录的同级文件，不允许无限递归子目录）
  for (const d of ctx.artifactDirs ?? []) {
    const rd = resolveSafeRealPath(d);
    if (!rd) continue;
    if (isSamePath(resolved, rd) || isSamePath(dirname(resolved), rd)) {
      return { ok: true, resolved, readOnly: true };
    }
  }

  return { ok: false, code: "forbidden", message: "路径不在允许访问的目录或本会话产出范围内" };
}

export function checkWriteAccess(rawTargetDir: string, ctx: PolicyContext): PathCheckResult {
  const resolved = resolveSafeRealPath(rawTargetDir);
  if (!resolved) return { ok: false, code: "bad_path", message: "目标目录无效" };
  if (isHardBlocked(resolved, ctx.home)) return { ok: false, code: "forbidden", message: "禁止写入受保护的内部目录" };
  if (isBlockedUnderExactDir(resolved, ctx.config.workDirsExact ?? [])) {
    return { ok: false, code: "forbidden", message: "禁止写入用户主目录下的敏感位置" };
  }

  const realUploads = resolveSafeRealPath(uploadsDir(ctx.home));
  if (realUploads && isSameOrInside(resolved, realUploads)) return { ok: true, resolved, readOnly: false };

  if (ctx.config.allowAnyDir) return { ok: true, resolved, readOnly: false };

  const rwRoots = [...realDirs(ctx.config.workDirs), ...realDirs(ctx.sessionCwds)];
  for (const r of rwRoots) {
    if (isSameOrInside(resolved, r)) return { ok: true, resolved, readOnly: false };
  }

  for (const ld of authorizedLinkedDirs(ctx.config)) {
    const r = resolveSafeRealPath(ld.path);
    if (r && isSameOrInside(resolved, r)) {
      if (ld.readOnly) return { ok: false, code: "read_only", message: "该关联目录已设置为只读，不允许上传写入" };
      return { ok: true, resolved, readOnly: false };
    }
  }

  return { ok: false, code: "forbidden", message: "目标目录不在允许上传的范围内" };
}

/** 构造供前端展示的文件根目录分组列表 */
export function buildFileRoots(opts: {
  home: string;
  config: DockConfig;
  currentSession?: { sessionId: string; cwd: string; title: string };
  artifactDirs?: Array<{ dir: string; label: string; sessionId?: string }>;
}): FileRoot[] {
  const roots: FileRoot[] = [];
  const seen = new Set<string>();
  const push = (r: FileRoot) => {
    const key = normKey(r.path);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(r);
  };

  if (opts.currentSession?.cwd && existsSync(opts.currentSession.cwd)) {
    push({
      id: `cwd:${opts.currentSession.sessionId}`,
      kind: "cwd",
      label: `当前项目 · ${basename(opts.currentSession.cwd) || opts.currentSession.cwd}`,
      path: opts.currentSession.cwd,
      readOnly: false,
      sessionId: opts.currentSession.sessionId,
    });
  }

  const curCwdNorm = opts.currentSession?.cwd ? normKey(opts.currentSession.cwd) : "";
  const linked = authorizedLinkedDirs(opts.config);
  // 优先展示绑定到当前工作目录的关联目录，再展示全局关联目录
  const sortedLinked = [...linked].sort((a, b) => {
    const aMatch = a.forWorkDir && curCwdNorm && normKey(a.forWorkDir) === curCwdNorm ? 0 : 1;
    const bMatch = b.forWorkDir && curCwdNorm && normKey(b.forWorkDir) === curCwdNorm ? 0 : 1;
    return aMatch - bMatch;
  });
  for (const ld of sortedLinked) {
    if (!existsSync(ld.path)) continue;
    push({
      id: `linked:${normKey(ld.path)}`,
      kind: "linked",
      label: `关联 · ${ld.label}`,
      path: ld.path,
      readOnly: ld.readOnly,
    });
  }

  for (const wd of opts.config.workDirs) {
    if (!wd.trim() || !existsSync(wd)) continue;
    push({
      id: `work:${normKey(wd)}`,
      kind: "work",
      label: basename(wd.replace(/[\\/]+$/, "")) || wd,
      path: wd,
      readOnly: false,
    });
  }

  const upDir = uploadsDir(opts.home);
  push({
    id: "uploads",
    kind: "uploads",
    label: "上传收件箱 (uploads)",
    path: upDir,
    readOnly: false,
  });

  for (const ad of opts.artifactDirs ?? []) {
    if (!existsSync(ad.dir)) continue;
    push({
      id: `artifact:${normKey(ad.dir)}`,
      kind: "artifact_dir",
      label: `本次涉及外部目录 · ${ad.label}`,
      path: ad.dir,
      readOnly: true,
      ...(ad.sessionId ? { sessionId: ad.sessionId } : {}),
    });
  }

  return roots;
}
