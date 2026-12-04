/**
 * P18-S16：获取 Windows Terminal Preview 便携版（GitHub microsoft/terminal 官方发布的 x64 zip，MIT）。
 * 固定版本与 zip 哈希（GitHub 发布页给出的 sha256）；解压到 <项目根>/tmp/vendor/terminal/<版本>/（去掉 zip 内的顶层目录）。
 * 已解压且逐文件哈希与清单一致则跳过。
 * bun tools/package/fetch-terminal.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";

export const TERMINAL_VERSION = "1.26.3133.0";
const ZIP_NAME = `Microsoft.WindowsTerminalPreview_${TERMINAL_VERSION}_x64.zip`;
const ZIP_SHA256 = "22215ed79b5df4a2c5eeb2b674360e76b9396599d0a92ef82c739de1fcee7700";
const URL = `https://github.com/microsoft/terminal/releases/download/v${TERMINAL_VERSION}/${ZIP_NAME}`;
const PREFIX = `terminal-${TERMINAL_VERSION}/`;

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const BASE = join(ROOT, "tmp", "vendor", "terminal");
export const TERMINAL_VENDOR_DIR = join(BASE, TERMINAL_VERSION);
const MANIFEST = join(BASE, `${TERMINAL_VERSION}.manifest.json`);

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** 返回 { dir, files }：files 为相对路径（/ 分隔）→ sha256 */
export async function fetchTerminal(): Promise<{ dir: string; files: Record<string, string> }> {
  if (existsSync(MANIFEST)) {
    try {
      const m = JSON.parse(readFileSync(MANIFEST, "utf8")) as { zipSha256: string; files: Record<string, string> };
      const ok = m.zipSha256 === ZIP_SHA256 && Object.keys(m.files).length > 0
        && Object.entries(m.files).every(([f, h]) => existsSync(join(TERMINAL_VENDOR_DIR, f)) && sha(readFileSync(join(TERMINAL_VENDOR_DIR, f))) === h);
      if (ok) return { dir: TERMINAL_VENDOR_DIR, files: m.files };
    } catch { /* 重新获取 */ }
  }
  const cached = join(BASE, ZIP_NAME);
  let zip: Uint8Array | null = existsSync(cached) ? new Uint8Array(readFileSync(cached)) : null;
  if (!zip || sha(zip) !== ZIP_SHA256) {
    const res = await fetch(URL);
    if (!res.ok) throw new Error(`下载 Windows Terminal 便携版失败：HTTP ${res.status}`);
    zip = new Uint8Array(await res.arrayBuffer());
    if (sha(zip) !== ZIP_SHA256) throw new Error("Windows Terminal 便携版 zip 哈希不符，拒绝使用");
    mkdirSync(BASE, { recursive: true });
    writeFileSync(cached, zip);
  }
  const entries = unzipSync(zip);
  rmSync(TERMINAL_VENDOR_DIR, { recursive: true, force: true });
  const files: Record<string, string> = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    if (!name.startsWith(PREFIX)) throw new Error(`zip 内出现意外路径：${name}`);
    const rel = name.slice(PREFIX.length);
    if (!rel || rel.includes("..")) throw new Error(`zip 内出现非法路径：${name}`);
    const out = join(TERMINAL_VENDOR_DIR, rel);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, data);
    files[rel] = sha(data);
  }
  for (const must of ["wt.exe", "WindowsTerminal.exe", "OpenConsole.exe"]) if (!files[must]) throw new Error(`便携版缺少 ${must}`);
  writeFileSync(MANIFEST, JSON.stringify({ zipSha256: ZIP_SHA256, version: TERMINAL_VERSION, files }, null, 2), "utf8");
  return { dir: TERMINAL_VENDOR_DIR, files };
}

if (import.meta.main) {
  fetchTerminal().then(({ dir, files }) => {
    console.log(`files ${Object.keys(files).length}`);
    console.log(`wt.exe ${files["wt.exe"]}`);
    console.log(`ok ${dir}`);
  }).catch((e) => { console.error(String(e)); process.exit(1); });
}
