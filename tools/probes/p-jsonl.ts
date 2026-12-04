// P1-S6 P-JSONL：汇总 jsonl-lag 样本（不足补采）、/cost 命令记录格式（T4/T5）。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ProbeSession, ROOT, sleep, writeFixture } from "./harness";

function loadLag(): Array<{ checks: Record<string, boolean> }> {
  const out: Array<{ checks: Record<string, boolean> }> = [];
  const dir = join(ROOT, "tmp", "probes");
  for (const name of readdirSync(dir)) {
    const f = join(dir, name, "jsonl-lag.json");
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as { checks: Record<string, boolean> }); } catch { /* ignore */ }
    }
  }
  return out;
}

let samples = loadLag();
let extraPrompts = 0;
let commandLines: string[] = [];
let transcriptPath = "";
if (samples.length < 10) {
  const s = new ProbeSession("p-jsonl");
  await s.start({ model: "haiku" });
  const need = 10 - samples.length;
  for (let i = 0; i < need; i++) {
    const before = s.lastHookId();
    s.type(`Use the Bash tool to run exactly: echo cd-lag-${i}`);
    await sleep(100);
    s.type("\r");
    await s.waitHook("Stop", () => true, 90000, before);
    extraPrompts++;
  }
  const beforeCost = s.lastHookId();
  void beforeCost;
  s.type("/cost");
  await sleep(100);
  s.type("\r");
  await sleep(3000);
  const anyHook = s.hooks.find((h) => h.body.transcript_path);
  transcriptPath = String(anyHook?.body.transcript_path ?? "");
  await s.stop();
  samples = loadLag();
} else {
  // 已有样本时仍需命令记录：先发一轮普通提示确保 transcript 落盘，再执行 /cost（不存在时 /status）
  const s = new ProbeSession("p-jsonl");
  await s.start({ model: "haiku" });
  const b0 = s.lastHookId();
  s.type("Reply with exactly: cd-jsonl-ok");
  await sleep(100);
  s.type("\r");
  await s.waitHook("Stop", () => true, 90000, b0);
  await sleep(1000);
  s.type("/cost");
  await sleep(100);
  s.type("\r");
  await sleep(3000);
  const anyHook = s.hooks.find((h) => h.body.transcript_path);
  transcriptPath = String(anyHook?.body.transcript_path ?? "");
  // /cost 不产生 hook 时从 SessionStart 取
  if (!transcriptPath) {
    const ss = s.hooks.find((h) => h.event === "SessionStart");
    transcriptPath = String(ss?.body.transcript_path ?? "");
  }
  await s.stop();
}
if (transcriptPath && existsSync(transcriptPath)) {
  // 只认 type=user 且 message 含 <command-name> 的行；系统提示词里也出现该字样，不能误取（实测教训）
  commandLines = readFileSync(transcriptPath, "utf8").split("\n").filter((l) => {
    if (!l.includes("<command-name>")) return false;
    try { const j = JSON.parse(l) as { type?: string; message?: unknown }; return j.type === "user" && JSON.stringify(j.message ?? "").includes("<command-name>"); } catch { return false; }
  });
  if (commandLines.length) writeFixture("command-line.jsonl", commandLines[0]);
}
const total = samples.length;
const rate = (k: string) => total ? samples.filter((x) => x.checks[k]).length / total : 0;
const result = {
  samples: total,
  extraPrompts,
  hitRate: { "0": rate("0"), "150": rate("150"), "500": rate("500"), "1500": rate("1500") },
  commandLineFound: commandLines.length > 0,
  commandLineSample: (commandLines[0] ?? "").slice(0, 500),
  conclusion: rate("1500") >= 0.95 ? "read-on-hook-with-retries" : "deferred-reread-at-posttool-stop",
};
const s2out = join(ROOT, "tmp", "probes", "p-jsonl");
await Bun.write(join(s2out, "result.json"), JSON.stringify({ probe: "p-jsonl", ...result }, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log("P-JSONL: DONE");
process.exit(0);
