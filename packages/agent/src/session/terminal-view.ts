import type { AgentMsg } from "@claudedock/shared";
import type { ScreenModel } from "./screen-model";

export interface TerminalViewOptions {
  sessionId: string;
  screen: ScreenModel;
  send: (to: string, msg: AgentMsg) => void;
  writePty: (data: string | Buffer) => void;
  resizePty: (cols: number, rows: number) => void;
  getWindowSize: () => { cols: number; rows: number };
  getLastPcKeyAt: () => number;
  narrowIdleSeconds?: number;
  pumpMs?: number;
  recheckMs?: number;
}

export type StartupEvent = "bypass_confirm" | "startup_prompt" | "trust_prompt";

/** 信任目录对话框（实测文字见 tmp/probes/p-debug-trust/screen-startup.txt，P17-S3） */
export const TRUST_PROMPT_RE = /trust this folder|one you trust|Accessing workspace/i;
/** 启动阶段的对话框特征：出现时不得把"屏幕有文字"当成启动完成 */
export const STARTUP_DIALOG_RE = /Bypass Permissions|trust this folder|one you trust|Accessing workspace|Enter to confirm/i;
export function detectStartupDialog(text: string): boolean { return STARTUP_DIALOG_RE.test(text); }

/** 终端面板管理：多浏览器视图、75ms 帧泵、窄屏模式、启动提示检测（P10-S1/S2） */
export class TerminalView {
  private opts: TerminalViewOptions;
  private screen: ScreenModel;
  private viewers = new Map<string, { cols: number; rows: number }>();
  private narrow = false;
  private pumpTimer: ReturnType<typeof setInterval> | null = null;
  private recheckTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setInterval> | null = null;
  private bypassNotified = false;
  private startupNotified = false;
  private disposed = false;
  private pumping = false;

  constructor(opts: TerminalViewOptions) {
    this.opts = opts;
    this.screen = opts.screen;
  }
  get isOpen(): boolean { return this.viewers.size > 0; }
  get isNarrow(): boolean { return this.narrow; }
  get viewerCount(): number { return this.viewers.size; }
  get size(): { cols: number; rows: number } {
    const last = [...this.viewers.values()].at(-1);
    if (this.narrow && last) return last;
    return this.opts.getWindowSize();
  }

  private sendStatus(to: string): void {
    const s = this.size;
    try { this.opts.send(to, { type: "terminal.status", v: 1, sessionId: this.opts.sessionId, open: this.isOpen, narrow: this.narrow, cols: s.cols, rows: s.rows }); } catch { /* ignore */ }
  }
  statusMsg(): Extract<AgentMsg, { type: "terminal.status" }> {
    const s = this.size;
    return { type: "terminal.status", v: 1, sessionId: this.opts.sessionId, open: this.isOpen, narrow: this.narrow, cols: s.cols, rows: s.rows };
  }

  private enterNarrow(cols: number, rows: number): void {
    this.narrow = true;
    this.opts.resizePty(cols, rows);
    this.screen.resize(cols, rows);
  }
  private exitNarrow(): void {
    if (!this.narrow) return;
    this.narrow = false;
    const w = this.opts.getWindowSize();
    this.opts.resizePty(w.cols, w.rows);
    this.screen.resize(w.cols, w.rows);
  }

  async open(browser: string, cols: number, rows: number): Promise<void> {
    this.screen.open(browser);
    this.viewers.set(browser, { cols, rows });
    const idleMs = Date.now() - this.opts.getLastPcKeyAt();
    const idleNeed = (this.opts.narrowIdleSeconds ?? 10) * 1000;
    if (idleMs >= idleNeed) this.enterNarrow(cols, rows);
    else if (this.narrow) {
      const last = [...this.viewers.values()].at(-1)!;
      this.enterNarrow(last.cols, last.rows);
    }
    this.sendStatus(browser);
    this.startPump();
    this.startRecheck();
    const frame = await this.screen.capture(this.opts.sessionId, browser, true).catch(() => null);
    if (frame) { try { this.opts.send(browser, { ...frame, v: 1 } as AgentMsg); } catch { /* ignore */ } }
  }

  close(browser: string, notify = true): void {
    if (!this.viewers.has(browser) && !this.screen.hasView(browser)) return;
    this.viewers.delete(browser);
    this.screen.close(browser);
    if (this.viewers.size === 0) {
      this.exitNarrow();
      this.stopPump();
      this.stopRecheck();
    }
    if (notify) this.sendStatus(browser);
    if (this.viewers.size > 0) this.sendStatus("*");
  }

  /** 浏览器连接 leave：等同关闭其面板 */
  presenceLeave(browser: string): void { this.close(browser, false); }

