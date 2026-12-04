import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { splitCommand } from "./fake-claude";

test("splitCommand：引号路径分词", () => {
  expect(splitCommand(`"C:\\Program Files\\bun\\bun.exe" "D:\\a b\\main.ts" hook-forward --url http://127.0.0.1:1/hook/t/SessionStart`)).toEqual([
    "C:\\Program Files\\bun\\bun.exe", "D:\\a b\\main.ts", "hook-forward", "--url", "http://127.0.0.1:1/hook/t/SessionStart",
  ]);
  expect(splitCommand("")).toEqual([]);
});

const ROOT = join(import.meta.dir, "..", "..", "..");
const FAKE = join(import.meta.dir, "fake-claude.ts");
const tmpRoot = join(ROOT, "tmp", `test-fake-${crypto.randomUUID()}`);
mkdirSync(tmpRoot, { recursive: true });
afterAll(() => { try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

type Rec = { event: string; body: Record<string, unknown> };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 10000): Promise<void> {
  const s = Date.now(); while (Date.now() - s < ms) { if (fn()) return; await sleep(30); } throw new Error("waitFor timeout");
}

interface Harness {
  recs: Rec[]; aborted: string[]; out: () => string;
  send: (s: string) => void; exited: Promise<number>;
  kill: () => void; jsonl: () => string; events: () => string[];
  setHandler: (fn: (event: string, body: Record<string, unknown>) => unknown) => void;
}
function startFake(opts: { bypass?: boolean; env?: Record<string, string>; handler?: (e: string, b: Record<string, unknown>) => unknown } = {}): Harness {
  const recs: Rec[] = []; const aborted: string[] = [];
  let handler = opts.handler ?? (() => ({}));
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url); const event = url.pathname.split("/").pop() ?? "";
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      recs.push({ event, body });
      req.signal?.addEventListener("abort", () => aborted.push(event));
      const out = await handler(event, body);
      return new Response(JSON.stringify(out ?? {}), { headers: { "content-type": "application/json" } });
    },
  });
  const base = `http://127.0.0.1:${server.port}/hook`;
  const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "Notification", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Stop", "StopFailure", "SessionEnd"];
  const hooksObj: Record<string, unknown> = {};
  for (const e of events) hooksObj[e] = [{ matcher: "*", hooks: [{ type: "http", url: `${base}/${e}`, timeout: 10 }] }];
  const pluginDir = join(tmpRoot, `plugin-${crypto.randomUUID()}`);
  mkdirSync(join(pluginDir, "hooks"), { recursive: true });
  writeFileSync(join(pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks: hooksObj }));
  const projects = join(tmpRoot, "projects"); mkdirSync(projects, { recursive: true });
  const sid = crypto.randomUUID();
  const args = [process.execPath, FAKE, "--session-id", sid, "--plugin-dir", pluginDir];
  if (opts.bypass !== false) args.push("--dangerously-skip-permissions");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  // 清掉其他测试可能留下的全部 FAKE_* 变量（如 FAKE_JSONL_LAG_MS、FAKE_TRUST_PROMPT），保证场景确定
  for (const k of Object.keys(env)) if (k.startsWith("FAKE_")) delete env[k];
  Object.assign(env, { FAKE_CLAUDE_PROJECTS: projects }, opts.env ?? {});
  const proc = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, cwd: tmpRoot });
  let outText = "";
  (async () => { const dec = new TextDecoder(); for await (const c of proc.stdout as ReadableStream<Uint8Array>) outText += dec.decode(c); })();
  (async () => { for await (const _ of proc.stderr as ReadableStream<Uint8Array>) { /* drain */ } })();
  const exited = proc.exited.then((c) => { server.stop(true); return c; });
  return {
    recs, aborted, out: () => outText,
    send: (s) => { try { proc.stdin.write(s); proc.stdin.flush(); } catch { /* closed */ } },
    exited, kill: () => { try { proc.kill(); } catch { /* ignore */ } server.stop(true); },
    jsonl: () => { const f = join(projects, `${sid}.jsonl`); return existsSync(f) ? readFileSync(f, "utf8") : ""; },
    events: () => recs.map((r) => r.event),
    setHandler: (fn) => { handler = fn; },
  };
}
async function ready(h: Harness): Promise<void> { await waitFor(() => h.recs.some((r) => r.event === "SessionStart")); }
async function finish(h: Harness): Promise<void> { h.send("/exit\r"); await Promise.race([h.exited, sleep(3000).then(() => h.kill())]); }

