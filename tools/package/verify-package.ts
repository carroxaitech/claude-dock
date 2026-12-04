/**
 * P14-S3：包验证
 * bun tools/package/verify-package.ts
 *
 * P18-S16：release/ 只放两个客户端包（不带终端 / -wt 带 Windows Terminal Preview 便携版），不再有 .sha256 文件；
 * Hub 包只在部署前构建，存在时才检查。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { FILE_SHA256 } from "./fetch-conpty";
import { fetchTerminal } from "./fetch-terminal";
import { APP_VERSION } from "../../packages/agent/src/main-shared";

const SRC = resolve(import.meta.dir, "..", "..");
const ROOT = resolve(SRC, "..");
const NAME = `claudedock-${APP_VERSION}-win-x64`;
const AGENT_ZIP = join(ROOT, "release", `${NAME}.zip`);
const AGENT_WT_ZIP = join(ROOT, "release", `${NAME}-wt.zip`);
const HUB_ZIP = join(ROOT, "release", `claudedock-hub-${APP_VERSION}-linux-x64.zip`);
const TMP = join(ROOT, "tmp", "pkg-test");
const VERIFY_TOKEN = "pkg-verify-token-0123456789abcdef";
const HUB_PORT = 13191;

let fails = 0;
function ok(name: string, pass: boolean, detail = ""): void {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!pass) fails++;
}

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function extractZip(zipPath: string, dest: string): Record<string, Uint8Array> {
  const data = unzipSync(new Uint8Array(readFileSync(zipPath)));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const [name, bytes] of Object.entries(data)) {
    if (name.endsWith("/")) continue;
    const p = join(dest, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, bytes);
  }
  return data;
}

function scanSecrets(dir: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (/\.(exe|so|dll|bin|ttf|pri|png|ico)$/i.test(name) || name === "claudedock-hub") continue;
      let text: string;
      try { text = readFileSync(p, "utf8"); } catch { continue; }
      if (/sk-ant-|claude[_-]?api[_-]?key/i.test(text)) hits.push(`${p}: api-key-like`);
      if (/"deviceToken"\s*:\s*"[^"]+"/.test(text) && !/"deviceToken"\s*:\s*""/.test(text)) {
        hits.push(`${p}: non-empty deviceToken`);
      }
      if (/"k"\s*:\s*"[A-Fa-f0-9]{64}"/.test(text)) hits.push(`${p}: raw key material`);
    }
  };
  walk(dir);
  return hits;
}

const same = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && a.length === b.length && sha256(a) === sha256(b);

/** 去掉 PATH 中的 WindowsApps（Windows Terminal 的 wt.exe 别名所在），模拟"电脑上没装 Windows Terminal" */
function envWithoutSystemTerminal(home: string): Record<string, string | undefined> {
  const path = (process.env.PATH ?? process.env.Path ?? "").split(";").filter((p) => p && !/WindowsApps/i.test(p)).join(";");
  const env: Record<string, string | undefined> = { ...process.env, CLAUDEDOCK_HOME: home };
  delete env.Path;
  env.PATH = path;
  return env;
}

