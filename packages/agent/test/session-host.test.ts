import { test, expect, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfig, ConfigError } from "../src/config";
import { startDaemon, type DaemonHandle } from "../src/daemon/daemon";
import { buildClaudeArgs, buildClaudeEnv, parseSessionArgs, sessionTitle } from "../src/session/host";
import { isPidAlive } from "../src/session/pty";
import { tmpDir, cleanupDir, waitFor } from "./util";

test("parseSessionArgs / buildClaudeArgs 恰好一次跳过权限 / buildClaudeEnv 删除嵌套变量", () => {
  expect(parseSessionArgs({ "host-id": "h1", cwd: "C:\\w", origin: "phone", continue: true })).toEqual({ hostId: "h1", cwd: "C:\\w", origin: "phone", continueLast: true });
  expect(parseSessionArgs({ cwd: "C:\\w" })).toBeNull();
  for (const origin of ["pc", "phone"] as const) {
    void origin;
    const args = buildClaudeArgs({ claudeCmd: ["claude.exe"], claudeSessionId: "cs1", continueLast: false, pluginDir: "P", claudeArgs: ["--dangerously-skip-permissions", "--foo"] });
    expect(args).toEqual(["claude.exe", "--session-id", "cs1", "--plugin-dir", "P", "--dangerously-skip-permissions", "--foo"]);
    expect(args.filter((a) => a === "--dangerously-skip-permissions")).toHaveLength(1);
  }
  const cont = buildClaudeArgs({ claudeCmd: ["claude.exe"], claudeSessionId: "cs1", continueLast: true, pluginDir: "P", claudeArgs: [] });
  expect(cont).toEqual(["claude.exe", "--continue", "--plugin-dir", "P", "--dangerously-skip-permissions"]);
  const env = buildClaudeEnv({ PATH: "p", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "x", CLAUDE_CODE_SSE_PORT: "9", KEEP: "v",
    CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_MESSAGING_SOCKET: "m", CLAUDE_CODE_MESSAGING_TOKEN: "t",
    CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_CODE_EXECPATH: "e", CLAUDE_PID: "1", CLAUDE_EFFORT: "xhigh", CLAUDE_CODE_USE_BEDROCK: "1" }, { ANTHROPIC_BASE_URL: "http://x" });
  // P18-S1：Claude Code 会话标记全部删除（否则 "Transcript saving is off"），用户自己的设置变量保留
  for (const k of ["CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH", "CLAUDE_PID", "CLAUDE_EFFORT"]) expect(env[k]).toBeUndefined();
  expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
  expect(env.CLAUDECODE).toBeUndefined();
  expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
  expect(env.CLAUDE_CODE_SSE_PORT).toBeUndefined();
  expect(env.KEEP).toBe("v");
  expect(env.ANTHROPIC_BASE_URL).toBe("http://x");
  expect(sessionTitle("C:\\proj\\demo", "12345678-ab")).toBe("demo · 12345678");
  // 配置冲突仍报 claudeArgs 字段
  try {
    parseConfig({ claudeArgs: ["--permission-mode", "default"] });
    expect.unreachable();
  } catch (e) {
    expect(e instanceof ConfigError).toBe(true);
    expect((e as ConfigError).field).toBe("claudeArgs");
  }
});

