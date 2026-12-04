import { createHash } from "node:crypto";
import type { Block, SessionState } from "@claudedock/shared";
import { truncateBytes } from "@claudedock/shared";
import { BlockStore, type BlockInput } from "./block-store";
import type { ArtifactTracker } from "./artifacts";
import { JsonlReader, JSONL_RETRY_DELAYS } from "./jsonl-reader";
import { formatTool, makeResultPreview, fullResultText, isTaskTool } from "./tool-format";

export interface PhoneTextEntry { text: string; at: number }
export interface BlockEngineOptions {
  cwd: string;
  store?: BlockStore;
  artifacts?: ArtifactTracker;
  doneMinSeconds?: number;
  onBlocks?: (blocks: Block[]) => void;
  onState?: (state: SessionState) => void;
  onPush?: (kind: "decision" | "done" | "error") => void;
  getPhoneTexts?: () => Array<string | PhoneTextEntry>;
}
function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function s(v: unknown): string | undefined { return typeof v === "string" && v ? v : undefined; }
export function toolMatchKey(toolName: string, toolInput: unknown): string {
  return createHash("sha256").update(`${toolName}\n${JSON.stringify(toolInput ?? null)}`).digest("hex");
}

export function cleanTopicText(raw: string): string | undefined {
  let s = raw.trim();
  if (!s) return undefined;
  // 若是手机上传附件拼接的提示，剥离路径头只留用户指令
  if (s.startsWith("[已上传文件")) {
    const idx = s.indexOf("\n\n");
    if (idx >= 0) s = s.slice(idx + 2).trim();
  }
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

export class BlockEngine {
  readonly store: BlockStore;
  private cwd: string;
  private opts: BlockEngineOptions;
  private _state: SessionState = { phase: "starting", since: Date.now(), activeTools: 0 };
  private reader: JsonlReader | null = null;
  private retryTimers: ReturnType<typeof setTimeout>[] = [];
  private toolBlockByUseId = new Map<string, string>();
  private lastAssistantBlockId: string | null = null;
  private turnStartedAt = 0;
  private counter = 0;
  private commandCounter = 0;
  claudeSessionId: string | undefined;
  transcriptPath: string | undefined;
  model: string | undefined;
  permissionMode: string | undefined;
  /** 本会话首条有效提问，作为没有 Claude 原生 summary 时的主题兜底 */
  private firstPromptTopic: string | undefined;
  private phoneTexts: PhoneTextEntry[] = [];
  /** Stop 时 JSONL 里还没有对应文字而新建的 final 块，等 JSONL 补读到相同文字时认领（P17-S4） */
  private pendingFinal: { blockId: string; text: string } | null = null;
  /** messageId → 已认领的块 id */
  private aliasByMessage = new Map<string, string>();

  constructor(opts: BlockEngineOptions) {
    this.cwd = opts.cwd; this.opts = opts; this.store = opts.store ?? new BlockStore();
  }
  get state(): SessionState { return { ...this._state }; }
  get readerParseErrors(): number { return this.reader?.parseErrors ?? 0; }
  /** 会话主题：优先使用 Claude 原生 JSONL summary/custom-title，否则取首条有效用户提问 */
  get topic(): string | undefined {
    const native = this.reader?.sessionSummary ? cleanTopicText(this.reader.sessionSummary) : undefined;
    return native ?? this.firstPromptTopic;
  }

  notePhoneText(text: string, at = Date.now()): void {
    this.phoneTexts.push({ text, at });
    if (this.phoneTexts.length > 50) this.phoneTexts.splice(0, this.phoneTexts.length - 50);
  }
  private isPhoneText(prompt: string, at: number): boolean {
    const norm = prompt.trim();
    const pool: PhoneTextEntry[] = [...this.phoneTexts];
    if (this.opts.getPhoneTexts) for (const e of this.opts.getPhoneTexts()) pool.push(typeof e === "string" ? { text: e, at } : e);
    return pool.some((e) => e.text.trim() === norm && Math.abs(at - e.at) <= 120000);
  }
  private emit(block: Block): void { try { this.opts.onBlocks?.([block]); } catch { /* ignore */ } }
  private upsert(input: BlockInput): Block { const b = this.store.upsert(input); this.emit(b); return b; }
  private setState(phase: SessionState["phase"], label?: string): void {
    const active = this._state.activeTools;
    const changed = this._state.phase !== phase || this._state.label !== label;
    this._state = { phase, since: changed ? Date.now() : this._state.since, ...(label ? { label } : {}), activeTools: active };
    if (changed) { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
  }
  private setActive(n: number, phaseIfTool?: SessionState["phase"], label?: string): void {
    this._state = { ...this._state, activeTools: Math.max(0, n) };
    if (phaseIfTool) this.setState(phaseIfTool, label); else { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
    // setState 保留 activeTools（它读 this._state.activeTools）
  }
  /** 供 decisions 等外部模块更新块/状态 */
  upsertExternal(input: BlockInput): Block { return this.upsert(input); }
  setPhaseExternal(phase: SessionState["phase"], label?: string): void { this.setState(phase, label); }
  getPhase(): SessionState["phase"] { return this._state.phase; }

  private ensureReader(path?: string): JsonlReader | null {
    if (path && path !== this.transcriptPath) { this.transcriptPath = path; this.reader = new JsonlReader(path); }
    if (!this.reader && this.transcriptPath) this.reader = new JsonlReader(this.transcriptPath);
    return this.reader;
  }
  readJsonlNow(): void {
    const r = this.reader; if (!r) return;
    const res = r.readNew();
    // 按文件中的先后处理文字与思考摘要（P18-S11）
    for (const o of res.order) {
      if (o.kind === "thinking") {
        const th = res.thinking[o.index]!;
        this.upsert({ id: `t-${th.key}`, ts: Date.now(), kind: "thinking", text: truncateBytes(th.text, 65536) });
        continue;
      }
      const a = res.assistantTexts[o.index]!;
      let id = this.aliasByMessage.get(a.messageId) ?? `a-${a.messageId}`;
      // 真实时序下 JSONL 晚于 Stop 写入：文字与待认领的 final 块相同时并入该块，不再新建（否则最终回复显示两次）
      if (!this.store.get(id) && this.pendingFinal && a.text.trim() === this.pendingFinal.text) {
        id = this.pendingFinal.blockId;
        this.aliasByMessage.set(a.messageId, id);
        this.pendingFinal = null;
      }
      const existing = this.store.get(id);
      const isFinal = existing && existing.kind === "assistant" ? existing.final : false;
      const b = this.upsert({ id, ts: Date.now(), kind: "assistant", markdown: truncateBytes(a.text, 65536), final: isFinal });
      this.lastAssistantBlockId = b.id;
    }
    for (const c of res.commands) {
      const id = `c-${++this.commandCounter}`;
      this.upsert({ id, ts: Date.now(), kind: "command", name: c.name, ...(c.args ? { args: c.args } : {}), ...(c.output !== undefined ? { output: c.output } : {}) });
    }
  }
  scheduleJsonlReads(): void {
    this.readJsonlNow();
    if (this.retryTimers.length) return; // 合并到同一调度
    for (const d of JSONL_RETRY_DELAYS) {
      const t = setTimeout(() => { this.retryTimers = this.retryTimers.filter((x) => x !== t); this.readJsonlNow(); }, d);
      (t as unknown as { unref?: () => void }).unref?.();
      this.retryTimers.push(t);
    }
  }
  dispose(): void { for (const t of this.retryTimers) clearTimeout(t); this.retryTimers = []; }

  private toolBlockId(body: Record<string, unknown>): string {
    const uid = s(body.tool_use_id);
    return uid ? `t-${uid}` : `t-auto-${++this.counter}`;
  }

  handleEvent(event: string, bodyRaw: unknown, receivedAt = Date.now()): void {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    if (s(body.session_id)) this.claudeSessionId = s(body.session_id);
    if (s(body.model)) this.model = s(body.model);
    if (s(body.permission_mode)) this.permissionMode = s(body.permission_mode);
    const tp = s(body.transcript_path);
    const needJsonl = ["PreToolUse", "PostToolUse", "Stop", "SubagentStop", "UserPromptSubmit"].includes(event);
    if (tp) this.ensureReader(tp);
    try {
      switch (event) {
        case "SessionStart": {
          const source = s(body.source);
          if (tp) this.ensureReader(tp);
          if (source === "resume" && this.reader) {
            for (const h of this.reader.readHistory(50)) {
              if (h.kind === "user") {
                if (!this.firstPromptTopic) this.firstPromptTopic = cleanTopicText(h.text);
                this.upsert({ id: `h-u-${++this.counter}`, ts: receivedAt, kind: "user", text: h.text, origin: "unknown" });
              }
              else { const id = h.messageId ? `a-${h.messageId}` : `h-a-${++this.counter}`; const b = this.upsert({ id, ts: receivedAt, kind: "assistant", markdown: truncateBytes(h.text, 65536), final: false }); this.lastAssistantBlockId = b.id; }
            }
            // 回填后偏移移到文件末尾，避免重复
            this.reader.readNew();
          } else if (source === "clear") {
            this.upsert({ id: `n-clear-${++this.counter}`, ts: receivedAt, kind: "notice", level: "info", text: "会话已清空" });
          }
          this.setState("idle");
          break;
        }
        case "UserPromptSubmit": {
          const prompt = typeof body.prompt === "string" ? body.prompt : "";
          if (!this.firstPromptTopic && !prompt.trim().startsWith("/")) {
            this.firstPromptTopic = cleanTopicText(prompt);
          }
          this.turnStartedAt = receivedAt;
          this.pendingFinal = null; // 新一轮开始，上一轮未认领的 final 不再等待
          this.upsert({ id: `u-${receivedAt}-${++this.counter}`, ts: receivedAt, kind: "user", text: prompt, origin: this.isPhoneText(prompt, receivedAt) ? "phone" : "pc" });
          this.setState("thinking");
          break;
        }
        case "PreToolUse": {
          // 先读一次 JSONL：工具调用前已写入的思考摘要与说明文字排在工具之前（P18-S11）
          this.readJsonlNow();
          const name = s(body.tool_name) ?? "unknown";
          const fmt = formatTool(name, body.tool_input, this.cwd);
          const id = this.toolBlockId(body);
          if (s(body.tool_use_id)) this.toolBlockByUseId.set(s(body.tool_use_id)!, id);
          const agentId = s(body.agent_id);
          const b = this.upsert({ id, ts: receivedAt, kind: "tool", toolUseId: s(body.tool_use_id) ?? id, name, ...(fmt.mcpServer ? { mcpServer: fmt.mcpServer } : {}), category: fmt.category, title: fmt.title, inputPreview: fmt.inputPreview, status: "running", startedAt: receivedAt, hasFull: false, ...(fmt.diff ? { diff: fmt.diff } : {}), ...(agentId ? { agentId } : {}) });
          void b;
          if (isTaskTool(name)) {
            const todos = isRec(body.tool_input) && Array.isArray(body.tool_input.todos) ? body.tool_input.todos : (isRec(body.tool_input) && Array.isArray(body.tool_input.tasks) ? body.tool_input.tasks : null);
            if (todos) {
              const items = todos.filter(isRec).map((t, i) => ({ id: String(t.id ?? i + 1), text: String(t.text ?? t.content ?? t.subject ?? ""), status: (t.status === "in_progress" || t.status === "completed" ? t.status : "pending") as "pending" | "in_progress" | "completed" }));
              this.upsert({ id: "tasks", ts: receivedAt, kind: "tasks", items });
            }
          }
          this._state = { ...this._state, activeTools: this._state.activeTools + 1 };
          this.setState("tool", fmt.title);
          break;
        }
        case "PostToolUse":
        case "PostToolUseFailure": {
          const isFail = event === "PostToolUseFailure";
          const uid = s(body.tool_use_id);
          const id = uid ? (this.toolBlockByUseId.get(uid) ?? `t-${uid}`) : `t-auto-${++this.counter}`;
          const existing = this.store.get(id);
          const name = s(body.tool_name) ?? (existing && existing.kind === "tool" ? existing.name : "unknown");
          const fmt = formatTool(name, body.tool_input, this.cwd);
          const endedAt = receivedAt;
          const startedAt = existing && existing.kind === "tool" ? existing.startedAt : receivedAt;
          const durationMs = typeof body.duration_ms === "number" ? body.duration_ms : (existing ? endedAt - startedAt : undefined);
          const full = fullResultText(body.tool_response);
          const hasFull = !!full && full !== "null" && full !== "{}";
          if (hasFull) this.store.putFull(id, full);
          const errText = isFail ? (body.is_interrupt === true ? "已中断" : (s(body.error) ?? "error")) : undefined;
          this.upsert({
            id, ts: receivedAt, kind: "tool", toolUseId: uid ?? id, name,
            ...(fmt.mcpServer || (existing?.kind === "tool" ? existing.mcpServer : undefined) ? { mcpServer: fmt.mcpServer ?? (existing as { mcpServer?: string }).mcpServer } : {}),
            category: existing?.kind === "tool" ? existing.category : fmt.category,
            title: existing?.kind === "tool" ? existing.title : fmt.title,
            inputPreview: existing?.kind === "tool" ? existing.inputPreview : fmt.inputPreview,
            status: isFail ? "error" : "ok", startedAt, endedAt, ...(durationMs !== undefined ? { durationMs } : {}),
            ...(!isFail ? { resultPreview: makeResultPreview(body.tool_response) } : {}),
            hasFull, ...(errText ? { error: errText } : {}),
            ...((existing?.kind === "tool" && existing.diff) || fmt.diff ? { diff: (existing as { diff?: never })?.diff ?? fmt.diff! } : {}),
            ...((s(body.agent_id) || (existing?.kind === "tool" ? existing.agentId : undefined)) ? { agentId: s(body.agent_id) ?? (existing as { agentId?: string }).agentId } : {}),
          });
          if (existing) {
            this._state = { ...this._state, activeTools: Math.max(0, this._state.activeTools - 1) };
            if (this._state.activeTools === 0 && this._state.phase === "tool") this.setState("thinking"); else { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
          }
          if (!isFail) {
            try { this.opts.artifacts?.observeToolResult(name, body.tool_input, body.tool_response); } catch { /* ignore */ }
          }
          break;
        }
        case "PermissionDenied": {
          const uid = s(body.tool_use_id);
          const id = uid ? this.toolBlockByUseId.get(uid) : undefined;
          const existing = id ? this.store.get(id) : undefined;
          if (existing && existing.kind === "tool") {
            this.upsert({ ...existing, ts: receivedAt, kind: "tool", status: "denied", endedAt: receivedAt });
            this._state = { ...this._state, activeTools: Math.max(0, this._state.activeTools - 1) };
            if (this._state.activeTools === 0 && this._state.phase === "tool") this.setState("thinking");
          }
          break;
        }
        case "SubagentStart": {
          const aid = s(body.agent_id) ?? `agent-${++this.counter}`;
          this.upsert({ id: `s-${aid}`, ts: receivedAt, kind: "subagent", agentId: aid, ...(s(body.agent_type) ? { agentType: s(body.agent_type) } : {}), status: "running", startedAt: receivedAt });
          break;
        }
        case "SubagentStop": {
          const aid = s(body.agent_id) ?? "";
          const id = aid ? `s-${aid}` : `s-stop-${++this.counter}`;
          const existing = this.store.get(id);
          this.upsert({ id, ts: receivedAt, kind: "subagent", agentId: aid || id, ...(s(body.agent_type) ? { agentType: s(body.agent_type) } : (existing?.kind === "subagent" ? { agentType: existing.agentType } : {})), status: "done", startedAt: existing?.kind === "subagent" ? existing.startedAt : receivedAt, endedAt: receivedAt, ...(s(body.last_assistant_message) ? { finalText: s(body.last_assistant_message) } : {}) });
          break;
        }
        case "PreCompact": this.upsert({ id: "compact", ts: receivedAt, kind: "compact", phase: "start" }); this.setState("compacting"); break;
        case "PostCompact": this.upsert({ id: "compact", ts: receivedAt, kind: "compact", phase: "done" }); this.setState("idle"); break;
        case "Notification": {
          const nt = s(body.notification_type);
          if (nt === "idle_prompt") { if (this._state.phase !== "waiting_decision") this.setState("waiting_input"); }
          else if (nt === "elicitation_dialog") { this.upsert({ id: `n-elicit-${++this.counter}`, ts: receivedAt, kind: "notice", level: "info", text: "Claude 需要在终端中输入，请打开终端面板" }); this.setState("waiting_input"); }
          break;
        }
        case "Stop": {
          const lastMsg = s(body.last_assistant_message) ?? "";
          // 立即补读后去重
          this.readJsonlNow();
          let done = false;
          if (lastMsg) {
            const lastB = this.lastAssistantBlockId ? this.store.get(this.lastAssistantBlockId) : undefined;
            if (lastB && lastB.kind === "assistant" && lastB.markdown === lastMsg && lastB.ts >= this.turnStartedAt) {
              this.upsert({ ...lastB, ts: receivedAt, kind: "assistant", final: true }); done = true;
            } else {
              // 找本轮内文本相同的 assistant（不能匹配到之前轮次的同文回复）
              const found = this.store.all().find((b) => b.kind === "assistant" && b.markdown === lastMsg && b.ts >= this.turnStartedAt);
              if (found && found.kind === "assistant") { this.upsert({ ...found, ts: receivedAt, kind: "assistant", final: true }); done = true; }
            }
            if (!done) {
              const b = this.upsert({ id: `a-final-${++this.counter}`, ts: receivedAt, kind: "assistant", markdown: truncateBytes(lastMsg, 65536), final: true });
              this.lastAssistantBlockId = b.id;
              this.pendingFinal = { blockId: b.id, text: lastMsg.trim() };
            }
            try { this.opts.artifacts?.observeFinalMessage(lastMsg); } catch { /* ignore */ }
          }
          this.setState("idle");
          const secs = this.opts.doneMinSeconds ?? 30;
          if (this.turnStartedAt && (receivedAt - this.turnStartedAt) >= secs * 1000) { try { this.opts.onPush?.("done"); } catch { /* ignore */ } }
          break;
        }
        case "StopFailure": {
          this.upsert({ id: `n-sf-${++this.counter}`, ts: receivedAt, kind: "notice", level: "error", text: s(body.error) ?? "error" });
          this.setState("idle");
          try { this.opts.onPush?.("error"); } catch { /* ignore */ }
          break;
        }
        case "SessionEnd": this.setState("ended"); break;
        default: break;
      }
    } catch { /* 容错：单个 hook 不得让引擎崩溃 */ }
    if (needJsonl) this.scheduleJsonlReads();
  }
}
