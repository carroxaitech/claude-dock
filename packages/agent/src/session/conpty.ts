/**
 * P18-S7：基于微软独立发布的 ConPTY（conpty.dll + OpenConsole.exe，MIT，NuGet Microsoft.Windows.Console.ConPTY）的伪终端。
 *
 * Windows 10 系统自带的 ConPTY（conhost 10.0.19041）会把程序输出"吃进缓冲再重画"，实测丢失暗淡（SGR 2）、
 * 波浪下划线、同步刷新（?2026）、超链接位置，粗体被改成亮白、反显被改成固定黑底白字。新版 OpenConsole
 * 基本原样转发，电脑窗口与直接在 Windows Terminal 里运行 claude 一致。
 *
 * 实现要点：
 * - CreatePipe ×2 → ConptyCreatePseudoConsole → CreateProcessW(STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE)
 *   → ConptyReleasePseudoConsole（最后一个客户端退出后 OpenConsole 自行退出，输出管道随之 EOF）。
 * - 读取：主线程用 PeekNamedPipe 轮询（有数据立即再读，空闲 8ms），避免阻塞的 ReadFile 卡住事件循环。
 * - 关闭顺序：先关我方的输出读端，再 ConptyClosePseudoConsole，避免对方写满管道时 Close 阻塞导致死锁。
 */
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PtyProcess } from "./pty";
import { runHidden } from "../proc";

const STILL_RUNNING_TIMEOUT = 0x102; // WAIT_TIMEOUT
const EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;
const STARTF_USESTDHANDLES = 0x00000100;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;

export const CONPTY_FILES = ["conpty.dll", "OpenConsole.exe"] as const;

/** 查找 conpty.dll 与 OpenConsole.exe 所在目录：环境变量 > 程序所在目录 > 开发时的 tmp/vendor/conpty；都没有返回 null */
export function resolveConptyDir(env: Record<string, string | undefined> = process.env): string | null {
  const has = (d: string) => CONPTY_FILES.every((f) => existsSync(join(d, f)));
  const cands: string[] = [];
  if (env.CLAUDEDOCK_CONPTY_DIR) cands.push(env.CLAUDEDOCK_CONPTY_DIR);
  cands.push(dirname(process.execPath));
  try { cands.push(resolve(import.meta.dir, "..", "..", "..", "..", "..", "tmp", "vendor", "conpty")); } catch { /* 编译后无源码目录 */ }
  for (const d of cands) { try { if (d && has(d)) return d; } catch { /* ignore */ } }
  return null;
}

