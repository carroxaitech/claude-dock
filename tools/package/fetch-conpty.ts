/**
 * P18-S7：获取微软独立发布的 ConPTY（NuGet Microsoft.Windows.Console.ConPTY，MIT）。
 * 固定版本与哈希；输出到 <项目根>/tmp/vendor/conpty/{conpty.dll,OpenConsole.exe}。已存在且哈希一致则跳过。
 * bun tools/package/fetch-conpty.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";

export const CONPTY_VERSION = "1.25.261109001";
const NUPKG_SHA256 = "3d77f535df848e44225c2a8912ac844fecb23f3057732b639f3034b587496f09";
const URL = `https://api.nuget.org/v3-flatcontainer/microsoft.windows.console.conpty/${CONPTY_VERSION}/microsoft.windows.console.conpty.${CONPTY_VERSION}.nupkg`;
const PICK: Record<string, string> = {
  "runtimes/win-x64/native/conpty.dll": "conpty.dll",
  "build/native/runtimes/x64/OpenConsole.exe": "OpenConsole.exe",
};
export const FILE_SHA256: Record<string, string> = {
  "conpty.dll": "e971856f89748dc3b458125e9afdd79b5e9574a7c937676116d3cbbd3b71f492",
  "OpenConsole.exe": "b17e48b07ef153b420f0a6e178bacd31fb4c3390e21ae746586213fc0719a775",
};

const ROOT = resolve(import.meta.dir, "..", "..", "..");
export const CONPTY_VENDOR_DIR = join(ROOT, "tmp", "vendor", "conpty");

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export async function fetchConpty(): Promise<string> {
  const have = Object.values(PICK).every((f) => existsSync(join(CONPTY_VENDOR_DIR, f)))
    && Object.entries(FILE_SHA256).every(([f, h]) => !h || sha(readFileSync(join(CONPTY_VENDOR_DIR, f))) === h);
  if (have) return CONPTY_VENDOR_DIR;
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`下载 ConPTY 失败：HTTP ${res.status}`);
  const pkg = new Uint8Array(await res.arrayBuffer());
  if (sha(pkg) !== NUPKG_SHA256) throw new Error("ConPTY 包哈希不符，拒绝使用");
  const files = unzipSync(pkg, { filter: (f) => f.name in PICK });
  mkdirSync(CONPTY_VENDOR_DIR, { recursive: true });
  for (const [src, dst] of Object.entries(PICK)) {
    const data = files[src];
    if (!data) throw new Error(`ConPTY 包中缺少 ${src}`);
    const want = FILE_SHA256[dst];
    if (want && sha(data) !== want) throw new Error(`${dst} 哈希不符`);
    writeFileSync(join(CONPTY_VENDOR_DIR, dst), data);
  }
  writeFileSync(join(CONPTY_VENDOR_DIR, "VERSION.txt"), `Microsoft.Windows.Console.ConPTY ${CONPTY_VERSION}\n`, "utf8");
  return CONPTY_VENDOR_DIR;
}

if (import.meta.main) {
  fetchConpty().then((d) => {
    for (const f of Object.values(PICK)) console.log(`${f} ${sha(readFileSync(join(d, f)))}`);
    console.log(`ok ${d}`);
  }).catch((e) => { console.error(String(e)); process.exit(1); });
}