test("run 跳过权限：顺序/字段/JSONL 且不发 PermissionRequest", async () => {
  const h = startFake({});
  try {
    await ready(h);
    expect(h.out()).toContain("FAKE CLAUDE");
    h.send("run echo hi\r");
    await waitFor(() => h.recs.some((r) => r.event === "Stop"));
    const ev = h.events();
    expect(ev.indexOf("UserPromptSubmit")).toBeLessThan(ev.indexOf("PreToolUse"));
    expect(ev.indexOf("PreToolUse")).toBeLessThan(ev.indexOf("PostToolUse"));
    expect(ev.indexOf("PostToolUse")).toBeLessThan(ev.indexOf("Stop"));
    expect(ev).not.toContain("PermissionRequest");
    const pre = h.recs.find((r) => r.event === "PreToolUse")!;
    expect(pre.body.permission_mode).toBe("bypassPermissions");
    expect((pre.body.tool_input as Record<string, unknown>).command).toBe("echo hi");
    expect(h.jsonl()).toContain("我将运行命令");
    expect(h.jsonl()).toContain("tool_use");
  } finally { await finish(h); }
});
test("run 非跳过权限等同 perm；perm 在跳过权限下总是请求授权（hook allow）", async () => {
  const allow = (e: string) => (e === "PermissionRequest" ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: {} } } } : {});
  const h1 = startFake({ bypass: false, handler: allow });
  try { await ready(h1); h1.send("run echo hi\r"); await waitFor(() => h1.recs.some((r) => r.event === "Stop")); expect(h1.events()).toContain("PermissionRequest"); expect(h1.recs.find((r) => r.event === "PreToolUse")!.body.permission_mode).toBe("default"); } finally { await finish(h1); }
  const h2 = startFake({ bypass: true, handler: allow });
  try { await ready(h2); h2.send("perm echo hi\r"); await waitFor(() => h2.recs.some((r) => r.event === "Stop")); expect(h2.events()).toContain("PermissionRequest"); } finally { await finish(h2); }
});
test("perm 电脑先答时 hook 请求被中止", async () => {
  const h = startFake({ handler: (e) => (e === "PermissionRequest" ? sleep(5000).then(() => ({})) : {}) });
  try {
    await ready(h); h.send("perm echo hi\r");
    await waitFor(() => h.out().includes("Allow Bash"));
    h.send("1");
    await waitFor(() => h.recs.some((r) => r.event === "PostToolUse"));
    await sleep(200);
    expect(h.aborted).toContain("PermissionRequest");
  } finally { await finish(h); }
});
test("ask hook 回答、电脑先答中止、hook {} 保持界面、多选", async () => {
  const blue = (e: string, b: Record<string, unknown>) => (e === "PermissionRequest" && b.tool_name === "AskUserQuestion"
    ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { questions: [], answers: { "Pick a color": "Blue" } } } } } : {});
  const h = startFake({ handler: blue });
  try { await ready(h); h.send("ask\r"); await waitFor(() => h.recs.some((r) => r.event === "Stop" && String((r.body as Record<string, unknown>).last_assistant_message).includes("Blue"))); } finally { await finish(h); }

  const h2 = startFake({ handler: (e) => (e === "PermissionRequest" ? sleep(5000).then(() => ({})) : {}) });
  try { await ready(h2); h2.send("ask\r"); await waitFor(() => h2.out().includes("Pick a color")); h2.send("2"); await waitFor(() => h2.recs.some((r) => r.event === "Stop")); await sleep(150); expect(h2.aborted).toContain("PermissionRequest"); expect(JSON.stringify(h2.recs.at(-1)!.body)).toContain("Blue"); } finally { await finish(h2); }

  const h3 = startFake({ handler: () => ({}) });
  try { await ready(h3); h3.send("ask\r"); await waitFor(() => h3.out().includes("Pick a color")); await sleep(300); h3.send("1"); await waitFor(() => h3.recs.some((r) => r.event === "Stop")); expect(JSON.stringify(h3.recs.at(-1)!.body)).toContain("Red"); } finally { await finish(h3); }

  const multiH = startFake({ handler: (e: string, b: Record<string, unknown>) => (e === "PermissionRequest" && b.tool_name === "AskUserQuestion"
    ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { answers: { "Pick a color": "Red,Blue" } } } } } : {}) });
  try { await ready(multiH); multiH.send("ask multi\r"); await waitFor(() => multiH.recs.some((r) => r.event === "Stop")); expect(JSON.stringify(multiH.recs.at(-1)!.body)).toContain("Red,Blue"); } finally { await finish(multiH); }
});
test("ask 三种 FAKE_ASK_MODE：pretool 与 none", async () => {
  const hp = startFake({ env: { FAKE_ASK_MODE: "pretool" }, handler: (e) => (e === "PreToolUse" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { answers: { "Pick a color": "Blue" } } } } : {}) });
  try { await ready(hp); hp.send("ask\r"); await waitFor(() => hp.recs.some((r) => r.event === "Stop")); expect(hp.events()).not.toContain("PermissionRequest"); expect(JSON.stringify(hp.recs.at(-1)!.body)).toContain("Blue"); } finally { await finish(hp); }
  const hn = startFake({ env: { FAKE_ASK_MODE: "none" } });
  try { await ready(hn); hn.send("ask\r"); await waitFor(() => hn.out().includes("Pick a color")); hn.send("1"); await waitFor(() => hn.recs.some((r) => r.event === "Stop")); expect(hn.events()).not.toContain("PermissionRequest"); } finally { await finish(hn); }
});
test("plan deny 后重提再批准；multi/mcp/edit/slow/idle/fail/compact 与斜杠命令", async () => {
  let planCalls = 0;
  const h = startFake({ handler: (e, b) => {
    if (e === "PermissionRequest" && b.tool_name === "ExitPlanMode") { planCalls++; return planCalls === 1
      ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "revise it" } } }
      : { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: b.tool_input } } }; }
    return {};
  } });
  try {
    await ready(h); h.send("plan\r");
    await waitFor(() => h.recs.some((r) => r.event === "Stop"));
    expect(planCalls).toBe(2);
    expect(h.jsonl()).toContain("已按意见修改计划：revise it");
    h.send("multi\r"); await waitFor(() => h.recs.filter((r) => r.event === "Stop").length >= 2);
    expect(h.events()).toContain("SubagentStart"); expect(h.events()).toContain("SubagentStop");
    h.send("mcp 10\r"); await waitFor(() => h.recs.filter((r) => r.event === "Stop").length >= 3);
    expect(h.recs.some((r) => r.body.mcp_server === "demo")).toBe(true);
    h.send("edit\r"); await waitFor(() => h.recs.filter((r) => r.event === "Stop").length >= 4);
    h.send("idle\r"); await waitFor(() => h.recs.some((r) => r.event === "Notification"));
    h.send("fail\r"); await waitFor(() => h.recs.some((r) => r.event === "StopFailure"));
    h.send("compact\r"); await waitFor(() => h.recs.some((r) => r.event === "PostCompact"));
    h.send("/\r"); await waitFor(() => h.out().includes("/usage"));
    h.send("/model\r"); await waitFor(() => h.out().includes("Select model")); h.send("\x1b[B"); h.send("\r");
    await waitFor(() => h.out().includes("Set model to beta")); expect(h.jsonl()).toContain("<command-name>/model</command-name>");
    h.send("/usage\r"); await waitFor(() => h.out().includes("USAGE PANEL")); h.send("\x1b");
    h.send("slow 5000\r"); await waitFor(() => h.recs.some((r) => r.event === "PreToolUse" && (r.body.tool_input as Record<string, unknown>).command === "slow")); h.send("\x1b");
    await waitFor(() => h.recs.some((r) => r.event === "PostToolUseFailure"));
  } finally { await finish(h); }
});
test("FAKE_BYPASS_WARNING 收到 2 才继续；SessionEnd 与退出码", async () => {
  const h = startFake({ env: { FAKE_BYPASS_WARNING: "1" } });
  try {
    await waitFor(() => h.out().includes("Bypass Permissions"));
    expect(h.recs.some((r) => r.event === "SessionStart")).toBe(false);
    h.send("2");
    await ready(h);
    h.send("/exit\r");
    const code = await h.exited;
    expect(code).toBe(0);
    expect(h.recs.some((r) => r.event === "SessionEnd")).toBe(true);
  } finally { h.kill(); }
});

