import { test, expect } from "bun:test";
import {
  LIMITS, parseAgentMsg, parseBrowserMsg, parseTransport, TerminalFrameSchema,
} from "../src/index";

const hex64 = "a".repeat(64);
const state = { phase: "idle", since: 1, activeTools: 0 };
const session = { sessionId: "s1", title: "t", cwd: "C:/x", origin: "pc", startedAt: 1, state, pendingDecisions: 0, lastSeq: 0 };
const decision = { decisionId: "d1", kind: "question", toolName: "AskUserQuestion", title: "q", inputPreview: "{}", createdAt: 1, canAllowSession: false };
function frame(base: number) {
  return {
    type: "terminal.frame", v: 1, sessionId: "s1", viewId: "b1", epoch: "e1", frameId: 1, baseFrameId: base,
    cols: 20, rows: 10, buffer: "normal", scrollMode: "history", viewportY: 0, historyRows: 0, reading: false,
    applicationCursorKeys: false, bracketedPaste: false, cursor: { x: 0, y: 0, visible: true },
    lines: Array.from({ length: 10 }, (_, row) => ({ row, cells: [] as never[] })),
  };
}

const browserValid: unknown[] = [
  { type: "hello", v: 1, known: { s1: 3 } },
  { type: "session.open", v: 1, reqId: "r1", cwd: "C:/x", continueLast: false },
  { type: "session.close", v: 1, reqId: "r1", sessionId: "s1" },
  { type: "input.text", v: 1, reqId: "r1", sessionId: "s1", text: "hi" },
  { type: "input.keys", v: 1, reqId: "r1", sessionId: "s1", keys: ["enter"] },
  { type: "decision.respond", v: 1, reqId: "r1", sessionId: "s1", decisionId: "d1", answer: { action: "allow" } },
  { type: "decision.respond", v: 1, reqId: "r1", sessionId: "s1", decisionId: "d1", answer: { action: "answer", answers: { "Pick a color": ["Red"] } } },
  { type: "terminal.open", v: 1, sessionId: "s1", cols: 80, rows: 24 },
  { type: "terminal.close", v: 1, sessionId: "s1" },
  { type: "terminal.scroll", v: 1, reqId: "r1", sessionId: "s1", epoch: "e1", deltaLines: 3 },
  { type: "terminal.refresh", v: 1, sessionId: "s1" },
  { type: "block.full", v: 1, reqId: "r1", sessionId: "s1", blockId: "b1" },
];
const agentValid: unknown[] = [
  { type: "snapshot", v: 1, device: { name: "pc", workDirs: [], allowAnyDir: false }, sessions: [session] },
  { type: "session.upsert", v: 1, session },
  { type: "session.removed", v: 1, sessionId: "s1", reason: "closed" },
  { type: "blocks", v: 1, sessionId: "s1", reset: true, blocks: [{ id: "b1", seq: 1, order: 1, ts: 1, kind: "user", text: "hi", origin: "phone" }] },
  { type: "blocks", v: 1, sessionId: "s1", reset: false, blocks: [{ id: "b2", seq: 2, order: 2, ts: 1, kind: "tool", toolUseId: "t1", name: "Bash", category: "shell", title: "ls", inputPreview: "{}", status: "running", startedAt: 1, hasFull: false }] },
  { type: "state", v: 1, sessionId: "s1", state },
  { type: "decision.open", v: 1, sessionId: "s1", decision },
  { type: "decision.closed", v: 1, sessionId: "s1", decisionId: "d1", outcome: "answered", by: "phone" },
  frame(0),
  { type: "terminal.status", v: 1, sessionId: "s1", open: true, narrow: false, cols: 80, rows: 24 },
  { type: "block.full.result", v: 1, sessionId: "s1", blockId: "b1", content: "x", truncated: false },
  { type: "ack", v: 1, reqId: "r1", ok: true, code: "ok" },
];

