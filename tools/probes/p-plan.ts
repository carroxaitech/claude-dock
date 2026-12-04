// P1-S5 P-PLAN：Shift+Tab 进入计划模式，ExitPlanMode 先拒绝后批准。
import { ProbeSession, sleep, writeFixture } from "./harness";

const s = new ProbeSession("p-plan");
s.permHandler = () => "hold";
await s.start({ model: "haiku" });

let planModeTabs = 0;
let entered = false;
for (let i = 1; i <= 6; i++) {
  s.type("\x1b[Z");
  await sleep(1500);
  planModeTabs = i;
  if (/plan mode/i.test(s.screenText())) { entered = true; break; }
}
if (!entered) {
  const result = { planModeTabs, enteredPlan: false, conclusion: "inconclusive" };
  s.writeResult(result);
  console.log(JSON.stringify(result));
  await s.stop();
  console.log("P-PLAN: INCONCLUSIVE");
  process.exit(1);
}
const before = s.lastHookId();
s.type("Make a short plan to create a file named cd-plan.txt containing hi, then exit plan mode.");
await sleep(120);
s.type("\r");
const wrap = (decision: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
const req1 = await s.waitHook("PermissionRequest", (b) => b.tool_name === "ExitPlanMode", 90000, before);
let firstOk = false;
let secondOk = false;
let planExitMode = "";
if (req1) {
  writeFixture("permission-request-plan.json", req1.body);
  firstOk = true;
  const held = s.heldFor(req1);
  if (held) s.respond(held, wrap({ behavior: "deny", message: "revise: name it cd-plan2.txt", interrupt: false }));
  const req2 = await s.waitHook("PermissionRequest", (b) => b.tool_name === "ExitPlanMode", 90000, req1.id);
  if (req2) {
    secondOk = true;
    const held2 = s.heldFor(req2);
    if (held2) s.respond(held2, wrap({ behavior: "allow", updatedInput: { ...(req2.body.tool_input as Record<string, unknown>) } }));
    await s.waitHook("Stop", () => true, 90000, req2.id);
    const afterPre = s.hooks.find((h) => h.id > req2.id && h.event === "PreToolUse");
    planExitMode = afterPre ? String(afterPre.body.permission_mode ?? "") : String(s.hooks.filter((h) => h.id > req2.id).find((h) => h.body.permission_mode)?.body.permission_mode ?? "");
  }
}
const result = { planModeTabs, enteredPlan: true, firstRequest: firstOk, secondRequest: secondOk, planExitMode, conclusion: secondOk ? "plan-via-permissionrequest" : "inconclusive" };
s.writeResult(result);
console.log(JSON.stringify(result, null, 2));
await s.stop();
console.log(secondOk ? "P-PLAN: PASS" : "P-PLAN: INCONCLUSIVE");
process.exit(secondOk ? 0 : 1);
