/**
 * 聊天通道桥（P19-S8，REQUIREMENTS R11 / D18）：在守护进程里扮演一个本机的"手机网页"（浏览器 id = im:<通道>）。
 * - 守护进程发给 "*" 或 im:<通道> 的 AgentMsg 交给 deliver()，转成聊天消息（选择卡片带按钮、最终回复、节流的进展）；
 * - 聊天里的文字和按钮转成 BrowserMsg（hello、session.open、input.text、input.keys、decision.respond）交给守护进程；
 * - 只接受绑定的那一个账号（/bind 一次性绑定码），其他人的消息不执行任何操作。
 * 复用宿主现有的同步与"先答者生效"逻辑：电脑、手机网页、聊天中先答的生效，其余端同步显示结果。
 */
import type { AgentMsg, ArtifactItem, Block, BrowserMsg, Decision, DecisionAnswer, SessionState, SessionSummary } from "@claudedock/shared";
import { log } from "../../log";
import type { FileService } from "../files/service";
import { formatBytes, formatUploadPrompt, type UploadedFileRef } from "../files/uploads";
import type { SessionInputSource } from "../registry";
import { consumeBindCode, loadChannelsState, type ChannelBinding } from "./store";
import { extractExitSummary, formatScreenSnapshot, screenReturnedToBaseline, screensDifferMeaningfully } from "./tui";
import { CHANNEL_LABEL, type ChannelName, type ChatButton, type ChatEvent, type ChatMessage, type ChatTransport } from "./types";

export interface BridgeOptions {
  home: string;
  transport: ChatTransport;
  sendToDaemon: (from: string, msg: BrowserMsg) => Promise<void> | void;
  deviceName: () => string;
  productName?: string;
  files?: FileService;
  /** 当聊天端激活某会话（进入会话自动接管、切换会话或发消息）时通知守护进程更新活跃来源 */
  onSessionActivated?: (sessionId: string, channel: ChannelName) => void;
  /** 进展消息两次编辑的最小间隔（默认 3000 ms） */
  progressIntervalMs?: number;
  /** 飞书进入会话自动补历史的防抖间隔（默认 3000 ms） */
  catchupDebounceMs?: number;
  /** 飞书空会话进窗自动展示快捷命令面板的冷却间隔（默认 10 分钟） */
  welcomeCooldownMs?: number;
  /** 通用斜杠命令观察终端变化的轮询间隔（默认 450 ms） */
  tuiPollMs?: number;
  /** 通用斜杠命令最长等待终端稳定的时长（默认 2200 ms） */
  tuiMaxWaitMs?: number;
  /** 终端卡片按键后等待重绘的时长（默认 350 ms） */
  tuiKeyDelayMs?: number;
  /** 终端卡片打开时收到普通文字自动发 Esc 后的等待时长（默认 250 ms） */
  tuiAutoEscDelayMs?: number;
  now?: () => number;
}

type TuiKeyAction = "up" | "down" | "left" | "right" | "tab" | "enter" | "esc" | "refresh";

type QuickCmd = "list" | "new" | "files" | "screen" | "esc" | "help";

type ButtonAction =
  | { t: "session"; sessionId: string }
  | { t: "open"; cwd: string }
  | { t: "file"; path: string }
  | { t: "cmd"; cmd: QuickCmd }
  | { t: "tui_key"; sessionId: string; key: TuiKeyAction }
  | { t: "opt"; decisionId: string; qi: number; label: string }
  | { t: "submit"; decisionId: string }
  | { t: "answer"; decisionId: string; answer: DecisionAnswer };

interface Card { sessionId: string; decision: Decision; messageId: string | null; text: string; picked: Map<number, Set<string>>; closed: boolean; answeredHere: boolean; buttonIds: string[] }
interface TuiCard { sessionId: string; command: string; messageId: string | null; baseline: string; openedScreen: string; lastScreen: string; manual: boolean; buttonIds: string[]; busy: boolean }
interface Progress { messageId: string | null; lines: Map<string, string>; toolCount: number; turnStart: number; lastEdit: number; timer: ReturnType<typeof setTimeout> | null; sending: boolean; dirty: boolean }
interface MissedEntry { id: string; kind: "user" | "assistant" | "command" | "notice"; text: string; ts: number }
const MAX_CATCHUP_ROUNDS = 3;

const PHASE_TEXT: Record<string, string> = {
  starting: "启动中", idle: "空闲", thinking: "思考中", tool: "执行工具", waiting_decision: "等你选择",
  waiting_input: "等待输入", compacting: "压缩上下文", ended: "已结束",
};
const OUTCOME_TEXT: Record<string, string> = { allowed: "已允许", denied: "已拒绝", answered: "已回答", cancelled: "已取消", timeout: "已超时" };
const ACK_TEXT: Record<string, string> = {
  pc_typing: "电脑上正在输入，过几秒再发", busy: "Claude 还在启动，稍后再发", not_found: "会话不存在或已结束",
  decision_closed: "这个选择已经处理过了", bad_cwd: "目录不在常用目录里或不存在", launch_failed: "打开会话失败",
};
const MY_COMMANDS = new Set(["/start", "/help", "/menu", "/list", "/new", "/esc", "/stop", "/files", "/f", "/get", "/screen", "/tui"]);

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** 按最大长度切分（尽量在换行处切） */
export function chunkText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let at = rest.lastIndexOf("\n", max);
    if (at < max * 0.5) at = max;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  if (rest.length > 0 || out.length === 0) out.push(rest);
  return out;
}

export class ChannelBridge {
  readonly browserId: string;
  private o: BridgeOptions;
  private sessions = new Map<string, SessionSummary>();
  private workDirs: string[] = [];
  private current: string | null = null;
  private ready = false;
  private posted = new Set<string>();
  private lastPhase = new Map<string, string>();
  private progress = new Map<string, Progress>();
  private cards = new Map<string, Card>();
  private buttons = new Map<string, ButtonAction>();
  private btnSeq = 0;
  private reqSeq = 0;
  private msgSession = new Map<string, string>();
  private lastFilesList: ArtifactItem[] = [];
  private sessionSource = new Map<string, SessionInputSource>();
  private missed = new Map<string, MissedEntry[]>();
  private lastPromptText = new Map<string, string>();
  private lastActivityAt = new Map<string, number>();
  private activeToolsSilent = new Map<string, { lines: Map<string, string>; toolCount: number; turnStart: number }>();
  private deferredDecisions = new Map<string, { sessionId: string; decision: Decision }>();
  private lastCatchupAt = 0;
  private welcomeShownAt = 0;
  private pendingReq = new Map<string, { kind: "open" | "input" | "respond" | "keys" | "snapshot" }>();
  private pendingSnapshots = new Map<string, { resolve: (text: string | null) => void; timer: ReturnType<typeof setTimeout> }>();
  private activeTui = new Map<string, TuiCard>();
  private slashWatch = new Map<string, { hit: boolean }>();
  private unboundNotified = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(o: BridgeOptions) {
    this.o = o;
    this.browserId = `im:${o.transport.name}`;
  }
  private get label(): string { return CHANNEL_LABEL[this.o.transport.name]; }
  private now(): number { return this.o.now ? this.o.now() : Date.now(); }
  private binding(): ChannelBinding | undefined { return loadChannelsState(this.o.home).bindings[this.o.transport.name]; }
  isBound(): boolean { return Boolean(this.binding()); }
  private title(sid: string): string { return this.sessions.get(sid)?.title ?? sid.slice(0, 8); }
  private displayTitle(sid: string): string {
    const s = this.sessions.get(sid);
    if (!s) return sid.slice(0, 8);
    return s.topic ? `${cut(s.topic, 32)}（${s.title}）` : s.title;
  }
  /** 守护进程同步会话的最近交互来源（pc / web / feishu / telegram） */
  noteSessionSource(sessionId: string, source: SessionInputSource): void {
    this.sessionSource.set(sessionId, source);
  }
  private isActiveForMe(sid: string): boolean {
    return this.sessionSource.get(sid) === this.o.transport.name;
  }
  private activateSession(sid: string): void {
    this.current = sid;
    this.sessionSource.set(sid, this.o.transport.name);
    try { this.o.onSessionActivated?.(sid, this.o.transport.name); } catch { /* ignore */ }
  }
  private recordMissed(sid: string, entry: MissedEntry): void {
    const list = this.missed.get(sid) ?? [];
    if (list.some((x) => x.id === entry.id)) return;
    list.push(entry);
    if (list.length > 40) list.splice(0, list.length - 40);
    this.missed.set(sid, list);
  }

