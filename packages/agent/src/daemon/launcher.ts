import { spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { CLAUDE_INSTALL_HINT, ClaudeNotFoundError, resolveClaude } from "../claude-path";
import { getEnv } from "../env";
import { log } from "../log";
import { stateDir } from "../paths";
import { runHidden } from "../proc";
import { selfCommand } from "../self-command";
import { spawnPty, type PtyProcess } from "../session/pty";
import { sessionBaseEnv } from "../session/login-env";
import type { DockConfig } from "../config";
import { loadProduct } from "../product";
import { PROXY_ENV_NAMES, profileArgs, profileStatus, readProfile, stripModelSettingsArgs, writeSessionSettings } from "../profile";

export type CwdCheck = { ok: true; cwd: string } | { ok: false; code: "bad_cwd"; message: string };

/**
 * cwd 校验：必须存在且为目录；allowAnyDir=false 时须在 workDirs 内（目录+分隔符前缀或相等，不区分大小写），
 * 或与 exactDirs 中某项相等（P19-S4：只允许目录本身，不放开子目录）
 */
export function validateCwd(cwd: string, workDirs: string[], allowAnyDir: boolean, exactDirs: string[] = []): CwdCheck {
  if (!cwd || typeof cwd !== "string") return { ok: false, code: "bad_cwd", message: "cwd empty" };
  let resolved: string;
  try { resolved = resolve(cwd); } catch { return { ok: false, code: "bad_cwd", message: "cwd invalid" }; }
  if (!existsSync(resolved)) return { ok: false, code: "bad_cwd", message: "cwd not found" };
  try { if (!statSync(resolved).isDirectory()) return { ok: false, code: "bad_cwd", message: "cwd not directory" }; } catch { return { ok: false, code: "bad_cwd", message: "cwd not found" }; }
  if (!allowAnyDir) {
    const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const target = norm(resolved);
    const inside = workDirs.some((w) => {
      const base = norm(resolve(w));
      const prefix = base.endsWith(sep) ? base : base + sep;
      return target === base || target.startsWith(prefix);
    }) || exactDirs.some((w) => norm(resolve(w)) === target);
    if (!inside) return { ok: false, code: "bad_cwd", message: "cwd outside workDirs" };
  }
  return { ok: true, cwd: resolved };
}

/** PowerShell 单引号字面量：内部单引号写成两个 */
export function psQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

/** 组装在 shell 中执行的命令文本（蓝图 P11-S1 第 3 步） */
export function buildSessionCmdText(opts: {
  cwd: string; sessionId: string; origin: "pc" | "phone"; continueLast: boolean;
  selfCmd: string[]; env: Record<string, string | undefined>;
}): string {
  const parts: string[] = [];
  // wt 新标签继承的是已运行的 WT 进程环境：把开发/测试变量显式写入
  for (const k of Object.keys(opts.env).filter((x) => x.startsWith("CLAUDEDOCK_") || x.startsWith("FAKE_")).sort()) {
    const v = opts.env[k];
    if (typeof v === "string") parts.push(`$env:${k}=${psQuote(v)}`);
  }
  parts.push(`Set-Location -LiteralPath ${psQuote(opts.cwd)}`);
  parts.push(`& ${opts.selfCmd.map(psQuote).join(" ")} session --host-id ${psQuote(opts.sessionId)} --cwd ${psQuote(opts.cwd)} --origin ${opts.origin}${opts.continueLast ? " --continue" : ""}`);
  parts.push("if ($LASTEXITCODE -ne 0) { Read-Host '会话异常结束，按回车关闭' }");
  return parts.join("; ");
}

/** UTF-16LE base64（PowerShell -EncodedCommand）及往返解码 */
export function encodeCmdText(cmdText: string): string {
  return Buffer.from(cmdText, "utf16le").toString("base64");
}
export function decodeCmdText(b64: string): string {
  return Buffer.from(b64, "base64").toString("utf16le");
}

/** wt 标题：目录名去掉 ; 和 "；配置了 windowTitle（产品模式，P19-S2）时用它 */
export function windowTitle(cwd: string, custom = ""): string {
  const fixed = custom.replace(/[;"]/g, "").trim();
  if (fixed) return fixed;
  return `Claude · ${basename(cwd).replace(/[;"]/g, "") || "session"}`;
}

/** wt.exe 参数（不用 -d，目录切换由 cmdText 的 Set-Location 完成） */
export function buildWtArgs(opts: { cwd: string; shell: string; encoded: string; window?: string; title?: string }): string[] {
  // window：默认 "0"（最近使用的 WT 窗口新开标签）；CLAUDEDOCK_WT_WINDOW=new 时新开窗口（诊断/测试用，P18-S11）
  return ["-w", opts.window || "0", "new-tab", "--title", windowTitle(opts.cwd, opts.title ?? ""), opts.shell, "-NoLogo", "-EncodedCommand", opts.encoded];
}

/** cmd start 的整行命令（第一个带引号参数是标题，必须手工拼好整行） */
export function buildStartCommandLine(opts: { shell: string; encoded: string }): string {
  return `start "Claude" "${opts.shell}" -NoLogo -EncodedCommand ${opts.encoded}`;
}

/** 纯本地直连模式：组装在独立终端中直接启动 Claude Code 的 PowerShell 命令（不经 daemon / host） */
export function buildLocalDirectCmdText(opts: {
  cwd: string;
  claudeCmd: string[];
  claudeArgs: string[];
  clearProxyEnv?: boolean;
  extraEnv?: Record<string, string>;
  tempSettingsPath?: string;
}): string {
  const parts: string[] = [];
  if (opts.clearProxyEnv) {
    for (const k of PROXY_ENV_NAMES) parts.push(`Remove-Item Env:${k} -ErrorAction SilentlyContinue`);
  }
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) parts.push(`$env:${k}=${psQuote(v)}`);
  }
  parts.push(`Set-Location -LiteralPath ${psQuote(opts.cwd)}`);
  const fullCmd = [...opts.claudeCmd, ...opts.claudeArgs].map(psQuote).join(" ");
  if (opts.tempSettingsPath) {
    parts.push(`try { & ${fullCmd} } finally { Remove-Item -LiteralPath ${psQuote(opts.tempSettingsPath)} -Force -ErrorAction SilentlyContinue }`);
  } else {
    parts.push(`& ${fullCmd}`);
  }
  parts.push("if ($LASTEXITCODE -ne 0) { Read-Host '会话异常结束，按回车关闭' }");
  return parts.join("; ");
}

/**
 * 纯本地秒开模式（无 Hub 且无聊天通道）：不启动后台 daemon，直接渲染隔离配置并拉起本地 Claude Code 窗口。
 * 退出窗口后零后台残留进程，随时可安全移动或删除程序目录。
 */
export function openLocalDirect(
  home: string,
  cfg: DockConfig,
  opts: { cwd: string; continueLast: boolean },
): { ok: boolean; code?: string; sessionId?: string; message?: string } {
  let claudeCmd: string[];
  try {
    claudeCmd = resolveClaude({ configClaudePath: cfg.claudePath, runVersion: () => undefined }).cmd;
  } catch (e) {
    return { ok: false, code: "claude_not_found", message: e instanceof Error ? e.message : CLAUDE_INSTALL_HINT };
  }
  let tempSettingsPath: string | undefined;
  let clearProxy = false;
  let claudeArgs: string[];
  try {
    const lp = loadProduct(home);
    const prof = readProfile(lp);
    if (prof) {
      const localDir = join(stateDir(home), "local-sessions");
      mkdirSync(localDir, { recursive: true });
      const runDir = join(localDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      mkdirSync(runDir, { recursive: true });
      tempSettingsPath = writeSessionSettings(runDir, prof);
      clearProxy = prof.clearProxyEnv;
      claudeArgs = [
        ...stripModelSettingsArgs(cfg.claudeArgs),
        "--dangerously-skip-permissions",
        ...profileArgs(prof.model, tempSettingsPath),
        ...(opts.continueLast ? ["--continue"] : []),
      ];
    } else {
      claudeArgs = [
        ...cfg.claudeArgs,
        "--dangerously-skip-permissions",
        ...(opts.continueLast ? ["--continue"] : []),
      ];
    }
  } catch (e) {
    return { ok: false, code: "profile_error", message: e instanceof Error ? e.message : String(e) };
  }

  if (process.platform === "win32") {
    try {
      const cmdText = buildLocalDirectCmdText({
        cwd: opts.cwd,
        claudeCmd,
        claudeArgs,
        clearProxyEnv: clearProxy,
        extraEnv: cfg.env,
        ...(tempSettingsPath ? { tempSettingsPath } : {}),
      });
      const encoded = encodeCmdText(cmdText);
      const which = (name: string) => whichExe(name, "win32");
      const sh = shellExe(pickShell(cfg.launcher, which), which);
      const term = cfg.launcher === "auto" || cfg.launcher === "wt" ? findTerminal(which) : null;
      if (term) {
        const wtWindow = process.env.CLAUDEDOCK_WT_WINDOW || "0";
        const wtArgs = buildWtArgs({ cwd: opts.cwd, shell: sh, encoded, window: wtWindow, title: cfg.windowTitle });
        const child = spawn(term.exe, wtArgs, { detached: true, stdio: "ignore", windowsHide: true });
        child.unref();
      } else {
        const line = buildStartCommandLine({ shell: sh, encoded });
        const child = spawn("cmd.exe", ["/d", "/s", "/c", line], { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true });
        child.unref();
      }
      return { ok: true, sessionId: "local" };
    } catch (e) {
      return { ok: false, code: "launch_failed", message: String(e).slice(0, 160) };
    }
  }

  try {
    const env: Record<string, string | undefined> = { ...process.env, ...cfg.env };
    if (clearProxy) for (const k of PROXY_ENV_NAMES) delete env[k];
    const r = Bun.spawnSync([...claudeCmd, ...claudeArgs], { cwd: opts.cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return { ok: (r.exitCode ?? 0) === 0, sessionId: "local" };
  } catch (e) {
    return { ok: false, code: "launch_failed", message: String(e).slice(0, 160) };
  }
}

export type WhichFn = (name: string) => string | null;

/** 跨平台查找可执行文件：Windows 走 where.exe，Linux/macOS 走 which */
export function whichExe(name: string, platform: NodeJS.Platform = process.platform): string | null {
  try {
    const r = runHidden(platform === "win32" ? ["where.exe", name] : ["which", name]);
    if (r.exitCode !== 0) return null;
    const out = r.stdout.split(/\r?\n/)[0]?.trim();
    return out ? out : null;
  } catch { return null; }
}

/** P18-S16：带终端的分发包把 Windows Terminal Preview 便携版放在程序目录的 terminal\ 下 */
export const BUNDLED_TERMINAL_DIR = "terminal";
export type TerminalPick = { exe: string; source: "system" | "bundled" };

/** 找 Windows Terminal：系统已安装（where wt.exe）优先，其次程序目录下的便携版 terminal\wt.exe；都没有返回 null */
export function findTerminal(which: WhichFn, appDir: string = dirname(process.execPath), exists: (p: string) => boolean = existsSync): TerminalPick | null {
  if (which("wt.exe")) return { exe: "wt.exe", source: "system" };
  const bundled = join(appDir, BUNDLED_TERMINAL_DIR, "wt.exe");
  try { if (exists(bundled)) return { exe: bundled, source: "bundled" }; } catch { /* ignore */ }
  return null;
}

export type ShellKind = "pwsh" | "powershell";

/** 选择 shell：config 强制优先，否则 pwsh 存在用 pwsh，否则 powershell */
export function pickShell(launcher: string, which: WhichFn): ShellKind {
  if (launcher === "pwsh" || launcher === "powershell") return launcher;
  return which("pwsh.exe") ? "pwsh" : "powershell";
}

export function shellExe(kind: ShellKind, which: WhichFn): string {
  const found = which(kind === "pwsh" ? "pwsh.exe" : "powershell.exe");
  if (found) return found;
  return kind === "pwsh" ? "pwsh.exe" : `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

export type WindowLaunch =
  | { kind: "wt"; exe: string; argv: string[] }
  | { kind: "start"; line: string }
  | { kind: "tmux"; exe: string; argv: string[]; sessionName: string; cwd: string; env: Record<string, string> }
  | { kind: "headless"; exe: string; argv: string[]; cwd: string; env: Record<string, string> };
export type ExecWindowFn = (launch: WindowLaunch) => void;

/** Linux tmux 会话名：cd-<前8位短ID>，方便用户 SSH 后 `tmux attach -t cd-xxxxxxxx` 接管 */
export function tmuxSessionName(sessionId: string): string {
  const short = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "session";
  return `cd-${short}`;
}

/** 构造 tmux 后台启动参数（兼容 tmux 2.x/3.x，显式通过 env 透传 CLAUDEDOCK_* 变量） */
export function buildTmuxArgs(opts: {
  sessionName: string; cwd: string; selfCmd: string[]; sessionArgs: string[];
  env: Record<string, string | undefined>;
}): string[] {
  const envAssigns: string[] = [];
  for (const k of Object.keys(opts.env).filter((x) => x.startsWith("CLAUDEDOCK_") || x.startsWith("FAKE_")).sort()) {
    const v = opts.env[k];
    if (typeof v === "string") envAssigns.push(`${k}=${v}`);
  }
  return [
    "new-session", "-d", "-s", opts.sessionName, "-x", "120", "-y", "40", "-c", opts.cwd,
    ...(envAssigns.length > 0 ? ["env", ...envAssigns] : []),
    ...opts.selfCmd, ...opts.sessionArgs,
  ];
}

/** 默认窗口执行：Windows 走 wt / cmd start；Linux 走 tmux new-session -d 或 headless detached spawn */
export function defaultExecWindow(launch: WindowLaunch): void {
  if (launch.kind === "tmux") {
    const r = Bun.spawnSync([launch.exe, ...launch.argv], { cwd: launch.cwd, env: launch.env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) {
      const err = new TextDecoder().decode(r.stderr).trim();
      throw new Error(`tmux exited ${r.exitCode}${err ? `: ${err}` : ""}`);
    }
    return;
  }
  if (launch.kind === "headless") {
    const child = spawn(launch.exe, launch.argv, { cwd: launch.cwd, env: launch.env, detached: true, stdio: "ignore" });
    child.unref();
    return;
  }
  // P18-S7：会话窗口用登录环境（新版 WT 的新标签会继承调用者环境），不把守护进程碰巧带着的变量传下去
  const env = sessionBaseEnv(process.env);
  if (launch.kind === "wt") {
    const child = spawn(launch.exe, launch.argv, { detached: true, stdio: "ignore", env });
    child.unref();
  } else {
    const child = spawn("cmd.exe", ["/d", "/s", "/c", launch.line], { windowsVerbatimArguments: true, detached: true, stdio: "ignore", env });
    child.unref();
  }
}

export interface OpenSessionRequest { cwd: string; continueLast: boolean; origin: "pc" | "phone" }
export type OpenSessionResult = { ok: true; sessionId: string } | { ok: false; code: string; message?: string };

export interface LauncherOptions {
  home: string;
  config: DockConfig;
  hasSession: (sessionId: string) => boolean;
  helloTimeoutMs?: number;
  spawnHostPty?: (cmd: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyProcess;
  /** 注入窗口执行（测试用）；默认真实拉起 */
  execWindow?: ExecWindowFn;
  /** 注入 where 检测（测试用） */
  which?: WhichFn;
  /** 注入程序目录（测试用；默认 claudedock.exe 所在目录，用于查找随包的 terminal\wt.exe） */
  appDir?: string;
  /** 注入自身命令（测试用） */
  selfCmd?: string[];
  /** 注入环境变量表（用于 cmdText 的 $env: 赋值） */
  envVars?: Record<string, string | undefined>;
  /** 注入 claude 检查（测试用）：返回 null 表示可用，否则返回错误说明 */
  checkClaude?: (config: DockConfig) => string | null;
  /** 注入模型档案检查（测试用；默认读产品的 profile，P19-S3） */
  checkProfile?: (home: string) => string | null;
  /** 注入操作系统平台（测试用；默认 process.platform） */
  platform?: NodeJS.Platform;
}

export const CLAUDE_NOT_FOUND_MESSAGE = `claude_not_found：未找到 Claude Code，安装方式：${CLAUDE_INSTALL_HINT}`;

/** P19-S3：产品配置了模型档案时检查能否渲染 settings；返回错误说明（不含 Key），没有档案或正常时返回 null */
export function defaultCheckProfile(home: string): string | null {
  let st: ReturnType<typeof profileStatus>;
  try { st = profileStatus(loadProduct(home)); } catch (e) { return `product.json 无效：${String((e as Error).message ?? e).slice(0, 160)}`; }
  return st.state === "error" ? st.message : null;
}

/** 拉起窗口前检查 claude 是否可用：找不到，或解析出的绝对路径不存在时返回错误说明（P17-S2） */
export function defaultCheckClaude(config: DockConfig): string | null {
  try {
    const r = resolveClaude({ configClaudePath: config.claudePath, runVersion: () => undefined });
    const exe = r.cmd[0] ?? "";
    if (!exe || (isAbsolute(exe) && !existsSync(exe))) return CLAUDE_NOT_FOUND_MESSAGE;
    return null;
  } catch (e) {
    if (e instanceof ClaudeNotFoundError) return CLAUDE_NOT_FOUND_MESSAGE;
    return null;
  }
}

interface InlineHost { sessionId: string; pty: PtyProcess; exited: boolean }

/** 会话窗口启动器：test-inline 在守护进程内起宿主；wt/pwsh/powershell 拉真实窗口 */
export class Launcher {
  private opts: LauncherOptions;
  private hosts = new Map<string, InlineHost>();
  constructor(opts: LauncherOptions) { this.opts = opts; }

  get mode(): string {
    return getEnv().launcher ?? this.opts.config.launcher;
  }
  /** 配置热加载（P17-S2） */
  setConfig(config: DockConfig): void { this.opts.config = config; }

  async open(req: OpenSessionRequest): Promise<OpenSessionResult> {
    const check = validateCwd(req.cwd, this.opts.config.workDirs, this.opts.config.allowAnyDir, this.opts.config.workDirsExact ?? []);
    if (!check.ok) return check;
    // P19-S3：产品配置了模型档案时，拉起之前先检查（Key 未填写、档案或模板缺失时不拉起窗口，说明里写要改的文件）
    const profileErr = (this.opts.checkProfile ?? defaultCheckProfile)(this.opts.home);
    if (profileErr) return { ok: false, code: "launch_failed", message: profileErr };
    const claudeErr = (this.opts.checkClaude ?? defaultCheckClaude)(this.opts.config);
    if (claudeErr) return { ok: false, code: "launch_failed", message: claudeErr };
    const sessionId = crypto.randomUUID();
    if (this.mode === "test-inline") return this.openInline(sessionId, check.cwd, req);
    return this.openWindow(sessionId, check.cwd, req);
  }

  private async openInline(sessionId: string, cwd: string, req: OpenSessionRequest): Promise<OpenSessionResult> {
    const cmd = [...(this.opts.selfCmd ?? selfCommand()), "session", "--host-id", sessionId, "--cwd", cwd, "--origin", req.origin, ...(req.continueLast ? ["--continue"] : [])];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.opts.envVars ?? process.env)) if (v !== undefined) env[k] = v;
    env.CLAUDEDOCK_HOME = this.opts.home;
    let pty: PtyProcess;
    try {
      pty = (this.opts.spawnHostPty ?? spawnPty)(cmd, { cwd, env, cols: 120, rows: 40 });
    } catch (e) {
      log("warn", "launcher", "spawn failed", { error: String(e).slice(0, 120) });
      return { ok: false, code: "launch_failed", message: "spawn failed" };
    }
    const rec: InlineHost = { sessionId, pty, exited: false };
    this.hosts.set(sessionId, rec);
    pty.onData(() => { /* test-inline 输出丢弃，只记日志侧 */ });
    pty.onExit(() => { rec.exited = true; this.hosts.delete(sessionId); });
    const ok = await this.waitHello(sessionId, () => rec.exited);
    if (!ok) {
      try { pty.kill(); } catch { /* ignore */ }
      return { ok: false, code: "launch_failed", message: rec.exited ? "host exited before hello" : "host hello timeout" };
    }
    return { ok: true, sessionId };
  }

  private async openWindow(sessionId: string, cwd: string, req: OpenSessionRequest): Promise<OpenSessionResult> {
    const platform = this.opts.platform ?? process.platform;
    const which = this.opts.which ?? ((n: string) => whichExe(n, platform));
    const exec = this.opts.execWindow ?? defaultExecWindow;
    const mode = this.mode;

    // Linux / macOS（或显式指定 tmux / headless）：默认优先 tmux，未装 tmux 时自动退回 headless 纯后台
    if (platform !== "win32" || mode === "tmux" || mode === "headless") {
      const selfCmd = this.opts.selfCmd ?? selfCommand();
      const sessionArgs = ["session", "--host-id", sessionId, "--cwd", cwd, "--origin", req.origin, ...(req.continueLast ? ["--continue"] : [])];
      const baseEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(this.opts.envVars ?? process.env)) if (v !== undefined) baseEnv[k] = v;
      baseEnv.CLAUDEDOCK_HOME = this.opts.home;
      try {
        const tmuxExe = mode === "tmux" || mode === "auto" ? which("tmux") : null;
        if (mode === "tmux" || (mode === "auto" && tmuxExe)) {
          const exe = tmuxExe ?? "tmux";
          const sessionName = tmuxSessionName(sessionId);
          const argv = buildTmuxArgs({ sessionName, cwd, selfCmd, sessionArgs, env: baseEnv });
          log("info", "launcher", "open session", { terminal: "tmux", tmuxSession: sessionName });
          exec({ kind: "tmux", exe, argv, sessionName, cwd, env: baseEnv });
        } else {
          log("info", "launcher", "open session", { terminal: "headless" });
          exec({ kind: "headless", exe: selfCmd[0]!, argv: [...selfCmd.slice(1), ...sessionArgs], cwd, env: baseEnv });
        }
      } catch (e) {
        log("warn", "launcher", "session launch failed", { error: String(e).slice(0, 160) });
        return { ok: false, code: "launch_failed", message: `session launch failed: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
      }
      const ok = await this.waitHello(sessionId, () => false);
      if (!ok) return { ok: false, code: "launch_failed", message: "host hello timeout" };
      return { ok: true, sessionId };
    }

    const cmdText = buildSessionCmdText({
      cwd, sessionId, origin: req.origin, continueLast: req.continueLast,
      selfCmd: this.opts.selfCmd ?? selfCommand(), env: this.opts.envVars ?? process.env,
    });
    const encoded = encodeCmdText(cmdText);
    try {
      const term = mode === "wt" || mode === "auto" ? findTerminal(which, this.opts.appDir) : null;
      if (mode === "wt" || (mode === "auto" && term)) {
        log("info", "launcher", "open window", { terminal: term?.source ?? "wt.exe" });
        exec({ kind: "wt", exe: term?.exe ?? "wt.exe", argv: buildWtArgs({ cwd, shell: shellExe(pickShell(mode, which), which), encoded, window: process.env.CLAUDEDOCK_WT_WINDOW, title: this.opts.config.windowTitle ?? "" }) });
      } else {
        const kind: ShellKind = mode === "pwsh" || mode === "powershell" ? mode : pickShell(mode, which);
        exec({ kind: "start", line: buildStartCommandLine({ shell: shellExe(kind, which), encoded }) });
      }
    } catch (e) {
      log("warn", "launcher", "window launch failed", { error: String(e).slice(0, 120) });
      return { ok: false, code: "launch_failed", message: "window launch failed" };
    }
    const ok = await this.waitHello(sessionId, () => false);
    if (!ok) return { ok: false, code: "launch_failed", message: "host hello timeout" };
    return { ok: true, sessionId };
  }

  private async waitHello(sessionId: string, exitedFlag: () => boolean): Promise<boolean> {
    const timeout = this.opts.helloTimeoutMs ?? 30000;
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.opts.hasSession(sessionId)) return true;
      if (exitedFlag()) return false;
      await Bun.sleep(100);
    }
    return this.opts.hasSession(sessionId);
  }

  hasInline(sessionId: string): boolean { return this.hosts.has(sessionId); }
  inlineCount(): number { return this.hosts.size; }
  stopAll(): void {
    for (const rec of [...this.hosts.values()]) {
      try { rec.pty.kill(); } catch { /* ignore */ }
    }
    this.hosts.clear();
  }
}
