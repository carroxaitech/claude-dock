/**
 * 原始按键读取与解析（P19-S5）。
 * 实测（编译后的 exe，conhost，原始模式）：↑ = ESC [ A，↓ = ESC [ B，单独的 ESC = Esc，回车 = 13，Backspace = 127，
 * 数字与字母为对应字符；同一次读取里多个按键可能连在一起（例如粘贴），逐个解析。
 */
export type KeyName = "up" | "down" | "left" | "right" | "enter" | "escape" | "backspace" | "ctrlc" | "char" | "other";
export interface Key { name: KeyName; ch?: string }

/** 把一次读取到的数据拆成按键序列 */
export function parseKeys(data: Uint8Array | string): Key[] {
  const s = typeof data === "string" ? data : new TextDecoder().decode(data);
  const out: Key[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\x1b") {
      const n = s[i + 1];
      if (n === "[" || n === "O") {
        // CSI / SS3：读到结束字节（@ 到 ~）为止
        let j = i + 2;
        while (j < s.length && !/[@-~]/.test(s[j]!)) j++;
        const final = s[j] ?? "";
        const map: Record<string, KeyName> = { A: "up", B: "down", C: "right", D: "left" };
        out.push({ name: map[final] ?? "other" });
        i = j + 1;
        continue;
      }
      out.push({ name: "escape" });
      i++;
      continue;
    }
    if (c === "\r") { out.push({ name: "enter" }); i += s[i + 1] === "\n" ? 2 : 1; continue; }
    if (c === "\n") { out.push({ name: "enter" }); i++; continue; }
    if (c === "\x7f" || c === "\b") { out.push({ name: "backspace" }); i++; continue; }
    if (c === "\x03") { out.push({ name: "ctrlc" }); i++; continue; }
    const code = c.codePointAt(0)!;
    if (code < 0x20) { out.push({ name: "other" }); i++; continue; }
    const ch = String.fromCodePoint(code);
    out.push({ name: "char", ch });
    i += ch.length;
  }
  return out;
}

export interface KeyReader {
  /** 下一个按键；输入结束时返回 null */
  next(): Promise<Key | null>;
  close(): void;
}

/** 由按键数组构造（测试用） */
export function keyReaderFromList(keys: (Key | string)[]): KeyReader {
  const queue: Key[] = [];
  for (const k of keys) { if (typeof k === "string") queue.push(...parseKeys(k)); else queue.push(k); }
  return { next: async () => queue.shift() ?? null, close: () => { queue.length = 0; } };
}

/** 标准输入的原始模式读取；stdin 不是终端时返回 null（调用方改用编号列表模式） */
export function createStdinKeyReader(): KeyReader | null {
  const stdin = process.stdin as NodeJS.ReadStream;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return null;
  try { stdin.setRawMode(true); } catch { return null; }
  const queue: Key[] = [];
  let waiter: ((k: Key | null) => void) | null = null;
  let ended = false;
  const onData = (b: Buffer) => {
    for (const k of parseKeys(b)) {
      if (waiter) { const w = waiter; waiter = null; w(k); } else queue.push(k);
    }
  };
  const onEnd = () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(null); } };
  stdin.on("data", onData);
  stdin.on("end", onEnd);
  stdin.resume();
  return {
    next: () => new Promise((resolve) => {
      const k = queue.shift();
      if (k) { resolve(k); return; }
      if (ended) { resolve(null); return; }
      waiter = resolve;
    }),
    close: () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      try { stdin.setRawMode(false); } catch { /* ignore */ }
      stdin.pause();
    },
  };
}

/** yy 原版的显示宽度算法：码位大于 255 的字符按 2 列 */
export function dispWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += (ch.codePointAt(0) ?? 0) > 255 ? 2 : 1;
  return w;
}
/** 按显示宽度截断（超出时以 ... 结尾；不用 …，它在原版宽度算法里算 2 列、实际常显示为 1 列，会让补齐错位） */
export function truncateWidth(s: string, max: number): string {
  if (max <= 0 || dispWidth(s) <= max) return s;
  let out = ""; let w = 0;
  for (const ch of s) {
    const cw = (ch.codePointAt(0) ?? 0) > 255 ? 2 : 1;
    if (w + cw > max - 3) break;
    out += ch; w += cw;
  }
  return out + "...";
}
