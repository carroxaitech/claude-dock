/**
 * 工作目录的读写入口（P19-S4，REQUIREMENTS R10 / D16）。
 * 产品模式且配置了 workDirs.ini 时以 launcher.config.ini 为唯一来源（规则见 ini.ts）；
 * 通用包（没有 ini）读写 config.json 的 workDirs，没有"上次目录"。
 */
import { existsSync } from "node:fs";
import { loadRawConfig, saveConfig } from "./config";
import { ensureIni, INI_SEED_LINES, iniAddWorkDirLines, iniLastWorkDir, iniRemoveWorkDirLines, iniSetLastLines, iniWorkDirs, parseIni, readAllLines, writeAllLines } from "./ini";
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
/** 移除常用目录（支持按 1 基序号或路径匹配），返回实际移除的路径；未找到返回 null */
export function removeWorkDir(home: string, target: string, store: WorkDirStore = workDirStore(home)): string | null {
  const dirs = listWorkDirs(home, store);
  const t = target.trim();
  if (!t) return null;
  let resolved: string | undefined;
  if (/^\d+$/.test(t)) {
    const idx = Number.parseInt(t, 10) - 1;
    if (idx >= 0 && idx < dirs.length) resolved = dirs[idx];
  } else {
    const eq = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    resolved = dirs.find((d) => eq(d.trim(), t));
  }
  if (!resolved) return null;
  if (store.mode === "config") {
    const raw = loadRawConfig(home);
    const eq = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    const idx = raw.workDirs.findIndex((d) => eq(d.trim(), resolved!));
    if (idx < 0) return null;
    raw.workDirs.splice(idx, 1);
    saveConfig(home, raw);
    return resolved;
  }
  if (!existsSync(store.iniPath)) return null;
  writeAllLines(store.iniPath, iniRemoveWorkDirLines(readAllLines(store.iniPath), resolved));
  return resolved;
}
export function setLastWorkDir(home: string, path: string, store: WorkDirStore = workDirStore(home)): void {
  if (store.mode === "config") return;
  ensureIni(store.iniPath);
  writeAllLines(store.iniPath, iniSetLastLines(readAllLines(store.iniPath), path));
}
