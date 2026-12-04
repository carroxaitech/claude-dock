import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FILE_LIMITS } from "@claudedock/shared";
import { atomicWriteFileSync } from "./atomic-write";
import { iniWorkDirs, INI_SEED_LINES, parseIni, readAllLines } from "./ini";
import { defaultEntryDir, loadProduct, ProductError, productPath, type LoadedProduct } from "./product";
import { z } from "zod";
import { configPath } from "./paths";

export class ConfigError extends Error {
  readonly field: string;
  readonly exitCode = 2;
  constructor(field: string, message: string) {
    super(`config field "${field}": ${message}`);
    this.name = "ConfigError";
    this.field = field;
  }
}
export const LAUNCHERS = ["auto", "wt", "pwsh", "powershell", "test-inline"] as const;
export type Launcher = (typeof LAUNCHERS)[number];
export interface LinkedDirObject {
  path: string;
  label?: string;
  readOnly?: boolean;
  forWorkDir?: string;
}
export type LinkedDirEntry = string | LinkedDirObject;
export interface NormalizedLinkedDir {
  path: string;
  label: string;
  readOnly: boolean;
  forWorkDir?: string;
}
export function normalizeLinkedDirs(entries: LinkedDirEntry[] | undefined): NormalizedLinkedDir[] {
  const out: NormalizedLinkedDir[] = [];
  const seen = new Set<string>();
  for (const raw of entries ?? []) {
    const obj: LinkedDirObject = typeof raw === "string" ? { path: raw } : raw;
    const p = obj.path.trim();
    if (!p) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path: p,
      label: obj.label?.trim() || basename(p.replace(/[\\/]+$/, "")) || p,
      readOnly: obj.readOnly === true,
      ...(obj.forWorkDir?.trim() ? { forWorkDir: obj.forWorkDir.trim() } : {}),
    });
  }
  return out;
}

export interface DockConfig {
  hubUrl: string; deviceToken: string; deviceName: string;
  workDirs: string[]; allowAnyDir: boolean; claudePath: string;
  claudeArgs: string[]; env: Record<string, string>; launcher: Launcher;
  e2e: boolean;
  notify: { decision: boolean; done: boolean; error: boolean; doneMinSeconds: number };
  pcTypingGuardSeconds: number; narrowIdleSeconds: number;
  /** P19-S2：会话窗口标签名；空字符串时为 "Claude · <目录名>"（产品模式取 product.json 的 windowTitle） */
  windowTitle: string;
  /** P19-S4：只允许目录本身、不放开子目录的工作目录（产品模式的"Agent 默认"即用户主目录） */
  workDirsExact: string[];
  /** P19-S8：聊天软件通道（凭据只保存在本机配置，不显示、不写日志、不打进分发包） */
  channels: ChannelsConfig;
  /** R12：手工配置的外部关联项目目录（支持字符串或带 label/readOnly/forWorkDir 的对象） */
  linkedDirs: LinkedDirEntry[];
  /** R12：单文件传输体积上限（默认 50 MiB） */
  fileMaxBytes: number;
  /** R12：state/uploads 上传文件自动保留天数（默认 30 天，0 表示不自动清理） */
  uploadRetentionDays: number;
  /** v1.3：GitHub 自更新可选镜像前缀（如 https://ghfast.top/，空则直连 GitHub） */
  updateMirror: string;
  [key: string]: unknown;
}
export interface TelegramChannelConfig { enabled: boolean; botToken: string; proxy: string; [key: string]: unknown }
export interface FeishuChannelConfig { enabled: boolean; appId: string; appSecret: string; [key: string]: unknown }
export interface ChannelsConfig { telegram: TelegramChannelConfig; feishu: FeishuChannelConfig; [key: string]: unknown }
const DEFAULT_CHANNELS: ChannelsConfig = {
  telegram: { enabled: false, botToken: "", proxy: "" },
  feishu: { enabled: false, appId: "", appSecret: "" },
};
export const DEFAULT_CONFIG: DockConfig = {
  hubUrl: "wss://CHANGE-ME.example.com/agent", deviceToken: "", deviceName: "",
  workDirs: [], allowAnyDir: false, claudePath: "", claudeArgs: [], env: {},
  launcher: "auto", e2e: true,
  notify: { decision: true, done: true, error: true, doneMinSeconds: 30 },
  pcTypingGuardSeconds: 5, narrowIdleSeconds: 10,
  windowTitle: "", workDirsExact: [],
  channels: structuredClone(DEFAULT_CHANNELS),
  linkedDirs: [],
  fileMaxBytes: FILE_LIMITS.MAX_FILE_BYTES,
  uploadRetentionDays: 30,
  updateMirror: "",
};
const LinkedDirSchema = z.union([
  z.string(),
  z.object({
    path: z.string(),
    label: z.string().optional(),
    readOnly: z.boolean().optional(),
    forWorkDir: z.string().optional(),
  }).loose(),
]);
const NotifySchema = z.object({
  decision: z.boolean().default(true), done: z.boolean().default(true),
  error: z.boolean().default(true), doneMinSeconds: z.number().finite().nonnegative().default(30),
}).loose();
const ConfigSchema = z.object({
  hubUrl: z.string().default(DEFAULT_CONFIG.hubUrl),
  deviceToken: z.string().default(""), deviceName: z.string().default(""),
  workDirs: z.array(z.string()).default([]), allowAnyDir: z.boolean().default(false),
  claudePath: z.string().default(""), claudeArgs: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  launcher: z.enum(LAUNCHERS).default("auto"), e2e: z.boolean().default(true),
  notify: NotifySchema.default({ decision: true, done: true, error: true, doneMinSeconds: 30 }),
  pcTypingGuardSeconds: z.number().finite().nonnegative().default(5),
  narrowIdleSeconds: z.number().finite().nonnegative().default(10),
  windowTitle: z.string().default(""),
  workDirsExact: z.array(z.string()).default([]),
  channels: z.object({
    telegram: z.object({ enabled: z.boolean().default(false), botToken: z.string().default(""), proxy: z.string().default("") }).loose().default(DEFAULT_CHANNELS.telegram),
    feishu: z.object({ enabled: z.boolean().default(false), appId: z.string().default(""), appSecret: z.string().default("") }).loose().default(DEFAULT_CHANNELS.feishu),
  }).loose().default(DEFAULT_CHANNELS),
  linkedDirs: z.array(LinkedDirSchema).default([]),
  fileMaxBytes: z.number().int().positive().max(FILE_LIMITS.MAX_FILE_BYTES).default(FILE_LIMITS.MAX_FILE_BYTES),
  uploadRetentionDays: z.number().int().nonnegative().default(30),
  updateMirror: z.string().default(""),
}).loose();

