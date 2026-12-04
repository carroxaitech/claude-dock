/**
 * P18-S7：会话环境 = 用户的"登录环境"，与从开始菜单打开的终端窗口一致；不继承守护进程碰巧带着的环境。
 *
 * 实测：守护进程若由其他工具（如 AI 助手的命令行工具）启动或重启，会带上 NO_COLOR=1、DISABLE_AUTOUPDATER=1、
 * GIT_TERMINAL_PROMPT=0、GIT_EDITOR=true、AI_AGENT 等变量，并一路传给每个会话窗口里的 claude：
 * claude 因 NO_COLOR 完全不输出颜色、不自动更新、git 无法弹出凭据输入。
 *
 * 做法：用 Windows 的 CreateEnvironmentBlock（按注册表中的系统/用户变量生成，与登录时一致）作为底，
 * 只从当前进程补回：终端身份变量（WT_SESSION 等，由实际所在的终端设置）、Claude Dock 自身变量（CLAUDEDOCK_*、FAKE_* 测试用）、
 * 代理变量（常在启动菜单的终端里临时设置）、少数登录会话变量；最后叠加 config.json 的 env。
 * 失败时退回"当前进程环境去掉已知的代理工具注入变量"。
 */
import { dlopen, FFIType, ptr, read, type Pointer } from "bun:ffi";

/** 从当前进程补回的变量（精确名，不区分大小写） */
const KEEP_FROM_PROCESS = new Set([
  "WT_SESSION", "WT_PROFILE_ID", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "COLORTERM", "CONEMUANSI", "CONEMUPID", "CONEMUTASK",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "SESSIONNAME", "CLIENTNAME", "LOGONSERVER",
].map((k) => k.toUpperCase()));
/** 从当前进程补回的变量前缀 */
const KEEP_PREFIXES = ["CLAUDEDOCK_", "FAKE_"];

/** 退回路径用：已知由代理/自动化工具注入、会改变 claude 行为的变量 */
export const AGENT_INJECTED_ENV = [
  "NO_COLOR", "FORCE_COLOR", "AI_AGENT", "DISABLE_AUTOUPDATER", "GIT_EDITOR", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "GCM_INTERACTIVE",
  "COREPACK_ENABLE_AUTO_PIN", "PYTHONIOENCODING", "PSExecutionPolicyPreference", "NoDefaultCurrentDirectoryInExePath", "PROMPT",
] as const;

function shouldKeep(name: string): boolean {
  const u = name.toUpperCase();
  return KEEP_FROM_PROCESS.has(u) || KEEP_PREFIXES.some((p) => u.startsWith(p));
}

/** 解析以两个 \0 结尾的 UTF-16 环境块 */
export function parseEnvBlock(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of text.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=", 1); // 以 = 开头的是驱动器当前目录（=C:=C:\），跳过
    if (eq <= 0 || entry.startsWith("=")) continue;
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

let loginEnvOverride: (() => Record<string, string> | null) | null = null;
/** 测试注入 */
export function setLoginEnvProvider(fn: (() => Record<string, string> | null) | null): void { loginEnvOverride = fn; }

/** 当前用户的登录环境（CreateEnvironmentBlock, bInherit=FALSE）；非 Windows 或失败返回 null */
export function loginEnvironment(): Record<string, string> | null {
  if (loginEnvOverride) return loginEnvOverride();
  if (process.platform !== "win32") return null;
  try {
    const k32 = dlopen("kernel32.dll", {
      GetCurrentProcess: { args: [], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const adv = dlopen("advapi32.dll", {
      OpenProcessToken: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const ue = dlopen("userenv.dll", {
      CreateEnvironmentBlock: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      DestroyEnvironmentBlock: { args: [FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const tok = new BigUint64Array(1);
    // TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE
    if (!adv.OpenProcessToken(k32.GetCurrentProcess(), 0x0002 | 0x0004 | 0x0008, ptr(tok))) return null;
    const hTok = Number(tok[0]) as unknown as Pointer;
    const blk = new BigUint64Array(1);
    try {
      if (!ue.CreateEnvironmentBlock(ptr(blk), hTok, 0)) return null;
      const p = Number(blk[0]) as unknown as Pointer;
      try {
        // 逐个 UTF-16 码元读到双 \0 为止（上限 1 MiB 码元）
        const units: number[] = [];
        let prevZero = false;
        for (let i = 0; i < 1 << 20; i++) {
          const u = read.u16(p, i * 2);
          if (u === 0 && prevZero) break;
          prevZero = u === 0;
          units.push(u);
        }
        const text = Buffer.from(Uint16Array.from(units).buffer).toString("utf16le");
        const env = parseEnvBlock(text);
        return Object.keys(env).length > 0 ? env : null;
      } finally { ue.DestroyEnvironmentBlock(p); }
    } finally { k32.CloseHandle(hTok); }
  } catch { return null; }
}

/**
 * 会话的基础环境：登录环境 + 从当前进程补回的少数变量。
 * Windows 环境变量名不区分大小写：补回时覆盖同名（不同大小写）的项。
 */
export function sessionBaseEnv(proc: Record<string, string | undefined> = process.env): Record<string, string> {
  const login = loginEnvironment();
  if (!login) {
    const out: Record<string, string> = {};
    const drop = new Set(AGENT_INJECTED_ENV.map((k) => k.toUpperCase()));
    for (const [k, v] of Object.entries(proc)) if (v !== undefined && !drop.has(k.toUpperCase())) out[k] = v;
    return out;
  }
  const out: Record<string, string> = { ...login };
  const byUpper = new Map(Object.keys(out).map((k) => [k.toUpperCase(), k]));
  for (const [k, v] of Object.entries(proc)) {
    if (v === undefined || !shouldKeep(k)) continue;
    const existing = byUpper.get(k.toUpperCase());
    if (existing && existing !== k) delete out[existing];
    out[k] = v;
    byUpper.set(k.toUpperCase(), k);
  }
  return out;
}