function doctorText(exe: string, cwd: string, env: Record<string, string | undefined>): string {
  const doc = Bun.spawnSync([exe, "doctor"], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(doc.stdout) + new TextDecoder().decode(doc.stderr);
}

async function main(): Promise<void> {
  ok("agent zip exists", existsSync(AGENT_ZIP), AGENT_ZIP);
  ok("agent -wt zip exists", existsSync(AGENT_WT_ZIP), AGENT_WT_ZIP);
  if (!existsSync(AGENT_ZIP) || !existsSync(AGENT_WT_ZIP)) process.exit(1);
  for (const z of [AGENT_ZIP, AGENT_WT_ZIP]) {
    const b = readFileSync(z);
    console.log(`INFO  ${z.split(/[\\/]/).pop()}  ${b.length} bytes  sha256 ${sha256(b)}`);
  }
  // P18-S16：release/ 只放 zip（不再有 .sha256 与解包目录）
  ok("release 无 .sha256 与客户端解包目录",
    !existsSync(AGENT_ZIP + ".sha256") && !existsSync(AGENT_WT_ZIP + ".sha256") && !existsSync(join(ROOT, "release", NAME)));

  const agentFiles = extractZip(AGENT_ZIP, join(TMP, "agent"));
  const GUIDE = "使用说明.txt";
  const expectedAgent = ["claudedock.exe", "start.bat", "config.json", "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt", GUIDE].sort();
  ok("agent zip entries", Object.keys(agentFiles).sort().join(",") === expectedAgent.join(","),
    Object.keys(agentFiles).join(","));
  // P18-S7：随包 ConPTY 与固定哈希一致，许可声明存在
  for (const [f, h] of Object.entries(FILE_SHA256)) ok(`agent ${f} sha256 pinned`, !!agentFiles[f] && sha256(agentFiles[f]!) === h);
  const notice = new TextDecoder().decode(agentFiles["THIRD_PARTY_NOTICES.txt"] ?? new Uint8Array());
  ok("agent third-party notice", notice.includes("MIT License") && !notice.includes("Windows Terminal Preview"));
  // P18-S14：使用说明——UTF-8 BOM、全部 CRLF、含关键章节，且与项目根目录的源文件一致
  const guideRaw = agentFiles[GUIDE] ?? new Uint8Array();
  const guideText = new TextDecoder().decode(guideRaw);
  const guideSrc = existsSync(join(ROOT, GUIDE)) ? readFileSync(join(ROOT, GUIDE), "utf8").replace(/^﻿/, "").replace(/\r?\n/g, "\r\n") : "";
  ok("agent guide BOM + CRLF", guideRaw[0] === 0xef && guideRaw[1] === 0xbb && guideRaw[2] === 0xbf && !/[^\r]\n/.test(guideText));
  ok("agent guide content", ["使用前准备", "第一次使用", "跳过权限", "常见问题", "start.bat", "-wt"].every((k) => guideText.includes(k)) && guideText.replace(/^﻿/, "") === guideSrc);

  // P18-S16：-wt 包 = 不带终端的包 + terminal\（与官方便携版逐文件一致）+ terminal\.portable
  const wtFiles = extractZip(AGENT_WT_ZIP, join(TMP, "agent-wt"));
  const term = await fetchTerminal();
  const expectedWt = [...expectedAgent, ...Object.keys(term.files).map((r) => `terminal/${r}`), "terminal/.portable"].sort();
  const wtNames = Object.keys(wtFiles).filter((n) => !n.endsWith("/")).sort();
  ok("agent-wt zip entries", wtNames.join(",") === expectedWt.join(","), `${wtNames.length} files, expected ${expectedWt.length}`);
  ok("agent-wt terminal 与官方便携版逐文件一致", Object.entries(term.files).every(([r, h]) => !!wtFiles[`terminal/${r}`] && sha256(wtFiles[`terminal/${r}`]!) === h));
  ok("agent-wt 便携模式标记", !!wtFiles["terminal/.portable"] && existsSync(join(TMP, "agent-wt", "terminal", "wt.exe")));
  ok("agent-wt 公共文件与不带终端的包逐字节一致", expectedAgent.filter((f) => f !== "THIRD_PARTY_NOTICES.txt").every((f) => same(agentFiles[f], wtFiles[f])));
  const wtNotice = new TextDecoder().decode(wtFiles["THIRD_PARTY_NOTICES.txt"] ?? new Uint8Array());
  ok("agent-wt third-party notice", wtNotice.includes("MIT License") && wtNotice.includes("Windows Terminal Preview") && wtNotice.includes("terminal\\NOTICE.html"));

  const bat = new TextDecoder().decode(agentFiles["start.bat"]!);
  ok("start.bat CRLF+ASCII", bat.includes("\r\n") && /^[\x09\x0A\x0D\x20-\x7E]*$/.test(bat));

  const cfg = JSON.parse(new TextDecoder().decode(agentFiles["config.json"]!));
  ok("config deviceToken empty", cfg.deviceToken === "");
  ok("config hubUrl placeholder", String(cfg.hubUrl).includes("CHANGE-ME"));

  const hubExists = existsSync(HUB_ZIP);
  const secretHits = [
    ...scanSecrets(join(TMP, "agent")),
    ...scanSecrets(join(TMP, "agent-wt")),
    ...(hubExists ? (extractZip(HUB_ZIP, join(TMP, "hub")), scanSecrets(join(TMP, "hub"))) : []),
  ];
  ok("no real secrets in package", secretHits.length === 0, secretHits.slice(0, 3).join("; "));

  const exe = join(TMP, "agent", "claudedock.exe");
  const ver = Bun.spawnSync([exe, "--version"], { cwd: join(TMP, "agent"), stdout: "pipe", stderr: "pipe" });
  const verOut = new TextDecoder().decode(ver.stdout) + new TextDecoder().decode(ver.stderr);
  ok("exe --version", ver.exitCode === 0 && verOut.includes(APP_VERSION), verOut.trim());

  const self = Bun.spawnSync([exe, "selftest"], {
    cwd: join(TMP, "agent"),
    env: { ...process.env, CLAUDEDOCK_HOME: join(TMP, "agent") },
    stdout: "pipe", stderr: "pipe",
  });
  const selfOut = new TextDecoder().decode(self.stdout) + new TextDecoder().decode(self.stderr);
  ok("exe selftest", self.exitCode === 0, selfOut.slice(0, 300));

  // P17：编译后的 exe 能绘制控制台二维码（qrcode 与 bun:ffi 在单文件中可用；非交互时不换字体、不等待）
  const qr = Bun.spawnSync([exe, "pair", "--qr"], {
    cwd: join(TMP, "agent"),
    env: { ...process.env, CLAUDEDOCK_HOME: join(TMP, "agent") },
    stdout: "pipe", stderr: "pipe", timeout: 20000,
  });
  const qrOut = new TextDecoder().decode(qr.stdout);
  ok("exe pair --qr 绘制二维码", qr.exitCode === 0 && (qrOut.match(/▀/g)?.length ?? 0) > 1000, `exit=${qr.exitCode} chars=${qrOut.length}`);

  // P18-S16：模拟未装 Windows Terminal——-wt 包识别随包便携版，不带终端的包给出提示
  const wtDoc = doctorText(join(TMP, "agent-wt", "claudedock.exe"), join(TMP, "agent-wt"), envWithoutSystemTerminal(join(TMP, "agent-wt")));
  const wtLine = wtDoc.split(/\r?\n/).find((l) => l.includes("终端窗口")) ?? "";
  ok("exe doctor（-wt 包，未装系统终端）识别随包便携版", wtLine.startsWith("[ok]") && wtLine.includes("随包便携版"), wtLine.trim());
  const baseDoc = doctorText(exe, join(TMP, "agent"), envWithoutSystemTerminal(join(TMP, "agent")));
  const baseLine = baseDoc.split(/\r?\n/).find((l) => l.includes("终端窗口")) ?? "";
  ok("exe doctor（不带终端的包，未装系统终端）提示未找到", baseLine.startsWith("[提示]") && baseLine.includes("未找到"), baseLine.trim());

  // 本地 Hub + daemon，使 doctor 除 Claude 外可通过
  writeFileSync(join(TMP, "agent", "config.json"), JSON.stringify({
    ...cfg,
    hubUrl: `ws://127.0.0.1:${HUB_PORT}/agent`,
    deviceToken: VERIFY_TOKEN,
  }, null, 2), "utf8");

  const hubData = join(TMP, "hub-data");
  rmSync(hubData, { recursive: true, force: true });
  mkdirSync(hubData, { recursive: true });
  const hubProc = Bun.spawn({
    cmd: [process.execPath, "run", join(SRC, "packages", "hub", "src", "main.ts")],
    cwd: SRC,
    env: {
      ...process.env,
      DEVICE_TOKEN: VERIFY_TOKEN,
      PORT: String(HUB_PORT),
      HOST: "127.0.0.1",
      DATA_DIR: hubData,
      WEB_ROOT: join(SRC, "packages", "web", "dist"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // 等 healthz
  let hubUp = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${HUB_PORT}/healthz`);
      if (r.ok) { hubUp = true; break; }
    } catch { /* retry */ }
    await Bun.sleep(250);
  }
  ok("verify hub up", hubUp);

  const daemon = Bun.spawn({
    cmd: [exe, "daemon"],
    cwd: join(TMP, "agent"),
    env: { ...process.env, CLAUDEDOCK_HOME: join(TMP, "agent") },
    stdout: "pipe",
    stderr: "pipe",
  });
  await Bun.sleep(1500);

  const docOut = doctorText(exe, join(TMP, "agent"), { ...process.env, CLAUDEDOCK_HOME: join(TMP, "agent") });
  const failLines = docOut.split(/\r?\n/).filter((l) => l.includes("[FAIL]"));
  const unexpected = failLines.filter((l) => !/Claude Code/i.test(l));
  ok("exe doctor (非 Claude 项通过)", unexpected.length === 0, unexpected.slice(0, 3).join(" | ") || failLines.join(" | ") || "ok");

  try { daemon.kill(); } catch { /* */ }
  try { hubProc.kill(); } catch { /* */ }

  if (!hubExists) {
    console.log("SKIP  hub 包不在 release/（只在部署前用 bun run package:hub 构建）");
  } else {
    const hubFiles = extractZip(HUB_ZIP, join(TMP, "hub"));
    const hubNames = Object.keys(hubFiles);
    ok("hub has binary", hubNames.includes("claudedock-hub"));
    ok("hub has web/index.html", hubNames.includes("web/index.html"));
    ok("hub has deploy files",
      hubNames.includes("deploy/claude-dock-hub.service") &&
      hubNames.includes("deploy/nginx-claude-dock.conf") &&
      hubNames.includes("deploy/hub.env.example"));

    const hubBin = readFileSync(join(TMP, "hub", "claudedock-hub"));
    ok("hub ELF magic", hubBin[0] === 0x7f && hubBin[1] === 0x45 && hubBin[2] === 0x4c && hubBin[3] === 0x46);
    ok("hub size > 1MiB", hubBin.length > 1024 * 1024, `${(hubBin.length / 1024 / 1024).toFixed(1)} MiB`);
  }

  console.log(fails === 0 ? "\n全部通过" : `\n失败 ${fails} 项`);
  process.exit(fails === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
