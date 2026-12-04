/**
 * Strip DECSET 9001 (win32-input-mode) from a VT stream mirrored to the host
 * terminal. Stateful so a CSI sequence split across PTY chunks is not leaked.
 * 移植自旧项目 src/worker/src/runtime/pty/mirror-filter.ts（整体移植）。
 */

const TAIL_MAX = 16;
const TAIL_FLUSH_MS = 16;
const INCOMPLETE_CSI_PRIV = /\x1b(?:\[(?:\?[0-9;]*)?)?$/;
const DECSET = /\x1b\[\?([0-9;]*)([hl])/g;

export function stripDecset9001(
  s: string,
  onCombined?: (seq: string) => void
): string {
  return s.replace(DECSET, (full, params: string, hl: string) => {
    const parts = params.split(";").filter((p) => p !== "");
    if (!parts.includes("9001")) return full;
    const rest = parts.filter((p) => p !== "9001");
    if (rest.length > 0) onCombined?.(full);
    return rest.length === 0 ? "" : `\x1b[?${rest.join(";")}${hl}`;
  });
}

export class Mirror9001Filter {
  private tail = "";
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly write: (s: string) => void,
    private readonly onCombined?: (seq: string) => void
  ) {}

  push(chunk: string): void {
    this.clearTimer();
    let s = this.tail + chunk;
    this.tail = "";
    const m = s.match(INCOMPLETE_CSI_PRIV);
    if (m && m[0].length <= TAIL_MAX) {
      this.tail = m[0];
      s = s.slice(0, -m[0].length);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.tail) {
          this.write(this.tail);
          this.tail = "";
        }
      }, TAIL_FLUSH_MS);
    }
    s = stripDecset9001(s, this.onCombined);
    if (s) this.write(s);
  }

  flush(): void {
    this.clearTimer();
    if (this.tail) {
      this.write(this.tail);
      this.tail = "";
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
