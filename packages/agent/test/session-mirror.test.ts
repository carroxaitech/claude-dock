import { test, expect } from "bun:test";
import { ConsoleMirror, initialPtySize, isTerminalAutoReply } from "../src/session/console-mirror";
import { Mirror9001Filter, stripDecset9001 } from "../src/session/mirror-filter";
import type { PtyProcess } from "../src/session/pty";

class FakePty implements PtyProcess {
  pid = 4242;
  writes: string[] = [];
  resizes: { c: number; r: number }[] = [];
  killed = false;
  private dataCb: ((s: string) => void) | null = null;
  write(d: string | Uint8Array): void { this.writes.push(typeof d === "string" ? d : new TextDecoder().decode(d)); }
  resize(c: number, r: number): void { this.resizes.push({ c, r }); }
  kill(): void { this.killed = true; }
  onData(cb: (s: string) => void): void { this.dataCb = cb; }
  onExit(_cb: (code: number) => void): void { /* never */ }
  emit(s: string): void { this.dataCb?.(s); }
}
class FakeStdin {
  raw: boolean | null = null;
  private cb: ((d: string | Uint8Array) => void) | null = null;
  on(_e: "data", cb: (d: string | Uint8Array) => void): void { this.cb = cb; }
  setRawMode(v: boolean): void { this.raw = v; }
  emit(d: string): void { this.cb?.(d); }
}
class FakeStdout {
  out: string[] = [];
  columns = 100; rows = 30;
  private rc: (() => void) | null = null;
  write(s: string): boolean { this.out.push(s); return true; }
  on(_e: "resize", cb: () => void): void { this.rc = cb; }
  fireResize(): void { this.rc?.(); }
}

function setup(opts: { narrow?: boolean; onExitNarrow?: (s: { cols: number; rows: number }) => void } = {}) {
  const pty = new FakePty();
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const outputs: string[] = [];
  const mirror = new ConsoleMirror({
    pty, stdin: stdin as never, stdout: stdout as never,
    onOutput: (c) => outputs.push(c), debounceMs: 300,
    getWindowSize: () => ({ cols: stdout.columns, rows: stdout.rows }),
    isNarrow: () => opts.narrow ?? false,
    onExitNarrow: opts.onExitNarrow,
  });
  mirror.start();
  return { pty, stdin, stdout, mirror, outputs };
}

test("stdin 转发且更新 lastPcKeyAt；自动应答转发但不更新", () => {
  const { pty, stdin, mirror } = setup();
  const before = mirror.lastPcKeyAt;
  stdin.emit("hello\r");
  expect(pty.writes).toEqual(["hello\r"]);
  expect(mirror.lastPcKeyAt).toBeGreaterThanOrEqual(before);
  expect(mirror.lastPcKeyAt).toBeGreaterThan(0);
  const at = mirror.lastPcKeyAt;
  stdin.emit("\x1b[?1;2c");
  expect(pty.writes).toEqual(["hello\r", "\x1b[?1;2c"]);
  expect(mirror.lastPcKeyAt).toBe(at);
  stdin.emit("\x03");
  expect(pty.writes.at(-1)).toBe("\x03");
  expect(mirror.lastPcKeyAt).toBeGreaterThanOrEqual(at);
});

test("伪终端输出写 stdout 并调用 onOutput；9001 被剥离", () => {
  const { pty, stdout, outputs } = setup();
  pty.emit("abc\x1b[?9001hdef");
  expect(outputs).toEqual(["abc\x1b[?9001hdef"]);
  expect(stdout.out.join("")).toBe("abcdef");
  expect(stripDecset9001("\x1b[?25;9001l")).toBe("\x1b[?25l");
  let flushed = "";
  const f = new Mirror9001Filter((s) => { flushed += s; });
  f.push("x\x1b[?9001");
  f.push("h y");
  expect(flushed).toBe("x y");
});

test("窗口尺寸去抖 300ms 后调整伪终端；窄屏时请求退出窄屏", async () => {
  const { pty, stdout, mirror } = setup();
  stdout.columns = 60; stdout.rows = 20;
  stdout.fireResize();
  expect(pty.resizes).toHaveLength(0);
  await Bun.sleep(350);
  expect(pty.resizes).toEqual([{ c: 60, r: 20 }]);
  expect(mirror.windowSize).toEqual({ cols: 60, rows: 20 });
  // 连续变化只取最后一次
  stdout.columns = 70; stdout.rows = 22; stdout.fireResize();
  stdout.columns = 66; stdout.rows = 21; stdout.fireResize();
  await Bun.sleep(350);
  expect(pty.resizes).toEqual([{ c: 60, r: 20 }, { c: 66, r: 21 }]);
});

test("窄屏模式下窗口变化不 resize 伪终端而触发 onExitNarrow", async () => {
  const exits: { cols: number; rows: number }[] = [];
  const { pty, stdout } = setup({ narrow: true, onExitNarrow: (s) => exits.push(s) });
  stdout.columns = 90; stdout.rows = 28; stdout.fireResize();
  await Bun.sleep(350);
  expect(pty.resizes).toHaveLength(0);
  expect(exits).toEqual([{ cols: 90, rows: 28 }]);
});

test("initialPtySize 与自动应答判定", () => {
  expect(initialPtySize(null)).toEqual({ cols: 120, rows: 40 });
  expect(initialPtySize({ cols: 5, rows: 2 })).toEqual({ cols: 20, rows: 10 });
  expect(initialPtySize({ cols: 80, rows: 24 })).toEqual({ cols: 80, rows: 24 });
  expect(isTerminalAutoReply("\x1b[?1;2c")).toBe(true);
  expect(isTerminalAutoReply("\x1b[I")).toBe(true);
  expect(isTerminalAutoReply("\x1b[10;5R")).toBe(true);
  expect(isTerminalAutoReply("\x1b]0;title\x07")).toBe(true);
  expect(isTerminalAutoReply("a")).toBe(false);
  expect(isTerminalAutoReply("\x1b[A")).toBe(false);
});
