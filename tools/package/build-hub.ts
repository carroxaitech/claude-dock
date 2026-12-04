/**
 * P14-S2：Hub 包（含 web dist + deploy）
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { zipSync } from "fflate";
import { APP_VERSION } from "../../packages/shared/src/index";

const SRC = resolve(import.meta.dir, "..", "..");
const ROOT = resolve(SRC, "..");
const OUT_DIR = join(ROOT, "release", `claudedock-hub-${APP_VERSION}-linux-x64`);
const ZIP = join(ROOT, "release", `claudedock-hub-${APP_VERSION}-linux-x64.zip`);

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkFiles(p, base));
    else out.push(relative(base, p).replace(/\\/g, "/"));
  }
  return out;
}

async function main(): Promise<void> {
  const webDist = join(SRC, "packages", "web", "dist");
  if (!existsSync(join(webDist, "index.html"))) {
    const b = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
    if (b.exitCode !== 0) process.exit(b.exitCode ?? 1);
  }

  mkdirSync(dirname(OUT_DIR), { recursive: true });
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const bin = join(OUT_DIR, "claudedock-hub");
  const build = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-linux-x64",
    join(SRC, "packages", "hub", "src", "main.ts"),
    "--outfile", bin,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

  cpSync(webDist, join(OUT_DIR, "web"), { recursive: true });
  cpSync(join(SRC, "deploy"), join(OUT_DIR, "deploy"), { recursive: true });

  const files: Record<string, Uint8Array> = {};
  for (const rel of walkFiles(OUT_DIR)) {
    files[rel] = new Uint8Array(readFileSync(join(OUT_DIR, rel)));
  }
  const zipped = zipSync(files, { level: 6 });
  writeFileSync(ZIP, zipped);
  writeFileSync(ZIP + ".sha256", `${sha256File(ZIP)}  claudedock-hub-${APP_VERSION}-linux-x64.zip\n`, "utf8");
  console.log(`built ${OUT_DIR}`);
  console.log(`zip ${ZIP}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
