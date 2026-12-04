import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { devProjectRoot, homeDir, stateDir, runDir, logsDir } from "../src/paths";
import { getEnv } from "../src/env";
import { formatLogLine, sanitizeMeta, log, setLogSink, initLog, closeLog } from "../src/log";
import { selfCommand } from "../src/self-command";
import { tmpDir, cleanupDir, waitFor, projectRoot } from "./util";

const dir = tmpDir("p4s1");
afterAll(() => cleanupDir(dir));

test("路径推导正确", () => {
  const prev = process.env.CLAUDEDOCK_HOME;
  process.env.CLAUDEDOCK_HOME = dir;
  try {
    expect(homeDir()).toBe(dir);
    expect(stateDir()).toBe(join(dir, "state"));
    expect(runDir("sess-1")).toBe(join(dir, "state", "run", "sess-1"));
    expect(logsDir()).toBe(join(dir, "state", "logs"));
  } finally { if (prev === undefined) delete process.env.CLAUDEDOCK_HOME; else process.env.CLAUDEDOCK_HOME = prev; }
  expect(selfCommand()[0]).toBe(process.execPath);
  expect(selfCommand().length).toBe(2); // 未编译时带 main.ts
  expect(selfCommand()[1]).toContain("main.ts");
});

test("P18-S17 项目根目录：测试临时目录与开发模式 dev-home 都落在项目自己的 tmp 下，不写到项目的上一级", () => {
  const root = projectRoot();
  expect(existsSync(join(root, "BLUEPRINT.md"))).toBe(true);
  expect(existsSync(join(root, "src", "package.json"))).toBe(true);
  expect(devProjectRoot()).toBe(root);
  expect(dir.startsWith(join(root, "tmp") + sep)).toBe(true);
  const prev = process.env.CLAUDEDOCK_HOME;
  delete process.env.CLAUDEDOCK_HOME;
  try { expect(homeDir()).toBe(join(root, "tmp", "dev-home")); }
  finally { if (prev !== undefined) process.env.CLAUDEDOCK_HOME = prev; }
});

test("env 读取", () => {
  const e = getEnv({ CLAUDEDOCK_CLAUDE_CMD: '["bun","x.ts"]', CLAUDEDOCK_LOG_LEVEL: "debug", CLAUDEDOCK_LAUNCHER: "test-inline" });
  expect(e.claudeCmd).toEqual(["bun", "x.ts"]);
  expect(e.logLevel).toBe("debug");
  expect(e.launcher).toBe("test-inline");
  expect(getEnv({ CLAUDEDOCK_CLAUDE_CMD: "not-json" }).claudeCmd).toBeUndefined();
});

test("日志不包含明文：text 等敏感字段被丢弃", () => {
  const line = formatLogLine("info", "s", "m", { text: "SECRET-TEXT", prompt: "p", event: "PreToolUse", len: 3, nested: { text: "x", id: "1" } });
  expect(line).not.toContain("SECRET-TEXT");
  expect(JSON.parse(line).text).toBeUndefined();
  expect(JSON.parse(line).event).toBe("PreToolUse");
  expect(sanitizeMeta({ token: "t", id: "a" })).toEqual({ id: "a" });
  // 文件日志
  const lines: string[] = [];
  setLogSink((l) => lines.push(l));
  log("info", "test", "hello", { text: "should-drop" });
  setLogSink(null);
  expect(lines.length).toBe(1);
  expect(lines[0]).not.toContain("should-drop");
  const f = initLog("testproc", dir);
  log("warn", "test", "fileline", { id: "9" });
  expect(existsSync(f)).toBe(true);
  expect(readFileSync(f, "utf8")).toContain("fileline");
  // P19-S1：同一个测试进程里之后的日志不能再写回本测试目录（否则 afterAll 删掉后又被重建，留下 p4s1-* 空目录）
  closeLog();
});

test("waitFor", async () => {
  let n = 0;
  await waitFor(() => ++n >= 3, 2000);
  expect(n).toBeGreaterThanOrEqual(3);
});
