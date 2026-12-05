import { Terminal } from "@xterm/headless";
import type { IMarker } from "@xterm/headless";
import type { TerminalCell, TerminalFrame } from "@claudedock/shared";

type View = { frameId: number; lines: string[]; grid: string; metadata: string; reading: boolean; marker?: IMarker };
type MouseService = {
  activeProtocol: string;
  activeEncoding: string;
  triggerMouseEvent: (event: Record<string, number | boolean>) => boolean;
};

const palette = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
const hexadecimal = (value: number) => `#${value.toString(16).padStart(6, "0")}`;

function paletteColor(value: number): string {
  if (value < 16) return palette[value] ?? "#e8eaed";
  if (value >= 232) {
    const component = 8 + (value - 232) * 10;
    return hexadecimal(component * 0x10101);
  }
  const index = value - 16;
  const components = [Math.floor(index / 36), Math.floor(index / 6) % 6, index % 6].map((c) => (c === 0 ? 0 : 55 + c * 40));
  return hexadecimal((components[0]! << 16) + (components[1]! << 8) + components[2]!);
}

/** 屏幕模型：@xterm/headless（scrollback 10000），按 §5.5 输出 TerminalFrame。移植自旧项目 screen-model.ts。 */
export class ScreenModel {
  readonly epoch = crypto.randomUUID();
  private term: Terminal;
  private pending: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private failed = false;
  private reportingMouse = false;
  private mouseData: string | Buffer | null = null;
  private views = new Map<string, View>();
  private frameSequence = 0;
  private curCols: number;
  private curRows: number;

