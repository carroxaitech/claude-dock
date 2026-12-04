/**
 * P14-S1：客户端绿色包
 * bun tools/package/build-agent.ts [--hub-url URL] [--device-token TOKEN]
 *
 * P18-S16：一次构建输出两个包到 release/（只放这两个 zip）：
 *   claudedock-<版本>-win-x64.zip      不带终端
 *   claudedock-<版本>-win-x64-wt.zip   带 Windows Terminal Preview 便携版（terminal\，便携模式）
 * 解包目录放在 tmp/package/ 下（不同步）。不再生成 .sha256 文件，哈希打印在控制台。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { fetchConpty } from "./fetch-conpty";
import { fetchTerminal } from "./fetch-terminal";
import { compileAgent, guideBytes, noticeText, ROOT, sha256File } from "./shared";

const NAME = `claudedock-${APP_VERSION}-win-x64`;
/** 解包目录（验收脚本 real.ts / prod-smoke.ts 从这里取 claudedock.exe；本文件导入即执行，不要被其他模块导入） */
const OUT_DIR = join(ROOT, "tmp", "package", NAME);
const ZIP = join(ROOT, "release", `${NAME}.zip`);
const ZIP_WT = join(ROOT, "release", `${NAME}-wt.zip`);
const TERMINAL_DIR = "terminal";
/** P18-S14：给使用者的说明（源文件在项目根目录；包内用 UTF-8 BOM + CRLF，记事本直接打开不乱码） */
const GUIDE_NAME = "使用说明.txt";

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--") && argv[i + 1] && !argv[i + 1]!.startsWith("--")) out[a.slice(2)] = argv[++i]!;
  }
  return out;
}


async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  mkdirSync(dirname(OUT_DIR), { recursive: true });
  mkdirSync(dirname(ZIP), { recursive: true });
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const exe = join(OUT_DIR, "claudedock.exe");
  try { compileAgent(exe); } catch (e) { console.error(String(e)); process.exit(1); }

  const bat = "@echo off\r\ncd /d \"%~dp0\"\r\nclaudedock.exe menu\r\nif errorlevel 1 pause\r\n";
  writeFileSync(join(OUT_DIR, "start.bat"), bat, "utf8");

  const cfg = {
    hubUrl: flags["hub-url"] ?? "wss://CHANGE-ME.example.com/agent",
    deviceToken: flags["device-token"] ?? "",
    deviceName: "",
    workDirs: [] as string[],
    linkedDirs: [] as string[],
    allowAnyDir: false,
    claudePath: "",
    claudeArgs: [] as string[],
    env: {} as Record<string, string>,
    launcher: "auto",
    e2e: true,
    notify: { decision: true, done: true, error: true, doneMinSeconds: 30 },
    pcTypingGuardSeconds: 5,
    narrowIdleSeconds: 10,
  };
  writeFileSync(join(OUT_DIR, "config.json"), JSON.stringify(cfg, null, 2) + "\n", "utf8");

  // P18-S7：新版 ConPTY 与 claudedock.exe 同目录（运行时自动发现；缺失则退回系统 ConPTY）
  const conptyDir = await fetchConpty();
  for (const f of ["conpty.dll", "OpenConsole.exe"]) writeFileSync(join(OUT_DIR, f), readFileSync(join(conptyDir, f)));
  writeFileSync(join(OUT_DIR, "THIRD_PARTY_NOTICES.txt"), noticeText(false), "utf8");
  const guide = guideBytes(readFileSync(join(ROOT, GUIDE_NAME), "utf8"));
  writeFileSync(join(OUT_DIR, GUIDE_NAME), guide);

  const files: Record<string, Uint8Array> = {
    [GUIDE_NAME]: guide,
    "conpty.dll": new Uint8Array(readFileSync(join(OUT_DIR, "conpty.dll"))),
    "OpenConsole.exe": new Uint8Array(readFileSync(join(OUT_DIR, "OpenConsole.exe"))),
    "THIRD_PARTY_NOTICES.txt": new TextEncoder().encode(noticeText(false)),
    "claudedock.exe": new Uint8Array(readFileSync(exe)),
    "start.bat": new TextEncoder().encode(bat),
    "config.json": new TextEncoder().encode(JSON.stringify(cfg, null, 2) + "\n"),
  };
  writeFileSync(ZIP, zipSync(files, { level: 6 }));

  // P18-S16：带终端的包 = 上面全部 + terminal\（官方便携版原样文件 + .portable 标记，设置保存在 terminal\settings）
  const term = await fetchTerminal();
  const wtFiles: Record<string, Uint8Array> = { ...files, "THIRD_PARTY_NOTICES.txt": new TextEncoder().encode(noticeText(true)) };
  for (const rel of Object.keys(term.files)) wtFiles[`${TERMINAL_DIR}/${rel}`] = new Uint8Array(readFileSync(join(term.dir, rel)));
  wtFiles[`${TERMINAL_DIR}/.portable`] = new Uint8Array();
  writeFileSync(ZIP_WT, zipSync(wtFiles, { level: 6 }));

  console.log(`built ${OUT_DIR}`);
  for (const z of [ZIP, ZIP_WT]) console.log(`zip ${z}  ${readFileSync(z).length} bytes  sha256 ${sha256File(z)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
