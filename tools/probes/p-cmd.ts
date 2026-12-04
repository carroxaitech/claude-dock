// P1-S8 P-CMD：/ 补全、/model 选择器、窄屏重排（T7），只记录事实。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ProbeSession, ROOT, sleep } from "./harness";

function lineWidth(line: string): number {
  try { return Bun.stringWidth(line); } catch { return [...line].length; }
}

const s = new ProbeSession("p-cmd");
await s.start({ model: "haiku" });
s.type("/");
await sleep(1000);
const slash = s.saveScreen("screen-slash.txt");
console.log(`slash hasList=${/model|usage/i.test(slash)}`);
s.type("\x1b");
await sleep(800);
s.type("/model\r");
await sleep(2000);
const model = s.saveScreen("screen-model.txt");
console.log(`model shown=${model.length > 0}`);
s.type("\x1b");
await sleep(800);
s.resize(50, 30);
await sleep(1000);
const narrow = s.saveScreen("screen-narrow.txt");
const narrowMax = Math.max(0, ...narrow.split("\n").map(lineWidth));
console.log(`narrow maxWidth=${narrowMax}`);
s.resize(120, 40);
await sleep(1000);
s.saveScreen("screen-wide.txt");

let dialogNarrow = false;
try {
  const d = JSON.parse(readFileSync(join(ROOT, "tmp", "probes", "p-dialog", "result.json"), "utf8")) as { conclusion?: string; askViaPermissionRequest?: boolean };
  if (d.conclusion === "F2" || d.askViaPermissionRequest === false) {
    s.permHandler = () => ({});
    s.resize(50, 30);
    await sleep(500);
    const b = s.lastHookId();
    void b;
    s.type('Use the AskUserQuestion tool to ask me one question "Pick a color" with options "Red" and "Blue". After I answer, reply with exactly: cd-ask-<answer>');
    await sleep(100);
    s.type("\r");
    const shown = await s.waitScreen(/Pick a color/, 30000);
    if (shown) { s.saveScreen("screen-dialog-narrow.txt"); dialogNarrow = true; s.type("1"); await s.waitHook("Stop", () => true, 60000, b); }
    s.resize(120, 40);
  }
} catch { /* 对话结论不可用时跳过第4项 */ }
void existsSync;
const result = { slashListShown: /model|usage/i.test(slash), modelScreenSaved: model.length > 0, narrowMaxWidth: narrowMax, narrowOk: narrowMax <= 50, dialogNarrowCaptured: dialogNarrow };
s.writeResult(result);
console.log(JSON.stringify(result, null, 2));
await s.stop();
console.log("P-CMD: DONE");
process.exit(0);
