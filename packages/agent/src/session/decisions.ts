import type { Decision, DecisionAnswer } from "@claudedock/shared";
import { truncateBytes } from "@claudedock/shared";
import type { BlockEngine } from "./block-engine";
import { toolMatchKey } from "./block-engine";
import { formatTool } from "./tool-format";

function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function s(v: unknown): string | undefined { return typeof v === "string" && v ? v : undefined; }

export type DecisionOutcome = "allowed" | "denied" | "answered" | "cancelled" | "timeout";
export type DecisionBy = "phone" | "pc" | "system";
type BlockStatus = "pending" | "allowed" | "denied" | "answered" | "cancelled" | "timeout";

interface Pending {
  decision: Decision;
  body: Record<string, unknown>;
  resolve: (v: unknown) => void;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  prevPhase: string;
  agentId: string | undefined;
  toolUseId: string | undefined;
  matchKey: string;
  onAbort: (() => void) | null;
  signal: AbortSignal | undefined;
}

export interface DecisionManagerOptions {
  engine: BlockEngine;
  cwd: string;
  holdSeconds?: number;
  onDecisionOpen?: (d: Decision) => void;
  onDecisionClosed?: (decisionId: string, outcome: DecisionOutcome, by: DecisionBy) => void;
  onPush?: (kind: "decision" | "done" | "error") => void;
}

export function buildDecisionOutput(answer: DecisionAnswer, body: Record<string, unknown>): Record<string, unknown> {
  const toolInput = isRec(body.tool_input) ? body.tool_input : {};
  let decision: Record<string, unknown>;
  switch (answer.action) {
    case "allow": decision = { behavior: "allow" }; break;
    case "allow_session": {
      const sugg = Array.isArray(body.permission_suggestions) ? body.permission_suggestions : [];
      const updated = sugg.map((x) => (isRec(x) ? { ...x, destination: "session" } : x));
      decision = { behavior: "allow", updatedPermissions: updated };
      break;
    }
    case "deny": decision = { behavior: "deny", message: answer.message ?? "用户在手机上拒绝", interrupt: false }; break;
    case "answer": {
      const answers: Record<string, string> = {};
      for (const [q, labels] of Object.entries(answer.answers)) answers[q] = labels.join(",");
      decision = { behavior: "allow", updatedInput: { ...toolInput, answers } };
      break;
    }
    case "approve_plan": decision = { behavior: "allow", updatedInput: toolInput }; break;
    case "reject_plan": decision = { behavior: "deny", message: answer.message ?? "请修改计划", interrupt: false }; break;
  }
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
}
/** 卡片标题：提问与计划用易懂的中文标题（工具名 AskUserQuestion / ExitPlanMode 对手机用户没有意义，P18-S5） */
export function decisionTitle(kind: Decision["kind"], toolTitle: string, questionCount: number): string {
  if (kind === "question") return questionCount > 1 ? `Claude 提问（${questionCount} 题）` : "Claude 提问";
  if (kind === "plan") return "Claude 的计划，等你批准";
  return toolTitle;
}
const INTERACTIVE_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** 去掉工具输入里的回答类字段（电脑作答后 PostToolUse 会带上），用于匹配 */
export function stripAnswerFields(toolName: string, input: unknown): unknown {
  if (!isRec(input)) return input;
  if (toolName === "AskUserQuestion") { const { answers: _a, annotations: _b, ...rest } = input; return rest; }
  return input;
}
export function outcomeForAnswer(answer: DecisionAnswer): { outcome: DecisionOutcome; blockStatus: BlockStatus } {
  switch (answer.action) {
    case "allow": case "allow_session": case "approve_plan": return { outcome: "allowed", blockStatus: "allowed" };
    case "deny": case "reject_plan": return { outcome: "denied", blockStatus: "denied" };
    case "answer": return { outcome: "answered", blockStatus: "answered" };
  }
}

/** 宿主自己发起的选择（不经过 PermissionRequest hook），例如信任目录提示（P17-S8） */
interface LocalPending {
  decision: Decision;
  onAnswer: (answer: DecisionAnswer) => { ok: boolean; code?: string };
  closed: boolean;
}

export class DecisionManager {
  private engine: BlockEngine;
  private opts: DecisionManagerOptions;
  private pending = new Map<string, Pending>();
  private local = new Map<string, LocalPending>();
  private counter = 0;
  constructor(opts: DecisionManagerOptions) { this.opts = opts; this.engine = opts.engine; }
  get pendingCount(): number { return this.pending.size + this.local.size; }
  pendingDecisions(): Decision[] { return [...[...this.pending.values()].map((p) => p.decision), ...[...this.local.values()].map((l) => l.decision)]; }
  dispose(): void {
    for (const p of [...this.pending.values()]) this.finish(p, "cancelled", "system", "cancelled", {});
    for (const id of [...this.local.keys()]) this.closeLocal(id, "cancelled", "system");
  }

