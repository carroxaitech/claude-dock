/**
 * 构建 claude-dock 公开 GitHub Release 资产与 latest.json（不含任何私密令牌或个人域名）。
 * 用法：bun tools/package/build-github-release.ts [--repo carroxaitech/claude-dock] [--out <dir>] [--notes "..."]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { zipSync } from "fflate";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { fetchConpty } from "./fetch-conpty";
import { fetchTerminal } from "./fetch-terminal";
import { compileAgent, noticeText, ROOT, sha256, SRC } from "./shared";

function argVal(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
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
  const repo = argVal("--repo", "carroxaitech/claude-dock");
  const tag = `v${APP_VERSION}`;
  const notes = argVal("--notes", `Claude Dock ${tag}`);
  const required = process.argv.includes("--required");
  const minVersion = argVal("--min-version", "").trim();
  const outDir = resolve(argVal("--out", join(ROOT, "tmp", `gh-release-core-${APP_VERSION}`)));
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const stage = join(ROOT, "tmp", `gh-stage-core-${APP_VERSION}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // 1. 编译 Windows Agent 核心
  const exePath = join(stage, "claudedock.exe");
  compileAgent(exePath);
  const exeBytes = new Uint8Array(readFileSync(exePath));

  // 2. 准备 ConPTY 与便携 Windows Terminal Preview
  const conptyDir = await fetchConpty();
  const conptyDll = new Uint8Array(readFileSync(join(conptyDir, "conpty.dll")));
  const openConsole = new Uint8Array(readFileSync(join(conptyDir, "OpenConsole.exe")));
  const term = await fetchTerminal();

  const te = new TextEncoder();
  const coreFiles: Record<string, Uint8Array> = {
    "claudedock.exe": exeBytes,
    "conpty.dll": conptyDll,
    "OpenConsole.exe": openConsole,
    "THIRD_PARTY_NOTICES.txt": te.encode(noticeText(false)),
  };

  // Asset 1: 纯核心包（供各产品壳子独立拉取 / 自更新）
  const coreName = `claudedock-core-${tag}-win-x64.zip`;
  const coreZipBytes = zipSync(coreFiles, { level: 6 });
  writeFileSync(join(outDir, coreName), coreZipBytes);

  // Asset 2 & 3: 通用客户端标准包 & -wt 便携终端包（仅含 config.json.example 模板，零私密配置）
  const startBat = te.encode([
    "@echo off",
    "title Claude Dock",
    "\"%~dp0claudedock.exe\" menu",
    "exit /b %errorlevel%",
    "",
  ].join("\r\n"));
  const stopBat = te.encode([
    "@echo off",
    "chcp 65001 >nul",
    "title Claude Dock - 停止后台服务",
    "if not exist \"%~dp0claudedock.exe\" (",
    "  echo 未找到 claudedock.exe，请确认在程序目录中运行。",
    "  pause",
    "  exit /b 1",
    ")",
    "echo 正在停止 Claude Dock 后台守护进程...",
    "\"%~dp0claudedock.exe\" daemon stop",
    "echo.",
    "echo 后台服务已停止，现在可以安全移动或删除本目录。",
    "echo （如之前开启过开机自启，请打开 start.bat 按 s 关闭。）",
    "echo.",
    "pause",
    "exit /b 0",
    "",
  ].join("\r\n"));
  const configExample = te.encode(JSON.stringify({
    hubUrl: "wss://dock.example.com/agent",
    deviceToken: "",
    deviceName: "",
    workDirs: [],
    allowAnyDir: false,
    launcher: "auto",
    e2e: true,
    updateMirror: "",
  }, null, 2) + "\n");
  const readmePath = join(SRC, "README.md");
  const readmeBytes = existsSync(readmePath) ? new Uint8Array(readFileSync(readmePath)) : te.encode("# Claude Dock\n");

  const stdFiles: Record<string, Uint8Array> = {
    ...coreFiles,
    "start.bat": startBat,
    "stop.bat": stopBat,
    "config.json.example": configExample,
    "README.md": readmeBytes,
  };
  const stdName = `claudedock-${tag}-win-x64.zip`;
  const stdZipBytes = zipSync(stdFiles, { level: 6 });
  writeFileSync(join(outDir, stdName), stdZipBytes);

  const wtFiles: Record<string, Uint8Array> = {
    ...stdFiles,
    "THIRD_PARTY_NOTICES.txt": te.encode(noticeText(true)),
  };
  for (const rel of Object.keys(term.files)) {
    wtFiles[`terminal/${rel}`] = new Uint8Array(readFileSync(join(term.dir, rel)));
  }
  wtFiles["terminal/.portable"] = new Uint8Array();
  const wtName = `claudedock-${tag}-win-x64-wt.zip`;
  const wtZipBytes = zipSync(wtFiles, { level: 6 });
  writeFileSync(join(outDir, wtName), wtZipBytes);

  // Asset 4: Linux x64 自托管 Hub 包（含 web dist + deploy 模板）
  const webDist = join(SRC, "packages", "web", "dist");
  const webBuild = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (webBuild.exitCode !== 0) process.exit(webBuild.exitCode ?? 1);
  const hubBin = join(stage, "claudedock-hub");
  const hubBuild = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-linux-x64",
    join(SRC, "packages", "hub", "src", "main.ts"),
    "--outfile", hubBin,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (hubBuild.exitCode !== 0) process.exit(hubBuild.exitCode ?? 1);

  const hubFiles: Record<string, Uint8Array> = {
    "claudedock-hub": new Uint8Array(readFileSync(hubBin)),
  };
  for (const rel of walkFiles(webDist)) {
    hubFiles[`web/${rel}`] = new Uint8Array(readFileSync(join(webDist, rel)));
  }
  for (const rel of walkFiles(join(SRC, "deploy"))) {
    hubFiles[`deploy/${rel}`] = new Uint8Array(readFileSync(join(SRC, "deploy", rel)));
  }
  const hubName = `claudedock-hub-${tag}-linux-x64.zip`;
  const hubZipBytes = zipSync(hubFiles, { level: 6 });
  writeFileSync(join(outDir, hubName), hubZipBytes);

  // Asset 5: Linux x64 独立 Agent 包（适用于无 PC / 全天候云端 Linux VPS）
  const linuxAgentBin = join(stage, "claudedock");
  const linuxAgentBuild = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-linux-x64",
    join(SRC, "packages", "agent", "src", "main.ts"),
    "--outfile", linuxAgentBin,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (linuxAgentBuild.exitCode !== 0) process.exit(linuxAgentBuild.exitCode ?? 1);

  const linuxAgentFiles: Record<string, Uint8Array> = {
    "claudedock": new Uint8Array(readFileSync(linuxAgentBin)),
    "config.json.example": configExample,
    "README.md": readmeBytes,
  };
  const agentServicePath = join(SRC, "deploy", "claudedock-agent.service");
  if (existsSync(agentServicePath)) {
    linuxAgentFiles["deploy/claudedock-agent.service"] = new Uint8Array(readFileSync(agentServicePath));
  }
  const linuxAgentName = `claudedock-agent-${tag}-linux-x64.zip`;
  const linuxAgentZipBytes = zipSync(linuxAgentFiles, { level: 6 });
  writeFileSync(join(outDir, linuxAgentName), linuxAgentZipBytes);

  const dlUrl = (name: string) => `https://github.com/${repo}/releases/download/${tag}/${name}`;
  const manifest = {
    schema: 1,
    kind: "core",
    version: APP_VERSION,
    tag,
    publishedAt: new Date().toISOString(),
    notes,
    ...(required ? { required: true } : {}),
    ...(minVersion ? { minVersion } : {}),
    assets: {
      core: { name: coreName, url: dlUrl(coreName), size: coreZipBytes.byteLength, sha256: sha256(coreZipBytes) },
      agentLinux: { name: linuxAgentName, url: dlUrl(linuxAgentName), size: linuxAgentZipBytes.byteLength, sha256: sha256(linuxAgentZipBytes) },
      standard: { name: stdName, url: dlUrl(stdName), size: stdZipBytes.byteLength, sha256: sha256(stdZipBytes) },
      wt: { name: wtName, url: dlUrl(wtName), size: wtZipBytes.byteLength, sha256: sha256(wtZipBytes) },
      hub: { name: hubName, url: dlUrl(hubName), size: hubZipBytes.byteLength, sha256: sha256(hubZipBytes) },
    },
  };
  writeFileSync(join(outDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  rmSync(stage, { recursive: true, force: true });

  console.log(`Built public GitHub Release for ${repo} ${tag} -> ${outDir}`);
  for (const [k, v] of Object.entries(manifest.assets)) {
    console.log(`  [${k}] ${v.name}  ${v.size} bytes  sha256 ${v.sha256}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
