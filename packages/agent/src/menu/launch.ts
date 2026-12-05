/**
 * 产品启动界面（P19-S5，REQUIREMENTS R10 / D17）：外观与交互照搬 yy-agent-launcher 原版 start.bat 的 Show-WorkDirMenu，
 * 另加手机状态行与功能键（c 继续上次会话、q 手机二维码、r 更换手机链接、s 开机自启、d 诊断）。
 * 开出会话后（product.launcher.closeAfterOpen）等 600 ms 退出，启动窗口随之关闭。
 * 交互终端用原始按键（↑↓、数字回车、Esc）；输入被重定向时按原版的编号列表方式工作。
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, isHubConfigured, loadConfig, loadProductOrConfigError, loadRawConfig, normalizeLinkedDirs, saveConfig, type DockConfig, writeAccessUrl } from "../config";
import { ensureIdentity, rotateIdentity } from "../identity";
import { identityPath, homeDir } from "../paths";
import { defaultEntryDir, type LoadedProduct } from "../product";
import { ProfileError, readProfile } from "../profile";
import { getLastWorkDir, listWorkDirs, addWorkDir, setLastWorkDir, workDirStore, type WorkDirStore } from "../workdirs";
import { ensureDaemon } from "../daemon/daemon";
import { autostartOff, autostartOn, autostartStatus } from "../daemon/autostart";
import { defaultCheckClaude } from "../daemon/launcher";
import { runDoctor } from "../doctor";
import { showQrInConsole } from "../qr";
import { defaultOpen, localHealth, reloadIdentity, runMenu } from "./menu";
import { createStdinKeyReader, dispWidth, truncateWidth, type Key, type KeyReader } from "./keys";
import { runChannelSetup } from "./channel-setup";
import { runHubSetup, runRequiredUpdates, runUpdateMenu } from "./update-hub-ui";
import { checkForUpdates, formatUpdateBanner, hasRequiredUpdate, type UpdateCheckResult, type UpdateDeps } from "../updater";
import { APP_VERSION } from "../main-shared";
import { isCompiled, selfCommand } from "../self-command";

// PowerShell 前景色对应的 ANSI（原版用 Write-Host -ForegroundColor）
export const C = {
  cyan: "\x1b[96m", red: "\x1b[91m", green: "\x1b[92m", yellow: "\x1b[93m", gray: "\x1b[90m", white: "\x1b[97m",
  highlight: "\x1b[30;47m", reset: "\x1b[0m",
};
const color = (c: string, s: string) => `${c}${s}${C.reset}`;

export interface LaunchIO {
  write(s: string): void;
  /** 交互终端的按键读取；为 null 时（输入被重定向）走编号列表模式 */
  keys: KeyReader | null;
  /** 编号列表模式读一行；输入结束返回 null */
  readLine(prompt: string): Promise<string | null>;
  columns(): number;
}
export type OpenFn = (home: string, cwd: string, continueLast: boolean) => Promise<{ ok: boolean; code?: string; sessionId?: string; message?: string }>;
export interface LaunchDeps {
  home?: string;
  io?: LaunchIO;
  ensureDaemonFn?: (home: string) => Promise<boolean>;
  openSession?: OpenFn;
  healthFn?: (home: string) => Promise<{ hub?: string } | null>;
  checkClaude?: (cfg: DockConfig) => string | null;
  qrFn?: (url: string, io: LaunchIO, waitKey: () => Promise<void>) => Promise<void>;
  doctorFn?: (home: string) => Promise<{ lines: string[] }>;
  autostart?: { status: () => { enabled: boolean }; on: () => void; off: () => void };
  isFirstRun?: boolean;
  sleep?: (ms: number) => Promise<void>;
  updateDeps?: UpdateDeps;
  checkUpdatesFn?: (home: string, deps?: UpdateDeps) => Promise<UpdateCheckResult>;
  relaunchFn?: () => number;
}

interface Entry { path: string; label: string; isDefault: boolean }