  /**
   * 打开一个宿主自己发起的选择：生成 decision 块并推送给手机。手机回答时调用 onAnswer（由它执行按键等动作），
   * 返回 ok 后记为手机处理；电脑上先处理时由调用方 closeLocal(by:"pc")。
   */
  openLocal(d: Omit<Decision, "decisionId" | "createdAt" | "canAllowSession">, onAnswer: LocalPending["onAnswer"]): string {
    const decision: Decision = { ...d, decisionId: crypto.randomUUID(), createdAt: Date.now(), canAllowSession: false };
    this.engine.upsertExternal({ id: `d-${decision.decisionId}`, ts: decision.createdAt, kind: "decision", decisionId: decision.decisionId, summary: decision.title, status: "pending" });
    this.local.set(decision.decisionId, { decision, onAnswer, closed: false });
    try { this.opts.onDecisionOpen?.(decision); } catch { /* ignore */ }
    try { this.opts.onPush?.("decision"); } catch { /* ignore */ }
    return decision.decisionId;
  }
  isLocalOpen(decisionId: string): boolean { return this.local.has(decisionId); }
  closeLocal(decisionId: string, outcome: DecisionOutcome, by: DecisionBy): void {
    const l = this.local.get(decisionId);
    if (!l || l.closed) return;
    l.closed = true;
    this.local.delete(decisionId);
    const blockStatus: BlockStatus = outcome;
    this.engine.upsertExternal({ id: `d-${decisionId}`, ts: Date.now(), kind: "decision", decisionId, summary: l.decision.title, status: blockStatus, by });
    try { this.opts.onDecisionClosed?.(decisionId, outcome, by); } catch { /* ignore */ }
  }