// ---- 集成：守护进程（进程内）+ 宿主子进程（外层伪终端）+ fake-claude ----
const dirs: string[] = [];
let daemon: DaemonHandle | null = null;
const hostPids: number[] = [];
afterAll(async () => {
  for (const pid of hostPids) { try { Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"]); } catch { /* ignore */ } }
  if (daemon && !daemon.alreadyRunning) daemon.stop();
  await Bun.sleep(300);
  dirs.forEach(cleanupDir);
});

function hashFile(p: string): string | null {
  if (!existsSync(p)) return null;
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}
function intrusionSnapshot(cwd: string): Record<string, string | null> {
  const u = homedir();
  return {
    settings: hashFile(join(u, ".claude", "settings.json")),
    settingsLocal: hashFile(join(u, ".claude", "settings.local.json")),
    cwdClaude: hashFile(join(cwd, ".claude", "dummy.txt")),
    mcp: hashFile(join(cwd, ".mcp.json")),
  };
}

interface OuterHost { pid: number; write: (d: string) => void; resize: (c: number, r: number) => void; exited: Promise<number>; out: () => string }
function spawnHost(opts: { home: string; workDir: string; fakeProjects: string; sid: string; origin: string; extraEnv?: Record<string, string> }): OuterHost {
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const fake = join(import.meta.dir, "..", "..", "..", "tools", "fake-claude", "fake-claude.ts");
  let out = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn([process.execPath, main, "session", "--host-id", opts.sid, "--cwd", opts.workDir, "--origin", opts.origin], {
    cwd: opts.workDir,
    env: {
      ...process.env,
      CLAUDEDOCK_HOME: opts.home,
      CLAUDEDOCK_CLAUDE_CMD: JSON.stringify([process.execPath, fake]),
      FAKE_CLAUDE_PROJECTS: opts.fakeProjects,
      CLAUDECODE: "should-be-removed",
      ...opts.extraEnv,
    } as Record<string, string>,
    terminal: { cols: 100, rows: 30, data: (_t: unknown, chunk: Uint8Array) => { out += dec.decode(chunk, { stream: true }); } },
  });
  hostPids.push(proc.pid);
  const term = (proc as unknown as { terminal: { write(d: string): void; resize(c: number, r: number): void } }).terminal;
  return { pid: proc.pid, write: (d) => term.write(d), resize: (c, r) => term.resize(c, r), exited: proc.exited, out: () => out };
}

test("宿主生命周期：idle/外层输入/resize//exit 清理/不侵入/强杀看门狗回收", async () => {
  const home = tmpDir("host-home"); dirs.push(home);
  const workDir = tmpDir("host-ws"); dirs.push(workDir);
  const fakeProjects = tmpDir("host-fake"); dirs.push(fakeProjects);
  mkdirSync(join(workDir, ".claude"), { recursive: true });
  writeFileSync(join(workDir, ".claude", "dummy.txt"), "keep", "utf8");
  writeFileSync(join(workDir, ".mcp.json"), "{}", "utf8");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24), deviceName: "test-pc",
    workDirs: [workDir], allowAnyDir: false, launcher: "test-inline", e2e: false,
  }), "utf8");
  const beforeIntrusion = intrusionSnapshot(workDir);

  const d = await startDaemon({ home });
  expect(d.alreadyRunning).toBe(false);
  if (d.alreadyRunning) return;
  daemon = d;

  const sid = crypto.randomUUID();
  const host = spawnHost({ home, workDir, fakeProjects, sid, origin: "pc" });
  // 守护进程看到会话且状态 idle
  await waitFor(() => d.registry.listSessions().some((s) => s.sessionId === sid && s.state.phase === "idle"), 20000);
  expect(d.registry.has(sid)).toBe(true);

  // 外层伪终端输入到达 fake-claude
  host.write("hello\r");
  await waitFor(() => {
    if (!existsSync(fakeProjects)) return false;
    return readdirSync(fakeProjects).some((f) => f.endsWith(".jsonl") && readFileSync(join(fakeProjects, f), "utf8").includes("echo: hello"));
  }, 15000);

  // resize 后仍可输入
  host.resize(60, 20);
  await Bun.sleep(600);
  host.write("world\r");
  await waitFor(() => readdirSync(fakeProjects).some((f) => f.endsWith(".jsonl") && readFileSync(join(fakeProjects, f), "utf8").includes("echo: world")), 15000);

  // /exit 后宿主退出、会话移除、临时目录删除
  host.write("/exit\r");
  const code = await Promise.race([host.exited, Bun.sleep(15000).then(() => -99)]);
  expect(code).toBe(0);
  await waitFor(() => !d.registry.has(sid), 8000);
  expect(existsSync(join(home, "state", "run", sid))).toBe(false);
  expect(intrusionSnapshot(workDir)).toEqual(beforeIntrusion);
}, 60000);

test("跳过权限风险确认：notice + bypass_confirm，窗口按 2 后 idle", async () => {
  const dd = daemon;
  if (!dd || dd.alreadyRunning) return;
  const home = dirs.find((d) => d.includes("host-home"))!;
  const workDir = dirs.find((d) => d.includes("host-ws"))!;
  const fakeProjects = dirs.find((d) => d.includes("host-fake"))!;
  const sid = crypto.randomUUID();
  const host = spawnHost({ home, workDir, fakeProjects, sid, origin: "pc", extraEnv: { FAKE_BYPASS_WARNING: "1" } });
  // 风险确认期间：状态 starting / bypass_confirm，不直接 idle
  await waitFor(() => dd.registry.listSessions().some((s) => s.sessionId === sid && s.state.label === "bypass_confirm"), 20000);
  const sum = dd.registry.listSessions().find((s) => s.sessionId === sid)!;
  expect(sum.state.phase).toBe("starting");
  // 宿主不得代答：fake 尚未收到 SessionStart 后的输入界面
  expect(host.out()).toMatch(/Bypass Permissions/i);
  // 在窗口按 2 接受
  host.write("2");
  await waitFor(() => dd.registry.listSessions().some((s) => s.sessionId === sid && s.state.phase === "idle"), 20000);
  host.write("/exit\r");
  const code = await Promise.race([host.exited, Bun.sleep(15000).then(() => -99)]);
  expect(code).toBe(0);
  await waitFor(() => !dd.registry.has(sid), 8000);
}, 60000);

