import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function hereDir(): string {
  try { return dirname(fileURLToPath(import.meta.url)); } catch { return __dirname; }
}

const HERE = hereDir();
const SRC = resolve(HERE, "..", "..");
const ROOT = resolve(SRC, "..");
const E2E = join(ROOT, "tmp", "e2e");

function findBun(): string {
  if (process.env.BUN_PATH && existsSync(process.env.BUN_PATH)) return process.env.BUN_PATH;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const cand = join(home, ".bun", "bin", "bun.exe");
  if (existsSync(cand)) return cand;
  return "bun";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  mkdirSync(E2E, { recursive: true });
  const bun = findBun();
  const child: ChildProcess = spawn(bun, ["tools/e2e/stack.ts"], {
    cwd: SRC,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.on("data", (b: Buffer) => { stderr += b.toString(); process.stderr.write(b); });
  child.stdout?.on("data", (b: Buffer) => { process.stdout.write(b); });
  writeFileSync(join(E2E, "setup.pid"), String(child.pid ?? 0), "utf8");

  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (existsSync(join(E2E, "url.txt")) && existsSync(join(E2E, "control.txt"))) break;
    if (child.exitCode !== null) {
      throw new Error(`e2e stack exited early code=${child.exitCode}\n${stderr}`);
    }
    await sleep(200);
  }
  if (!existsSync(join(E2E, "url.txt"))) {
    try { if (child.pid) spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
    throw new Error(`e2e stack url.txt timeout\n${stderr}`);
  }

  return async () => {
    const pid = child.pid;
    if (pid) {
      try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
    }
    try { child.kill(); } catch { /* ignore */ }
    await sleep(500);
  };
}
