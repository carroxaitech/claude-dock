/**
 * 启动菜单扩展交互（v1.3.0）：
 * - [h] 远程服务配置：设置或修改 Claude Dock Hub 地址与设备令牌（不手改 JSON）；
 * - [u] 检查与执行更新：支持核心引擎（claude-dock）与产品配件（如 yy-claude）独立或一并更新。
 */
import { isHubConfigured, loadConfig, loadRawConfig, saveConfig } from "../config";
import { applyCoreUpdate, applyProductUpdate, checkForUpdates, shortAssetLabel, type UpdateCheckResult, type UpdateDeps } from "../updater";
import type { SetupUI } from "./channel-setup";

export interface UpdateActionResult {
  coreUpdated: boolean;
  productUpdated: boolean;
  failed: boolean;
}

export async function runHubSetup(home: string, ui: SetupUI): Promise<void> {
  const cfg = loadConfig(home);
  const raw = loadRawConfig(home);
  ui.print("  远程服务（Claude Dock Hub：用于手机浏览器远程操控与文件收发）");
  ui.print(`  当前状态：${isHubConfigured(cfg) ? `已配置（${cfg.hubUrl}）` : "未配置（仅本地启动，配置后支持手机远程）"}`);
  ui.print("  [1] 设置 Hub 地址与设备令牌   [2] 设置更新镜像前缀（国内加速，可选）   [回车] 返回");
  const pick = ((await ui.readLine("  请选择: ")) ?? "").trim();
  if (pick === "1") {
    const curUrl = raw.hubUrl && !/CHANGE-ME|example\.com/i.test(raw.hubUrl) ? raw.hubUrl : "";
    const urlInput = ((await ui.readLine(`  Hub WebSocket 地址（例如 wss://dock.example.com/agent${curUrl ? `，回车保留 ${curUrl}` : ""}）: `)) ?? "").trim();
    const hubUrl = urlInput || curUrl;
    if (!/^wss?:\/\/[^\s]+$/i.test(hubUrl)) {
      ui.print("  地址格式不对（应以 wss:// 或 ws:// 开头），未保存。");
      return;
    }
    const token = ((await ui.readLine("  设备令牌（DEVICE_TOKEN，输入不回显）: ", true)) ?? "").trim();
    if (token.length < 16) {
      ui.print("  设备令牌太短（至少 16 位），未保存。");
      return;
    }
    raw.hubUrl = hubUrl;
    raw.deviceToken = token;
    saveConfig(home, raw, { allowHubUrl: true });
    ui.print("  已保存。后台服务会在几秒内自动连接远程 Hub，随后按 q 扫码配对手机。");
    return;
  }
  if (pick === "2") {
    ui.print(`  当前镜像前缀：${raw.updateMirror || "（无，直连 GitHub）"}`);
    const mirror = ((await ui.readLine("  输入镜像前缀（例如 https://ghfast.top/，输入 clear 清空，回车取消）: ")) ?? "").trim();
    if (!mirror) return;
    if (mirror.toLowerCase() === "clear") {
      raw.updateMirror = "";
      saveConfig(home, raw);
      ui.print("  已清空镜像前缀，恢复直连 GitHub。");
      return;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(mirror)) {
      ui.print("  镜像地址格式不对（应以 https:// 或 http:// 开头），未保存。");
      return;
    }
    raw.updateMirror = mirror;
    saveConfig(home, raw);
    ui.print(`  已保存更新镜像前缀：${mirror}`);
  }
}

