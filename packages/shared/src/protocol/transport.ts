import { z } from "zod";

const hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/);
const str = z.string();
const dataStr = z.string().max(4 * 1024 * 1024);

export const AgentToHubSchema = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("hello"), v: z.literal(1), deviceId: str.min(1).max(256), deviceToken: str.min(1).max(4096),
    deviceKey: hex64, accessTokenHash: hex64, name: str.max(512), appVersion: str.min(1).max(64),
  }),
  z.object({ t: z.literal("ping") }),
  z.object({ t: z.literal("to_browser"), to: str.min(1).max(256), data: dataStr }),
  z.object({ t: z.literal("push"), kind: z.enum(["decision", "done", "error"]), tag: str.min(1).max(256) }),
]);
export type AgentToHub = z.infer<typeof AgentToHubSchema>;

export const HubToAgentSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), deviceId: str.min(1).max(256), hubVersion: str.min(1).max(64) }),
  z.object({ t: z.literal("pong") }),
  z.object({ t: z.literal("from_browser"), from: str.min(1).max(256), data: dataStr }),
  z.object({ t: z.literal("presence"), browser: str.min(1).max(256), state: z.enum(["join", "leave"]) }),
  z.object({ t: z.literal("error"), code: str.min(1).max(128), message: str.max(1024) }),
]);
export type HubToAgent = z.infer<typeof HubToAgentSchema>;

export const BrowserToHubSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("auth"), accessToken: str.min(1).max(4096) }),
  z.object({ t: z.literal("ping") }),
  z.object({ t: z.literal("to_agent"), data: dataStr }),
]);
export type BrowserToHub = z.infer<typeof BrowserToHubSchema>;

export const HubToBrowserSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("authed"), deviceId: str.min(1).max(256), browser: str.min(1).max(256), deviceOnline: z.boolean() }),
  z.object({ t: z.literal("device"), online: z.boolean() }),
  z.object({ t: z.literal("from_agent"), data: dataStr }),
  z.object({ t: z.literal("pong") }),
  z.object({ t: z.literal("error"), code: str.min(1).max(128), message: str.max(1024) }),
]);
export type HubToBrowser = z.infer<typeof HubToBrowserSchema>;

export type TransportKind = "agentToHub" | "hubToAgent" | "browserToHub" | "hubToBrowser";

const schemas: Record<TransportKind, z.ZodType> = {
  agentToHub: AgentToHubSchema, hubToAgent: HubToAgentSchema,
  browserToHub: BrowserToHubSchema, hubToBrowser: HubToBrowserSchema,
};

export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

export function parseRaw(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "string") {
    try { return { ok: true, value: JSON.parse(raw) }; } catch (e) { return { ok: false, error: String(e) }; }
  }
  return { ok: true, value: raw };
}

export function parseTransport(kind: TransportKind, raw: unknown): ParseResult<unknown> {
  const p = parseRaw(raw);
  if (!p.ok) return p;
  const schema = schemas[kind];
  if (!schema) return { ok: false, error: `unknown transport kind: ${String(kind)}` };
  const r = schema.safeParse(p.value);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.message };
}
