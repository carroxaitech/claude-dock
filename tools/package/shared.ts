/**
 * 打包脚本共用部分（P19-S6 从 build-agent.ts 抽出）：第三方许可文本、使用说明编码、编译核心、哈希、读取部署令牌。
 * 本文件没有副作用，可以被其他脚本导入。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONPTY_VERSION } from "./fetch-conpty";
import { TERMINAL_VERSION } from "./fetch-terminal";

export const SRC = resolve(import.meta.dir, "..", "..");
export const ROOT = resolve(SRC, "..");

/** P18-S7：随包的新版 ConPTY（以及 -wt 包里的 Windows Terminal）的许可声明（MIT 要求随附版权与许可文本） */
export const noticeText = (withTerminal: boolean) => [
  "Claude Dock 随包分发的第三方组件 / Third-party components",
  "",
  `conpty.dll, OpenConsole.exe - Microsoft.Windows.Console.ConPTY ${CONPTY_VERSION} (https://github.com/microsoft/terminal)`,
  ...(withTerminal ? [`terminal\\ - Windows Terminal Preview ${TERMINAL_VERSION} portable (https://github.com/microsoft/terminal); its own third-party notices: terminal\\NOTICE.html`] : []),
  "",
  "MIT License",
  "",
  "Copyright (c) Microsoft Corporation. All rights reserved.",
  "",
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  "of this software and associated documentation files (the \"Software\"), to deal",
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR",
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
  "",
].join("\r\n");

/** P18-S14：给使用者的说明文本：UTF-8 BOM + CRLF，记事本直接打开不乱码 */
export function guideBytes(text: string): Uint8Array {
  const body = text.replace(/^\uFEFF/, "").replace(/\r?\n/g, "\r\n");
  return new TextEncoder().encode(`\uFEFF${body}`);
}

export function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}
export function sha256File(path: string): string {
  return sha256(readFileSync(path));
}

/** 编译核心程序（packages/agent/src/main.ts）为单文件 exe；失败时抛错 */
export function compileAgent(outExe: string): void {
  const build = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-windows-x64",
    join(SRC, "packages", "agent", "src", "main.ts"),
    "--outfile", outExe,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error(`bun build --compile failed (${build.exitCode})`);
}

/** 部署令牌文件：优先 CLAUDEDOCK_DEPLOY_ENV，其次项目 tmp/deploy-hub.env。只返回值，调用方不得打印 */
export const DEPLOY_ENV_CANDIDATES = [
  ...(process.env.CLAUDEDOCK_DEPLOY_ENV ? [process.env.CLAUDEDOCK_DEPLOY_ENV] : []),
  join(ROOT, "tmp", "deploy-hub.env"),
  join(SRC, "tmp", "deploy-hub.env"),
];
export function readDeployToken(candidates: string[] = DEPLOY_ENV_CANDIDATES): { token: string; file: string } | null {
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    const m = /^DEVICE_TOKEN=(.+)$/m.exec(readFileSync(f, "utf8"));
    const token = (m?.[1] ?? "").trim();
    if (token.length >= 24) return { token, file: f };
  }
  return null;
}