export async function runUpdateMenu(home: string, ui: SetupUI, deps: UpdateDeps = {}): Promise<UpdateActionResult> {
  ui.print("  正在检查最新版本…");
  const res = await checkForUpdates(home, deps);

  const fmtTrack = (label: string, t: { repo: string; current: string; latest?: string; hasUpdate: boolean; error?: string; asset?: { name: string; size?: number } }) => {
    if (t.error) return `  ${label}（${t.repo}）：检查失败（${t.error}）`;
    if (t.hasUpdate && t.latest) return `  ${label}（${t.repo}）：${t.current} -> ${t.latest}  [可更新 ${shortAssetLabel(t.asset as never)}]`;
    return `  ${label}（${t.repo}）：${t.current}（已是最新）`;
  };

  ui.print(fmtTrack("核心引擎", res.core));
  if (res.product) ui.print(fmtTrack("产品配置", res.product));

  const canCore = res.core.hasUpdate && Boolean(res.core.asset && res.core.latest);
  const canProd = Boolean(res.product?.hasUpdate && res.product.asset && res.product.latest);
  if (!canCore && !canProd) {
    ui.print("  已是最新版本。");
    return { coreUpdated: false, productUpdated: false, failed: false };
  }

  let doCore = false;
  let doProd = false;
  if (canCore && canProd) {
    ui.print("  [回车] 全部更新（推荐）   [1] 仅更新核心引擎   [2] 仅更新产品配置   [n/Esc] 取消");
    const rawPick = await ui.readLine("  请选择（默认回车全部更新）: ");
    if (rawPick === null) return { coreUpdated: false, productUpdated: false, failed: false };
    const pick = rawPick.trim().toLowerCase();
    if (pick === "n" || pick === "0" || pick === "q") return { coreUpdated: false, productUpdated: false, failed: false };
    doCore = pick === "" || pick === "y" || pick === "1";
    doProd = pick === "" || pick === "y" || pick === "2";
  } else {
    const what = canCore ? "核心引擎" : "产品配置";
    ui.print(`  [回车] 立即更新${what}   [n/Esc] 取消`);
    const rawPick = await ui.readLine(`  按回车立即更新${what}（输入 n 或按 Esc 取消）: `);
    if (rawPick === null) return { coreUpdated: false, productUpdated: false, failed: false };
    const pick = rawPick.trim().toLowerCase();
    if (pick === "n" || pick === "0" || pick === "q") return { coreUpdated: false, productUpdated: false, failed: false };
    doCore = canCore;
    doProd = canProd;
  }
  if (!doCore && !doProd) return { coreUpdated: false, productUpdated: false, failed: false };

  return executeSelectedUpdates(home, res, { doCore, doProd }, ui, deps);
}

/** 方案 A：启动检测到带 required / minVersion 的重要更新时，免确认自动升级 */
export async function runRequiredUpdates(
  home: string,
  res: UpdateCheckResult,
  ui: Pick<SetupUI, "print">,
  deps: UpdateDeps = {},
): Promise<UpdateActionResult> {
  const doCore = Boolean(res.core.hasUpdate && res.core.required && res.core.asset && res.core.latest);
  const doProd = Boolean(res.product?.hasUpdate && res.product.required && res.product.asset && res.product.latest);
  if (!doCore && !doProd) return { coreUpdated: false, productUpdated: false, failed: false };
  const parts: string[] = [];
  if (doCore && res.core.latest) parts.push(`claude-dock v${res.core.latest}`);
  if (doProd && res.product?.latest) parts.push(`配置 v${res.product.latest}`);
  ui.print(`  发现重要更新（${parts.join(" / ")}），正在自动升级…`);
  return executeSelectedUpdates(home, res, { doCore, doProd }, ui, deps);
}

async function executeSelectedUpdates(
  home: string,
  res: UpdateCheckResult,
  sel: { doCore: boolean; doProd: boolean },
  ui: Pick<SetupUI, "print">,
  deps: UpdateDeps,
): Promise<UpdateActionResult> {
  let coreUpdated = false;
  let productUpdated = false;
  let failed = false;
  const progressDeps: UpdateDeps = { ...deps, onProgress: (m) => ui.print(`  ${m}`) };
  if (sel.doProd && res.product?.asset && res.product.latest) {
    try {
      const r = await applyProductUpdate(home, res.product.latest, res.product.asset, progressDeps);
      productUpdated = true;
      ui.print(`  产品配置已更新到 ${res.product.latest}（更新 ${r.updatedFiles.length} 个文件）。`);
    } catch (e) {
      failed = true;
      ui.print(`  产品配置更新失败：${String((e as Error).message ?? e)}`);
    }
  }
  if (sel.doCore && res.core.asset && res.core.latest) {
    try {
      const r = await applyCoreUpdate(home, res.core.latest, res.core.asset, progressDeps);
      coreUpdated = true;
      ui.print(`  核心引擎已更新到 ${res.core.latest}（替换 ${r.updatedFiles.join("、")}），正在刷新启动界面…`);
    } catch (e) {
      failed = true;
      ui.print(`  核心引擎更新失败：${String((e as Error).message ?? e)}`);
    }
  }
  return { coreUpdated, productUpdated, failed };
}