export function isPlaceholderHubUrl(hubUrl: string): boolean {
  const u = hubUrl.trim();
  return !u || /CHANGE-ME|example\.com/i.test(u);
}
export function isHubConfigured(cfg: Pick<DockConfig, "hubUrl" | "deviceToken">): boolean {
  return !isPlaceholderHubUrl(cfg.hubUrl) && cfg.deviceToken.trim().length > 0;
}
/** 首次运行时若缺少 config.json 但同级存在 config.json.example，自动复制初始化（不覆盖已有配置） */
export function ensureConfigFromExample(home: string): boolean {
  const file = configPath(home);
  if (existsSync(file)) return false;
  const example = `${file}.example`;
  if (!existsSync(example)) return false;
  try { copyFileSync(example, file); return true; } catch { return false; }
}

export function parseConfig(raw: unknown): DockConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("(root)", "must be an object");
  const r = ConfigSchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    const field = issue?.path.join(".") || "(root)";
    throw new ConfigError(field, issue?.message ?? "invalid");
  }
  const cfg = r.data as DockConfig;
  // claudeArgs 冲突校验（§6.2）：与 --dangerously-skip-permissions 冲突的参数报 claudeArgs 字段
  for (const a of cfg.claudeArgs) {
    if (a === "--allow-dangerously-skip-permissions" || a.startsWith("--permission-mode")) {
      throw new ConfigError("claudeArgs", `conflicting arg ${a} (session always uses --dangerously-skip-permissions)`);
    }
  }
  cfg.claudeArgs = cfg.claudeArgs.filter((a) => a !== "--dangerously-skip-permissions");
  return cfg;
}
/** 只读 config.json（不叠加产品配置）；修改后写回时用它 */
export function loadRawConfig(home: string): DockConfig {
  ensureConfigFromExample(home);
  const file = configPath(home);
  if (!existsSync(file)) return structuredClone(DEFAULT_CONFIG);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new ConfigError("(root)", `invalid JSON: ${String(e).slice(0, 120)}`); }
  return parseConfig(parsed);
}
/** 读取 product.json；字段错误转成 ConfigError（字段名前加 product.），沿用退出码 2 的处理 */
export function loadProductOrConfigError(home: string): LoadedProduct | null {
  try { return loadProduct(home); } catch (e) {
    if (e instanceof ProductError) throw new ConfigError(`product.${e.field}`, e.message.replace(/^product\.json field "[^"]*": /, ""));
    throw e;
  }
}
/**
 * P19-S2：产品模式下在 config.json 之上叠加产品配置（BLUEPRINT P19 公共约定）。
 * - hubUrl：config.json 未设置（仍是 CHANGE-ME）时用 product 的值；
 * - windowTitle：product 的值；
 * - 配置了 workDirs.ini 时：workDirs 取 ini 列表，workDirsExact 为用户主目录，allowAnyDir 固定为 false。
 */
export function applyProduct(cfg: DockConfig, lp: LoadedProduct): DockConfig {
  const out: DockConfig = { ...cfg, workDirs: [...cfg.workDirs], workDirsExact: [...cfg.workDirsExact] };
  const p = lp.product;
  if (p.hubUrl && isPlaceholderHubUrl(cfg.hubUrl)) out.hubUrl = p.hubUrl;
  if (p.windowTitle) out.windowTitle = p.windowTitle;
  if (p.workDirs) {
    const iniPath = productPath(lp.root, p.workDirs.ini);
    const lines = existsSync(iniPath) ? readAllLines(iniPath) : INI_SEED_LINES;
    out.workDirs = iniWorkDirs(parseIni(lines)).map((d) => d.path).filter((d) => d.trim() !== "");
    out.workDirsExact = [defaultEntryDir()];
    out.allowAnyDir = false;
  }
  return out;
}
/** 读取生效的配置：config.json，产品模式下再叠加产品配置 */
export function loadConfig(home: string): DockConfig {
  const cfg = loadRawConfig(home);
  const lp = loadProductOrConfigError(home);
  return lp ? applyProduct(cfg, lp) : cfg;
}
/** 读取配置，类型错误时打印字段并以退出码 2 退出（CLI 入口用） */
export function loadConfigOrExit(home: string): DockConfig {
  try { return loadConfig(home); } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); process.exit(2); }
    throw e;
  }
}
/** 写回 config.json；产品模式下由产品决定的字段保持 config.json 原值，不把叠加结果写进去 */
export function saveConfig(home: string, cfg: DockConfig, opts?: { allowHubUrl?: boolean }): void {
  let toWrite: DockConfig = cfg;
  let lp: LoadedProduct | null = null;
  try { lp = loadProduct(home); } catch { lp = null; }
  if (lp) {
    const raw = loadRawConfig(home);
    toWrite = {
      ...cfg,
      hubUrl: opts?.allowHubUrl ? cfg.hubUrl : raw.hubUrl,
      windowTitle: raw.windowTitle,
      workDirs: raw.workDirs,
      workDirsExact: raw.workDirsExact,
      allowAnyDir: raw.allowAnyDir,
    };
  }
  atomicWriteFileSync(configPath(home), JSON.stringify(toWrite, null, 2));
}
export function deriveWebBase(hubUrl: string): string {
  let base = hubUrl.trim();
  if (base.startsWith("wss://")) base = "https://" + base.slice(6);
  else if (base.startsWith("ws://")) base = "http://" + base.slice(5);
  try { const u = new URL(base); return `${u.protocol}//${u.host}`; } catch { return base.replace(/\/.*$/, ""); }
}
export function buildAccessUrl(hubUrl: string, accessToken: string, e2eKey: string, e2e: boolean): string {
  const base = deriveWebBase(hubUrl);
  return e2e ? `${base}/#t=${accessToken}&k=${e2eKey}` : `${base}/#t=${accessToken}`;
}
export function writeAccessUrl(home: string, cfg: DockConfig, identity: { accessToken: string; e2eKey: string }): string {
  const url = buildAccessUrl(cfg.hubUrl, identity.accessToken, identity.e2eKey, cfg.e2e);
  atomicWriteFileSync(join(home, "state", "access-url.txt"), url);
  return url;
}
