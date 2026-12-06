import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, deriveWebBase, ConfigError, type DockConfig } from "./config";
import { resolveClaude, ClaudeNotFoundError } from "./claude-path";
import { stateDir } from "./paths";
import { probeDaemon } from "./daemon/local-server";
import { spawnPty, ptyBackend } from "./session/pty";
import { APP_VERSION } from "./main-shared";
import { findTerminal, whichExe, type TerminalPick } from "./daemon/launcher";
import { loadProduct, type LoadedProduct } from "./product";
import { profileStatus } from "./profile";
import { workDirStore } from "./workdirs";

export interface DoctorCheck { name: string; ok: boolean; detail: string; hint?: boolean }
export interface DoctorResult { exitCode: number; checks: DoctorCheck[]; lines: string[] }

export interface DoctorDeps {
  resolveClaudeFn?: typeof resolveClaude;
  probeDaemonFn?: (home: string) => Promise<boolean>;
  fetchFn?: typeof fetch;
  ptyCheckFn?: () => Promise<boolean>;
  readSettingsFn?: () => Record<string, unknown> | null;
  findTerminalFn?: () => TerminalPick | null;
  now?: () => number;
}

/** P18-S16 / Linux：会话载体检查 */
export function terminalCheckDetail(launcher: string, pick: TerminalPick | null, platform: NodeJS.Platform = process.platform, hasTmux?: boolean): { detail: string; hint: boolean } {
  if (platform !== "win32") {
    if (launcher === "headless") return { detail: "headless（纯后台无头模式）", hint: false };
    const tmuxOk = hasTmux ?? Boolean(whichExe("tmux", platform));
    if (tmuxOk) return { detail: "tmux（后台运行，SSH 可随时 tmux attach -t cd-<ID> 接管）", hint: false };
    if (launcher === "tmux") return { detail: "已配置 launcher=tmux 但未找到 tmux，请安装 tmux 或改为 auto/headless", hint: true };
    return { detail: "未安装 tmux，将使用 headless 纯后台运行（安装 tmux 后可随时 SSH 挂载查看）", hint: true };
  }
  if (launcher !== "auto" && launcher !== "wt") return { detail: `config.json 指定 launcher=${launcher}`, hint: false };
  if (pick?.source === "system") return { detail: "Windows Terminal（电脑上已安装）", hint: false };
  if (pick?.source === "bundled") return { detail: "Windows Terminal Preview（随包便携版 terminal\\wt.exe）", hint: false };
  return { detail: "未找到 Windows Terminal，会话将在 PowerShell 窗口中打开，中文系统下可能显示错乱；建议安装 Windows Terminal Preview，或使用文件名带 -wt 的分发包", hint: true };
}

/** 伪终端自检：Windows 用 cmd /c echo，POSIX 用 /bin/sh -c echo（doctor 与 selftest 共用） */
export function ptySelfCheck(timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    try {
      const cmd = process.platform === "win32"
        ? ["cmd.exe", "/c", "echo cd-doctor-ok"]
        : ["/bin/sh", "-c", "echo cd-doctor-ok"];
      const pty = spawnPty(cmd, { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, cols: 80, rows: 24 });
      pty.onData((s) => { out += s; if (out.includes("cd-doctor-ok")) finish(true); });
      pty.onExit(() => finish(out.includes("cd-doctor-ok")));
      setTimeout(() => finish(out.includes("cd-doctor-ok")), timeoutMs).unref?.();
    } catch { finish(false); }
  });
}

