import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

export interface AssistantText { messageId: string; text: string }
export interface CommandRecord { name: string; args?: string; output?: string }
/** 思考摘要（thinking 内容块；key 区分同一消息中的多段） */
export interface ThinkingText { key: string; messageId: string; text: string }
/** order：文字与思考摘要按文件中的先后（索引分别指向 assistantTexts / thinking），用于正确排序 */
export interface JsonlReadResult { assistantTexts: AssistantText[]; commands: CommandRecord[]; thinking: ThinkingText[]; order: Array<{ kind: "text" | "thinking"; index: number }> }
export interface HistoryItem { kind: "user" | "assistant"; text: string; messageId?: string }

function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }

export function parseCommandContent(content: string): CommandRecord | null {
  const nameM = content.match(/<command-name>([^<]*)<\/command-name>/);
  if (!nameM) return null;
  const argsM = content.match(/<command-args>([\s\S]*?)<\/command-args>/);
  const outM = content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  return { name: nameM[1]!.trim(), ...(argsM && argsM[1]!.trim() ? { args: argsM[1]!.trim() } : {}), ...(outM ? { output: outM[1]! } : {}) };
}

export class JsonlReader {
  readonly path: string;
  private offset = 0;
  /** 不完整的最后一行，以字节保存 */
  private partial: Buffer = Buffer.alloc(0);
  parseErrors = 0;
  /** 最近一次读取的字节数（只读新增部分，P17-S4） */
  lastReadBytes = 0;
  /** Claude 原生写入的会话摘要/自定义标题（与 /resume 显示一致） */
  sessionSummary: string | undefined;
  private emittedThinking = new Set<string>();
  private emitted = new Map<string, string>();
  private commandCount = 0;
  constructor(path: string) { this.path = path; }
  get currentOffset(): number { return this.offset; }
  reset(): void { this.offset = 0; this.partial = Buffer.alloc(0); this.emitted.clear(); }

  readNew(): JsonlReadResult {
    const out: JsonlReadResult = { assistantTexts: [], commands: [], thinking: [], order: [] };
    this.lastReadBytes = 0;
    if (!this.path || !existsSync(this.path)) return out;
    let chunk: Buffer;
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return out; }
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) { this.offset = 0; this.partial = Buffer.alloc(0); this.emitted.clear(); }
      if (size === this.offset) return out;
      // 只读新增字节（P17-S4）
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, this.offset + got);
        if (n <= 0) break;
        got += n;
      }
      this.offset += got;
      this.lastReadBytes = got;
      chunk = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, got)]) : buf.subarray(0, got);
    } catch { return out; } finally { try { closeSync(fd); } catch { /* ignore */ } }
    // 按换行字节切分；最后一段不完整时以字节形式留到下次，避免多字节字符被截断
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) { lines.push(chunk.subarray(start, i).toString("utf8")); start = i + 1; }
    }
    this.partial = Buffer.from(chunk.subarray(start));
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { this.parseErrors++; continue; }
      if (!isRec(obj)) continue;
      if (obj.type === "summary" && typeof obj.summary === "string" && obj.summary.trim()) {
        this.sessionSummary = obj.summary.trim();
        continue;
      }
      if (obj.type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
        this.sessionSummary = obj.customTitle.trim();
        continue;
      }
      if (obj.isSidechain === true) continue;
      if (obj.type === "assistant") {
        const msg = isRec(obj.message) ? obj.message : null;
        if (!msg) continue;
        const mid = typeof msg.id === "string" && msg.id ? msg.id : (typeof obj.uuid === "string" ? obj.uuid : "");
        if (!mid) continue;
        const content = Array.isArray(msg.content) ? msg.content : [];
        // P18-S11：思考摘要（命令行版以"… · summary"显示）。每个 JSONL 行是一个内容块，用 uuid / apiBlockIndex 区分
        content.forEach((c, idx) => {
          if (!isRec(c) || c.type !== "thinking" || typeof c.thinking !== "string" || !c.thinking.trim()) return;
          const key = `${mid}:${typeof obj.apiBlockIndex === "number" ? obj.apiBlockIndex : (typeof obj.uuid === "string" ? obj.uuid : "")}:${idx}`;
          if (this.emittedThinking.has(key)) return;
          this.emittedThinking.add(key);
          out.order.push({ kind: "thinking", index: out.thinking.length });
          out.thinking.push({ key, messageId: mid, text: c.thinking.trim() });
        });
        const parts: string[] = [];
        for (const c of content) if (isRec(c) && c.type === "text" && typeof c.text === "string") parts.push(c.text);
        if (!parts.length) continue;
        const joined = parts.join("");
        const prev = this.emitted.get(mid);
        if (prev === joined) continue;
        // 同一 messageId 多行时拼接增量：若新文本以旧为前缀直接用新，否则拼接
        const full = prev === undefined ? joined : (joined.startsWith(prev) ? joined : prev + joined);
        this.emitted.set(mid, full);
        out.order.push({ kind: "text", index: out.assistantTexts.length });
        out.assistantTexts.push({ messageId: mid, text: full });
      } else if (obj.type === "user") {
        const msg = isRec(obj.message) ? obj.message : null;
        let contentStr = "";
        if (msg && typeof msg.content === "string") contentStr = msg.content;
        else if (typeof obj.content === "string") contentStr = obj.content;
        if (!contentStr || !contentStr.includes("<command-name>")) continue;
        const cmd = parseCommandContent(contentStr);
        if (cmd) { this.commandCount++; out.commands.push(cmd); }
      }
    }
    return out;
  }

  /** 从头回读历史（resume 回填用）：最近 limit 条 user/assistant 文字 */
  readHistory(limit = 50): HistoryItem[] {
    if (!this.path || !existsSync(this.path)) return [];
    let raw = "";
    try { raw = readFileSync(this.path, "utf8"); } catch { return []; }
    const items: HistoryItem[] = [];
    const seenMsg = new Set<string>();
    for (const line of raw.split("\n")) {
      const t = line.trim(); if (!t) continue;
      let obj: unknown; try { obj = JSON.parse(t); } catch { continue; }
      if (!isRec(obj)) continue;
      if (obj.type === "summary" && typeof obj.summary === "string" && obj.summary.trim()) {
        this.sessionSummary = obj.summary.trim();
        continue;
      }
      if (obj.type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
        this.sessionSummary = obj.customTitle.trim();
        continue;
      }
      if (obj.isSidechain === true) continue;
      if (obj.type === "assistant") {
        const msg = isRec(obj.message) ? obj.message : null; if (!msg) continue;
        const mid = typeof msg.id === "string" ? msg.id : "";
        const content = Array.isArray(msg.content) ? msg.content : [];
        const txt = content.filter((c): c is Record<string, unknown> => isRec(c) && c.type === "text").map((c) => String(c.text ?? "")).join("");
        if (!txt || (mid && seenMsg.has(mid))) continue;
        if (mid) seenMsg.add(mid);
        items.push({ kind: "assistant", text: txt, ...(mid ? { messageId: mid } : {}) });
      } else if (obj.type === "user") {
        const msg = isRec(obj.message) ? obj.message : null;
        let s = "";
        if (msg && typeof msg.content === "string") s = msg.content;
        if (!s || s.includes("<command-name>")) continue;
        items.push({ kind: "user", text: s });
      }
    }
    return items.slice(-limit);
  }
}
export const JSONL_RETRY_DELAYS = [150, 500, 1500] as const;
