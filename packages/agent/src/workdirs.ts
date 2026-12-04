/**
 * 工作目录的读写入口（P19-S4，REQUIREMENTS R10 / D16）。
 * 产品模式且配置了 workDirs.ini 时以 launcher.config.ini 为唯一来源（规则见 ini.ts）；
 * 通用包（没有 ini）读写 config.json 的 workDirs，没有"上次目录"。
 */
import { existsSync } from "node:fs";
import { loadRawConfig, saveConfig } from "./config";
import { ensureIni, INI_SEED_LINES, iniAddWorkDirLines, iniLastWorkDir, iniSetLastLines, iniWorkDirs, parseIni, readAllLines, writeAllLines } from "./ini";
import { loadProduct, productPath, type LoadedProduct } from "./product";

// ---------------- 对外接口：按模式分派 ----------------

export interface WorkDirStore {
  mode: "ini" | "config";
  /** ini 文件的绝对路径（config 模式为空） */
  iniPath: string;
  /** "Agent 默认（不指定路径）"的显示文字（config 模式为空） */
  defaultEntryLabel: string;
}
export function workDirStore(home: string, lp: LoadedProduct | null = loadProduct(home)): WorkDirStore {
  if (lp?.product.workDirs) {
    return { mode: "ini", iniPath: productPath(lp.root, lp.product.workDirs.ini), defaultEntryLabel: lp.product.workDirs.defaultEntryLabel };
  }
  return { mode: "config", iniPath: "", defaultEntryLabel: "" };
}
/** 常用目录列表（按 ini 中出现的顺序；config 模式为 config.json 的 workDirs） */
export function listWorkDirs(home: string, store: WorkDirStore = workDirStore(home)): string[] {
  if (store.mode === "config") return [...loadRawConfig(home).workDirs];
  if (!existsSync(store.iniPath)) return iniWorkDirs(parseIni(INI_SEED_LINES)).map((d) => d.path);
  return iniWorkDirs(parseIni(readAllLines(store.iniPath))).map((d) => d.path);
}
export function getLastWorkDir(home: string, store: WorkDirStore = workDirStore(home)): string {
  if (store.mode === "config") return "";
  if (!existsSync(store.iniPath)) return iniLastWorkDir(parseIni(INI_SEED_LINES));
  return iniLastWorkDir(parseIni(readAllLines(store.iniPath)));
}
export function addWorkDir(home: string, path: string, store: WorkDirStore = workDirStore(home)): void {
  if (store.mode === "config") {
    const raw = loadRawConfig(home);
    raw.workDirs.push(path);
    saveConfig(home, raw);
    return;
  }
  ensureIni(store.iniPath);
  writeAllLines(store.iniPath, iniAddWorkDirLines(readAllLines(store.iniPath), path));
}
export function setLastWorkDir(home: string, path: string, store: WorkDirStore = workDirStore(home)): void {
  if (store.mode === "config") return;
  ensureIni(store.iniPath);
  writeAllLines(store.iniPath, iniSetLastLines(readAllLines(store.iniPath), path));
}