function defaultReadSettings(): Record<string, unknown> | null {
  try {
    const p = join(homedir(), ".claude", "settings.json");
    if (!existsSync(p)) return null;
    const v: unknown = JSON.parse(readFileSync(p, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

function stateWritable(home: string): boolean {
  try {
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, ".doctor-write-test");
    writeFileSync(f, "ok", "utf8");
    rmSync(f, { force: true });
    return true;
  } catch { return false; }
}

export function hubConfigured(cfg: DockConfig): boolean {
  return Boolean(cfg.hubUrl && !cfg.hubUrl.includes("CHANGE-ME") && cfg.deviceToken.trim().length > 0);
}

export async function runDoctor(home: string, deps: DoctorDeps = {}): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, hint = false) => checks.push({ name, ok, detail, ...(hint ? { hint: true } : {}) });

  let cfg: DockConfig | null = null;
  try { cfg = loadConfig(home); add("配置", true, "config.json 有效"); }
  catch (e) { add("配置", false, e instanceof ConfigError ? e.message : String(e).slice(0, 160)); }

  // P19-S2 / S3 / S4：产品模式时报告产品、模型档案（只报告已填写与否，不显示 Key）与工作目录文件
  let lp: LoadedProduct | null = null;
  try { lp = loadProduct(home); } catch (e) { add("产品", false, String((e as Error).message ?? e).slice(0, 160)); }
  let templateSkipsPrompt = false;
  if (lp) {
    add("产品", true, `${lp.product.name}（${lp.root}）`);
    const st = profileStatus(lp);
    if (st.state === "ok") {
      add("模型档案", true, `端点 ${st.url}，默认模型 ${st.model}，Key 已填写，模板可渲染`);
      try { templateSkipsPrompt = /"skipDangerousModePermissionPrompt"\s*:\s*true/.test(readFileSync(st.templatePath, "utf8")); } catch { /* ignore */ }
    } else if (st.state === "error") add("模型档案", false, st.message);
    const store = workDirStore(home, lp);
    if (store.mode === "ini") add("工作目录", true, `${store.iniPath}，${cfg ? cfg.workDirs.length : 0} 个目录${existsSync(store.iniPath) ? "" : "（文件尚未生成，首次启动时按原版内容创建）"}`);
  }

  if (cfg && hubConfigured(cfg)) add("Hub 配置", true, cfg.hubUrl);
  else add("Hub 配置", false, "Hub 未配置：请在 config.json 填写 hubUrl 与 deviceToken");

  const resolveFn = deps.resolveClaudeFn ?? resolveClaude;
  try {
    const r = resolveFn({ ...(cfg?.claudePath ? { configClaudePath: cfg.claudePath } : {}) });
    add("Claude Code", true, r.version ? `${r.cmd.join(" ")}（${r.version}）` : r.cmd.join(" "));
  } catch (e) {
    add("Claude Code", false, e instanceof ClaudeNotFoundError ? e.message : String(e).slice(0, 160));
  }

  const ptyLabel = process.platform !== "win32"
    ? "POSIX 伪终端（Bun.Terminal）"
    : (ptyBackend() === "conpty" ? "随包新版 ConPTY" : "系统 ConPTY（未找到随包的 conpty.dll / OpenConsole.exe）");
  const ptyOk = deps.ptyCheckFn ? await deps.ptyCheckFn() : await ptySelfCheck();
  add("伪终端", ptyOk, ptyOk ? `${ptyLabel} echo 自检通过` : "伪终端自检失败");

  const term = terminalCheckDetail(cfg?.launcher ?? "auto", deps.findTerminalFn ? deps.findTerminalFn() : (process.platform === "win32" ? findTerminal(whichExe) : null));
  add(process.platform === "win32" ? "终端窗口" : "会话载体", true, term.detail, term.hint);

  if (cfg && hubConfigured(cfg)) {
    const base = deriveWebBase(cfg.hubUrl);
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 8000);
      const r = await (deps.fetchFn ?? fetch)(`${base}/healthz`, { signal: ctl.signal });
      clearTimeout(t);
      add("Hub 连通", r.ok, `${base}/healthz -> ${r.status}`);
    } catch (e) { add("Hub 连通", false, `无法连接 Hub：${String(e).slice(0, 120)}`); }
  } else {
    add("Hub 连通", false, "Hub 未配置，跳过连通检查");
  }

  const daemonUp = deps.probeDaemonFn ? await deps.probeDaemonFn(home) : await probeDaemon(home);
  add("守护进程", daemonUp, daemonUp ? "运行中" : "未运行（打开菜单或运行 daemon 时会启动）");

  const writable = stateWritable(home);
  add("state 目录", writable, writable ? "可写" : "不可写");

  // 只读提示（不算失败）
  const settings = deps.readSettingsFn ? deps.readSettingsFn() : defaultReadSettings();
  if (settings) {
    if (settings.skipDangerousModePermissionPrompt !== true && !templateSkipsPrompt) {
      add("提示", true, "Claude Dock 的会话一律以跳过权限模式启动；本机第一次启动会话时，Claude 会显示一次风险确认，需要在电脑窗口或手机终端面板中选择接受", true);
    }
    const perms = settings.permissions as Record<string, unknown> | undefined;
    if (perms && perms.disableBypassPermissionsMode === "disable") {
      add("提示", true, "跳过权限模式已被设置禁用，会话可能无法按预期运行", true);
    }
  }

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() === 0) {
    add("提示", true, "当前为 root 用户；Linux 版 Claude Code 禁止在 root 下使用 --dangerously-skip-permissions，建议切换到普通用户运行守护进程与会话", true);
  }

  const failed = checks.some((c) => !c.hint && !c.ok);
  const lines = checks.map((c) => `${c.hint ? "[提示]" : c.ok ? "[ok]" : "[FAIL]"} ${c.name}：${c.detail}`);
  return { exitCode: failed ? 1 : 0, checks, lines };
}

/** selftest：不联网（配置/伪终端/state/版本），退出码 0/1 */
export async function runSelftest(home: string, deps: Pick<DoctorDeps, "ptyCheckFn"> = {}): Promise<{ exitCode: number; lines: string[] }> {
  const lines: string[] = [`claudedock ${APP_VERSION}`];
  let ok = true;
  try { loadConfig(home); lines.push("[ok] 配置：可解析"); }
  catch (e) { ok = false; lines.push(`[FAIL] 配置：${e instanceof ConfigError ? e.message : String(e).slice(0, 120)}`); }
  const ptyOk = deps.ptyCheckFn ? await deps.ptyCheckFn() : await ptySelfCheck();
  const selfPtyLabel = process.platform !== "win32" ? "POSIX 伪终端" : (ptyBackend() === "conpty" ? "随包新版 ConPTY" : "系统 ConPTY");
  lines.push(ptyOk ? `[ok] 伪终端：自检通过（${selfPtyLabel}）` : "[FAIL] 伪终端：自检失败");
  if (!ptyOk) ok = false;
  const writable = stateWritable(home);
  lines.push(writable ? "[ok] state：可写" : "[FAIL] state：不可写");
  if (!writable) ok = false;
  return { exitCode: ok ? 0 : 1, lines };
}