type K32 = ReturnType<typeof openKernel32>;
function openKernel32() {
  return dlopen("kernel32.dll", {
    CreatePipe: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    InitializeProcThreadAttributeList: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    UpdateProcThreadAttribute: { args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    DeleteProcThreadAttributeList: { args: [FFIType.ptr], returns: FFIType.void },
    CreateProcessW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    PeekNamedPipe: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ReadFile: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    WriteFile: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateProcess: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  }).symbols;
}
type ConptyLib = ReturnType<typeof openConpty>;
function openConpty(dir: string) {
  return dlopen(join(dir, "conpty.dll"), {
    ConptyCreatePseudoConsole: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    ConptyResizePseudoConsole: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    ConptyClosePseudoConsole: { args: [FFIType.ptr], returns: FFIType.void },
    ConptyReleasePseudoConsole: { args: [FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
}
let k32Cache: K32 | null = null;
const conptyCache = new Map<string, ConptyLib>();

/** COORD 按值传递：低 16 位 X（列），高 16 位 Y（行） */
function coord(cols: number, rows: number): number {
  const c = Math.max(1, Math.min(32767, Math.floor(cols) || 120));
  const r = Math.max(1, Math.min(32767, Math.floor(rows) || 40));
  return (r << 16) | c;
}
function wstr(s: string): Buffer { return Buffer.from(`${s}\0`, "utf16le"); }

/** 按 CommandLineToArgvW 规则拼命令行 */
export function quoteWinArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  let out = "\""; let bs = 0;
  for (const ch of a) {
    if (ch === "\\") { bs++; continue; }
    if (ch === "\"") { out += "\\".repeat(bs * 2 + 1) + "\""; bs = 0; continue; }
    out += "\\".repeat(bs) + ch; bs = 0;
  }
  return `${out}${"\\".repeat(bs * 2)}"`;
}

/** 环境块：K=V\0…\0\0（UTF-16，按名称不区分大小写排序） */
export function envBlock(env: Record<string, string>): Buffer {
  const keys = Object.keys(env).filter((k) => k && !k.includes("=") && env[k] !== undefined);
  keys.sort((a, b) => { const x = a.toUpperCase(), y = b.toUpperCase(); return x < y ? -1 : x > y ? 1 : 0; });
  return Buffer.from(`${keys.map((k) => `${k}=${env[k]}`).join("\0")}\0\0`, "utf16le");
}

function readHandle(b: BigUint64Array, i = 0): Pointer { return Number(b[i]!) as unknown as Pointer; }

export function spawnConpty(cmd: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }, dir: string): PtyProcess {
  if (process.platform !== "win32") throw new Error("conpty: windows only");
  const k = (k32Cache ??= openKernel32());
  let cp = conptyCache.get(dir);
  if (!cp) { cp = openConpty(dir); conptyCache.set(dir, cp); }

  const h = new BigUint64Array(2);
  // 输入管道：我方写 → 伪终端读；输出管道：伪终端写 → 我方读
  if (!k.CreatePipe(ptr(h), ptr(h, 8), null, 0)) throw new Error(`CreatePipe(in) failed ${k.GetLastError()}`);
  const inRead = readHandle(h, 0), inWrite = readHandle(h, 1);
  if (!k.CreatePipe(ptr(h), ptr(h, 8), null, 0)) { k.CloseHandle(inRead); k.CloseHandle(inWrite); throw new Error(`CreatePipe(out) failed ${k.GetLastError()}`); }
  const outRead = readHandle(h, 0), outWrite = readHandle(h, 1);

  const hpcBuf = new BigUint64Array(1);
  const hr = cp.ConptyCreatePseudoConsole(coord(opts.cols, opts.rows), inRead, outWrite, 0, ptr(hpcBuf));
  // 伪终端已复制所需句柄，我方的对端句柄可以关闭
  k.CloseHandle(inRead); k.CloseHandle(outWrite);
  if (hr !== 0) { k.CloseHandle(inWrite); k.CloseHandle(outRead); throw new Error(`ConptyCreatePseudoConsole hr=0x${(hr >>> 0).toString(16)}`); }
  const hpc = readHandle(hpcBuf);

  // 属性列表
  const sizeBuf = new BigUint64Array(1);
  k.InitializeProcThreadAttributeList(null, 1, 0, ptr(sizeBuf));
  const attrList = new Uint8Array(Number(sizeBuf[0]) || 64);
  const cleanupPc = () => { try { k.CloseHandle(outRead); } catch { /* ignore */ } try { k.CloseHandle(inWrite); } catch { /* ignore */ } try { cp!.ConptyClosePseudoConsole(hpc); } catch { /* ignore */ } };
  if (!k.InitializeProcThreadAttributeList(ptr(attrList), 1, 0, ptr(sizeBuf))) { cleanupPc(); throw new Error(`InitializeProcThreadAttributeList ${k.GetLastError()}`); }
  if (!k.UpdateProcThreadAttribute(ptr(attrList), 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, 8, null, null)) {
    k.DeleteProcThreadAttributeList(ptr(attrList)); cleanupPc(); throw new Error(`UpdateProcThreadAttribute ${k.GetLastError()}`);
  }
  // STARTUPINFOEXW（x64：STARTUPINFOW 104 字节 + lpAttributeList 指针）
  const si = new Uint8Array(112);
  const dv = new DataView(si.buffer);
  dv.setUint32(0, 112, true);
  dv.setUint32(60, STARTF_USESTDHANDLES, true); // 标准句柄留空：不继承宿主自己的控制台句柄，只连伪终端
  dv.setBigUint64(104, BigInt(ptr(attrList)), true);
  const pi = new Uint8Array(24);
  const cmdLine = wstr(cmd.map(quoteWinArg).join(" "));
  const envB = envBlock(opts.env);
  const cwdB = wstr(opts.cwd);
  const ok = k.CreateProcessW(null, ptr(cmdLine), null, null, 0, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, ptr(envB), ptr(cwdB), ptr(si), ptr(pi));
  const createErr = ok ? 0 : k.GetLastError();
  k.DeleteProcThreadAttributeList(ptr(attrList));
  if (!ok) { cleanupPc(); throw new Error(`CreateProcessW failed ${createErr}: ${cmd[0] ?? ""}`); }
  const piv = new DataView(pi.buffer);
  const hProcess = Number(piv.getBigUint64(0, true)) as unknown as Pointer;
  const hThread = Number(piv.getBigUint64(8, true)) as unknown as Pointer;
  const pid = piv.getUint32(16, true);
  k.CloseHandle(hThread);
  // 最后一个客户端退出后伪终端自行结束，输出管道 EOF
  try { cp.ConptyReleasePseudoConsole(hpc); } catch { /* 旧版没有此函数 */ }

  const dataCbs: Array<(s: string) => void> = [];
  const exitCbs: Array<(code: number) => void> = [];
  const decoder = new TextDecoder();
  const rbuf = new Uint8Array(64 * 1024);
  const n32 = new Uint32Array(1);
  const avail = new Uint32Array(1);
  const code32 = new Uint32Array(1);
  let outOpen = true;
  let pcOpen = true;
  let inOpen = true;
  let exited = false;
  let exitCode = 0;
  let procExitedAt = 0;
  let killed = false;
  let pumpTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (s: string) => { if (s) for (const cb of [...dataCbs]) { try { cb(s); } catch { /* ignore */ } } };
  const closeOut = () => { if (outOpen) { outOpen = false; try { k.CloseHandle(outRead); } catch { /* ignore */ } } };
  const closePc = () => {
    closeOut(); // 先关读端，Close 不会因对方写满管道而阻塞
    if (pcOpen) { pcOpen = false; try { cp!.ConptyClosePseudoConsole(hpc); } catch { /* ignore */ } }
    if (inOpen) { inOpen = false; try { k.CloseHandle(inWrite); } catch { /* ignore */ } }
  };
  const finish = () => {
    if (exited) return;
    exited = true;
    if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null; }
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    emit(decoder.decode());
    closePc();
    try { k.CloseHandle(hProcess); } catch { /* ignore */ }
    for (const cb of [...exitCbs]) { try { cb(exitCode); } catch { /* ignore */ } }
  };
  const pump = () => {
    pumpTimer = null;
    if (exited) return;
    let got = 0;
    let eof = !outOpen;
    for (let i = 0; i < 32 && outOpen; i++) {
      if (!k.PeekNamedPipe(outRead, null, 0, null, ptr(avail), null)) { eof = true; break; }
      if (avail[0] === 0) break;
      if (!k.ReadFile(outRead, ptr(rbuf), Math.min(avail[0]!, rbuf.length), ptr(n32), null)) { eof = true; break; }
      const n = n32[0]!;
      if (n > 0) { got += n; emit(decoder.decode(rbuf.subarray(0, n), { stream: true })); }
    }
    if (eof) closeOut();
    // 进程是否结束（WaitForSingleObject 0 = 已结束）
    if (!procExitedAt && k.WaitForSingleObject(hProcess, 0) !== STILL_RUNNING_TIMEOUT) {
      procExitedAt = Date.now();
      exitCode = k.GetExitCodeProcess(hProcess, ptr(code32)) ? code32[0]! : 1;
    }
    // 进程已结束：读到 EOF 或最多再等 500ms 收尾输出
    if (procExitedAt && (!outOpen || Date.now() - procExitedAt > 500)) { finish(); return; }
    pumpTimer = setTimeout(pump, got > 0 ? 0 : 8);
  };
  pumpTimer = setTimeout(pump, 0);

  const enc = new TextEncoder();
  return {
    pid,
    write(d: string | Uint8Array): void {
      if (exited || !inOpen) return;
      const bytes = typeof d === "string" ? enc.encode(d) : d;
      let off = 0;
      while (off < bytes.length) {
        const chunk = bytes.subarray(off, Math.min(bytes.length, off + 32 * 1024));
        if (!k.WriteFile(inWrite, ptr(chunk), chunk.length, ptr(n32), null)) return;
        off += n32[0]! || chunk.length;
      }
    },
    resize(c: number, r: number): void {
      if (exited || !pcOpen) return;
      try { cp!.ConptyResizePseudoConsole(hpc, coord(c, r)); } catch { /* ignore */ }
    },
    kill(): void {
      if (exited || killed) return;
      killed = true;
      // 关闭伪终端：所有挂在该控制台上的进程收到 CTRL_CLOSE；1 秒后仍在则结束整棵进程树
      closePc();
      killTimer = setTimeout(() => {
        killTimer = null;
        if (exited) return;
        try { runHidden(["taskkill", "/PID", String(pid), "/T", "/F"]); } catch { /* ignore */ }
        try { k.TerminateProcess(hProcess, 1); } catch { /* ignore */ }
      }, 1000);
      (killTimer as unknown as { unref?: () => void }).unref?.();
    },
    onData(cb: (s: string) => void): void { dataCbs.push(cb); },
    onExit(cb: (code: number) => void): void {
      if (exited) { try { cb(exitCode); } catch { /* ignore */ } return; }
      exitCbs.push(cb);
    },
  };
}