  async scroll(browser: string, epoch: string, deltaLines: number): Promise<{ ok: boolean; code?: string }> {
    if (epoch !== this.screen.epoch) return { ok: false, code: "invalid" };
    if (!this.viewers.has(browser)) return { ok: false, code: "not_found" };
    const s = this.size;
    const r = await this.screen.scroll(browser, deltaLines, Math.max(1, Math.floor(s.cols / 2)), Math.max(1, Math.floor(s.rows / 2)), true);
    for (const inp of r.inputs) this.opts.writePty(inp);
    if (r.code === "view_closed") return { ok: false, code: "not_found" };
    if (r.code === "model_unavailable" || r.code === "scroll_unsupported") return { ok: false, code: r.code };
    await this.pumpOnce();
    return { ok: true };
  }

  async refresh(browser: string): Promise<void> {
    if (!this.viewers.has(browser)) return;
    this.screen.resetView(browser);
    const frame = await this.screen.capture(this.opts.sessionId, browser, true).catch(() => null);
    if (frame) { try { this.opts.send(browser, { ...frame, v: 1 } as AgentMsg); } catch { /* ignore */ } }
  }

  /** 电脑有按键：窄屏立即退出 */
  notePcKey(): void {
    if (!this.narrow) return;
    this.exitNarrow();
    this.sendStatus("*");
  }
  /** 电脑窗口尺寸变化：窄屏退出（恢复由 exitNarrow 以最新窗口尺寸为准） */
  noteWindowResize(): void {
    if (!this.narrow) return;
    this.exitNarrow();
    this.sendStatus("*");
  }

  private startPump(): void {
    if (this.pumpTimer) return;
    this.pumpTimer = setInterval(() => { void this.pumpOnce(); }, this.opts.pumpMs ?? 75);
    (this.pumpTimer as unknown as { unref?: () => void }).unref?.();
  }
  private stopPump(): void { if (this.pumpTimer) { clearInterval(this.pumpTimer); this.pumpTimer = null; } }
  private startRecheck(): void {
    if (this.recheckTimer) return;
    this.recheckTimer = setInterval(() => {
      if (this.disposed || this.viewers.size === 0 || this.narrow) return;
      const idleMs = Date.now() - this.opts.getLastPcKeyAt();
      if (idleMs >= (this.opts.narrowIdleSeconds ?? 10) * 1000) {
        const last = [...this.viewers.values()].at(-1)!;
        this.enterNarrow(last.cols, last.rows);
        this.sendStatus("*");
      }
    }, this.opts.recheckMs ?? 5000);
    (this.recheckTimer as unknown as { unref?: () => void }).unref?.();
  }
  private stopRecheck(): void { if (this.recheckTimer) { clearInterval(this.recheckTimer); this.recheckTimer = null; } }

  async pumpOnce(): Promise<void> {
    if (this.pumping || this.viewers.size === 0) return;
    this.pumping = true;
    try {
      for (const browser of [...this.viewers.keys()]) {
        const frame = await this.screen.capture(this.opts.sessionId, browser, false).catch(() => null);
        if (frame) { try { this.opts.send(browser, { ...frame, v: 1 } as AgentMsg); } catch { /* ignore */ } }
      }
    } finally { this.pumping = false; }
  }

  /** 启动提示检测：starting 期间查 Bypass Permissions / 15s 停滞。命中回调由宿主插入 notice + push，不得代答 */
  startStartupWatch(getPhase: () => string, startedAt: number, onEvent: (ev: StartupEvent) => void): void {
    if (this.startupTimer) return;
    const check = () => {
      if (this.disposed) return;
      if (getPhase() !== "starting") { this.stopStartupWatch(); return; }
      try {
        const text = this.screen.visibleText();
        if (!this.bypassNotified && /Bypass Permissions/i.test(text)) {
          this.bypassNotified = true;
          onEvent("bypass_confirm");
          return;
        }
        // 信任目录对话框：立即提示（不必等 15 秒），由用户在电脑窗口或终端面板中选择
        if (!this.bypassNotified && !this.startupNotified && TRUST_PROMPT_RE.test(text)) {
          this.startupNotified = true;
          onEvent("trust_prompt");
          return;
        }
      } catch { /* ignore */ }
      if (!this.bypassNotified && !this.startupNotified && Date.now() - startedAt > 15000) {
        this.startupNotified = true;
        onEvent("startup_prompt");
      }
    };
    this.startupTimer = setInterval(check, 500);
    (this.startupTimer as unknown as { unref?: () => void }).unref?.();
  }
  stopStartupWatch(): void { if (this.startupTimer) { clearInterval(this.startupTimer); this.startupTimer = null; } }
  get startupNotifiedKind(): StartupEvent | null {
    if (this.bypassNotified) return "bypass_confirm";
    if (this.startupNotified) return "startup_prompt";
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.stopPump();
    this.stopRecheck();
    this.stopStartupWatch();
    try { this.screen.closeAll(); } catch { /* ignore */ }
    this.viewers.clear();
  }
}

export function detectBypass(text: string): boolean { return /Bypass Permissions/i.test(text); }
