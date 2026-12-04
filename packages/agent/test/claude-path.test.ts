import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClaude, ClaudeNotFoundError, CLAUDE_INSTALL_HINT } from "../src/claude-path";
import { tmpDir, cleanupDir } from "./util";

const dir = tmpDir("p4s3");
afterAll(() => cleanupDir(dir));
const ver = () => "2.1.322 (Claude Code)";

test("顺序1 env 覆盖优先", () => {
  const r = resolveClaude({ claudeCmd: ["bun", "fake.ts"], configClaudePath: "C:\\x\\claude.exe", where: () => ["C:\\y\\claude.exe"], runVersion: ver });
  expect(r.cmd).toEqual(["bun", "fake.ts"]);
  expect(r.version).toContain("2.1.322");
});
test("顺序2 config.claudePath", () => {
  const r = resolveClaude({ configClaudePath: "C:\\cfg\\claude.exe", where: () => ["C:\\y\\claude.exe"], runVersion: ver });
  expect(r.cmd).toEqual(["C:\\cfg\\claude.exe"]);
});
test("顺序3 where claude.exe 第一条", () => {
  const r = resolveClaude({ where: (n) => (n === "claude.exe" ? ["C:\\a\\claude.exe", "C:\\b\\claude.exe"] : []), runVersion: ver });
  expect(r.cmd).toEqual(["C:\\a\\claude.exe"]);
});
test("顺序4 claude.cmd 转 node_modules exe", () => {
  const npmDir = join(dir, "npm"); mkdirSync(npmDir, { recursive: true });
  writeFileSync(join(npmDir, "claude.cmd"), "@echo off");
  const converted = join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  mkdirSync(join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "bin"), { recursive: true });
  writeFileSync(converted, "fake");
  const r = resolveClaude({ where: (n) => (n === "claude.cmd" ? [join(npmDir, "claude.cmd")] : []), runVersion: ver });
  expect(r.cmd).toEqual([converted]);
});
test("顺序5 ~/.local/bin 且找不到抛 claude_not_found 带安装提示", () => {
  const prof = join(dir, "profile"); const local = join(prof, ".local", "bin", "claude.exe");
  mkdirSync(join(prof, ".local", "bin"), { recursive: true }); writeFileSync(local, "fake");
  expect(resolveClaude({ where: () => [], userProfile: prof, runVersion: ver }).cmd).toEqual([local]);
  try { resolveClaude({ where: () => [], userProfile: join(dir, "nope"), runVersion: ver }); expect.unreachable(); }
  catch (e) { expect(e).toBeInstanceOf(ClaudeNotFoundError); expect((e as ClaudeNotFoundError).code).toBe("claude_not_found"); expect((e as ClaudeNotFoundError).installHint).toBe(CLAUDE_INSTALL_HINT); }
});
test("本机真实解析得到 claude.exe 与版本", () => {
  const prev = process.env.CLAUDEDOCK_CLAUDE_CMD; delete process.env.CLAUDEDOCK_CLAUDE_CMD;
  try {
    const r = resolveClaude({});
    expect(r.cmd[0]).toContain("claude.exe");
    expect(r.version).toContain("2.1.322");
  } finally { if (prev !== undefined) process.env.CLAUDEDOCK_CLAUDE_CMD = prev; }
});
