import type { PtyProcess } from "./pty";
import { Mirror9001Filter } from "./mirror-filter";

export interface MirrorStdin {
  on(event: "data", cb: (d: string | Uint8Array) => void): unknown;
  setRawMode?: (raw: boolean) => void;
}
export interface MirrorStdout {
  write(s: string): unknown;
  columns?: number;
  rows?: number;
  on?: (event: "resize", cb: () => void) => unknown;
}
export interface WindowSize { cols: number; rows: number }

export interface ConsoleMirrorOptions {
  pty: PtyProcess;
  stdin: MirrorStdin;
  stdout: MirrorStdout;
  onOutput?: (chunk: string) => void;
  debounceMs?: number;
  getWindowSize?: () => WindowSize | null;
  isNarrow?: () => boolean;
  onExitNarrow?: (size: WindowSize) => void;
  onPcKey?: () => void;
}

/**
 * 终端自动应答（整块只由应答组成时不计为用户按键，仍照常转发）。
 * P18-S7：新版 ConPTY 会请求 DA1 与焦点通知，应答可能与其他应答粘在一起到达，因此按"去掉所有应答后为空"判断。
 */
const AUTO_REPLY_ANY = new RegExp([
  /\x1b\[[?>][\d;]*c/.source, // DA1 / DA2
  /\x1b\[[IO]/.source, // 焦点进入/离开
  /\x1b\[\d+;\d+R/.source, // 光标位置
  /\x1b\[\?[\d;]*\$y/.source, // DECRQM 模式应答
  /\x1b\[\?\d*u/.source, // 键盘协议查询应答
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.source, // OSC 应答（颜色等）
  /\x1bP[^\x1b]*\x1b\\/.source, // DCS 应答（XTVERSION 等）
  /\x1b\[<\d+;\d+;\d+[Mm]/.source, // SGR 鼠标报告：鼠标移动/滚轮不是"电脑正在打字"（新版 ConPTY 下鼠标可用）
].join("|"), "g");
export function isTerminalAutoReply(s: string): boolean {
  return !!s && s.replace(AUTO_REPLY_ANY, "") === "";
}

export function initialPtySize(size: WindowSize | null | undefined): WindowSize {
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return { cols: 120, rows: 40 };
  return { cols: Math.max(20, Math.floor(size.cols)), rows: Math.max(10, Math.floor(size.rows)) };
}

export class ConsoleMirror {
  lastPcKeyAt = 0;
  cols: number;
  rows: number;
  private pty: PtyProcess;
  private stdin: MirrorStdin;
  private stdout: MirrorStdout;
  private onOutput: (chunk: string) => void;
  private filter: Mirror9001Filter;
  private debounceMs: number;
  private getWindowSize: () => WindowSize | null;
  private isNarrowFn: () => boolean;
  private onExitNarrow?: (size: WindowSize) => void;
  private onPcKey?: () => void;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSize: WindowSize | null = null;
  private started = false;

  constructor(opts: ConsoleMirrorOptions) {
    this.pty = opts.pty;
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.onOutput = opts.onOutput ?? (() => {});
    this.debounceMs = opts.debounceMs ?? 300;
    this.getWindowSize = opts.getWindowSize ?? (() => {
      const c = this.stdout.columns;
      const r = this.stdout.rows;
      return typeof c === "number" && typeof r === "number" && c > 0 && r > 0 ? { cols: c, rows: r } : null;
    });
    this.isNarrowFn = opts.isNarrow ?? (() => false);
    this.onExitNarrow = opts.onExitNarrow;
    this.onPcKey = opts.onPcKey;
    const init = initialPtySize(this.getWindowSize());
    this.cols = init.cols;
    this.rows = init.rows;
    this.filter = new Mirror9001Filter((s) => {
      try { this.stdout.write(s); } catch { /* ignore */ }
    });
  }

  get windowSize(): WindowSize { return { cols: this.cols, rows: this.rows }; }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.stdin.setRawMode?.(true); } catch { /* 非 TTY 时忽略 */ }
    this.stdin.on("data", (d) => this.handlePcInput(d));
    this.pty.onData((s) => this.handlePtyOutput(s));
    if (this.stdout.on) {
      try {
        this.stdout.on("resize", () => {
          const size = this.getWindowSize();
          if (size) this.notifyWindowResize(size);
        });
      } catch { /* ignore */ }
    }
  }

  stop(): void {
    if (this.resizeTimer) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
    try { this.filter.flush(); } catch { /* ignore */ }
    try { this.stdin.setRawMode?.(false); } catch { /* ignore */ }
  }

  /** 电脑键盘输入（含 daemon.testPcInput 复用同一路径）：转发伪终端并更新 lastPcKeyAt */
  handlePcInput(d: string | Uint8Array): void {
    const s = typeof d === "string" ? d : new TextDecoder().decode(d);
    if (!s) return;
    if (!isTerminalAutoReply(s)) { this.lastPcKeyAt = Date.now(); try { this.onPcKey?.(); } catch { /* ignore */ } }
    this.pty.write(s);
  }

  handlePtyOutput(s: string): void {
    this.onOutput(s);
    this.filter.push(s);
  }

  /** 窗口尺寸变化：去抖后非窄屏调整伪终端，窄屏则请求退出窄屏 */
  notifyWindowResize(size: WindowSize): void {
    const norm = initialPtySize(size);
    // 记录窗口当前尺寸（窄屏恢复时以此为准）；窄屏判定用伪终端当前尺寸在执行时处理
    this.pendingSize = norm;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      const target = this.pendingSize;
      this.pendingSize = null;
      if (!target) return;
      this.cols = target.cols;
      this.rows = target.rows;
      if (this.isNarrowFn()) this.onExitNarrow?.(target);
      else this.pty.resize(target.cols, target.rows);
    }, this.debounceMs);
    (this.resizeTimer as unknown as { unref?: () => void }).unref?.();
  }
}
