// P1-S7 P-INPUT：单行、多行（括号粘贴）、Esc 中断（T6）。
import { ProbeSession, sleep } from "./harness";

const s = new ProbeSession("p-input");
await s.start({ model: "haiku" });

// 单行
let b = s.lastHookId();
s.type("Reply with exactly: cd-in-1");
await sleep(100);
s.type("\r");
const ups1 = await s.waitHook("UserPromptSubmit", () => true, 60000, b);
const singleOk = ups1?.body.prompt === "Reply with exactly: cd-in-1";
await s.waitHook("Stop", () => true, 90000, b);
console.log(`single ok=${singleOk} prompt=${JSON.stringify(ups1?.body.prompt ?? null)}`);

// 多行
b = s.lastHookId();
s.type("\x1b[200~Line one\nReply with exactly: cd-in-2\x1b[201~");
await sleep(100);
s.type("\r");
const ups2 = await s.waitHook("UserPromptSubmit", () => true, 60000, b);
const prompt2 = String(ups2?.body.prompt ?? "");
const multiOk = prompt2.includes("Line one") && prompt2.includes("cd-in-2");
await s.waitHook("Stop", () => true, 90000, b);
console.log(`multi ok=${multiOk} prompt=${JSON.stringify(prompt2)}`);

// 中断
b = s.lastHookId();
s.type("Use the Bash tool to run: ping -n 30 127.0.0.1");
await sleep(100);
s.type("\r");
await s.waitHook("PreToolUse", (x) => x.tool_name === "Bash", 60000, b);
await sleep(2000);
s.type("\x1b");
let interruptSignal = "";
const fail = await s.waitHook("PostToolUseFailure", () => true, 15000, b);
if (fail && fail.body.is_interrupt === true) interruptSignal = "esc:PostToolUseFailure(is_interrupt)";
else {
  const stop = await s.waitHook("Stop", () => true, 5000, b);
  if (stop) interruptSignal = "esc:Stop";
}
const scrInt = s.saveScreen("screen-interrupt.txt");
const screenInterrupted = /interrupt/i.test(scrInt);
console.log(`interrupt screenInterrupted=${screenInterrupted}`);
if (!interruptSignal && screenInterrupted) interruptSignal = "esc:screen-interrupted";
if (!interruptSignal) {
  // Esc 无效则试 Ctrl+C（新一轮）
  await s.waitHook("Stop", () => true, 30000, b);
  b = s.lastHookId();
  s.type("Use the Bash tool to run: ping -n 30 127.0.0.1");
  await sleep(100);
  s.type("\r");
  await s.waitHook("PreToolUse", (x) => x.tool_name === "Bash", 60000, b);
  await sleep(2000);
  s.type("\x03");
  const f2 = await s.waitHook("PostToolUseFailure", () => true, 10000, b);
  if (f2) interruptSignal = "ctrlc:PostToolUseFailure";
  else {
    const st2 = await s.waitHook("Stop", () => true, 5000, b);
    if (st2) interruptSignal = "ctrlc:Stop";
  }
}
console.log(`interrupt signal=${interruptSignal || "none"}`);
const result = { singleOk, multiOk, multiPrompt: prompt2, interruptSignal: interruptSignal || "none", conclusion: { single: singleOk, multi: multiOk, interrupt: interruptSignal || "none" } };
s.writeResult(result);
await s.stop();
console.log(singleOk ? "P-INPUT: DONE" : "P-INPUT: FAIL");
process.exit(singleOk ? 0 : 1);