test("启动停滞 15 秒出现 startup_prompt，SessionStart 后 idle", async () => {
  const dd = daemon;
  if (!dd || dd.alreadyRunning) return;
  const home = dirs.find((d) => d.includes("host-home"))!;
  const workDir = dirs.find((d) => d.includes("host-ws"))!;
  const fakeProjects = dirs.find((d) => d.includes("host-fake"))!;
  const sid = crypto.randomUUID();
  const host = spawnHost({ home, workDir, fakeProjects, sid, origin: "pc", extraEnv: { FAKE_STARTUP_DELAY_MS: "20000" } });
  // 15 秒未收到 SessionStart → startup_prompt（容忍调度延迟）
  await waitFor(() => dd.registry.listSessions().some((s) => s.sessionId === sid && s.state.label === "startup_prompt"), 30000);
  expect(dd.registry.listSessions().find((s) => s.sessionId === sid)!.state.phase).toBe("starting");
  // 20 秒延迟结束、SessionStart 到达 → idle
  await waitFor(() => dd.registry.listSessions().some((s) => s.sessionId === sid && s.state.phase === "idle"), 25000);
  host.write("/exit\r");
  const code = await Promise.race([host.exited, Bun.sleep(15000).then(() => -99)]);
  expect(code).toBe(0);
  await waitFor(() => !dd.registry.has(sid), 8000);
}, 90000);

test("强杀宿主：看门狗回收 fake-claude，会话按 crashed 移除", async () => {
  const dd = daemon;
  if (!dd || dd.alreadyRunning) return;
  const home = dirs.find((d) => d.includes("host-home"))!;
  const workDir = dirs.find((d) => d.includes("host-ws"))!;
  const fakeProjects = dirs.find((d) => d.includes("host-fake"))!;
  const sid2 = crypto.randomUUID();
  const host2 = spawnHost({ home, workDir, fakeProjects, sid: sid2, origin: "phone" });
  await waitFor(() => dd.registry.listSessions().some((s) => s.sessionId === sid2 && s.state.phase === "idle"), 20000);
  const claudePid = dd.registry.getClaudePid(sid2);
  expect(typeof claudePid).toBe("number");
  // 只结束宿主本体（不带 /T），让看门狗/伪终端关闭去回收 fake-claude
  Bun.spawnSync(["taskkill", "/PID", String(host2.pid), "/F"]);
  await waitFor(() => !dd.registry.has(sid2), 10000);
  if (claudePid) await waitFor(() => !isPidAlive(claudePid), 8000);
  if (claudePid) expect(isPidAlive(claudePid)).toBe(false);
}, 60000);

function hostEnv(): { home: string; workDir: string; fakeProjects: string } {
  return {
    home: dirs.find((d) => d.includes("host-home"))!,
    workDir: dirs.find((d) => d.includes("host-ws"))!,
    fakeProjects: dirs.find((d) => d.includes("host-fake"))!,
  };
}
const phase = (dd: Extract<DaemonHandle, { alreadyRunning: false }>, sid: string) => dd.registry.listSessions().find((s) => s.sessionId === sid)?.state;

test("P17-S3：信任目录对话框 → 立即提示 startup_prompt、保持 starting；手机按 ↓+Enter 选择信任后进入 idle", async () => {
  const dd = daemon;
  if (!dd || dd.alreadyRunning) return;
  const sid = crypto.randomUUID();
  const host = spawnHost({ ...hostEnv(), sid, origin: "phone", extraEnv: { FAKE_TRUST_PROMPT: "1" } });
  hostPids.push(host.pid);
  const started = Date.now();
  await waitFor(() => phase(dd, sid)?.label === "startup_prompt", 8000);
  expect(Date.now() - started).toBeLessThan(8000); // 不是 15 秒停滞兜底触发的
  expect(phase(dd, sid)?.phase).toBe("starting");
  expect(host.out()).toContain("Yes, I trust this folder");
  // 对话框有可见文字，但不得被当成启动完成
  await Bun.sleep(5000);
  expect(phase(dd, sid)?.phase).toBe("starting");
  // 走手机输入路径（daemon.in → 宿主 input.keys），宿主不代答
  await dd.registry.handleBrowserMsg("b-test", { type: "input.keys", v: 1, reqId: "k1", sessionId: sid, keys: ["down", "enter"] });
  await waitFor(() => phase(dd, sid)?.phase === "idle", 20000);
  host.write("/exit\r");
  const code = await Promise.race([host.exited, Bun.sleep(15000).then(() => -99)]);
  expect(code).toBe(0);
  await waitFor(() => !dd.registry.has(sid), 8000);
}, 60000);

test("P17-S3：信任目录对话框只按 Enter（默认 No, exit）→ Claude 退出、会话移除", async () => {
  const dd = daemon;
  if (!dd || dd.alreadyRunning) return;
  const sid = crypto.randomUUID();
  const host = spawnHost({ ...hostEnv(), sid, origin: "phone", extraEnv: { FAKE_TRUST_PROMPT: "1" } });
  hostPids.push(host.pid);
  await waitFor(() => phase(dd, sid)?.label === "startup_prompt", 8000);
  await dd.registry.handleBrowserMsg("b-test", { type: "input.keys", v: 1, reqId: "k2", sessionId: sid, keys: ["enter"] });
  await Promise.race([host.exited, Bun.sleep(15000)]);
  await waitFor(() => !dd.registry.has(sid), 8000);
}, 60000);