/** 菜单条目：第 1 项 Agent 默认，其余为 ini 中的目录 */
export function buildEntries(store: WorkDirStore, dirs: string[]): Entry[] {
  return [{ path: "", label: store.defaultEntryLabel || "Agent 默认（不指定路径）", isDefault: true }, ...dirs.map((d) => ({ path: d, label: d, isDefault: false }))];
}
/** ★ 位置：上次目录（不区分大小写，同原版 -eq）；没有或找不到时为第 1 项 */
export function markIndex(entries: Entry[], last: string): number {
  if (!last) return 0;
  const i = entries.findIndex((e) => e.path.toLowerCase() === last.toLowerCase());
  return i >= 0 ? i : 0;
}

/** 标题区（首行显示产品名与核心双版本号 + 端点/模型/手机状态行） */
export function headerLines(lp: LoadedProduct, url: string, model: string, phone: string, updateBanner = ""): string[] {
  const titleLine = lp.product.version
    ? `${lp.product.name} v${lp.product.version}  claude-dock v${APP_VERSION}`
    : `${lp.product.name}  claude-dock v${APP_VERSION}`;
  return [
    color(C.cyan, titleLine),
    `  端点: ${url}`,
    `  默认模型: ${model}`,
    color(C.gray, `  手机: ${phone}`),
    ...(updateBanner ? [color(C.yellow, `  更新: ${updateBanner}`)] : []),
  ];
}
export function phoneStatusText(cfg: DockConfig, health: { hub?: string } | null, autostartOnNow: boolean): string {
  const configured = isHubConfigured(cfg);
  const hub = !configured ? "Hub 未配置（按 h 设置）" : !health ? "后台服务未运行" : health.hub === "connected" ? "Hub 已连接" : health.hub === "error" ? "Hub 连接出错" : "Hub 连接中";
  return `${hub} · 开机自启 ${autostartOnNow ? "开" : "关"}`;
}
export const HOTKEY_LINE = "  功能键: [c] 继续会话  [l] 关联目录  [h] 远程服务  [u] 检查更新  [q] 二维码  [r] 换链接  [s] 自启  [m] 聊天  [d] 诊断";

/** 菜单块（标题提示行之后的部分）：每行补齐到同一宽度，高亮行反色，同原版 $render */
export function menuBlock(labels: string[], cur: number, buffer: string, columns: number): string[] {
  const maxW = Math.max(10, columns - 1);
  const lines = labels.map((l, i) => truncateWidth(`   ${i === cur ? ">" : " "} [${i + 1}] ${l}`, maxW));
  let tw = Math.max(...lines.map(dispWidth));
  if (tw > maxW) tw = maxW;
  const pad = (s: string) => s + " ".repeat(Math.max(0, tw - dispWidth(s)));
  const out = lines.map((l, i) => (i === cur ? color(C.highlight, pad(l)) : pad(l)));
  const hint = buffer !== "" ? `   已输入: ${buffer}  (回车确认 / Backspace 删除)` : "   [0] 退出";
  out.push(color(C.gray, pad(truncateWidth(hint, maxW))));
  out.push(color(C.gray, truncateWidth(HOTKEY_LINE, maxW)));
  return out;
}

function defaultIO(keys: KeyReader | null): LaunchIO {
  let lineIter: AsyncIterator<string> | null = null;
  return {
    write: (s) => { process.stdout.write(s); },
    keys,
    readLine: async (prompt) => {
      process.stdout.write(prompt);
      lineIter ??= (console as unknown as AsyncIterable<string>)[Symbol.asyncIterator]();
      const r = await lineIter.next();
      return r.done ? null : r.value;
    },
    columns: () => (typeof process.stdout.columns === "number" && process.stdout.columns > 0 ? process.stdout.columns : 120),
  };
}

export async function runLaunch(deps: LaunchDeps = {}): Promise<number> {
  const home = deps.home ?? homeDir();
  let lp: LoadedProduct | null;
  try { lp = loadProductOrConfigError(home); } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); return 2; }
    throw e;
  }
  // 不在产品模式：沿用通用包菜单
  if (!lp) return runMenu({ home });
  const ownKeys = deps.io ? null : createStdinKeyReader();
  const io = deps.io ?? defaultIO(ownKeys);
  try { return await launchLoop(home, lp, io, deps); }
  finally { ownKeys?.close(); }
}