  handlePermissionRequest(bodyRaw: unknown, signal?: AbortSignal): Promise<unknown> {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    const toolName = s(body.tool_name) ?? "unknown";
    const toolInput = isRec(body.tool_input) ? body.tool_input : {};
    const fmt = formatTool(toolName, toolInput, this.opts.cwd);
    const kind: Decision["kind"] = toolName === "AskUserQuestion" ? "question" : toolName === "ExitPlanMode" ? "plan" : "permission";
    let questions: Decision["questions"];
    if (kind === "question" && Array.isArray(toolInput.questions)) {
      questions = toolInput.questions.filter(isRec).map((q) => ({
        question: String(q.question ?? ""), ...(typeof q.header === "string" ? { header: q.header } : {}),
        multiSelect: q.multiSelect === true,
        options: (Array.isArray(q.options) ? q.options : []).filter(isRec).map((o) => ({
          label: String(o.label ?? ""), ...(typeof o.description === "string" ? { description: o.description } : {}),
          ...(typeof o.preview === "string" && o.preview ? { preview: truncateBytes(o.preview, 4096) } : {}), // P18-S5：保留选项预览
        })),
      }));
    }
    const plan = kind === "plan" && typeof toolInput.plan === "string" ? truncateBytes(toolInput.plan, 65536) : undefined;
    const decision: Decision = {
      decisionId: crypto.randomUUID(), kind, toolName, title: decisionTitle(kind, fmt.title, questions?.length ?? 0), inputPreview: fmt.inputPreview,
      createdAt: Date.now(), canAllowSession: Array.isArray(body.permission_suggestions) && body.permission_suggestions.length > 0,
      ...(questions ? { questions } : {}), ...(plan !== undefined ? { plan } : {}),
    };
    const prevPhase = this.engine.state.phase;
    // decision 块
    this.engine.upsertExternal({ id: `d-${decision.decisionId}`, ts: decision.createdAt, kind: "decision", decisionId: decision.decisionId, summary: decision.title, status: "pending", ...(s(body.agent_id) ? { agentId: s(body.agent_id) } : {}) });
    this.engine.setPhaseExternal("waiting_decision");
    try { this.opts.onDecisionOpen?.(decision); } catch { /* ignore */ }
    try { this.opts.onPush?.("decision"); } catch { /* ignore */ }
    return new Promise<unknown>((resolve) => {
      const p: Pending = {
        decision, body, resolve, closed: false, timer: null, prevPhase,
        agentId: s(body.agent_id), toolUseId: s(body.tool_use_id), matchKey: toolMatchKey(toolName, stripAnswerFields(toolName, toolInput)), onAbort: null, signal,
      };
      const hold = (this.opts.holdSeconds ?? 590) * 1000;
      p.timer = setTimeout(() => this.finish(p, "timeout", "system", "timeout", {}), hold);
      (p.timer as unknown as { unref?: () => void }).unref?.();
      if (signal) {
        const onAbort = () => this.finish(p, "cancelled", "pc", "cancelled", {});
        p.onAbort = onAbort;
        if (signal.aborted) { this.pending.set(decision.decisionId, p); onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(decision.decisionId, p);
    });
  }

  respond(decisionId: string, answer: DecisionAnswer): { ok: boolean; code?: string } {
    const l = this.local.get(decisionId);
    if (l) {
      let r: { ok: boolean; code?: string };
      try { r = l.onAnswer(answer); } catch { r = { ok: false, code: "invalid" }; }
      if (!r.ok) return r;
      this.closeLocal(decisionId, outcomeForAnswer(answer).outcome, "phone");
      return { ok: true };
    }
    const p = this.pending.get(decisionId);
    if (!p || p.closed) return { ok: false, code: "decision_closed" };
    const { outcome, blockStatus } = outcomeForAnswer(answer);
    this.finish(p, outcome, "phone", blockStatus, buildDecisionOutput(answer, p.body));
    return { ok: true };
  }
  notifyAbort(bodyRaw: unknown): void {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    const p = this.findMatch(body);
    if (p) this.finish(p, "cancelled", "pc", "cancelled", {});
  }
  /** PostToolUse/PostToolUseFailure/PermissionDenied 到达且仍 pending 时视为电脑先答（已关闭者忽略） */
  notifyToolEvent(_event: string, bodyRaw: unknown): void {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    const p = this.findMatch(body);
    if (p) this.finish(p, "cancelled", "pc", "cancelled", {});
  }
  /**
   * 回合信号：UserPromptSubmit / Stop / SubagentStop 只关闭同一 agent_id 的选择（主会话无 agent_id）。
   * 主会话结束不关闭子代理的选择（后台子代理可能仍在等待）；SubagentStop 必须带 agent_id（P18-S6）。
   */
  notifySessionSignal(event: string, bodyRaw: unknown): void {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    const aid = s(body.agent_id);
    if (event === "SubagentStop" && !aid) return;
    for (const p of [...this.pending.values()]) {
      if ((p.agentId ?? undefined) === (aid ?? undefined)) this.finish(p, "cancelled", "pc", "cancelled", {});
    }
  }
  /**
   * 电脑先答的匹配（P18-S6 修订）：PermissionRequest 没有 tool_use_id（T2 实测），按工具名 + 输入匹配。
   * 电脑上作答后，PostToolUse 的输入会多出 answers 等回答字段，因此先去掉回答字段再比较；
   * 仍匹配不上时，仅对必须由用户作答的工具（提问、计划）：同一工具只有一个待处理选择就视为它。
   * 普通工具不做这个兜底——并行的另一条已被规则放行的同名命令结束时，不能误关正在等待的卡片。
   */
  private findMatch(body: Record<string, unknown>): Pending | undefined {
    const uid = s(body.tool_use_id);
    const name = s(body.tool_name) ?? "";
    const key = toolMatchKey(name, stripAnswerFields(name, body.tool_input));
    const sameTool: Pending[] = [];
    for (const p of this.pending.values()) {
      if (uid && p.toolUseId && uid === p.toolUseId) return p;
      if (!uid || !p.toolUseId) { if (p.matchKey === key) return p; }
      if (INTERACTIVE_TOOLS.has(name) && s(p.body.tool_name) === name) sameTool.push(p);
    }
    return sameTool.length === 1 ? sameTool[0] : undefined;
  }
  private finish(p: Pending, outcome: DecisionOutcome, by: DecisionBy, blockStatus: BlockStatus, output: unknown): void {
    if (p.closed) return;
    p.closed = true;
    if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    if (p.signal && p.onAbort) { try { p.signal.removeEventListener("abort", p.onAbort); } catch { /* ignore */ } }
    this.pending.delete(p.decision.decisionId);
    this.engine.upsertExternal({ id: `d-${p.decision.decisionId}`, ts: Date.now(), kind: "decision", decisionId: p.decision.decisionId, summary: p.decision.title, status: blockStatus, by, ...(p.agentId ? { agentId: p.agentId } : {}) });
    try { this.opts.onDecisionClosed?.(p.decision.decisionId, outcome, by); } catch { /* ignore */ }
    if (this.pending.size === 0 && this.engine.state.phase === "waiting_decision") {
      const prev = p.prevPhase === "waiting_decision" ? "thinking" : p.prevPhase;
      const allowed: Array<DecisionManagerOptions["engine"]["state"]["phase"]> = ["starting", "idle", "thinking", "tool", "waiting_input", "compacting", "ended"];
      this.engine.setPhaseExternal((allowed as string[]).includes(prev) ? (prev as never) : "thinking");
    }
    p.resolve(output);
  }
}