  start(): void {
    this.o.transport.start((e) => { void this.onEvent(e).catch((err) => log("warn", "channel", "event error", { channel: this.o.transport.name, error: String(err).slice(0, 160) })); });
    this.hello();
  }
  stop(): void {
    this.stopped = true;
    for (const p of this.progress.values()) if (p.timer) clearTimeout(p.timer);
    for (const s of this.pendingSnapshots.values()) { clearTimeout(s.timer); s.resolve(null); }
    this.pendingSnapshots.clear();
    this.activeTui.clear();
    this.slashWatch.clear();
    this.o.transport.stop();
  }
  private hello(): void { void this.o.sendToDaemon(this.browserId, { type: "hello", v: 1, known: {} }); }

  // ---------------- 发送（串行，保持顺序） ----------------
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }
  private send(m: ChatMessage, sid?: string): Promise<string | null> {
    const b = this.binding();
    if (!b || this.stopped) return Promise.resolve(null);
    return this.enqueue(async () => {
      const id = await this.o.transport.send(b.chatId, m);
      if (id && sid) this.msgSession.set(id, sid);
      return id;
    });
  }
  private edit(messageId: string, m: ChatMessage): Promise<void> {
    const b = this.binding();
    if (!b || this.stopped) return Promise.resolve();
    return this.enqueue(() => this.o.transport.edit(b.chatId, messageId, m));
  }
  private replyTo(chatId: string, m: ChatMessage): Promise<string | null> {
    return this.enqueue(() => this.o.transport.send(chatId, m));
  }
  private btn(text: string, action: ButtonAction): ChatButton {
    const id = (++this.btnSeq).toString(36);
    this.buttons.set(id, action);
    return { text: cut(text, 60), data: id };
  }
  private req(kind: "open" | "input" | "respond" | "keys" | "snapshot"): string {
    const id = `${this.browserId}-${++this.reqSeq}`;
    this.pendingReq.set(id, { kind });
    return id;
  }

  // ---------------- 守护进程 → 聊天 ----------------
  deliver(msg: AgentMsg): void {
    try {
      switch (msg.type) {
        case "snapshot":
          this.workDirs = [...msg.device.workDirs];
          for (const s of msg.sessions) this.sessions.set(s.sessionId, s);
          this.ready = true;
          break;
        case "session.upsert": {
          const isNew = !this.sessions.has(msg.session.sessionId);
          this.sessions.set(msg.session.sessionId, msg.session);
          if (isNew && this.ready && this.isActiveForMe(msg.session.sessionId)) {
            if (!this.current || !this.sessions.has(this.current)) this.current = msg.session.sessionId;
            void this.send({ text: `🆕 新会话：${msg.session.title}\n目录：${msg.session.cwd}${this.current === msg.session.sessionId ? "\n（已设为当前会话，直接发文字即可）" : ""}` }, msg.session.sessionId);
          }
          break;
        }
        case "session.removed": {
          const sid = msg.sessionId;
          const wasActive = this.isActiveForMe(sid);
          const t = this.title(sid);
          this.sessions.delete(sid);
          const p = this.progress.get(sid);
          if (p?.timer) clearTimeout(p.timer);
          this.progress.delete(sid);
          this.activeToolsSilent.delete(sid);
          this.missed.delete(sid);
          this.lastPromptText.delete(sid);
          this.lastActivityAt.delete(sid);
          this.sessionSource.delete(sid);
          const tc = this.activeTui.get(sid);
          if (tc) {
            for (const bid of tc.buttonIds) this.buttons.delete(bid);
            this.activeTui.delete(sid);
          }
          this.slashWatch.delete(sid);
          for (const [did, def] of this.deferredDecisions.entries()) if (def.sessionId === sid) this.deferredDecisions.delete(did);
          if (this.current === sid) this.current = null;
          if (wasActive) {
            const why = msg.reason === "crashed" ? "异常退出" : msg.reason === "closed" ? "窗口已关闭" : "Claude 已退出";
            void this.send({ text: `⏹ 会话已结束：${t}（${why}）` });
          }
          break;
        }
        case "blocks": this.onBlocks(msg.sessionId, msg.reset, msg.blocks); break;
        case "state": this.onState(msg.sessionId, msg.state); break;
        case "decision.open":
          if (this.isActiveForMe(msg.sessionId)) void this.openCard(msg.sessionId, msg.decision);
          else this.deferredDecisions.set(msg.decision.decisionId, { sessionId: msg.sessionId, decision: msg.decision });
          break;
        case "decision.pending":
          for (const d of msg.decisions) {
            if (this.cards.has(d.decisionId)) continue;
            if (this.isActiveForMe(msg.sessionId)) void this.openCard(msg.sessionId, d);
            else this.deferredDecisions.set(d.decisionId, { sessionId: msg.sessionId, decision: d });
          }
          break;
        case "decision.closed":
          this.deferredDecisions.delete(msg.decisionId);
          void this.closeCard(msg.decisionId, msg.outcome, msg.by);
          break;
        case "terminal.snapshot.result": {
          const p = this.pendingSnapshots.get(msg.reqId);
          if (p) {
            this.pendingSnapshots.delete(msg.reqId);
            this.pendingReq.delete(msg.reqId);
            clearTimeout(p.timer);
            p.resolve(msg.text);
          }
          break;
        }
        case "ack": this.onAck(msg); break;
        default: break;
      }
    } catch (e) { log("warn", "channel", "deliver error", { channel: this.o.transport.name, error: String(e).slice(0, 160) }); }
  }

  private onBlocks(sid: string, reset: boolean, blocks: Block[]): void {
    if (reset) {
      // 同步来的历史：只记下已有的最终回复，不推送
      for (const b of blocks) if (b.kind === "assistant" && b.final) this.posted.add(`${sid}:${b.id}`);
      return;
    }
    const active = this.isActiveForMe(sid);
    const isFeishu = this.o.transport.name === "feishu";
    for (const b of blocks) {
      if (b.kind === "user") {
        this.lastPromptText.set(sid, b.text);
        this.lastActivityAt.set(sid, this.now());
        if (!active && isFeishu && !this.posted.has(`${sid}:${b.id}`)) {
          this.recordMissed(sid, { id: b.id, kind: "user", text: b.text, ts: b.ts || this.now() });
        }
      } else if (b.kind === "tool") {
        const w = this.slashWatch.get(sid);
        if (w) w.hit = true;
        const icon = b.status === "running" ? "▶" : b.status === "ok" ? "✓" : b.status === "denied" ? "⛔" : "✗";
        const line = `${icon} ${b.name}：${cut(b.title || b.inputPreview, 70)}`;
        this.lastActivityAt.set(sid, this.now());
        if (active) {
          this.markProgress(sid, b.id, line);
        } else if (isFeishu) {
          let s = this.activeToolsSilent.get(sid);
          if (!s) { s = { lines: new Map(), toolCount: 0, turnStart: this.now() }; this.activeToolsSilent.set(sid, s); }
          if (!s.lines.has(b.id)) s.toolCount++;
          s.lines.set(b.id, line);
        }
      } else if (b.kind === "assistant" && b.final && !this.posted.has(`${sid}:${b.id}`)) {
        const w = this.slashWatch.get(sid);
        if (w) w.hit = true;
        this.lastActivityAt.set(sid, this.now());
        if (active) {
          this.posted.add(`${sid}:${b.id}`);
          this.lastPromptText.delete(sid);
          void this.postLong(`💬 ${this.title(sid)}\n${b.markdown}`, sid);
        } else if (isFeishu) {
          // 飞书非活跃端：完全不推送消息，缓存待用户进入飞书聊天窗时自动补齐
          this.recordMissed(sid, { id: b.id, kind: "assistant", text: b.markdown, ts: b.ts || this.now() });
        } else {
          // Telegram 方案 A：不推进度卡，仅静默无声落盘最终回复（点开即可看到历史、不响铃）
          this.posted.add(`${sid}:${b.id}`);
          const prompt = this.lastPromptText.get(sid);
          this.lastPromptText.delete(sid);
          const prefix = prompt ? `👤 ${cut(prompt, 160)}\n\n` : "";
          void this.postLong(`${prefix}💬 ${this.title(sid)}\n${b.markdown}`, sid, { silent: true });
        }
      } else if (b.kind === "notice" && b.level !== "info" && !this.posted.has(`${sid}:${b.id}`)) {
        this.lastActivityAt.set(sid, this.now());
        if (active) {
          this.posted.add(`${sid}:${b.id}`);
          void this.send({ text: `⚠️ ${this.title(sid)}：${cut(b.text, 1000)}` }, sid);
        } else if (isFeishu) {
          this.recordMissed(sid, { id: b.id, kind: "notice", text: cut(b.text, 1000), ts: b.ts || this.now() });
        } else {
          this.posted.add(`${sid}:${b.id}`);
          void this.send({ text: `⚠️ ${this.title(sid)}：${cut(b.text, 1000)}`, silent: true }, sid);
        }
      } else if (b.kind === "command" && b.output && !this.posted.has(`${sid}:${b.id}`)) {
        const w = this.slashWatch.get(sid);
        if (w) w.hit = true;
        this.lastActivityAt.set(sid, this.now());
        const cmdText = `/${b.name}${b.args ? ` ${b.args}` : ""}\n${b.output}`;
        if (active) {
          this.posted.add(`${sid}:${b.id}`);
          void this.postLong(`⌨ ${this.title(sid)} ${cmdText}`, sid);
        } else if (isFeishu) {
          this.recordMissed(sid, { id: b.id, kind: "command", text: cmdText, ts: b.ts || this.now() });
        } else {
          this.posted.add(`${sid}:${b.id}`);
          void this.postLong(`⌨ ${this.title(sid)} ${cmdText}`, sid, { silent: true });
        }
      }
    }
  }
  private async postLong(text: string, sid: string, opts?: { silent?: boolean }): Promise<void> {
    for (const part of chunkText(text, this.o.transport.maxText - 64)) {
      await this.send({ text: part, ...(opts?.silent ? { silent: true } : {}) }, sid);
    }
  }

  private onState(sid: string, st: SessionState): void {
    const prev = this.lastPhase.get(sid);
    this.lastPhase.set(sid, st.phase);
    const s = this.sessions.get(sid);
    if (s) s.state = st;
    if (st.phase === "thinking" || st.phase === "tool" || st.phase === "compacting" || st.phase === "waiting_decision") {
      const w = this.slashWatch.get(sid);
      if (w) w.hit = true;
      if (this.activeTui.has(sid) && st.phase !== "waiting_decision") {
        void this.closeTuiCard(sid, "会话已继续执行");
      }
    }
    if (st.phase === "idle" && prev && prev !== "idle" && prev !== "starting") {
      this.activeToolsSilent.delete(sid);
      void this.finishProgress(sid);
    }
  }

  private markProgress(sid: string, key: string, line: string): void {
    let p = this.progress.get(sid);
    if (!p) { p = { messageId: null, lines: new Map(), toolCount: 0, turnStart: this.now(), lastEdit: 0, timer: null, sending: false, dirty: false }; this.progress.set(sid, p); }
    if (!p.lines.has(key)) p.toolCount++;
    p.lines.set(key, line);
    p.dirty = true;
    this.scheduleProgress(sid, p);
  }
  private progressText(sid: string, p: Progress, done: boolean): string {
    const lines = [...p.lines.values()];
    const shown = lines.slice(-10);
    const more = lines.length - shown.length;
    const head = done ? `✔ ${this.title(sid)} 本轮结束（${Math.max(1, Math.round((this.now() - p.turnStart) / 1000))} 秒，${p.toolCount} 个工具）` : `⏳ ${this.title(sid)} 进行中`;
    return [head, ...(more > 0 ? [`…前面还有 ${more} 项`] : []), ...shown].join("\n");
  }
  private scheduleProgress(sid: string, p: Progress): void {
    if (p.sending || p.timer) return;
    const interval = this.o.progressIntervalMs ?? 3000;
    const wait = p.messageId === null ? 0 : Math.max(0, p.lastEdit + interval - this.now());
    p.timer = setTimeout(() => { p.timer = null; void this.flushProgress(sid, p); }, wait);
  }
  private async flushProgress(sid: string, p: Progress): Promise<void> {
    if (!p.dirty || this.progress.get(sid) !== p) return;
    p.sending = true; p.dirty = false;
    try {
      const text = this.progressText(sid, p, false);
      if (p.messageId === null) p.messageId = await this.send({ text }, sid);
      else await this.edit(p.messageId, { text });
      p.lastEdit = this.now();
    } finally {
      p.sending = false;
      if (p.dirty && this.progress.get(sid) === p) this.scheduleProgress(sid, p);
    }
  }
  private async finishProgress(sid: string): Promise<void> {
    const p = this.progress.get(sid);
    if (!p) return;
    this.progress.delete(sid);
    if (p.timer) clearTimeout(p.timer);
    // 等正在进行的发送结束，拿到消息 id 后改成"本轮结束"
    await this.queue;
    if (p.messageId) await this.edit(p.messageId, { text: this.progressText(sid, p, true) });
  }

  // ---------------- 选择卡片 ----------------
  private cardMessage(c: Card): ChatMessage {
    const d = c.decision;
    for (const id of c.buttonIds) this.buttons.delete(id);
    c.buttonIds = [];
    const mk = (text: string, a: ButtonAction) => { const b = this.btn(text, a); c.buttonIds.push(b.data); return b; };
    const rows: ChatButton[][] = [];
    if (d.kind === "question" && d.questions?.length) {
      const multiQ = d.questions.length > 1;
      d.questions.forEach((q, qi) => {
        for (const opt of q.options) {
          const picked = c.picked.get(qi)?.has(opt.label) ?? false;
          const mark = this.needsSubmit(d) ? (picked ? "☑ " : "☐ ") : "";
          rows.push([mk(`${mark}${multiQ ? `${qi + 1}. ` : ""}${opt.label}`, { t: "opt", decisionId: d.decisionId, qi, label: opt.label })]);
        }
      });
      if (this.needsSubmit(d)) rows.push([mk("提交", { t: "submit", decisionId: d.decisionId })]);
    } else if (d.kind === "plan") {
      rows.push([mk("批准计划", { t: "answer", decisionId: d.decisionId, answer: { action: "approve_plan" } }), mk("拒绝", { t: "answer", decisionId: d.decisionId, answer: { action: "reject_plan" } })]);
    } else {
      const r = [mk("允许", { t: "answer", decisionId: d.decisionId, answer: { action: "allow" } })];
      if (d.canAllowSession) r.push(mk("本会话都允许", { t: "answer", decisionId: d.decisionId, answer: { action: "allow_session" } }));
      r.push(mk("拒绝", { t: "answer", decisionId: d.decisionId, answer: { action: "deny" } }));
      rows.push(r);
    }
    return { text: c.text, buttons: rows };
  }
  private needsSubmit(d: Decision): boolean {
    return (d.questions?.length ?? 0) > 1 || (d.questions ?? []).some((q) => q.multiSelect);
  }
  private cardText(sid: string, d: Decision): string {
    const head = `[${this.title(sid)}]`;
    if (d.kind === "question" && d.questions?.length) {
      const parts = [`❓ ${d.title || "Claude 提问"}`, head];
      d.questions.forEach((q, qi) => {
        parts.push("", `${d.questions!.length > 1 ? `${qi + 1}. ` : ""}${q.question}${q.multiSelect ? "（可多选）" : ""}`);
        for (const opt of q.options) if (opt.description) parts.push(`· ${opt.label}：${cut(opt.description, 120)}`);
      });
      return parts.join("\n");
    }
    if (d.kind === "plan") return [`📋 Claude 的计划，等你批准`, head, "", cut(d.plan ?? d.inputPreview, 3000)].join("\n");
    return [`🔐 需要你确认：${d.toolName}`, head, "", cut(d.inputPreview, 800)].join("\n");
  }
  private async openCard(sid: string, d: Decision): Promise<void> {
    if (this.cards.has(d.decisionId) || !this.binding()) return;
    const c: Card = { sessionId: sid, decision: d, messageId: null, text: this.cardText(sid, d), picked: new Map(), closed: false, answeredHere: false, buttonIds: [] };
    this.cards.set(d.decisionId, c);
    c.messageId = await this.send(this.cardMessage(c), sid);
  }
  private async closeCard(decisionId: string, outcome: string, by: string): Promise<void> {
    const c = this.cards.get(decisionId);
    if (!c || c.closed) return;
    c.closed = true;
    for (const id of c.buttonIds) this.buttons.delete(id);
    c.buttonIds = [];
    const who = c.answeredHere && by === "phone" ? `本聊天（${this.label}）` : by === "pc" ? "电脑" : by === "phone" ? "手机网页" : "系统";
    const chosen = c.answeredHere && c.picked.size ? `：${[...c.picked.values()].map((s) => [...s].join("、")).join("；")}` : "";
    await this.queue;
    if (c.messageId) await this.edit(c.messageId, { text: `${c.text}\n\n✅ ${OUTCOME_TEXT[outcome] ?? outcome}（${who}）${chosen}` });
  }
  private respond(c: Card, answer: DecisionAnswer): void {
    c.answeredHere = true;
    void this.o.sendToDaemon(this.browserId, { type: "decision.respond", v: 1, reqId: this.req("respond"), sessionId: c.sessionId, decisionId: c.decision.decisionId, answer });
  }

  private onAck(msg: Extract<AgentMsg, { type: "ack" }>): void {
    const snap = this.pendingSnapshots.get(msg.reqId);
    if (snap) {
      this.pendingSnapshots.delete(msg.reqId);
      this.pendingReq.delete(msg.reqId);
      clearTimeout(snap.timer);
      snap.resolve(null);
      return;
    }
    const p = this.pendingReq.get(msg.reqId);
    if (!p) return;
    this.pendingReq.delete(msg.reqId);
    if (msg.ok) {
      if (p.kind === "open" && msg.sessionId) this.activateSession(msg.sessionId);
      return;
    }
    if (p.kind === "snapshot") return;
    const why = ACK_TEXT[msg.code ?? ""] ?? msg.code ?? "未知错误";
    void this.send({ text: `⚠️ ${p.kind === "open" ? "新建会话失败" : p.kind === "respond" ? "提交选择失败" : "发送失败"}：${why}${msg.message && p.kind === "open" ? `（${cut(msg.message, 300)}）` : ""}` });
  }

  // ---------------- 聊天 → 守护进程 ----------------
  private async onEvent(e: ChatEvent): Promise<void> {
    const b = this.binding();
    const mine = !!b && b.userId === e.userId;
    if (e.kind === "chat_entered") {
      if (!mine) return;
      await this.onChatEntered();
      return;
    }
    if (e.kind === "button") {
      if (!mine) { await this.o.transport.ackButton(e.callbackId, "未绑定，无法操作"); return; }
      await this.onButton(e);
      return;
    }
    if (e.kind === "file") {
      if (!mine) {
        if (!this.unboundNotified.has(e.userId)) {
          this.unboundNotified.add(e.userId);
          await this.replyTo(e.chatId, { text: b ? "这个机器人已绑定其他账号，你的消息不会被处理。" : "这个机器人还没有绑定。请在电脑上打开启动界面按 m 获取 6 位绑定码，然后在这里发送：/bind 绑定码" });
        }
        return;
      }
      await this.onIncomingFiles(e);
      return;
    }
    const text = e.text.trim();
    const bind = /^\/bind(?:@\S+)?\s+(\S+)$/i.exec(text);
    if (bind) { await this.onBind(e, bind[1]!); return; }
    if (!mine) {
      if (!this.unboundNotified.has(e.userId)) {
        this.unboundNotified.add(e.userId);
        await this.replyTo(e.chatId, { text: b ? "这个机器人已绑定其他账号，你的消息不会被处理。" : "这个机器人还没有绑定。请在电脑上打开启动界面按 m 获取 6 位绑定码，然后在这里发送：/bind 绑定码" });
      }
      return;
    }
    const cmd = text.split(/\s+/)[0]!.replace(/@\S+$/, "").toLowerCase();
    if (MY_COMMANDS.has(cmd)) {
      if (cmd === "/start" || cmd === "/help" || cmd === "/menu") await this.sendCommandMenu();
      else if (cmd === "/list") await this.sendList();
      else if (cmd === "/new") await this.sendNew();
      else if (cmd === "/files" || cmd === "/f") await this.sendFilesList();
      else if (cmd === "/get") await this.handleGetCommand(text.slice(text.indexOf(cmd) + cmd.length).trim());
      else if (cmd === "/screen" || cmd === "/tui") await this.handleManualScreen(e);
      else await this.sendEsc(e);
      return;
    }
    // 其他文字（包括任意 Claude 原生斜杠命令与自定义 Skill）作为会话输入
    const target = (e.replyTo && this.msgSession.get(e.replyTo)) || this.resolveCurrent();
    if (!target) { await this.send({ text: this.sessions.size === 0 ? "当前没有会话。发送 /new 新建一个。" : "有多个会话，请先发送 /list 选择当前会话（或回复某个会话的消息）。" }); return; }
    this.activateSession(target);
    // 用户直接在新聊天端发起新一轮提问时，清掉旧的未补发缓存，避免随后切屏再重复回放
    this.missed.delete(target);

    // 方案 A：若该会话当前有未关闭的 TUI 卡片：
    // - 以 ">" 开头：视为在 TUI 界面内输入搜索/筛选文字，不退界面并自动刷新卡片；
    // - 其余普通对话或新的 "/" 命令：自动先发 Esc 退出残留 TUI 面板，再继续执行，防止卡在弹窗里。
    if (this.activeTui.has(target)) {
      if (text.startsWith(">")) {
        await this.handleTuiInlineType(target, text.slice(1));
        return;
      }
      await this.autoDismissTuiBeforeInput(target);
    }

    // 通用 "/" 命令管线（不硬编码任何 Claude 命令名）：自动探测是否弹出了 TUI 交互界面
    if (text.startsWith("/")) {
      void this.handleSlashCommand(target, text);
      return;
    }

    void this.o.sendToDaemon(this.browserId, { type: "input.text", v: 1, reqId: this.req("input"), sessionId: target, text: text.slice(0, 20000), submit: true });
  }

  private sessionHasPendingCatchup(sid: string): boolean {
    if (!this.sessions.has(sid)) return false;
    if ((this.missed.get(sid)?.length ?? 0) > 0) return true;
    for (const def of this.deferredDecisions.values()) if (def.sessionId === sid) return true;
    const st = this.sessions.get(sid)?.state.phase;
    const running = st === "thinking" || st === "tool" || st === "compacting";
    if (!this.isActiveForMe(sid) && running && (this.activeToolsSilent.get(sid)?.lines.size ?? 0) > 0) return true;
    return false;
  }

  /** 飞书用户点开机器人单聊窗口：有新进展自动补齐最近 3 轮；首次进窗或无活跃会话且过冷却时展示快捷命令面板，平时不刷屏 */
  private async onChatEntered(): Promise<void> {
    const debounce = this.o.catchupDebounceMs ?? 3000;
    const now = this.now();
    if (now - this.lastCatchupAt < debounce) return;
    const candidates = [...this.sessions.keys()].filter((sid) => this.sessionHasPendingCatchup(sid));
    if (candidates.length === 0) {
      const cooldown = this.o.welcomeCooldownMs ?? 10 * 60 * 1000;
      const shouldShowMenu = this.welcomeShownAt === 0 || (this.sessions.size === 0 && now - this.welcomeShownAt >= cooldown);
      if (shouldShowMenu) {
        this.lastCatchupAt = now;
        this.welcomeShownAt = now;
        await this.sendCommandMenu();
      }
      return;
    }
    this.lastCatchupAt = now;
    this.welcomeShownAt = now;
    const primary = (this.current && candidates.includes(this.current))
      ? this.current
      : candidates.sort((a, b) => (this.lastActivityAt.get(b) ?? 0) - (this.lastActivityAt.get(a) ?? 0))[0]!;
    const others = candidates.filter((id) => id !== primary);
    await this.catchupSession(primary, others);
  }

  /** 将指定会话在非活跃期间错过的最近 3 轮进展补发到当前聊天端，并把活跃端切过来 */
  private async catchupSession(sid: string, otherCandidates: string[] = []): Promise<boolean> {
    this.activateSession(sid);
    const entries = this.missed.get(sid) ?? [];
    this.missed.delete(sid);
    for (const item of entries) this.posted.add(`${sid}:${item.id}`);

    let sentAny = false;
    if (entries.length > 0) {
      const rounds: MissedEntry[][] = [];
      for (const item of entries) {
        if (item.kind === "user" || rounds.length === 0) rounds.push([item]);
        else rounds[rounds.length - 1]!.push(item);
      }
      const skipped = Math.max(0, rounds.length - MAX_CATCHUP_ROUNDS);
      const shown = rounds.slice(-MAX_CATCHUP_ROUNDS);
      const header = `🔄 已同步「${this.displayTitle(sid)}」的近期进展${skipped > 0 ? `（更早还有 ${skipped} 轮，可在手机网页查看完整历史）` : ""}`;
      const blocks: string[] = [header];
      for (const round of shown) {
        const parts: string[] = [];
        for (const item of round) {
          if (item.kind === "user") parts.push(`👤 ${cut(item.text, 500)}`);
          else if (item.kind === "assistant") parts.push(`💬 ${item.text}`);
          else if (item.kind === "command") parts.push(`⌨ ${item.text}`);
          else parts.push(`⚠️ ${item.text}`);
        }
        blocks.push(parts.join("\n\n"));
      }
      await this.postLong(blocks.join("\n\n──────────\n\n"), sid);
      sentAny = true;
    }

    // 若该会话此刻正处于执行中，把静默记录的工具进度无缝接续成实时进度卡片
    const silentProg = this.activeToolsSilent.get(sid);
    this.activeToolsSilent.delete(sid);
    const phase = this.sessions.get(sid)?.state.phase;
    if (silentProg && silentProg.lines.size > 0 && (phase === "thinking" || phase === "tool" || phase === "compacting")) {
      const p: Progress = {
        messageId: null,
        lines: new Map(silentProg.lines),
        toolCount: silentProg.toolCount,
        turnStart: silentProg.turnStart,
        lastEdit: 0,
        timer: null,
        sending: false,
        dirty: true,
      };
      this.progress.set(sid, p);
      await this.flushProgress(sid, p);
      sentAny = true;
    }

    // 补发该会话尚未关闭的待处理审批/提问卡片
    const pendingForSid: Decision[] = [];
    for (const [did, def] of [...this.deferredDecisions.entries()]) {
      if (def.sessionId === sid) {
        this.deferredDecisions.delete(did);
        pendingForSid.push(def.decision);
      }
    }
    for (const d of pendingForSid) {
      await this.openCard(sid, d);
      sentAny = true;
    }

    if (otherCandidates.length > 0) {
      const rows = otherCandidates.slice(0, 5).map((id) => [this.btn(`切换：${this.displayTitle(id)}`, { t: "session", sessionId: id })]);
      await this.send({ text: `另有 ${otherCandidates.length} 个会话也有新进展，点击切换查看：`, buttons: rows });
    }
    return sentAny;
  }
  private resolveCurrent(): string | null {
    if (this.current && this.sessions.has(this.current)) return this.current;
    if (this.sessions.size === 1) { this.current = [...this.sessions.keys()][0]!; return this.current; }
    return null;
  }
  private async onBind(e: Extract<ChatEvent, { kind: "text" }>, code: string): Promise<void> {
    const r = consumeBindCode(this.o.home, this.o.transport.name, code, { userId: e.userId, chatId: e.chatId, ...(e.userName ? { userName: e.userName } : {}) }, this.now());
    if (!r.ok) {
      const why = r.reason === "expired" ? "绑定码已过期" : r.reason === "no_code" ? "电脑上还没有生成绑定码" : r.reason === "too_many" ? "错误次数过多，绑定码已作废" : "绑定码不正确";
      await this.replyTo(e.chatId, { text: `绑定失败：${why}。请在电脑上的启动界面按 m 重新获取。` });
      return;
    }
    log("info", "channel", "bound", { channel: this.o.transport.name });
    this.unboundNotified.clear();
    await this.send({ text: `✅ 已绑定。这台电脑（${this.o.deviceName()}）上的会话进展和 Claude 的提问会发到这里。\n\n${this.helpText()}` });
    this.hello();
  }
  private helpText(): string {
    return [
      `${this.o.productName ?? "Claude Dock"} · ${this.o.deviceName()}`,
      "/list   查看并切换会话",
      "/new    在常用目录新建会话",
      "/files  查看并拉取产出文件（简写 /f）",
      "/get    按序号或绝对路径拉取文件（如 /get 1）",
      "/screen 查看并操控当前终端界面（简写 /tui）",
      "/esc    打断当前会话或退出弹窗",
      "/menu   打开快捷命令面板",
      "直接发文字/图片/文件交给当前会话；Claude 原生 / 命令（如 /model、/usage 等）直接发送即可。",
    ].join("\n");
  }
  private async sendCommandMenu(): Promise<void> {
    const buttons: ChatButton[][] = [
      [this.btn("会话", { t: "cmd", cmd: "list" }), this.btn("新建", { t: "cmd", cmd: "new" }), this.btn("文件", { t: "cmd", cmd: "files" })],
      [this.btn("终端", { t: "cmd", cmd: "screen" }), this.btn("打断", { t: "cmd", cmd: "esc" }), this.btn("帮助", { t: "cmd", cmd: "help" })],
    ];
    await this.send({ text: this.helpText(), buttons });
  }
  private async sendList(): Promise<void> {
    if (this.sessions.size === 0) { await this.send({ text: "当前没有会话。发送 /new 新建一个。" }); return; }
    const cur = this.resolveCurrent();
    const rows = [...this.sessions.values()].map((s) => [this.btn(`${s.sessionId === cur ? "● " : ""}${s.title} · ${PHASE_TEXT[s.state.phase] ?? s.state.phase}${s.pendingDecisions ? ` · ${s.pendingDecisions} 个待选` : ""}`, { t: "session", sessionId: s.sessionId })]);
    await this.send({ text: "会话列表（● 为当前会话，点击切换）", buttons: rows });
  }
  private async sendNew(): Promise<void> {
    if (this.workDirs.length === 0) { await this.send({ text: "电脑上还没有常用目录，请先在电脑的启动界面添加。" }); return; }
    const rows = this.workDirs.map((d) => [this.btn(d.length > 50 ? `…${d.slice(-49)}` : d, { t: "open", cwd: d })]);
    await this.send({ text: "选择目录新建会话：", buttons: rows });
  }
  private async sendEsc(e: ChatEvent): Promise<void> {
    const replyTo = e.kind === "text" ? e.replyTo : undefined;
    const target = (replyTo && this.msgSession.get(replyTo)) || this.resolveCurrent();
    if (!target) { await this.send({ text: "没有可以打断的会话。" }); return; }
    if (this.activeTui.has(target)) {
      await this.handleTuiKey(target, "esc");
      return;
    }
    void this.o.sendToDaemon(this.browserId, { type: "input.keys", v: 1, reqId: this.req("keys"), sessionId: target, keys: ["esc"] });
    await this.send({ text: `已向 ${this.title(target)} 发送 Esc。` }, target);
  }

  // ---------------- 通用终端 TUI 交互卡片（不硬编码任何 Claude 命令） ----------------
  private requestSnapshot(sid: string, timeoutMs = 1500): Promise<string | null> {
    if (this.stopped || !this.sessions.has(sid)) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      const reqId = this.req("snapshot");
      const timer = setTimeout(() => {
        if (this.pendingSnapshots.delete(reqId)) {
          this.pendingReq.delete(reqId);
          resolve(null);
        }
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pendingSnapshots.set(reqId, { resolve, timer });
      void this.o.sendToDaemon(this.browserId, { type: "terminal.snapshot", v: 1, reqId, sessionId: sid });
    });
  }

  private tuiCardMessage(tc: TuiCard): ChatMessage {
    for (const id of tc.buttonIds) this.buttons.delete(id);
    tc.buttonIds = [];
    const mk = (text: string, key: TuiKeyAction) => {
      const b = this.btn(text, { t: "tui_key", sessionId: tc.sessionId, key });
      tc.buttonIds.push(b.data);
      return b;
    };
    const buttons: ChatButton[][] = [
      [mk("⬆", "up"), mk("⬇", "down"), mk("⬅", "left"), mk("➡", "right")],
      [mk("Tab", "tab"), mk("确认", "enter"), mk("Esc", "esc"), mk("刷新", "refresh")],
    ];
    const head = `🖥 ${this.title(tc.sessionId)} · ${cut(tc.command, 32)}\n按钮操控界面 · 发 >文字 可在界面内输入 · 直接发消息自动退出`;
    const codeBlock = formatScreenSnapshot(tc.lastScreen, tc.manual ? {} : { baseline: tc.baseline });
    return { text: head, codeBlock, buttons };
  }

  private async openOrUpdateTuiCard(sid: string, command: string, baseline: string, currentScreen: string, manual = false): Promise<void> {
    if (this.stopped || !this.binding()) return;
    let tc = this.activeTui.get(sid);
    if (tc) {
      tc.command = command;
      tc.lastScreen = currentScreen;
      if (manual) tc.manual = true;
      if (tc.messageId) {
        await this.edit(tc.messageId, this.tuiCardMessage(tc));
        return;
      }
    }
    tc = { sessionId: sid, command, messageId: null, baseline, openedScreen: currentScreen, lastScreen: currentScreen, manual, buttonIds: [], busy: false };
    this.activeTui.set(sid, tc);
    tc.messageId = await this.send(this.tuiCardMessage(tc), sid);
  }

  private async closeTuiCard(sid: string, reason: string, finalScreen?: string): Promise<void> {
    const tc = this.activeTui.get(sid);
    if (!tc) return;
    this.activeTui.delete(sid);
    for (const id of tc.buttonIds) this.buttons.delete(id);
    tc.buttonIds = [];
    const summary = finalScreen && !tc.manual ? extractExitSummary(tc.baseline, finalScreen, tc.openedScreen) : "";
    const text = `🖥 ${this.title(sid)} · ${cut(tc.command, 32)}\n✅ ${reason}${summary ? `\n${summary}` : ""}`;
    await this.queue;
    if (tc.messageId) await this.edit(tc.messageId, { text });
  }

  private async autoDismissTuiBeforeInput(sid: string): Promise<void> {
    if (!this.activeTui.has(sid)) return;
    void this.o.sendToDaemon(this.browserId, { type: "input.keys", v: 1, reqId: this.req("keys"), sessionId: sid, keys: ["esc"] });
    await Bun.sleep(this.o.tuiAutoEscDelayMs ?? 250);
    const after = await this.requestSnapshot(sid, 1000);
    await this.closeTuiCard(sid, "已自动退出终端界面", after ?? undefined);
  }

  private async handleTuiInlineType(sid: string, typed: string): Promise<void> {
    const tc = this.activeTui.get(sid);
    if (!tc) return;
    if (typed.length > 0) {
      void this.o.sendToDaemon(this.browserId, { type: "input.text", v: 1, reqId: this.req("input"), sessionId: sid, text: typed.slice(0, 2000), submit: false });
      await Bun.sleep(this.o.tuiKeyDelayMs ?? 350);
    }
    const cur = await this.requestSnapshot(sid);
    if (cur !== null && this.activeTui.get(sid) === tc) {
      tc.lastScreen = cur;
      if (tc.messageId) await this.edit(tc.messageId, this.tuiCardMessage(tc));
    }
  }

  private async handleManualScreen(e: Extract<ChatEvent, { kind: "text" }>): Promise<void> {
    const target = (e.replyTo && this.msgSession.get(e.replyTo)) || this.resolveCurrent();
    if (!target) {
      await this.send({ text: this.sessions.size === 0 ? "当前没有会话。发送 /new 新建一个。" : "有多个会话，请先发送 /list 选择当前会话。" });
      return;
    }
    this.activateSession(target);
    const snap = await this.requestSnapshot(target);
    if (snap === null) {
      await this.send({ text: `⚠️ 无法获取 ${this.title(target)} 的终端画面，请稍后重试。` }, target);
      return;
    }
    await this.openOrUpdateTuiCard(target, "/screen", snap, snap, true);
  }

  private async handleSlashCommand(sid: string, text: string): Promise<void> {
    const before = await this.requestSnapshot(sid);
    const watch = { hit: false };
    this.slashWatch.set(sid, watch);
    void this.o.sendToDaemon(this.browserId, { type: "input.text", v: 1, reqId: this.req("input"), sessionId: sid, text: text.slice(0, 20000), submit: true });
    if (before === null) {
      if (this.slashWatch.get(sid) === watch) this.slashWatch.delete(sid);
      return;
    }

    const pollMs = Math.max(20, this.o.tuiPollMs ?? 450);
    const maxWaitMs = Math.max(pollMs, this.o.tuiMaxWaitMs ?? 2200);
    const deadline = this.now() + maxWaitMs;
    let prevPoll: string | null = null;
    let lastDiff: string | null = null;

    try {
      while (!this.stopped && this.slashWatch.get(sid) === watch) {
        await Bun.sleep(pollMs);
        if (this.stopped || this.slashWatch.get(sid) !== watch || watch.hit) return;
        const cur = await this.requestSnapshot(sid);
        if (cur === null || watch.hit) return;
        const changed = screensDifferMeaningfully(before, cur);
        if (changed) {
          lastDiff = cur;
          // 连续两轮采样稳定则立刻弹出交互卡片，不必等满超时
          if (prevPoll !== null && cur === prevPoll) {
            await this.openOrUpdateTuiCard(sid, text, before, cur, false);
            return;
          }
        }
        prevPoll = cur;
        if (this.now() >= deadline) break;
      }
      if (!this.stopped && !watch.hit && this.slashWatch.get(sid) === watch && lastDiff !== null) {
        await this.openOrUpdateTuiCard(sid, text, before, lastDiff, false);
      }
    } finally {
      if (this.slashWatch.get(sid) === watch) this.slashWatch.delete(sid);
    }
  }

  private async handleTuiKey(sid: string, key: TuiKeyAction): Promise<void> {
    const tc = this.activeTui.get(sid);
    if (!tc || tc.busy) return;
    tc.busy = true;
    const watch = key === "enter" ? { hit: false } : null;
    if (watch) this.slashWatch.set(sid, watch);
    try {
      if (key !== "refresh") {
        void this.o.sendToDaemon(this.browserId, { type: "input.keys", v: 1, reqId: this.req("keys"), sessionId: sid, keys: [key] });
        const baseDelay = this.o.tuiKeyDelayMs ?? 350;
        await Bun.sleep(key === "enter" ? Math.round(baseDelay * 1.3) : baseDelay);
      }
      const cur = await this.requestSnapshot(sid);
      if (cur === null || this.activeTui.get(sid) !== tc) return;
      if (key === "esc" || key === "enter") {
        const returned = tc.manual
          ? (key === "esc" && !screensDifferMeaningfully(tc.lastScreen, cur))
          : screenReturnedToBaseline(tc.baseline, cur, tc.openedScreen);
        if ((watch && watch.hit) || returned) {
          await this.closeTuiCard(sid, key === "esc" ? "已退出终端界面" : "已确认并退出终端界面", cur);
          return;
        }
      }
      tc.lastScreen = cur;
      if (tc.messageId) await this.edit(tc.messageId, this.tuiCardMessage(tc));
    } finally {
      tc.busy = false;
      if (watch && this.slashWatch.get(sid) === watch) this.slashWatch.delete(sid);
    }
  }

  /** R12：手机在聊天中直接发送图片/文件 → 保存到 state/uploads/ 并注入当前会话交给 Claude */
  private async onIncomingFiles(e: Extract<ChatEvent, { kind: "file" }>): Promise<void> {
    if (!this.o.files) {
      await this.send({ text: "⚠️ 当前模式未启用文件服务，无法接收文件。" });
      return;
    }
    const maxRecv = this.o.transport.maxRecvFileBytes ?? 50 * 1024 * 1024;
    const saved: UploadedFileRef[] = [];
    for (const att of e.files) {
      if (typeof att.size === "number" && att.size > maxRecv) {
        await this.send({ text: `⚠️ 文件「${att.name}」超过 ${this.label} 接收上限（${Math.round(maxRecv / 1048576)} MiB），请改用手机网页端上传。` });
        continue;
      }
      try {
        const bytes = await att.download();
        if (bytes.byteLength > maxRecv) {
          await this.send({ text: `⚠️ 文件「${att.name}」超过 ${this.label} 接收上限（${Math.round(maxRecv / 1048576)} MiB），请改用手机网页端上传。` });
          continue;
        }
        const res = this.o.files.saveToUploadInbox(att.name, bytes, att.mime);
        if (!res.ok) {
          await this.send({ text: `⚠️ 保存「${att.name}」失败：${res.message}` });
          continue;
        }
        saved.push({ path: res.path, name: res.name, size: res.size, mime: res.mime });
      } catch (err) {
        log("warn", "channel", "download incoming file failed", { channel: this.o.transport.name, error: String((err as Error).message ?? err).slice(0, 120) });
        await this.send({ text: `⚠️ 下载「${att.name}」失败，请重试或改用手机网页端上传。` });
      }
    }
    if (saved.length === 0) return;

    const target = (e.replyTo && this.msgSession.get(e.replyTo)) || this.resolveCurrent();
    if (!target) {
      const list = saved.map((s) => `• ${s.path}`).join("\n");
      await this.send({ text: `📥 已保存到 PC uploads 目录：\n${list}\n\n当前没有选中的会话，发送 /new 新建或 /list 切换会话后可直接引用以上路径。` });
      return;
    }
    const prompt = formatUploadPrompt(saved, e.caption);
    this.activateSession(target);
    this.missed.delete(target);
    void this.o.sendToDaemon(this.browserId, { type: "input.text", v: 1, reqId: this.req("input"), sessionId: target, text: prompt.slice(0, 20000), submit: true });
    const summary = saved.map((s) => `${s.name}（${formatBytes(s.size ?? 0)}）`).join("、");
    await this.send({ text: `📎 已保存到 uploads 并交给 ${this.title(target)}：${summary}` }, target);
  }

  /** R12：/files 或 /f 列出当前会话（或近期全部）产出清单并附带拉取按钮 */
  private async sendFilesList(): Promise<void> {
    if (!this.o.files) { await this.send({ text: "⚠️ 文件服务未就绪。" }); return; }
    const cur = this.resolveCurrent();
    let list = cur ? this.o.files.listArtifacts(cur).filter((a) => a.exists) : [];
    let fromAll = false;
    if (list.length === 0) {
      list = this.o.files.listArtifacts().filter((a) => a.exists);
      fromAll = true;
    }
    if (list.length === 0) {
      await this.send({ text: "当前还没有捕获到产出文件。也可以用 /get <绝对路径> 拉取常用目录或关联目录中的文件。" });
      return;
    }
    const shown = list.slice(0, 10);
    this.lastFilesList = shown;
    const lines = [fromAll ? "📁 近期产出文件（点击按钮直接发到聊天）：" : `📁 ${this.title(cur!)} 产出文件（点击按钮直接发到聊天）：`];
    const rows: ChatButton[][] = [];
    shown.forEach((a, i) => {
      const scopeTag = a.scope === "cwd" ? "项目" : a.scope === "linked" ? `关联·${a.dirLabel}` : a.scope === "uploads" ? "上传" : `外部·${a.dirLabel}`;
      lines.push(`${i + 1}. ${a.name}（${formatBytes(a.size)} · ${scopeTag}）`);
      rows.push([this.btn(`📥 ${i + 1}. ${a.name}`, { t: "file", path: a.path })]);
    });
    if (list.length > shown.length) lines.push(`…共 ${list.length} 个文件，更多请在手机网页端「文件」中查看。`);
    await this.send({ text: lines.join("\n"), buttons: rows }, cur ?? undefined);
  }

  private async handleGetCommand(arg: string): Promise<void> {
    if (!arg) { await this.send({ text: "用法：/get <序号或文件绝对路径>（先发 /files 查看序号）" }); return; }
    let targetPath = arg.replace(/^["']|["']$/g, "");
    if (/^\d+$/.test(targetPath)) {
      const idx = Number(targetPath) - 1;
      const item = this.lastFilesList[idx];
      if (!item) { await this.send({ text: "序号无效，请先发送 /files 查看列表。" }); return; }
      targetPath = item.path;
    }
    await this.sendFileByPath(targetPath);
  }

  /** Agent 通过 send_file 主动推送本机文件到当前已绑定的聊天窗口 */
  async pushFile(rawPath: string, opts?: { sessionId?: string; note?: string }): Promise<{ ok: boolean; reason?: string }> {
    const b = this.binding();
    if (!b || this.stopped) return { ok: false, reason: "未绑定账号" };
    if (!this.o.files) return { ok: false, reason: "文件服务未就绪" };
    if (!this.o.transport.sendFile) return { ok: false, reason: `${this.label} 通道不支持发送文件` };
    const r = this.o.files.resolveReadableFile(rawPath);
    if (!r.ok) return { ok: false, reason: r.message };
    const maxSend = this.o.transport.maxSendFileBytes ?? 50 * 1024 * 1024;
    if (r.size > maxSend) {
      await this.send({ text: `📎 「${r.name}」（${formatBytes(r.size)}）超过 ${this.label} 发送上限（${Math.round(maxSend / 1048576)} MiB），已加入手机网页端「文件」列表，请前往网页端下载。` }, opts?.sessionId);
      return { ok: false, reason: `超过 ${this.label} ${Math.round(maxSend / 1048576)} MiB 上限（已加入网页文件列表）` };
    }
    const caption = opts?.note ? `${opts.note}\n${r.name} (${formatBytes(r.size)})` : `${r.name} (${formatBytes(r.size)})`;
    const mid = await this.enqueue(() => this.o.transport.sendFile!(b.chatId, r.path, { name: r.name, caption }));
    if (!mid) return { ok: false, reason: `发送到 ${this.label} 失败，请检查机器人文件权限或网络` };
    if (opts?.sessionId) this.msgSession.set(mid, opts.sessionId);
    return { ok: true };
  }

  private async sendFileByPath(rawPath: string): Promise<boolean> {
    const b = this.binding();
    if (!b || !this.o.files) return false;
    if (!this.o.transport.sendFile) {
      await this.send({ text: `⚠️ ${this.label} 通道暂不支持发送文件。` });
      return false;
    }
    const r = this.o.files.resolveReadableFile(rawPath);
    if (!r.ok) {
      await this.send({ text: `⚠️ 无法拉取文件：${r.message}` });
      return false;
    }
    const maxSend = this.o.transport.maxSendFileBytes ?? 50 * 1024 * 1024;
    if (r.size > maxSend) {
      await this.send({ text: `⚠️ 「${r.name}」（${formatBytes(r.size)}）超过 ${this.label} 发送上限（${Math.round(maxSend / 1048576)} MiB），请改用手机网页端下载。` });
      return false;
    }
    const mid = await this.enqueue(() => this.o.transport.sendFile!(b.chatId, r.path, { name: r.name, caption: `${r.name} (${formatBytes(r.size)})` }));
    if (!mid) {
      await this.send({ text: `⚠️ 发送「${r.name}」失败，请检查机器人文件权限或网络后重试。` });
      return false;
    }
    return true;
  }
  private async onButton(e: Extract<ChatEvent, { kind: "button" }>): Promise<void> {
    const a = this.buttons.get(e.data);
    if (!a) { await this.o.transport.ackButton(e.callbackId, "按钮已失效"); return; }
    if (a.t === "session") {
      if (!this.sessions.has(a.sessionId)) { await this.o.transport.ackButton(e.callbackId, "会话已结束"); return; }
      await this.o.transport.ackButton(e.callbackId, "已切换");
      const caught = await this.catchupSession(a.sessionId);
      if (!caught) await this.send({ text: `当前会话：${this.title(a.sessionId)}` }, a.sessionId);
      return;
    }
    if (a.t === "open") {
      await this.o.transport.ackButton(e.callbackId, "正在打开…");
      void this.o.sendToDaemon(this.browserId, { type: "session.open", v: 1, reqId: this.req("open"), cwd: a.cwd, continueLast: false });
      return;
    }
    if (a.t === "file") {
      await this.o.transport.ackButton(e.callbackId, "正在发送文件…");
      await this.sendFileByPath(a.path);
      return;
    }
    if (a.t === "cmd") {
      await this.o.transport.ackButton(e.callbackId);
      if (a.cmd === "list") await this.sendList();
      else if (a.cmd === "new") await this.sendNew();
      else if (a.cmd === "files") await this.sendFilesList();
      else if (a.cmd === "screen") {
        const target = this.resolveCurrent();
        if (!target) { await this.send({ text: this.sessions.size === 0 ? "当前没有会话。发送 /new 新建一个。" : "有多个会话，请先发送 /list 选择当前会话。" }); return; }
        this.activateSession(target);
        const snap = await this.requestSnapshot(target);
        if (snap === null) { await this.send({ text: `⚠️ 无法获取 ${this.title(target)} 的终端画面，请稍后重试。` }, target); return; }
        await this.openOrUpdateTuiCard(target, "/screen", snap, snap, true);
      } else if (a.cmd === "esc") {
        await this.sendEsc(e);
      } else {
        await this.sendCommandMenu();
      }
      return;
    }
    if (a.t === "tui_key") {
      const tc = this.activeTui.get(a.sessionId);
      if (!tc) { await this.o.transport.ackButton(e.callbackId, "终端卡片已关闭"); return; }
      if (tc.busy) { await this.o.transport.ackButton(e.callbackId, "正在刷新…"); return; }
      await this.o.transport.ackButton(e.callbackId, a.key === "refresh" ? "已刷新" : "已发送");
      await this.handleTuiKey(a.sessionId, a.key);
      return;
    }
    const c = this.cards.get(a.decisionId);
    if (!c || c.closed) { await this.o.transport.ackButton(e.callbackId, "这个选择已经处理过了"); return; }
    if (a.t === "answer") {
      this.respond(c, a.answer);
      await this.o.transport.ackButton(e.callbackId, "已提交");
      return;
    }
    const qs = c.decision.questions ?? [];
    if (a.t === "opt") {
      if (!this.needsSubmit(c.decision)) {
        c.picked.set(a.qi, new Set([a.label]));
        this.respond(c, { action: "answer", answers: { [qs[a.qi]!.question]: [a.label] } });
        await this.o.transport.ackButton(e.callbackId, "已提交");
        return;
      }
      const set = c.picked.get(a.qi) ?? new Set<string>();
      if (qs[a.qi]?.multiSelect) { if (set.has(a.label)) set.delete(a.label); else set.add(a.label); }
      else { set.clear(); set.add(a.label); }
      c.picked.set(a.qi, set);
      await this.o.transport.ackButton(e.callbackId);
      if (c.messageId) await this.edit(c.messageId, this.cardMessage(c));
      return;
    }
    // submit
    if (!qs.every((_q, qi) => (c.picked.get(qi)?.size ?? 0) > 0)) { await this.o.transport.ackButton(e.callbackId, "还有问题没选"); return; }
    const answers: Record<string, string[]> = {};
    qs.forEach((q, qi) => { answers[q.question] = [...(c.picked.get(qi) ?? [])]; });
    this.respond(c, { action: "answer", answers });
    await this.o.transport.ackButton(e.callbackId, "已提交");
  }
}