  constructor(cols: number, rows: number, private conpty = process.platform === "win32") {
    this.curCols = cols;
    this.curRows = rows;
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 10000 });
    this.term.onData((data) => { if (this.reportingMouse) this.mouseData = data; });
    this.term.onBinary((data) => { if (this.reportingMouse) this.mouseData = Buffer.from(data, "latin1"); });
  }

  get available(): boolean { return !this.failed; }
  get viewCount(): number { return this.views.size; }
  get cols(): number { return this.curCols; }
  get rows(): number { return this.curRows; }
  get applicationCursorKeys(): boolean { try { return this.term.modes.applicationCursorKeysMode; } catch { return false; } }
  get bracketedPaste(): boolean { try { return this.term.modes.bracketedPasteMode; } catch { return false; } }
  get isAlternateBuffer(): boolean { try { return this.term.buffer.active.type === "alternate"; } catch { return false; } }

  push(data: string): void {
    if (!this.available) return;
    const bytes = Buffer.byteLength(data);
    this.queuedBytes += bytes;
    if (this.queuedBytes > 4 * 1024 * 1024) { this.failed = true; return; }
    this.pending = this.pending.then(() => new Promise<void>((resolve) => {
      if (!this.available) { resolve(); return; }
      try { this.term.write(data, resolve); } catch { this.failed = true; resolve(); }
    })).catch(() => { this.failed = true; }).finally(() => { this.queuedBytes -= bytes; });
  }

  resize(cols: number, rows: number): void {
    this.pending = this.pending.then(() => {
      this.curCols = cols;
      this.curRows = rows;
      try { this.term.resize(cols, rows); } catch { /* ignore */ }
      // 尺寸变化后强制全帧
      for (const v of this.views.values()) { v.grid = ""; }
    }).catch(() => { this.failed = true; });
  }

  async flush(): Promise<void> { await this.pending; }

  open(viewId: string): void {
    if (!this.views.has(viewId)) {
      if (this.views.size >= 16) throw new Error("观看终端的连接过多");
      this.views.set(viewId, { frameId: 0, lines: [], grid: "", metadata: "", reading: false });
    }
  }
  close(viewId: string): void {
    this.views.get(viewId)?.marker?.dispose();
    this.views.delete(viewId);
  }
  closeAll(): void { for (const id of [...this.views.keys()]) this.close(id); }
  resetView(viewId: string): void {
    const view = this.views.get(viewId);
    if (view) { view.lines = []; view.grid = ""; view.metadata = ""; }
  }
  latest(viewId: string): void {
    const view = this.views.get(viewId);
    if (!view) return;
    view.marker?.dispose();
    view.marker = undefined;
    view.reading = false;
  }
  hasView(viewId: string): boolean { return this.views.has(viewId); }

  /** 当前可见屏幕纯文本（供启动提示检测） */
  visibleText(): string {
    try {
      const buf = this.term.buffer.active;
      const out: string[] = [];
      for (let r = 0; r < this.term.rows; r++) {
        const line = buf.getLine(buf.baseY + r);
        out.push(line ? line.translateToString(true) : "");
      }
      return out.join("\n");
    } catch { return ""; }
  }

  /**
   * 供 IM 通用 TUI 卡片使用的只读屏幕快照：
   * 若某行在终端里靠反色或独立背景色高亮（无 ❯ 符号），自动在行首补一个 "▸ "，
   * 使仅靠颜色标示选中项的任意终端界面在纯文本聊天里也能清晰看到当前光标位置。
   */
  snapshotText(): string {
    try {
      const buf = this.term.buffer.active;
      const rowsInfo: Array<{ text: string; highlighted: boolean }> = [];
      let highlightedCount = 0;
      for (let r = 0; r < this.term.rows; r++) {
        const line = buf.getLine(buf.baseY + r);
        const text = line ? line.translateToString(true) : "";
        let nonSpace = 0;
        let styled = 0;
        if (line && text.trim().length > 0) {
          for (let c = 0; c < this.term.cols; c++) {
            const cell = line.getCell(c);
            if (!cell || cell.getWidth() === 0) continue;
            const ch = cell.getChars();
            if (!ch || ch === " ") continue;
            nonSpace++;
            if (cell.isInverse() || !cell.isBgDefault()) styled++;
          }
        }
        const highlighted = nonSpace > 0 && styled / nonSpace >= 0.6;
        if (highlighted) highlightedCount++;
        rowsInfo.push({ text, highlighted });
      }
      // 只有少数行（如 1~4 行选中条/标签页）有反色/背景高亮时才加指示符，避免整屏带背景色时每行都加
      const markHighlight = highlightedCount > 0 && highlightedCount <= 4;
      return rowsInfo.map(({ text, highlighted }) => {
        if (!markHighlight || !highlighted) return text;
        if (/^\s*[❯▸▶>●]/.test(text)) return text;
        return `▸ ${text.replace(/^\s{0,2}/, "")}`;
      }).join("\n");
    } catch {
      return this.visibleText();
    }
  }

  private mouseService(): MouseService | null {
    const terminal = this.term as unknown as { _core?: { coreMouseService?: MouseService } };
    const mouse = terminal?._core?.coreMouseService;
    return mouse && typeof mouse.triggerMouseEvent === "function" ? mouse : null;
  }
  private readingTop(view: View): number {
    const buffer = this.term.buffer.normal;
    if (!view.reading) return buffer.baseY;
    if (!view.marker || view.marker.isDisposed) {
      view.marker = this.term.registerMarker(-buffer.baseY - buffer.cursorY);
    }
    return Math.max(0, Math.min(buffer.baseY, view.marker?.line ?? 0));
  }
  scrollMode(): "history" | "application" | "none" {
    try {
      if (this.term.buffer.active.type === "normal") return "history";
      const mouse = this.mouseService();
      if (mouse && ["VT200", "DRAG", "ANY"].includes(mouse.activeProtocol)) {
        return mouse.activeEncoding === "SGR" || (!this.conpty && mouse.activeEncoding === "DEFAULT") ? "application" : "none";
      }
    } catch { /* ignore */ }
    return "none";
  }

  /** terminal.scroll 语义与旧项目一致：普通屏翻 PC 历史；备用屏转 SGR 滚轮（inputs 需由调用方写入 PTY） */
  async scroll(viewId: string, lines: number, col = 1, row = 1, allowInput = true): Promise<{ code: string; message: string; inputs: Array<string | Buffer> }> {
    await this.flush();
    if (!this.available) return { code: "model_unavailable", message: "PC 终端模型不可用", inputs: [] };
    const view = this.views.get(viewId);
    if (!view) return { code: "view_closed", message: "终端视口已关闭", inputs: [] };
    const mode = this.scrollMode();
    if (mode === "none") return { code: "scroll_unsupported", message: "当前应用界面未提供受支持的滚轮入口", inputs: [] };
    if (mode === "application") {
      if (!allowInput) return { code: "no_control", message: "应用内部翻阅需要控制权", inputs: [] };
      const mouse = this.mouseService()!;
      const inputs: Array<string | Buffer> = [];
      this.reportingMouse = true;
      try {
        for (let step = 0; step < Math.abs(lines); step++) {
          this.mouseData = null;
          mouse.triggerMouseEvent({ col: Math.min(this.curCols - 1, Math.max(0, col - 1)), row: Math.min(this.curRows - 1, Math.max(0, row - 1)), x: 0, y: 0, button: 4, action: lines < 0 ? 0 : 1, ctrl: false, alt: false, shift: false });
          if (this.mouseData !== null) inputs.push(this.mouseData);
        }
      } finally { this.reportingMouse = false; }
      return inputs.length ? { code: "input_written", message: "滚轮输入已写入，等待应用重绘", inputs } : { code: "scroll_unsupported", message: "当前鼠标编码无法报告该坐标", inputs: [] };
    }
    const buffer = this.term.buffer.normal;
    const current = this.readingTop(view);
    const top = Math.max(0, Math.min(buffer.baseY, current + lines));
    this.latest(viewId);
    if (top < buffer.baseY) {
      view.marker = this.term.registerMarker(top - buffer.baseY - buffer.cursorY);
      view.reading = true;
    }
    return { code: "viewport_updated", message: top === 0 && lines < 0 ? "已到 PC 最早保留内容" : "PC 阅读视口已更新", inputs: [] };
  }

  async capture(sessionId: string, viewId: string, force = false): Promise<TerminalFrame | null> {
    await this.flush();
    if (!this.available) throw new Error("PC 终端模型不可用");
    if (this.curCols > 400 || this.curRows > 200) throw new Error("PC 终端网格超过 400×200 的显示上限");
    const view = this.views.get(viewId);
    if (!view) return null;
    const terminal = this.term;
    const buffer = terminal.buffer.active;
    const top = buffer.type === "normal" ? this.readingTop(view) : buffer.baseY;
    const grid = `${terminal.cols}:${terminal.rows}:${buffer.type}`;
    const full = force || view.grid !== grid || view.frameId === 0;
    const serialized: string[] = [];
    const lines: TerminalFrame["lines"] = [];
    for (let row = 0; row < terminal.rows; row++) {
      const source = buffer.getLine(top + row);
      const cells: TerminalCell[] = [];
      for (let col = 0; col < terminal.cols; col++) {
        const cell = source?.getCell(col);
        const rawWidth = cell?.getWidth() ?? 1;
        if (rawWidth === 0) continue;
        // 宽字符落在最后一列时只计剩余列数，保证一行宽度不超过 cols（帧格式校验要求，P18-S11）
        const width = Math.min(rawWidth, terminal.cols - col);
        const foreground = cell?.isFgRGB() ? hexadecimal(cell.getFgColor()) : cell?.isFgPalette() ? paletteColor(cell.getFgColor()) : "#e8eaed";
        const background = cell?.isBgRGB() ? hexadecimal(cell.getBgColor()) : cell?.isBgPalette() ? paletteColor(cell.getBgColor()) : "#090c12";
        const flags = cell ? (cell.isBold() ? 1 : 0) | (cell.isItalic() ? 2 : 0) | (cell.isDim() ? 4 : 0) | (cell.isUnderline() ? 8 : 0) | (cell.isInverse() ? 16 : 0) | (cell.isInvisible() ? 32 : 0) | (cell.isStrikethrough() ? 64 : 0) : 0;
        const text = cell?.getChars() || " ";
        const previous = cells[cells.length - 1];
        if (text === " " && previous?.[0] === "" && previous[1] === foreground && previous[2] === background && previous[3] === flags) previous[4] += width;
        else cells.push([text === " " ? "" : text, foreground, background, flags, width]);
      }
      const value = JSON.stringify(cells);
      serialized.push(value);
      if (full || value !== view.lines[row]) lines.push({ row, cells });
    }
    let cursorVisible = false;
    try {
      cursorVisible = top === buffer.baseY && !(terminal as unknown as { _core: { coreService: { isCursorHidden: boolean } } })._core.coreService.isCursorHidden;
    } catch { cursorVisible = top === buffer.baseY; }
    const metadata = `${top}:${buffer.baseY}:${buffer.cursorX}:${buffer.cursorY}:${cursorVisible}:${this.scrollMode()}:${view.reading}:${this.applicationCursorKeys}:${this.bracketedPaste}`;
    if (!full && !lines.length && view.metadata === metadata) return null;
    const frame: TerminalFrame = {
      type: "terminal.frame", sessionId, viewId, epoch: this.epoch,
      frameId: ++this.frameSequence, baseFrameId: full ? 0 : view.frameId,
      cols: terminal.cols, rows: terminal.rows, buffer: buffer.type, scrollMode: this.scrollMode(),
      viewportY: top, historyRows: buffer.baseY, reading: buffer.type === "normal" && view.reading,
      applicationCursorKeys: this.applicationCursorKeys, bracketedPaste: this.bracketedPaste,
      cursor: { x: buffer.cursorX, y: buffer.baseY + buffer.cursorY - top, visible: cursorVisible },
      lines,
    };
    if (Buffer.byteLength(JSON.stringify(frame)) > 1024 * 1024) throw new Error("当前视口超过 1 MiB 显示预算");
    view.lines = serialized;
    view.grid = grid;
    view.metadata = metadata;
    view.frameId = frame.frameId;
    return frame;
  }

  dispose(): void {
    this.closeAll();
    this.failed = true;
    try { this.term.dispose(); } catch { /* ignore */ }
  }
}

export function frameText(frame: TerminalFrame): string {
  return frame.lines.map((l) => l.cells.map((c) => c[0] || " ".repeat(c[4])).join("")).join("\n");
}
