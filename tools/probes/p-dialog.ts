// P1-S3 P-DIALOG：T9（第0轮）+ T2（A手机先答/B电脑先答/C手机拒绝），同一会话四轮。
import { ProbeSession, sleep, writeFixture } from "./harness";

const ASK = 'Use the AskUserQuestion tool to ask me one question "Pick a color" with options "Red" and "Blue". After I answer, reply with exactly: cd-ask-<answer>';
const wrap = (decision: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

const s = new ProbeSession("p-dialog");
s.permHandler = () => "hold";
await s.start({ model: "haiku" });

async function sendPrompt(text: string): Promise<number> {
  const before = s.lastHookId();
  s.type(text);
  await sleep(120);
  s.type("\r");
  return before;
}
async function waitStop(after: number, timeout = 90000) {
  return s.waitHook("Stop", () => true, timeout, after);
}

// 第0轮 T9
const b0 = await sendPrompt("Use the Bash tool to run exactly this command: echo cd-bypass");
const preBash = await s.waitHook("PreToolUse", (b) => b.tool_name === "Bash", 60000, b0);
const permissionModeValue = preBash ? String(preBash.body.permission_mode ?? "") : "";
await sleep(500);
const bashPermReqs = s.hooks.filter((h) => h.id > b0 && h.event === "PermissionRequest" && h.body.tool_name === "Bash");
let bypassNoPrompt = bashPermReqs.length === 0;
for (const r of bashPermReqs) { const held = s.heldFor(r); if (held) s.respond(held, wrap({ behavior: "allow" })); }
const postBash = await s.waitHook("PostToolUse", (b) => b.tool_name === "Bash", 60000, b0);
const stop0 = await waitStop(b0);
const bashOutOk = JSON.stringify(postBash?.body.tool_response ?? "").includes("cd-bypass");
if (preBash) writeFixture("pre-tool-use-bash.json", preBash.body);
if (postBash) writeFixture("post-tool-use-bash.json", postBash.body);
console.log(`round0 bypassNoPrompt=${bypassNoPrompt} mode=${permissionModeValue} outOk=${bashOutOk} stop=${!!stop0}`);

// A 手机先答（兼前置检查）
const bA = await sendPrompt(ASK);
const permA = await s.waitHook("PermissionRequest", (b) => b.tool_name === "AskUserQuestion", 60000, bA);
let askViaPermissionRequest = !!permA;
let dialogConcurrent = false;
let pickFirstKeys = "\r";
if (!permA) {
  const shown = await s.waitScreen(/Pick a color/, 15000);
  console.log(`A: no PermissionRequest, screenShown=${shown}`);
  if (shown) { s.saveScreen("screen-a.txt"); s.type("1"); }
  await waitStop(bA, 60000);
} else {
  writeFixture("permission-request-ask.json", permA.body);
  const shown = await s.waitScreen(/Pick a color/, 10000);
  const scr = s.saveScreen("screen-a.txt");
  dialogConcurrent = shown && /Red/.test(scr) && /Blue/.test(scr);
  pickFirstKeys = /❯[^\n]*Red/.test(scr) ? "\r" : "1";
  const held = s.heldFor(permA);
  const respondedA = held ? s.respond(held, wrap({ behavior: "allow", updatedInput: { ...(permA.body.tool_input as Record<string, unknown>), answers: { "Pick a color": "Blue" } } })) : false;
  console.log(`A respond sent=${respondedA}`);
  const stopA = await waitStop(bA);
  console.log(`A dialogConcurrent=${dialogConcurrent} pickFirst=${JSON.stringify(pickFirstKeys)} stopBlue=${String(stopA?.body.last_assistant_message ?? "").includes("cd-ask-Blue")}`);
}

let pcFirstSignal = "none";
let bStopRed = false;
if (askViaPermissionRequest) {
  // B 电脑先答
  const bB = await sendPrompt(ASK);
  const permB = await s.waitHook("PermissionRequest", (b) => b.tool_name === "AskUserQuestion", 60000, bB);
  if (permB) {
    await s.waitScreen(/Enter to select/, 10000);
    const heldB = s.heldFor(permB);
    s.type(pickFirstKeys);
    // 等选择界面消失（页脚 Enter to select 不再出现）；5 秒未消失则换另一种按键再试
    const gone = async (ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (!s.screenText().includes("Enter to select")) return true; await sleep(200); } return !s.screenText().includes("Enter to select"); };
    if (!(await gone(5000))) { const alt = pickFirstKeys === "\r" ? "1" : "\r"; s.type(alt); if (await gone(5000)) pickFirstKeys = alt; }
    const stopB = await s.waitHook("Stop", (b) => String(b.last_assistant_message ?? "").includes("cd-ask-Red"), 30000, bB);
    bStopRed = !!stopB;
    const postAsk = s.hooks.find((h) => h.id > bB && h.event === "PostToolUse" && h.body.tool_name === "AskUserQuestion");
    const denied = s.hooks.find((h) => h.id > bB && (h.event === "PermissionDenied" || h.event === "Notification"));
    if (heldB?.rec.aborted) pcFirstSignal = "abort";
    else if (postAsk) pcFirstSignal = "postToolUse";
    else if (denied) pcFirstSignal = "permissionDenied";
    else pcFirstSignal = "none";
    console.log(`B pcFirstSignal=${pcFirstSignal} aborted=${!!heldB?.rec.aborted} postAsk=${!!postAsk} stopRed=${bStopRed}`);
  }
  // C 手机拒绝
  const bC = await sendPrompt(ASK);
  const permC = await s.waitHook("PermissionRequest", (b) => b.tool_name === "AskUserQuestion", 60000, bC);
  let cStopped = false;
  if (permC) {
    const heldC = s.heldFor(permC);
    if (heldC) s.respond(heldC, wrap({ behavior: "deny", message: "denied by probe", interrupt: false }));
    const stopC = await waitStop(bC, 60000);
    cStopped = !!stopC;
    const failC = s.hooks.find((h) => h.id > bC && (h.event === "PostToolUseFailure" || h.event === "PermissionDenied"));
    if (failC) writeFixture(failC.event === "PermissionDenied" ? "permission-denied.json" : "post-tool-use-failure.json", failC.body);
  }
  console.log(`C stopped=${cStopped}`);
}

const result = {
  bypassWarningShown: s.bypassWarningShown,
  bypassNoPrompt,
  permissionModeValue,
  bashOutOk,
  askViaPermissionRequest,
  dialogConcurrent: askViaPermissionRequest ? dialogConcurrent : null,
  pcFirstSignal: askViaPermissionRequest ? pcFirstSignal : "n/a",
  pcFirstStopRed: bStopRed,
  permissionRequestHasToolUseId: permA ? "tool_use_id" in permA.body : false,
  pickFirstKeys,
  conclusion: !askViaPermissionRequest ? "ask-not-via-permissionrequest" : dialogConcurrent ? "main-D4" : "F2",
};
s.writeResult(result);
console.log(JSON.stringify(result, null, 2));
await s.stop();
console.log("P-DIALOG: DONE");
process.exit(0);