test("P17-S3：伪终端尺寸变化后重绘当前画面（/model 选择器仍完整显示，宽度不超过新列数）", async () => {
  let out = "";
  const dec = new TextDecoder();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.FAKE_TRUST_PROMPT; delete env.FAKE_BYPASS_WARNING; delete env.FAKE_STARTUP_DELAY_MS;
  env.FAKE_CLAUDE_PROJECTS = join(tmpRoot, "projects-pty");
  const proc = Bun.spawn([process.execPath, FAKE, "--session-id", crypto.randomUUID(), "--dangerously-skip-permissions"], {
    cwd: tmpRoot, env,
    terminal: { cols: 100, rows: 30, data: (_t: unknown, chunk: Uint8Array) => { out += dec.decode(chunk, { stream: true }); } },
  });
  const term = (proc as unknown as { terminal: { write: (s: string) => void; resize: (c: number, r: number) => void } }).terminal;
  try {
    await waitFor(() => out.includes("FAKE CLAUDE"), 15000);
    term.write("/model\r");
    await waitFor(() => out.includes("Select model") && out.includes("2. beta"), 10000);
    out = "";
    term.resize(40, 20);
    await waitFor(() => out.includes("Select model") && out.includes("1. alpha") && out.includes("2. beta"), 5000);
    term.write("\x1b");
    out = "";
    term.resize(60, 20);
    await waitFor(() => out.includes("FAKE CLAUDE"), 5000);
  } finally { try { proc.kill(); } catch { /* ignore */ } await proc.exited.catch(() => 0); }
}, 40000);
