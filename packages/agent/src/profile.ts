/**
 * 模型档案（P19-S3，REQUIREMENTS R10）：profiles/*.cfg（url / key / model）+ settings 模板。
 * 读取、校验、渲染规则照搬 yy-agent-launcher 原版 start.bat；错误信息与原版一致，任何情况下都不包含 Key。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./atomic-write";
import { productPath, type LoadedProduct } from "./product";
import { readAllLines } from "./ini";

export const KEY_PLACEHOLDER_RE = /填写|your|xxx|placeholder|example/i;
export const PROXY_ENV_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] as const;
export const SETTINGS_FILE = "settings.json";

export class ProfileError extends Error {
  /** 需要用户去改的文件（显示用） */
  readonly file: string;
  constructor(message: string, file: string) { super(message); this.name = "ProfileError"; this.file = file; }
}

export interface ResolvedProfile {
  url: string; key: string; model: string;
  cfgPath: string; templatePath: string; templateText: string;
  clearProxyEnv: boolean;
}

/** 解析 cfg 文本：逐行"名称 = 值"，名称转小写；空行与 # ; 开头的行跳过；没有 = 或 = 在行首的行跳过 */
export function parseCfgLines(lines: string[]): Record<string, string> {
  const cfg: Record<string, string> = {};
  for (const line of lines) {
    const t = line.trim();
    if (t === "" || t.startsWith("#") || t.startsWith(";")) continue;
    const i = t.indexOf("=");
    if (i < 1) continue;
    cfg[t.slice(0, i).trim().toLowerCase()] = t.slice(i + 1).trim();
  }
  return cfg;
}

export function isKeyMissing(key: string): boolean {
  return key === "" || KEY_PLACEHOLDER_RE.test(key);
}

/** 首次运行时若 profiles 目录还没有 .cfg 但存在唯一的 *.cfg.example，自动复制初始化（不覆盖已有文件） */
export function ensureProfileFromExample(lp: LoadedProduct | null): string | null {
  const p = lp?.product.profile;
  if (!lp || !p) return null;
  const dir = productPath(lp.root, p.dir);
  let entries: string[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); } catch { return null; }
  if (entries.some((n) => n.toLowerCase().endsWith(".cfg"))) return null;
  const examples = entries.filter((n) => n.toLowerCase().endsWith(".cfg.example"));
  if (examples.length !== 1) return null;
  const src = join(dir, examples[0]!);
  const dst = join(dir, examples[0]!.slice(0, -".example".length));
  try { copyFileSync(src, dst); return dst; } catch { return null; }
}

/** 读取产品的模型档案；产品没有配置 profile 时返回 null；不满足条件时抛 ProfileError（文字同原版） */
export function readProfile(lp: LoadedProduct | null): ResolvedProfile | null {
  const p = lp?.product.profile;
  if (!lp || !p) return null;
  ensureProfileFromExample(lp);
  const dir = productPath(lp.root, p.dir);
  let cfgFiles: string[] = [];
  try { cfgFiles = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".cfg")).map((e) => e.name); } catch { cfgFiles = []; }
  if (cfgFiles.length === 0) throw new ProfileError(`${p.dir} 目录下没有 .cfg 文件。`, dir);
  if (cfgFiles.length > 1) throw new ProfileError(`${p.dir} 目录下只能放一个 .cfg 文件，当前有 ${cfgFiles.length} 个。`, dir);
  const cfgPath = join(dir, cfgFiles[0]!);
  const cfg = parseCfgLines(readAllLines(cfgPath));
  const url = cfg.url ?? "";
  let model = cfg.model ?? "";
  const key = cfg.key ?? "";
  if (url === "") throw new ProfileError(`profile 中 url 为空：${cfgPath}`, cfgPath);
  if (/example\.com/i.test(url)) throw new ProfileError(`profile 中 url 仍为示例地址：${cfgPath}，请先填入实际 API 地址后再启动。`, cfgPath);
  if (model === "") model = p.defaultModel || "yy-claude";
  if (isKeyMissing(key)) throw new ProfileError(`profile 中 key 未填写。请先在 ${cfgPath} 的 key = 后面填入 ${p.keyLabel || "Key"}，再重新启动。`, cfgPath);
  const templatePath = productPath(lp.root, p.template);
  if (!existsSync(templatePath)) throw new ProfileError(`模板不存在：${templatePath}`, templatePath);
  const templateText = readFileSync(templatePath, "utf8").replace(/^﻿/, "");
  return { url, key, model, cfgPath, templatePath, templateText, clearProxyEnv: p.clearProxyEnv };
}

/** 与原版相同：模板文本直接替换三个占位符；结果必须是合法 JSON（错误信息不带 Key） */
export function renderSettings(profile: Pick<ResolvedProfile, "url" | "key" | "model" | "templateText" | "templatePath">): string {
  const rendered = profile.templateText.replaceAll("{{URL}}", profile.url).replaceAll("{{KEY}}", profile.key).replaceAll("{{MODEL}}", profile.model);
  try { JSON.parse(rendered); } catch {
    throw new ProfileError(`模板渲染后不是合法 JSON：${profile.templatePath}（检查模板格式，以及 cfg 中是否含双引号或反斜杠）`, profile.templatePath);
  }
  return rendered;
}

/** 渲染并写入会话自己的 settings（state\run\<sessionId>\settings.json），返回文件路径 */
export function writeSessionSettings(runDirPath: string, profile: ResolvedProfile): string {
  const file = join(runDirPath, SETTINGS_FILE);
  atomicWriteFileSync(file, renderSettings(profile));
  return file;
}

/** 去掉用户 claudeArgs 中的 --model / --settings（及其值），由档案统一指定 */
export function stripModelSettingsArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--model" || a === "--settings") { i++; continue; }
    if (a.startsWith("--model=") || a.startsWith("--settings=")) continue;
    out.push(a);
  }
  return out;
}
export function profileArgs(model: string, settingsPath: string): string[] {
  return ["--model", model, "--settings", settingsPath];
}
/** 删除代理环境变量（不区分大小写） */
export function clearProxyEnv(env: Record<string, string>): Record<string, string> {
  const drop = new Set<string>(PROXY_ENV_NAMES);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (!drop.has(k.toUpperCase())) out[k] = v;
  return out;
}

/** doctor / 启动界面用：只报告状态，不返回 Key */
export type ProfileStatus =
  | { state: "none" }
  | { state: "ok"; url: string; model: string; cfgPath: string; templatePath: string }
  | { state: "error"; message: string; file: string };
export function profileStatus(lp: LoadedProduct | null): ProfileStatus {
  try {
    const p = readProfile(lp);
    if (!p) return { state: "none" };
    renderSettings(p);
    return { state: "ok", url: p.url, model: p.model, cfgPath: p.cfgPath, templatePath: p.templatePath };
  } catch (e) {
    if (e instanceof ProfileError) return { state: "error", message: e.message, file: e.file };
    return { state: "error", message: String(e).slice(0, 160), file: "" };
  }
}
