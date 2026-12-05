import { z } from "zod";
import { BlockSchema, LIMITS } from "./blocks";
import { FileAgentMsgSchemas, FileBrowserMsgSchemas } from "./files";
import { KeySpecSchema } from "./keys";
import { TerminalFrameSchema } from "./terminal";
import { parseRaw, type ParseResult } from "./transport";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);
const enc = new TextEncoder();
function maxBytes(max: number) {
  return (s: string, ctx: z.RefinementCtx) => {
    if (enc.encode(s).length > max) ctx.addIssue({ code: "custom", message: `超过 ${max} 字节上限` });
  };
}

export const PhaseSchema = z.enum(["starting", "idle", "thinking", "tool", "waiting_decision", "waiting_input", "compacting", "ended"]);
export type Phase = z.infer<typeof PhaseSchema>;
export const SessionStateSchema = z.object({
  phase: PhaseSchema, since: z.number().finite(), label: z.string().max(1024).optional(),
  activeTools: z.number().int().nonnegative(),
});
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionSummarySchema = z.object({
  sessionId: id, title: z.string(), topic: z.string().max(256).optional(), cwd: z.string(), origin: z.enum(["pc", "phone"]),
  startedAt: z.number().finite(), claudeSessionId: z.string().max(256).optional(),
  model: z.string().max(256).optional(), permissionMode: z.string().max(256).optional(),
  state: SessionStateSchema, pendingDecisions: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const DecisionSchema = z.object({
  decisionId: id, kind: z.enum(["permission", "question", "plan"]), toolName: z.string().min(1).max(256),
  title: z.string(), inputPreview: z.string().superRefine(maxBytes(LIMITS.INPUT_PREVIEW_BYTES)),
  createdAt: z.number().finite(), canAllowSession: z.boolean(),
  questions: z.array(z.object({
    question: z.string(), header: z.string().optional(), multiSelect: z.boolean(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional(), preview: z.string().superRefine(maxBytes(LIMITS.INPUT_PREVIEW_BYTES)).optional() /* P18-S5：选项的代码预览 */ })),
  })).optional(),
  plan: z.string().superRefine(maxBytes(LIMITS.PLAN_BYTES)).optional(),
  viaTerminal: z.boolean().optional(),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const DecisionAnswerSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow") }),
  z.object({ action: z.literal("allow_session") }),
  z.object({ action: z.literal("deny"), message: z.string().max(8192).optional() }),
  z.object({ action: z.literal("answer"), answers: z.record(z.string(), z.array(z.string())) }),
  z.object({ action: z.literal("approve_plan") }),
  z.object({ action: z.literal("reject_plan"), message: z.string().max(8192).optional() }),
]);
export type DecisionAnswer = z.infer<typeof DecisionAnswerSchema>;

export const BrowserMsgSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), v: v1, known: z.record(z.string(), z.number().int().nonnegative()) }),
  z.object({ type: z.literal("session.open"), v: v1, reqId: id, cwd: z.string().min(1), continueLast: z.boolean() }),
  z.object({ type: z.literal("session.close"), v: v1, reqId: id, sessionId: id }),
  z.object({ type: z.literal("input.text"), v: v1, reqId: id, sessionId: id, text: z.string().min(1).max(LIMITS.INPUT_TEXT_MAX), force: z.boolean().optional(), submit: z.boolean().optional() /* false：只输入不回车（P18-S3） */ }),
  z.object({ type: z.literal("input.keys"), v: v1, reqId: id, sessionId: id, keys: z.array(KeySpecSchema).min(1).max(32) }),
  z.object({ type: z.literal("decision.respond"), v: v1, reqId: id, sessionId: id, decisionId: id, answer: DecisionAnswerSchema }),
  z.object({ type: z.literal("terminal.open"), v: v1, sessionId: id, cols: z.number().int().min(20).max(200), rows: z.number().int().min(8).max(100) }),
  z.object({ type: z.literal("terminal.close"), v: v1, sessionId: id }),
  z.object({
    type: z.literal("terminal.scroll"), v: v1, reqId: id, sessionId: id, epoch: z.string().min(1).max(256),
    deltaLines: z.number().int().min(-60).max(60).refine((x) => x !== 0, { message: "deltaLines 不能为 0" }),
  }),
  z.object({ type: z.literal("terminal.refresh"), v: v1, sessionId: id }),
  /** 只读抓取当前终端可见纯文本（不缩放 PC 窗口，供 IM 通用 TUI 交互卡片使用） */
  z.object({ type: z.literal("terminal.snapshot"), v: v1, reqId: id, sessionId: id }),
  z.object({ type: z.literal("block.full"), v: v1, reqId: id, sessionId: id, blockId: id }),
  ...FileBrowserMsgSchemas,
]);
export type BrowserMsg = z.infer<typeof BrowserMsgSchema>;

export const AgentMsgSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"), v: v1,
    device: z.object({ name: z.string(), workDirs: z.array(z.string()), allowAnyDir: z.boolean(), linkedDirs: z.array(z.string()).optional() }),
    sessions: z.array(SessionSummarySchema),
  }),
  z.object({ type: z.literal("session.upsert"), v: v1, session: SessionSummarySchema }),
  z.object({ type: z.literal("session.removed"), v: v1, sessionId: id, reason: z.enum(["closed", "exited", "crashed"]) }),
  z.object({ type: z.literal("blocks"), v: v1, sessionId: id, reset: z.boolean(), blocks: z.array(BlockSchema) }),
  z.object({ type: z.literal("state"), v: v1, sessionId: id, state: SessionStateSchema }),
  z.object({ type: z.literal("decision.open"), v: v1, sessionId: id, decision: DecisionSchema }),
  /** 当前全部待处理选择（权威清单，重连同步时发送，浏览器按此替换，P18-S6） */
  z.object({ type: z.literal("decision.pending"), v: v1, sessionId: id, decisions: z.array(DecisionSchema) }),
  z.object({
    type: z.literal("decision.closed"), v: v1, sessionId: id, decisionId: id,
    outcome: z.enum(["allowed", "denied", "answered", "cancelled", "timeout"]), by: z.enum(["phone", "pc", "system"]),
  }),
  TerminalFrameSchema.extend({ v: v1 }),
  z.object({ type: z.literal("terminal.status"), v: v1, sessionId: id, open: z.boolean(), narrow: z.boolean(), cols: z.number().int(), rows: z.number().int() }),
  z.object({ type: z.literal("terminal.snapshot.result"), v: v1, reqId: id, sessionId: id, text: z.string(), cols: z.number().int(), rows: z.number().int(), altBuffer: z.boolean() }),
  z.object({ type: z.literal("block.full.result"), v: v1, sessionId: id, blockId: id, content: z.string(), truncated: z.boolean() }),
  z.object({
    type: z.literal("ack"), v: v1, reqId: id, ok: z.boolean(),
    code: z.string().max(128).optional(), message: z.string().max(1024).optional(), sessionId: id.optional(),
  }),
  ...FileAgentMsgSchemas,
]);
export type AgentMsg = z.infer<typeof AgentMsgSchema>;

export function parseBrowserMsg(raw: unknown): ParseResult<BrowserMsg> {
  const p = parseRaw(raw);
  if (!p.ok) return p;
  const r = BrowserMsgSchema.safeParse(p.value);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.message };
}
export function parseAgentMsg(raw: unknown): ParseResult<AgentMsg> {
  const p = parseRaw(raw);
  if (!p.ok) return p;
  const r = AgentMsgSchema.safeParse(p.value);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.message };
}
