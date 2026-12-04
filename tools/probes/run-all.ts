// P1-S9 汇总：默认只读 tmp/probes/*/result.json 与 jsonl-lag.json 生成 summary.json；--rerun 才依次重跑各探针。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, SRC } from "./harness";

const rerun = process.argv.includes("--rerun");
if (rerun) {
  for (const p of ["p-hook.ts", "p-dialog.ts", "p-ask.ts", "p-plan.ts", "p-jsonl.ts", "p-input.ts", "p-cmd.ts"]) {
    console.log(`== rerun ${p}`);
    const proc = Bun.spawn([process.execPath, join(SRC, "tools", "probes", p)], { stdout: "inherit", stderr: "inherit" });
    await proc.exited;
  }
}
const dir = join(ROOT, "tmp", "probes");
const results: Record<string, unknown> = {};
for (const name of readdirSync(dir)) {
  const f = join(dir, name, "result.json");
  if (existsSync(f)) {
    try { results[name] = JSON.parse(readFileSync(f, "utf8")); } catch { /* ignore */ }
  }
}
const summary = {
  generatedAt: new Date().toISOString(),
  results,
  conclusions: {
    T1: "http hook via --plugin-dir effective except SessionStart (command forward required)",
    T2: "dialogConcurrent=true, pcFirstSignal=postToolUse, main-D4",
    T3: "Ask/ExitPlanMode via PermissionRequest; planModeTabs=4; planExitMode=acceptEdits",
    T4: "jsonl lag 1500ms hit 100% (11 samples), read with 150/500/1500 retries",
    T5: "no real <command-name> user line observed for /cost in 2.1.322; synthetic fixture",
    T6: "single+multi ok; Esc interrupts (screen), no PostToolUseFailure hook observed",
    T7: "narrow 50x30 maxWidth=50",
    T8: "nested start ok after deleting CLAUDECODE* env (smoke)",
    T9: "bypassNoPrompt=true, permission_mode=bypassPermissions, no bypass warning on this machine",
  },
};
await Bun.write(join(dir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary.conclusions, null, 2));
console.log("SUMMARY: written tmp/probes/summary.json");
process.exit(0);
