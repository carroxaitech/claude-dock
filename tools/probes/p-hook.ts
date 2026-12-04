// P1-S2 P-HOOK：SessionStart 字段、基础对话、事件全集对比（T1/T8）。
import { existsSync, readFileSync } from "node:fs";
import { ProbeSession, sleep, writeFixture } from "./harness";

const s = new ProbeSession("p-hook");
await s.start({ model: "haiku" });
const ss = s.hooks.find((h) => h.event === "SessionStart");
let promptOk = false;
let stopBody: Record<string, unknown> | null = null;
for (let attempt = 0; attempt < 2 && !promptOk; attempt++) {
  const before = s.lastHookId();
  s.type("Reply with exactly: cd-probe-hook-ok");
  await sleep(120);
  s.type("\r");
  const stop = await s.waitHook("Stop", () => true, 90000, before);
  stopBody = stop?.body ?? null;
  promptOk = String(stopBody?.last_assistant_message ?? "").includes("cd-probe-hook-ok");
}
await sleep(1500); // transcript 在 Stop 后异步落盘，稍等再取 assistant 行
const ups = s.hooks.find((h) => h.event === "UserPromptSubmit");
if (ss) writeFixture("session-start.json", ss.body);
if (ups) writeFixture("user-prompt-submit.json", ups.body);
if (stopBody) writeFixture("stop.json", stopBody);
const preBash = s.hooks.find((h) => h.event === "PreToolUse");
void preBash;
// assistant-line.jsonl：从 transcript 取一条含 text 的 assistant 行
let assistantLineSaved = false;
const tp = String(ss?.body.transcript_path ?? ups?.body.transcript_path ?? "");
if (tp && existsSync(tp)) {
  for (const line of readFileSync(tp, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { type?: string; message?: { content?: Array<{ type?: string; text?: string }> } };
      if (j.type === "assistant" && j.message?.content?.some((c) => c.type === "text" && c.text)) { writeFixture("assistant-line.jsonl", line); assistantLineSaved = true; break; }
    } catch { /* ignore */ }
  }
}
const declared = ["SessionStart","UserPromptSubmit","PreToolUse","PostToolUse","PostToolUseFailure","PermissionRequest","PermissionDenied","Notification","SubagentStart","SubagentStop","PreCompact","PostCompact","Stop","StopFailure","SessionEnd"];
const received = [...new Set(s.hooks.map((h) => h.event))];
const result = {
  sessionStartReceived: !!ss,
  sessionStartHasTranscriptPath: !!ss?.body.transcript_path,
  sessionStartSessionIdMatches: ss ? ss.body.session_id === s.sessionId : false,
  sessionStartFields: ss ? Object.keys(ss.body) : [],
  promptOk,
  receivedEvents: received,
  declaredNotReceived: declared.filter((d) => !received.includes(d)),
  assistantLineSaved,
  nestedEnvDeleted: true,
};
s.writeResult(result);
console.log(JSON.stringify(result, null, 2));
await s.stop();
console.log(promptOk && !!ss ? "P-HOOK: PASS" : "P-HOOK: FAIL");
process.exit(promptOk && !!ss ? 0 : 1);
