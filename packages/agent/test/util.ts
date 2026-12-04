import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function projectRoot(): string {
  // P18-S17 修正：test 目录 → agent → packages → src → 项目根，上溯 4 级（原来 5 级，临时目录落到了项目的上一级）
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..", "..");
}
export function tmpDir(prefix = "test"): string {
  const dir = join(projectRoot(), "tmp", `${prefix}-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function cleanupDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
}
export async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout ${timeoutMs}ms`);
    await Bun.sleep(intervalMs);
  }
}
/** 基于 tasklist /FO CSV 断言无匹配进程；pattern 为 pid(number) 查 PID，为 string 查映像名子串 */
export function assertNoProcess(pattern: string | number): void {
  const out = new TextDecoder().decode(Bun.spawnSync(["tasklist", "/FO", "CSV", "/NH"]).stdout);
  const lines = out.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const cols = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
    if (typeof pattern === "number") {
      if (Number(cols[1]) === pattern) throw new Error(`process still running: pid=${pattern} ${line}`);
    } else if ((cols[0] ?? "").toLowerCase().includes(pattern.toLowerCase())) {
      throw new Error(`process still running: ${pattern} ${line}`);
    }
  }
}
export function listProcesses(): string {
  return new TextDecoder().decode(Bun.spawnSync(["tasklist", "/FO", "CSV", "/NH"]).stdout);
}