async function launchLoop(home: string, lp: LoadedProduct, io: LaunchIO, deps: LaunchDeps): Promise<number> {
  const name = lp.product.name;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const println = (s = "") => io.write(s + "\n");
  /** 等任意键（编号列表模式等一行） */
  const waitKey = async () => {
    if (io.keys) { await io.keys.next(); return; }
    await io.readLine("");
  };
  /** 原版 Stop-WithMessage：红字 + "按任意键关闭..."，退出码 1 */
  const stop = async (message: string): Promise<number> => {
    println("");
    println(color(C.red, `[${name}] ${message}`));
    println(color(C.gray, "按任意键关闭..."));
    await waitKey();
    return 1;
  };

  // ---- 启动前检查（顺序同原版：档案、url、key、模板、claude） ----
  let cfg: DockConfig;
  try { cfg = loadConfig(home); } catch (e) { return stop(e instanceof ConfigError ? e.message : String(e).slice(0, 200)); }
  let model = lp.product.profile?.defaultModel || "";
  let endpoint = "";
  try {
    const prof = readProfile(lp);
    if (prof) { model = prof.model; endpoint = prof.url; }
  } catch (e) { return stop(e instanceof ProfileError ? e.message : String(e).slice(0, 200)); }
  if ((deps.checkClaude ?? defaultCheckClaude)(cfg)) return stop("未找到 claude 命令，请先安装 Claude Code 并确认已加入 PATH。");

  cleanupLegacyTemp(lp.root);
  const firstRun = deps.isFirstRun ?? !existsSync(identityPath(home));
  await (deps.ensureDaemonFn ?? ((h: string) => ensureDaemon(h)))(home);
  const auto = deps.autostart ?? { status: () => autostartStatus(), on: () => { autostartOn(); }, off: () => { autostartOff(); } };
  const accessUrl = () => writeAccessUrl(home, loadConfig(home), ensureIdentity(home));
  const showQr = async () => {
    const url = accessUrl();
    if (deps.qrFn) { await deps.qrFn(url, io, waitKey); return; }
    // 交互终端：临时换字体绘制并等回车（P17）；编号列表模式（输入被重定向）只打印，不等待
    await showQrInConsole(url, (s) => println(s), io.keys ? async (prompt) => { io.write(prompt); await waitKey(); return ""; } : null);
  };
  const open = deps.openSession ?? defaultOpen;
  const store = workDirStore(home, lp);

  if (firstRun && isHubConfigured(cfg)) {
    println(color(C.cyan, `${name}：首次运行，请用手机扫描下面的二维码完成配对（之后可在菜单按 q 再次显示）`));
    await showQr();
  }

  const reloadProductState = () => {
    try {
      const fresh = loadProductOrConfigError(home);
      if (fresh) {
        lp = fresh;
        const prof = readProfile(lp);
        if (prof) { model = prof.model; endpoint = prof.url; }
      }
    } catch { /* 保持旧状态 */ }
  };

  const setConsoleTitle = () => {
    if (deps.io || !process.stdout.isTTY) return;
    const winTitle = lp.product.version
      ? `${lp.product.windowTitle || lp.product.name} v${lp.product.version}  claude-dock v${APP_VERSION}`
      : `${lp.product.windowTitle || lp.product.name}  claude-dock v${APP_VERSION}`;
    process.stdout.write(`\x1b]0;${winTitle}\x07`);
  };

  const relaunchSelf = (): number => {
    if (deps.relaunchFn) return deps.relaunchFn();
    io.keys?.close();
    const coreExe = join(lp.root, "core", lp.product.exeName || "claudedock.exe");
    const cmd = isCompiled() && existsSync(coreExe) ? [coreExe, "launch"] : [...selfCommand(), "launch"];
    const r = Bun.spawnSync(cmd, {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return r.exitCode ?? 0;
  };

  setConsoleTitle();

  // 启动检查更新（方案 A：普通更新顶部提示；带 required / minVersion 的重要更新免确认自动升级并原地刷新）
  let updateResult: UpdateCheckResult | null = null;
  if (io.keys && lp.product.update) {
    const checkFn = deps.checkUpdatesFn ?? checkForUpdates;
    const checkP = checkFn(home, { timeoutMs: 6000, ...deps.updateDeps }).catch(() => null);
    const initial = await Promise.race([
      checkP,
      sleep(1800).then(() => "timeout" as const),
    ]);
    if (initial !== "timeout") {
      updateResult = initial;
      if (hasRequiredUpdate(updateResult)) {
        io.write("\x1b[2J\x1b[H");
        const r = await runRequiredUpdates(home, updateResult!, { print: (l) => println(l) }, deps.updateDeps);
        if (r.coreUpdated) return relaunchSelf();
        if (r.productUpdated) {
          reloadProductState();
          setConsoleTitle();
          updateResult = null;
        }
        if (r.failed) {
          println(color(C.gray, "  按任意键继续进入菜单..."));
          await waitKey();
        }
      }
    } else {
      void checkP.then((r) => { updateResult = r; });
    }
  }

  // ---- 主循环：每轮重新读取目录列表与状态（功能键执行后整屏重绘） ----
  for (;;) {
    setConsoleTitle();
    cfg = loadConfig(home);
    const health = await (deps.healthFn ?? localHealth)(home);
    const entries = buildEntries(store, listWorkDirs(home, store));
    const mark = markIndex(entries, getLastWorkDir(home, store));
    const labels = entries.map((e, i) => `${i === mark ? "★ " : "  "}${e.label}`);
    labels.push("+ 新增路径...");

    io.write("\x1b[2J\x1b[H");
    for (const l of headerLines(lp, endpoint, model, phoneStatusText(cfg, health, auto.status().enabled), formatUpdateBanner(updateResult))) println(l);

    const choice = io.keys
      ? await arrowMenu(io, labels, mark)
      : await numberedMenu(io, labels, mark);
    if (choice.kind === "cancel") { println(""); println(choice.eof ? "  输入已结束，已取消。" : "  已取消。"); return 0; }

    if (choice.kind === "hotkey") {
      println("");
      const cont = await runHotkey(choice.key, choice.index);
      if (cont === "relaunch") return relaunchSelf();
      if (cont === "exit") return 0;
      continue;
    }

    // ---- 选择了条目或新增路径 ----
    let target: string;
    if (choice.index < entries.length) target = entries[choice.index]!.path;
    else {
      const p = await promptNewPath();
      if (p === null) continue;
      target = p;
    }
    const r = await openAt(target, false);
    if (r === "exit") return 0;
  }

  /** 新增路径：原版 Read-Host '  请输入新路径'；不存在时问 Y/N；输入非空才写入 ini；返回 null 表示回到菜单 */
  async function promptNewPath(): Promise<string | null> {
    const newP = (await lineInput("  请输入新路径: ")) ?? "";
    if (newP && !existsSync(newP)) {
      const yn = (await lineInput(`  路径不存在: ${newP}  仍要使用? (Y/N): `)) ?? "";
      if (!/^[Yy]/.test(yn)) return null;
    }
    if (newP) addWorkDir(home, newP, store);
    return newP;
  }

  /** 原版选定目录后的处理：保存上次目录；目录不存在则提示并改用 Agent 默认；然后向守护进程请求打开会话 */
  async function openAt(target: string, continueLast: boolean): Promise<"exit" | "menu"> {
    setLastWorkDir(home, target, store);
    let dir = target;
    if (dir && !(existsSync(dir) && isDir(dir))) {
      println(color(C.yellow, `  [提示] 启动目录不存在，已忽略: ${dir}`));
      dir = "";
    }
    println(`  工作目录: ${dir ? dir : "(Agent 默认)"}`);
    println("");
    println(color(C.green, continueLast ? "  正在继续该目录上次的会话…" : "  正在打开会话…"));
    const r = await open(home, dir || defaultEntryDir(), continueLast);
    if (r.ok) {
      println("");
      println(color(C.green, `  已打开（窗口标题 ${cfg.windowTitle || "Claude"}）。手机上也能看到这个会话。`));
      if (lp!.product.launcher.closeAfterOpen) { await sleep(600); return "exit"; }
      println(color(C.gray, "  按任意键返回菜单..."));
      await waitKey();
      return "menu";
    }
    println(color(C.red, `  打开失败：${r.message || r.code || "unknown"}`));
    println(color(C.gray, "  按任意键返回菜单..."));
    await waitKey();
    return "menu";
  }

  async function runHotkey(key: string, index: number): Promise<"exit" | "menu" | "relaunch"> {
    switch (key) {
      case "c": {
        const entries = buildEntries(store, listWorkDirs(home, store));
        if (index >= entries.length) { println(color(C.yellow, "  请先用 ↑↓ 选中一个目录，再按 c。")); break; }
        return openAt(entries[index]!.path, true);
      }
      case "l": {
        const rawCfg = loadRawConfig(home);
        const list = normalizeLinkedDirs(rawCfg.linkedDirs);
        println("  关联项目目录（手机端「文件」可见，不影响启动工作目录）：");
        if (list.length === 0) println("    （暂无）");
        else list.forEach((d, i) => println(`    [${i + 1}] ${d.label} -> ${d.path}${d.readOnly ? "（只读）" : ""}`));
        const ans = (await lineInput("  输入新目录路径添加，输入 -编号 删除（如 -1），直接回车返回: ")) ?? "";
        const v = ans.trim();
        if (!v) return "menu";
        if (/^-\d+$/.test(v)) {
          const idx = Number(v.slice(1)) - 1;
          if (idx >= 0 && idx < rawCfg.linkedDirs.length) {
            const [removed] = rawCfg.linkedDirs.splice(idx, 1);
            saveConfig(home, rawCfg);
            println(color(C.green, `  已删除关联目录：${typeof removed === "string" ? removed : removed?.path ?? ""}`));
          } else {
            println(color(C.yellow, "  编号无效"));
          }
        } else {
          rawCfg.linkedDirs.push(v);
          saveConfig(home, rawCfg);
          println(color(C.green, `  已添加关联目录：${v}（手机端几秒内自动生效）`));
        }
        break;
      }
      case "h": {
        await runHubSetup(home, { print: (l) => println(l), readLine: (p, mask) => lineInput(p, mask) });
        break;
      }
      case "u": {
        const upd = await runUpdateMenu(home, { print: (l) => println(l), readLine: (p, mask) => lineInput(p, mask) }, deps.updateDeps);
        if (upd.coreUpdated) return "relaunch";
        if (upd.productUpdated) {
          reloadProductState();
          updateResult = null;
          return "menu";
        }
        break;
      }
      case "q": await showQr(); return "menu";
      case "r": {
        const id = rotateIdentity(home);
        writeAccessUrl(home, loadConfig(home), id);
        await reloadIdentity(home);
        println(color(C.green, "  已更换手机链接，旧链接立即失效。按 q 显示新的二维码，用手机重新扫码。"));
        break;
      }
      case "s": {
        if (auto.status().enabled) { auto.off(); println(color(C.green, "  开机自启：已关闭")); }
        else { auto.on(); println(color(C.green, "  开机自启：已开启（登录 Windows 后自动在后台运行，手机可随时新建会话）")); }
        break;
      }
      case "m": {
        await runChannelSetup(home, { print: (l) => println(l), readLine: (p, mask) => lineInput(p, mask) });
        break;
      }
      case "d": {
        const d = await (deps.doctorFn ?? runDoctor)(home);
        d.lines.forEach((l) => println(`  ${l}`));
        break;
      }
    }
    println(color(C.gray, "  按任意键返回菜单..."));
    await waitKey();
    return "menu";
  }

  /** 读一行：交互终端用按键拼出（支持 Backspace、中文与粘贴）；编号列表模式直接读行 */
  async function lineInput(prompt: string, mask = false): Promise<string | null> {
    if (!io.keys) return io.readLine(prompt);
    io.write(prompt);
    let s = "";
    for (;;) {
      const k = await io.keys.next();
      if (!k) return s === "" ? null : s;
      if (k.name === "enter") { io.write("\n"); return s; }
      if (k.name === "escape" || k.name === "ctrlc") { io.write("\n"); return null; }
      if (k.name === "backspace") {
        const chars = [...s];
        const last = chars.pop();
        if (last !== undefined) { s = chars.join(""); const w = mask ? 1 : dispWidth(last); io.write("\b".repeat(w) + " ".repeat(w) + "\b".repeat(w)); }
        continue;
      }
      if (k.name === "char" && k.ch) { s += k.ch; io.write(mask ? "*" : k.ch); }
    }
  }
}

function isDir(p: string): boolean { try { return statSync(p).isDirectory(); } catch { return false; } }

/**
 * 原版每次启动清理 temp\ 下 7 天前的 cc_*.json / cc_*.ps1（含明文 Key）。核心接手后不再往 temp\ 写文件，
 * 但保留同样的清理，让升级前留下的旧文件按原规则过期删除。返回删除的文件数。
 */
export function cleanupLegacyTemp(root: string, now = Date.now()): number {
  const dir = join(root, "temp");
  let removed = 0;
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    if (!/^cc_.*\.(json|ps1)$/i.test(n)) continue;
    const f = join(dir, n);
    try { if (now - statSync(f).mtimeMs > 7 * 24 * 3600 * 1000) { rmSync(f, { force: true }); removed++; } } catch { /* ignore */ }
  }
  return removed;
}

type MenuChoice = { kind: "select"; index: number } | { kind: "cancel"; eof?: boolean } | { kind: "hotkey"; key: string; index: number };
const HOTKEYS = new Set(["c", "l", "h", "u", "q", "r", "s", "m", "d"]);

/** 原版方向键菜单：↑↓ 移动；数字缓冲 + 回车只移动高亮；0 回车 / Esc 退出；回车确认当前项 */
async function arrowMenu(io: LaunchIO, labels: string[], mark: number): Promise<MenuChoice> {
  const keys = io.keys!;
  io.write("\n" + color(C.cyan, "  请选择工作目录") + color(C.gray, "   (↑/↓ 回车；或数字回车；0/Esc 退出)") + "\n");
  let cur = mark; let buffer = ""; let drawn = 0;
  const render = () => {
    const block = menuBlock(labels, cur, buffer, io.columns());
    if (drawn > 0) io.write(`\x1b[${drawn}A\r`);
    io.write(block.map((l) => `${l}\x1b[K`).join("\n") + "\n");
    drawn = block.length;
  };
  render();
  for (;;) {
    const k: Key | null = await keys.next();
    if (!k) return { kind: "cancel", eof: true };
    if (k.name === "escape" || k.name === "ctrlc") return { kind: "cancel" };
    if (k.name === "up") { if (cur > 0) cur--; buffer = ""; render(); continue; }
    if (k.name === "down") { if (cur < labels.length - 1) cur++; buffer = ""; render(); continue; }
    if (k.name === "enter") {
      if (buffer !== "") {
        if (buffer === "0") return { kind: "cancel" };
        const n = Number.parseInt(buffer, 10);
        if (n >= 1 && n <= labels.length) cur = n - 1;
        buffer = ""; render(); continue;
      }
      return { kind: "select", index: cur };
    }
    if (k.name === "backspace") { if (buffer.length > 0) { buffer = buffer.slice(0, -1); render(); } continue; }
    if (k.name === "char" && k.ch) {
      if (k.ch >= "0" && k.ch <= "9") { buffer += k.ch; render(); continue; }
      const h = k.ch.toLowerCase();
      if (HOTKEYS.has(h)) return { kind: "hotkey", key: h, index: cur };
    }
  }
}

/** 原版编号列表模式（输入被重定向时）：空行=默认，0=退出，n=选择，最后一项=新增路径；另接受 c/q/r/s/d */
async function numberedMenu(io: LaunchIO, labels: string[], mark: number): Promise<MenuChoice> {
  const println = (s = "") => io.write(s + "\n");
  println(""); println(color(C.cyan, "  请选择工作目录"));
  println(color(C.gray, "  " + "-".repeat(50)));
  labels.forEach((l, i) => println(`   [${i + 1}] ${l}`));
  println(color(C.gray, "  " + "-".repeat(50)));
  println(color(C.gray, "   [回车]默认  [0] 退出"));
  println(color(C.gray, HOTKEY_LINE));
  for (;;) {
    const sel = await io.readLine("  请输入序号并回车（空=默认）: ");
    if (sel === null) return { kind: "cancel", eof: true };
    const t = sel.trim();
    if (t === "") return { kind: "select", index: mark };
    if (t === "0") return { kind: "cancel" };
    if (/^\d+$/.test(t)) {
      const n = Number.parseInt(t, 10);
      if (n >= 1 && n <= labels.length) return { kind: "select", index: n - 1 };
    }
    if (HOTKEYS.has(t.toLowerCase())) return { kind: "hotkey", key: t.toLowerCase(), index: mark };
    println(color(C.yellow, "   输入无效，请重试。"));
  }
}
