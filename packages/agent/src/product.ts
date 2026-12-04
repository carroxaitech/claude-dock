/**
 * 产品模式（P19-S2，REQUIREMENTS R10 / D15）：核心程序的上一级目录有 product.json 时按产品运行。
 * 产品目录结构见 BLUEPRINT P19 公共约定；没有 product.json 时保持通用 Claude Dock 包的行为。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

export const PRODUCT_FILE = "product.json";
export const PRODUCT_DATA_DIR = "data";

export interface ProductProfile { dir: string; template: string; defaultModel: string; clearProxyEnv: boolean; keyLabel: string }
export interface ProductWorkDirs { ini: string; defaultEntryLabel: string }
export interface ProductUpdate { coreRepo: string; productRepo: string; coreVersionRange: string; mirror: string }
export interface ProductConfig {
  schema: 1;
  id: string; name: string; version?: string; exeName: string; windowTitle: string; hubUrl: string;
  profile?: ProductProfile;
  workDirs?: ProductWorkDirs;
  update?: ProductUpdate;
  launcher: { closeAfterOpen: boolean };
  [key: string]: unknown;
}
export interface LoadedProduct { root: string; product: ProductConfig }

export class ProductError extends Error {
  readonly field: string;
  readonly exitCode = 2;
  constructor(field: string, message: string) {
    super(`product.json field "${field}": ${message}`);
    this.name = "ProductError";
    this.field = field;
  }
}

const ProfileSchema = z.object({
  dir: z.string().min(1).default("profiles"),
  template: z.string().min(1).default("templates/claudecode.tpl.json"),
  defaultModel: z.string().default(""),
  clearProxyEnv: z.boolean().default(true),
  /** Key 未填写时提示里的称呼，例如"New-API 的 Key" */
  keyLabel: z.string().min(1).default("Key"),
}).loose();
const WorkDirsSchema = z.object({
  ini: z.string().min(1).default("launcher.config.ini"),
  defaultEntryLabel: z.string().min(1).default("Agent 默认（不指定路径）"),
}).loose();
const UpdateSchema = z.object({
  coreRepo: z.string().default("carroxaitech/claude-dock"),
  productRepo: z.string().default(""),
  coreVersionRange: z.string().default(""),
  mirror: z.string().default(""),
}).loose();
const ProductSchema = z.object({
  schema: z.literal(1),
  id: z.string().regex(/^[a-z0-9-]{1,40}$/, "only [a-z0-9-], 1-40 chars"),
  name: z.string().min(1),
  version: z.string().optional(),
  exeName: z.string().regex(/^[^\\/:*?"<>|]+\.exe$/i, "must be a file name ending with .exe"),
  windowTitle: z.string().default(""),
  hubUrl: z.string().default(""),
  profile: ProfileSchema.optional(),
  workDirs: WorkDirsSchema.optional(),
  update: UpdateSchema.optional(),
  launcher: z.object({ closeAfterOpen: z.boolean().default(true) }).loose().default({ closeAfterOpen: true }),
}).loose();

export function parseProduct(raw: unknown): ProductConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ProductError("(root)", "must be an object");
  const r = ProductSchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new ProductError(issue?.path.join(".") || "(root)", issue?.message ?? "invalid");
  }
  return r.data as ProductConfig;
}

/** exe 所在目录的上一级有 product.json 时返回上一级（产品根目录），否则 null */
export function productRootForExeDir(exeDir: string, exists: (p: string) => boolean = existsSync): string | null {
  const up = dirname(exeDir);
  if (up === exeDir) return null;
  return exists(join(up, PRODUCT_FILE)) ? up : null;
}
/** 数据目录名为 data 且上一级有 product.json 时返回上一级（产品根目录），否则 null */
export function productRootForHome(home: string, exists: (p: string) => boolean = existsSync): string | null {
  if (basename(home).toLowerCase() !== PRODUCT_DATA_DIR) return null;
  const up = dirname(home);
  return exists(join(up, PRODUCT_FILE)) ? up : null;
}

/** 读取并校验 product.json；不在产品模式时返回 null；文件损坏或字段错误时抛 ProductError */
export function loadProduct(home: string): LoadedProduct | null {
  const root = productRootForHome(home);
  if (!root) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(root, PRODUCT_FILE), "utf8").replace(/^﻿/, "")); }
  catch (e) { throw new ProductError("(root)", `invalid JSON: ${String(e).slice(0, 120)}`); }
  return { root, product: parseProduct(raw) };
}

/** 产品内的相对路径转绝对路径（允许 / 或 \ 分隔） */
export function productPath(root: string, rel: string): string {
  return join(root, ...rel.split(/[\\/]+/).filter(Boolean));
}

/** 热加载用：product.json 与 ini 的修改时间（不存在记 0） */
export function productStamp(home: string): string {
  const root = productRootForHome(home);
  if (!root) return "";
  const m = (p: string) => { try { return statSync(p).mtimeMs; } catch { return 0; } };
  let iniPart = 0;
  try {
    const lp = loadProduct(home);
    if (lp?.product.workDirs) iniPart = m(productPath(root, lp.product.workDirs.ini));
  } catch { /* 损坏时只看 product.json */ }
  return `${m(join(root, PRODUCT_FILE))}|${iniPart}`;
}

/** "Agent 默认（不指定路径）"对应的目录：用户主目录 */
export function defaultEntryDir(): string {
  return process.env.USERPROFILE && process.env.USERPROFILE.trim() ? process.env.USERPROFILE : homedir();
}
