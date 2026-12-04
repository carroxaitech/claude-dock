import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnPty, spawnPtySystem, isPidAlive, ptyBackend, type PtyProcess } from "../src/session/pty";
import { envBlock, quoteWinArg, resolveConptyDir, spawnConpty } from "../src/session/conpty";
import { waitFor } from "./util";

const pids: number[] = [];
afterAll(async () => {
  for (const pid of pids) { try { Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"]); } catch { /* ignore */ } }
  await Bun.sleep(200);
});

type Spawn = (cmd: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyProcess;
const CONPTY_DIR = resolveConptyDir();
const backends: Array<[string, Spawn | null]> = [
  ["系统 ConPTY", spawnPtySystem],
  // P18-S7：开发环境由 tools/package/fetch-conpty.ts 放到 tmp/vendor/conpty；没有时该组跳过
  ["新版 ConPTY", CONPTY_DIR ? (cmd, opts) => spawnConpty(cmd, opts, CONPTY_DIR) : null],
];

for (const [name, spawn] of backends) {
  const t = spawn ? test : test.skip;
  t(`${name}：cmd 写入/读出/resize/kill 且无残留`, async () => {
    let out = "";
    let exitCode: number | null = null;
    const pty = spawn!(["cmd.exe"], { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, cols: 80, rows: 24 });
    pids.push(pty.pid);
    expect(pty.pid).toBeGreaterThan(0);
    pty.onData((s) => { out += s; });
    pty.onExit((c) => { exitCode = c; });
    await waitFor(() => out.length > 0, 5000);
    pty.write("echo cd-pty-s1-ok\r");
    await waitFor(() => out.includes("cd-pty-s1-ok"), 5000);
    pty.resize(50, 20);
    pty.resize(80, 24);
    pty.write("echo after-resize\r");
    await waitFor(() => out.includes("after-resize"), 5000);
    pty.kill();
    await waitFor(() => exitCode !== null, 8000);
    await waitFor(() => !isPidAlive(pty.pid), 8000);
    expect(isPidAlive(pty.pid)).toBe(false);
  });

  t(`${name}：一次性命令退出码 0、非零退出码透传`, async () => {
    let out = "";
    let exitCode: number | null = null;
    const pty = spawn!(["cmd.exe", "/c", "echo cd-pty-echo"], { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, cols: 80, rows: 24 });
    pty.onData((s) => { out += s; });
    pty.onExit((c) => { exitCode = c; });
    await waitFor(() => exitCode !== null, 8000);
    expect(exitCode as number | null).toBe(0);
    expect(out).toContain("cd-pty-echo");
    let code2: number | null = null;
    const p2 = spawn!(["cmd.exe", "/c", "exit 7"], { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, cols: 80, rows: 24 });
    p2.onExit((c) => { code2 = c; });
    await waitFor(() => code2 !== null, 8000);
    expect(code2 as number | null).toBe(7);
  });
}

test.skipIf(!CONPTY_DIR)("新版 ConPTY：暗淡、同步刷新、超链接、波浪下划线原样保留；工作目录、环境变量、含空格与引号的参数正确传入", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cd pty "));
  const script = join(dir, "child.js");
  writeFileSync(script, [
    "process.stdout.write('\\x1b[2mDIM\\x1b[0m \\x1b[4:3mCURLY\\x1b[0m \\x1b[?2026hSYNC\\x1b[?2026l \\x1b]8;;https://e.x\\x07LINK\\x1b]8;;\\x07\\r\\n');",
    "process.stdout.write('CWD=' + process.cwd() + '\\r\\nENV=' + process.env.CD_PTY_TEST + '\\r\\nARGV=' + JSON.stringify(process.argv.slice(2)) + '\\r\\n');",
    "setTimeout(() => process.exit(0), 300);",
  ].join("\n"));
  let out = "";
  let code: number | null = null;
  const pty = spawnConpty([process.execPath, script, "a b", "q\"x", "end\\"], { cwd: dir, env: { ...process.env, CD_PTY_TEST: "值 ok" } as Record<string, string>, cols: 100, rows: 30 }, CONPTY_DIR!);
  pty.onData((s) => { out += s; });
  pty.onExit((c) => { code = c; });
  await waitFor(() => code !== null, 10000);
  expect(out).toContain("\x1b[2mDIM");
  expect(out).toContain("\x1b[4:3mCURLY");
  expect(out).toContain("\x1b[?2026h");
  expect(out).toContain("\x1b]8;;https://e.x");
  expect(out).toContain(`CWD=${dir}`);
  expect(out).toContain("ENV=值 ok");
  expect(out).toContain(`ARGV=${JSON.stringify(["a b", "q\"x", "end\\"])}`);
});

test("spawnPty 默认选用新版 ConPTY；CLAUDEDOCK_PTY=system 时用系统 ConPTY", async () => {
  const run = async () => {
    let code: number | null = null;
    const p = spawnPty(["cmd.exe", "/c", "exit 0"], { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, cols: 80, rows: 24 });
    p.onExit((c) => { code = c; });
    await waitFor(() => code !== null, 8000);
    return ptyBackend();
  };
  expect(await run()).toBe(CONPTY_DIR ? "conpty" : "system");
  process.env.CLAUDEDOCK_PTY = "system";
  try { expect(await run()).toBe("system"); } finally { delete process.env.CLAUDEDOCK_PTY; }
});

test("命令行与环境块编码", () => {
  expect(quoteWinArg("plain")).toBe("plain");
  expect(quoteWinArg("a b")).toBe("\"a b\"");
  expect(quoteWinArg("")).toBe("\"\"");
  expect(quoteWinArg("q\"x")).toBe("\"q\\\"x\"");
  expect(quoteWinArg("C:\\dir with space\\")).toBe("\"C:\\dir with space\\\\\"");
  const blk = envBlock({ b: "2", A: "1", "=C:": "x" }).toString("utf16le");
  expect(blk).toBe("A=1\0b=2\0\0");
});
