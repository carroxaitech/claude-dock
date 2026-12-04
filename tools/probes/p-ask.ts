// P1-S4 P-ASK：多选（PermissionRequest 路径）或 PreToolUse 降级（askVia=false 时）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ProbeSession, ROOT, sleep } from "./harness";

let askVia = true;
try {
  const r = JSON.parse(readFileSync(join(ROOT, "tmp", "probes", "p-dialog", "result.json"), "utf8")) as { askViaPermissionRequest?: boolean };
  askVia = r.askViaPermissionRequest !== false;
} catch { /* 默认 true */ }
void existsSync;

const s = new ProbeSession("p-ask");
let mode = "permissionrequest-multi";
if (askVia) {
  s.permHandler = (body) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...(body.tool_input as Record<string, unknown>), answers: { "Pick a color": "Red,Blue" } } } } });
} else {
  mode = "pretool-degrade";
  s.permHandler = () => ({});
  s.preToolHandler = (body) => body.tool_name === "AskUserQuestion"
    ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...(body.tool_input as Record<string, unknown>), answers: { "Pick a color": "Blue" } } } }
    : {};
}
await s.start({ model: "haiku" });
const before = s.lastHookId();
s.type('Use the AskUserQuestion tool to ask me one question "Pick a color" with options "Red" and "Blue". Allow multiple selections. After I answer, reply with exactly: cd-ask-<answers>');
await sleep(120);
s.type("\r");
const stop = await s.waitHook("Stop", () => true, 90000, before);
const msg = String(stop?.body.last_assistant_message ?? "");
const ok = askVia ? (msg.includes("Red") && msg.includes("Blue")) : msg.includes("cd-ask-Blue");
const result = { askViaPermissionRequest: askVia, mode, multiOk: ok, lastAssistant: msg.slice(0, 300) };
s.writeResult(result);
console.log(JSON.stringify(result, null, 2));
await s.stop();
console.log(ok ? "P-ASK: PASS" : "P-ASK: INCONCLUSIVE");
process.exit(ok ? 0 : 1);
