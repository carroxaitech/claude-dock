import { z } from "zod";

export const LIMITS = {
  INPUT_PREVIEW_BYTES: 4096,
  RESULT_PREVIEW_BYTES: 2048,
  DIFF_BYTES: 20480,
  MARKDOWN_BYTES: 65536,
  INPUT_TEXT_MAX: 20000,
  PLAN_BYTES: 65536,
} as const;

const enc = new TextEncoder();
function bytes(s: string): number { return enc.encode(s).length; }
function maxBytes(max: number) {
  return (s: string, ctx: z.RefinementCtx) => {
    if (bytes(s) > max) ctx.addIssue({ code: "custom", message: `超过 ${max} 字节上限` });
  };
}
const id = z.string().min(1).max(256);
const ts = z.number().finite();

const base = {
  id, seq: z.number().int().nonnegative(), order: z.number().int().nonnegative(), ts,
  agentId: z.string().min(1).max(256).optional(),
};

export const BlockSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("user"), text: z.string(), origin: z.enum(["pc", "phone", "unknown"]) }),
  z.object({ ...base, kind: z.literal("assistant"), markdown: z.string().superRefine(maxBytes(LIMITS.MARKDOWN_BYTES)), final: z.boolean() }),
  z.object({
    ...base, kind: z.literal("tool"), toolUseId: id, name: z.string().min(1).max(256),
    mcpServer: z.string().max(256).optional(),
    category: z.enum(["shell", "file", "search", "web", "mcp", "agent", "task", "other"]),
    title: z.string(), inputPreview: z.string().superRefine(maxBytes(LIMITS.INPUT_PREVIEW_BYTES)),
    status: z.enum(["running", "ok", "error", "denied"]), startedAt: ts, endedAt: ts.optional(),
    durationMs: z.number().nonnegative().optional(),
    resultPreview: z.string().superRefine(maxBytes(LIMITS.RESULT_PREVIEW_BYTES)).optional(),
    hasFull: z.boolean(), error: z.string().optional(),
    diff: z.array(z.object({
      path: z.string(),
      before: z.string().superRefine(maxBytes(LIMITS.DIFF_BYTES)),
      after: z.string().superRefine(maxBytes(LIMITS.DIFF_BYTES)),
    })).optional(),
  }),
  z.object({
    ...base, kind: z.literal("subagent"), agentId: z.string().min(1).max(256), agentType: z.string().max(256).optional(),
    status: z.enum(["running", "done"]), startedAt: ts, endedAt: ts.optional(), finalText: z.string().optional(),
  }),
  z.object({
    ...base, kind: z.literal("tasks"),
    items: z.array(z.object({ id, text: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })),
  }),
  z.object({ ...base, kind: z.literal("command"), name: z.string().min(1), args: z.string().optional(), output: z.string().optional() }),
  z.object({ ...base, kind: z.literal("compact"), phase: z.enum(["start", "done"]) }),
  z.object({ ...base, kind: z.literal("notice"), level: z.enum(["info", "warn", "error"]), text: z.string() }),
  /** Claude 的思考摘要（JSONL thinking 内容块，命令行版显示为"… · summary"，P18-S11） */
  z.object({ ...base, kind: z.literal("thinking"), text: z.string().superRefine(maxBytes(LIMITS.MARKDOWN_BYTES)) }),
  z.object({
    ...base, kind: z.literal("decision"), decisionId: id, summary: z.string(),
    status: z.enum(["pending", "allowed", "denied", "answered", "cancelled", "timeout"]),
    by: z.enum(["phone", "pc", "system"]).optional(),
  }),
]);
export type Block = z.infer<typeof BlockSchema>;
export type BlockKind = Block["kind"];