test("BrowserMsg 合法样例全通过", () => {
  for (const m of browserValid) expect(parseBrowserMsg(m).ok, JSON.stringify(m)).toBe(true);
  expect(parseBrowserMsg(JSON.stringify(browserValid[0])).ok).toBe(true);
});
test("AgentMsg 合法样例全通过", () => {
  for (const m of agentValid) expect(parseAgentMsg(m).ok, JSON.stringify(m)).toBe(true);
});
test("BrowserMsg 非法样例被拒（每类至少2个）", () => {
  const bad: unknown[] = [
    { type: "hello", v: 2, known: {} }, { type: "hello", v: 1 },
    { type: "session.open", v: 1, reqId: "r", continueLast: false }, { type: "session.open", v: 1, reqId: "r", cwd: "", continueLast: false },
    { type: "input.text", v: 1, reqId: "r", sessionId: "s", text: "" }, { type: "input.text", v: 1, reqId: "r", sessionId: "s", text: "x".repeat(20001) },
    { type: "input.keys", v: 1, reqId: "r", sessionId: "s", keys: [] }, { type: "input.keys", v: 1, reqId: "r", sessionId: "s", keys: ["bad"] },
    { type: "input.keys", v: 1, reqId: "r", sessionId: "s", keys: Array(33).fill("enter") },
    { type: "decision.respond", v: 1, reqId: "r", sessionId: "s", decisionId: "d", answer: { action: "nope" } },
    { type: "decision.respond", v: 1, reqId: "r", sessionId: "s", decisionId: "d" },
    { type: "terminal.open", v: 1, sessionId: "s", cols: 10, rows: 24 }, { type: "terminal.open", v: 1, sessionId: "s", cols: 80, rows: 200 },
    { type: "terminal.scroll", v: 1, reqId: "r", sessionId: "s", epoch: "e", deltaLines: 0 },
    { type: "terminal.scroll", v: 1, reqId: "r", sessionId: "s", epoch: "e", deltaLines: 61 },
    { type: "unknown", v: 1 }, "not json", 42, null,
  ];
  for (const m of bad) expect(parseBrowserMsg(m).ok, JSON.stringify(m)).toBe(false);
});
test("AgentMsg 非法样例被拒", () => {
  const bad: unknown[] = [
    { type: "session.removed", v: 1, sessionId: "s", reason: "bad" }, { type: "session.removed", v: 2, sessionId: "s", reason: "closed" },
    { type: "state", v: 1, sessionId: "s", state: { phase: "bad", since: 1, activeTools: 0 } },
    { type: "state", v: 1, sessionId: "s", state: { phase: "idle", since: 1, activeTools: -1 } },
    { type: "decision.closed", v: 1, sessionId: "s", decisionId: "d", outcome: "bad", by: "phone" },
    { type: "decision.closed", v: 1, sessionId: "s", decisionId: "d", outcome: "allowed", by: "bad" },
    { type: "ack", v: 1, ok: true }, { type: "blocks", v: 1, sessionId: "s", reset: true, blocks: [{ id: "b", seq: 1, order: 1, ts: 1, kind: "nope" }] },
    { type: "blocks", v: 1, sessionId: "s", reset: true, blocks: [{ id: "b", seq: 1, order: 1, ts: 1, kind: "assistant", markdown: "中".repeat(30000), final: false }] },
    { type: "snapshot", v: 1, device: { name: "x", workDirs: [] }, sessions: [] },
  ];
  for (const m of bad) expect(parseAgentMsg(m).ok, JSON.stringify(m)).toBe(false);
});
test("传输层合法与非法", () => {
  expect(parseTransport("agentToHub", { t: "hello", v: 1, deviceId: "pc-1", deviceToken: "x", deviceKey: hex64, accessTokenHash: hex64, name: "n", appVersion: "1.0.0" }).ok).toBe(true);
  expect(parseTransport("agentToHub", { t: "to_browser", to: "*", data: "abc" }).ok).toBe(true);
  expect(parseTransport("agentToHub", { t: "push", kind: "decision", tag: "t1" }).ok).toBe(true);
  expect(parseTransport("agentToHub", { t: "ping" }).ok).toBe(true);
  expect(parseTransport("hubToAgent", { t: "welcome", deviceId: "pc-1", hubVersion: "1.0.0" }).ok).toBe(true);
  expect(parseTransport("hubToAgent", { t: "presence", browser: "b1", state: "join" }).ok).toBe(true);
  expect(parseTransport("browserToHub", { t: "auth", accessToken: "x" }).ok).toBe(true);
  expect(parseTransport("browserToHub", { t: "to_agent", data: "x" }).ok).toBe(true);
  expect(parseTransport("hubToBrowser", { t: "authed", deviceId: "pc-1", browser: "b1", deviceOnline: true }).ok).toBe(true);
  // 非法
  expect(parseTransport("agentToHub", { t: "hello", v: 1, deviceId: "pc-1", deviceToken: "x", deviceKey: "zz", accessTokenHash: hex64, name: "n", appVersion: "1" }).ok).toBe(false);
  expect(parseTransport("agentToHub", { t: "hello", v: 1, deviceId: "pc-1" }).ok).toBe(false);
  expect(parseTransport("browserToHub", { t: "auth" }).ok).toBe(false);
  expect(parseTransport("browserToHub", { t: "to_agent" }).ok).toBe(false);
  expect(parseTransport("hubToAgent", { t: "presence", browser: "b", state: "bad" }).ok).toBe(false);
  expect(parseTransport("hubToBrowser", { t: "authed", deviceId: "d", browser: "b", deviceOnline: "yes" }).ok).toBe(false);
  expect(parseTransport("agentToHub", "{bad json").ok).toBe(false);
});
test("terminal 完整帧必须包含所有行", () => {
  expect(TerminalFrameSchema.safeParse(frame(0)).success).toBe(true);
  const partial = frame(0); partial.lines = [{ row: 0, cells: [] }];
  expect(TerminalFrameSchema.safeParse(partial).success).toBe(false);
  expect(TerminalFrameSchema.safeParse(frame(1)).success).toBe(true); // 增量帧可只有一行由 rows 决定，这里2行也合法
  const dup = frame(0); dup.lines = [{ row: 0, cells: [] }, { row: 0, cells: [] }] as typeof dup.lines;
  expect(TerminalFrameSchema.safeParse(dup).success).toBe(false);
});
test("长度上限常量导出", () => {
  expect(LIMITS.INPUT_PREVIEW_BYTES).toBe(4096);
  expect(LIMITS.RESULT_PREVIEW_BYTES).toBe(2048);
  expect(LIMITS.DIFF_BYTES).toBe(20480);
  expect(LIMITS.MARKDOWN_BYTES).toBe(65536);
});
