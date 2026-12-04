// P1 探针框架：启动真实 claude（伪终端 + 临时插件 http hook），记录 hook/屏幕/JSONL 延迟。
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";

export const SRC = join(import.meta.dir, "..", "..");
export const ROOT = join(SRC, "..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function claudeExe(): string {
  const app = process.env.APPDATA ?? "";
  const p = join(app, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (existsSync(p)) return p;
  const local = join(process.env.USERPROFILE ?? "", ".local", "bin", "claude.exe");
  if (existsSync(local)) return local;
  return "claude";
}

export type HookRec = { id: number; event: string; body: Record<string, unknown>; receivedAt: number; aborted?: boolean; abortAt?: number };
type Held = { rec: HookRec; resolve: (v: unknown) => void; responded: boolean };
export type PermHandler = (body: Record<string, unknown>) => unknown | Promise<unknown>;

const EVENTS: Array<{ name: string; matcher?: string; timeout: number }> = [
  { name: "SessionStart", timeout: 10 },
  { name: "UserPromptSubmit", timeout: 10 },
  { name: "PreToolUse", matcher: "*", timeout: 10 },
  { name: "PostToolUse", matcher: "*", timeout: 10 },
  { name: "PostToolUseFailure", matcher: "*", timeout: 10 },
  { name: "PermissionRequest", matcher: "*", timeout: 600 },
  { name: "PermissionDenied", matcher: "*", timeout: 10 },
  { name: "Notification", matcher: "*", timeout: 10 },
  { name: "SubagentStart", timeout: 10 },
  { name: "SubagentStop", timeout: 10 },
  { name: "PreCompact", timeout: 10 },
  { name: "PostCompact", timeout: 10 },
  { name: "Stop", timeout: 10 },
  { name: "StopFailure", timeout: 10 },
  { name: "SessionEnd", timeout: 10 },
];

export function sanitize(v: unknown): unknown {
  const user = process.env.USERPROFILE ?? "C:\\Users\\Carrot";
  const s = JSON.stringify(v).split(user).join("C:\\Users\\USER").split(user.replace(/\\/g, "\\\\")).join("C:\\\\Users\\\\USER");
  return JSON.parse(s) as unknown;
}
export function writeFixture(name: string, data: unknown, synthetic = false): void {
  const dir = join(SRC, "packages", "agent", "test", "fixtures", synthetic ? "synthetic" : "real");
  mkdirSync(dir, { recursive: true });
  const isJsonl = name.endsWith(".jsonl");
  const payload = isJsonl ? (typeof data === "string" ? data : JSON.stringify(sanitize(data))) : JSON.stringify(sanitize(data), null, 2);
  writeFileSync(join(dir, name), payload + "\n", "utf8");
}

export class ProbeSession {
  name: string;
  outDir: string;
  workDir: string;
  pluginDir: string;
  sessionId: string;
  hooks: HookRec[] = [];
  held: Held[] = [];
  bypassWarningShown = false;
  startupActions: string[] = [];
  permHandler: PermHandler = () => ({});
  preToolHandler: PermHandler | null = null;
  private term: Terminal;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private pty: { write(d: string): void; resize(c: number, r: number): void; close(): void } | null = null;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private seq = 0;
  private lagSamples = 0;
  cols = 120;
  rows = 40;

  constructor(name: string) {
    this.name = name;
    this.outDir = join(ROOT, "tmp", "probes", name);
    this.workDir = join(ROOT, "tmp", "probes", `ws-${name}`);
    this.pluginDir = join(ROOT, "tmp", "probes", `plugin-${name}`);
    mkdirSync(this.outDir, { recursive: true });
    mkdirSync(this.workDir, { recursive: true });
    mkdirSync(join(this.pluginDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(this.pluginDir, "hooks"), { recursive: true });
    try { rmSync(join(this.outDir, "hooks.jsonl"), { force: true }); rmSync(join(this.outDir, "jsonl-lag.json"), { force: true }); } catch { /* ignore */ }
    this.sessionId = crypto.randomUUID();
    this.term = new Terminal({ cols: this.cols, rows: this.rows, scrollback: 1000, allowProposedApi: true });
  }

  screenText(): string {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : "");
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n");
  }
  saveScreen(file: string): string {
    const t = this.screenText();
    writeFileSync(join(this.outDir, file), t, "utf8");
    return t;
  }
  rawOut = "";
  exited = false;
  type(text: string): void { try { this.pty?.write(text); } catch { /* pty closed */ } }
  resize(c: number, r: number): void { this.cols = c; this.rows = r; this.pty?.resize(c, r); this.term.resize(c, r); }

  async waitHook(event: string, pred: (b: Record<string, unknown>) => boolean = () => true, timeoutMs = 60000, afterId = 0): Promise<HookRec | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = this.hooks.find((h) => h.id > afterId && h.event === event && pred(h.body));
      if (hit) return hit;
      await sleep(100);
    }
    return null;
  }
  async waitScreen(re: RegExp, timeoutMs = 30000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (re.test(this.screenText())) return true;
      await sleep(150);
    }
    return re.test(this.screenText());
  }
  lastHookId(): number { return this.seq; }
  respond(held: Held | HookRec, json: unknown): boolean {
    const t = held as Held & HookRec;
    const h = this.held.find((x) => (x as unknown) === held || x.rec === held || x.rec === t.rec || x.rec.id === t.id || x.rec.id === t.rec?.id);
    if (!h || h.responded) return false;
    h.responded = true;
    h.resolve(json);
    return true;
  }
  heldFor(rec: HookRec): Held | undefined { return this.held.find((x) => x.rec.id === rec.id); }

  private recordLag(body: Record<string, unknown>): void {
    const tp = String(body.transcript_path ?? "");
    const tid = String(body.tool_use_id ?? "");
    if (!tp || !tid) return;
    this.lagSamples++;
    const checks: Record<string, boolean> = {};
    const check = (label: string) => {
      let hit = false;
      try {
        if (existsSync(tp)) {
          for (const line of readFileSync(tp, "utf8").split("\n")) {
            if (!line.trim()) continue;
            try {
              const j = JSON.parse(line) as { message?: { content?: Array<{ type?: string; id?: string }> } };
              if (j.message?.content?.some((c) => c.type === "tool_use" && c.id === tid)) { hit = true; break; }
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      checks[label] = hit;
    };
    check("0");
    void (async () => {
      await sleep(150); check("150");
      await sleep(350); check("500");
      await sleep(1000); check("1500");
      const rec = { tool_use_id: tid, tool_name: body.tool_name, checks, at: Date.now() };
      appendFileSync(join(this.outDir, "jsonl-lag.json"), JSON.stringify(rec) + "\n", "utf8");
      // also global copy per probe dir is the file itself; P1-S6 aggregates tmp/probes/*/jsonl-lag.json
      void this.lagSamples;
    })();
  }

  async start(opts: { model?: string; permHandler?: PermHandler } = {}): Promise<void> {
    if (opts.permHandler) this.permHandler = opts.permHandler;
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, "0")).join("");
    const self = this;
    this.server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts[0] !== "hook" || parts[1] !== token || !parts[2]) return new Response("forbidden", { status: 403 });
        const event = decodeURIComponent(parts[2]);
        let body: Record<string, unknown> = {};
        try { body = (await req.json()) as Record<string, unknown>; } catch { body = {}; }
        const rec: HookRec = { id: ++self.seq, event, body, receivedAt: Date.now() };
        self.hooks.push(rec);
        appendFileSync(join(self.outDir, "hooks.jsonl"), JSON.stringify({ event, receivedAt: rec.receivedAt, body }) + "\n", "utf8");
        if (event === "PreToolUse") { self.recordLag(body); if (self.preToolHandler) { const o = await self.preToolHandler(body); return new Response(JSON.stringify(o ?? {}), { headers: { "content-type": "application/json" } }); } }
        if (event === "PermissionRequest") {
          req.signal.addEventListener("abort", () => { rec.aborted = true; rec.abortAt = Date.now(); });
          const out = await self.permHandler(body);
          if (out === "hold") {
            return await new Promise<Response>((resolve) => {
              self.held.push({ rec, responded: false, resolve: (v: unknown) => resolve(new Response(JSON.stringify(v ?? {}), { headers: { "content-type": "application/json" } })) });
            });
          }
          return new Response(JSON.stringify(out ?? {}), { headers: { "content-type": "application/json" } });
        }
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    const port = this.server.port;
    const base = `http://127.0.0.1:${port}/hook/${token}`;
    const hooksObj: Record<string, unknown> = {};
    for (const e of EVENTS) {
      // 实测修订：SessionStart 的 http hook 被 Claude 2.1.322 跳过（debug 日志 "HTTP hooks are not supported for SessionStart"），改用 command 转发
      const hook = e.name === "SessionStart"
        ? { type: "command", command: `"${process.execPath}" "${join(SRC, "tools", "probes", "hook-forward.ts")}" --url ${base}/${e.name}`, timeout: e.timeout }
        : { type: "http", url: `${base}/${e.name}`, timeout: e.timeout };
      const entry: Record<string, unknown> = { hooks: [hook] };
      if (e.matcher) entry.matcher = e.matcher;
      hooksObj[e.name] = [entry];
    }
    writeFileSync(join(this.pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "claude-dock-bridge", version: "1.0.0", description: "Claude Dock session bridge (temporary, this session only)" }, null, 2), "utf8");
    writeFileSync(join(this.pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks: hooksObj }, null, 2), "utf8");

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT; delete env.CLAUDE_CODE_SSE_PORT;
    const args = [claudeExe(), "--session-id", this.sessionId, "--plugin-dir", this.pluginDir, "--dangerously-skip-permissions"];
    if (opts.model) args.push("--model", opts.model);
    const decoder = new TextDecoder();
    const term = this.term;
    this.proc = Bun.spawn(args, {
      cwd: this.workDir, env,
      terminal: { cols: this.cols, rows: this.rows, data: (_t: unknown, chunk: Uint8Array) => { const s = decoder.decode(chunk, { stream: true }); this.rawOut += s; term.write(s); } },
    });
    void this.proc.exited.then(() => { this.exited = true; });
    this.pty = (this.proc as unknown as { terminal: { write(d: string): void; resize(c: number, r: number): void; close(): void } }).terminal;
    // 启动界面处理：轮询屏幕直到 SessionStart 或 60s
    const startAt = Date.now();
    let prompts = 0;
    let trustHandled = false;
    while (Date.now() - startAt < 60000) {
      if (this.exited) break;
      if (this.hooks.some((h) => h.event === "SessionStart")) break;
      const scr = this.screenText();
      // 已进入输入界面（状态栏出现 bypass permissions on / shift+tab 提示）也可结束启动等待；SessionStart 缺失由探针如实记录
      if (/shift\+tab to cycle|bypass permissions on/i.test(scr) && !/No, exit|Yes, I trust|Bypass Permissions mode/i.test(scr)) break;
      if (/Bypass Permissions mode/i.test(scr) && /accept/i.test(scr) && !this.bypassWarningShown) {
        this.bypassWarningShown = true;
        this.startupActions.push("bypass:send-2");
        this.type("2");
        await sleep(3000);
        if (/Bypass Permissions/i.test(this.screenText())) { this.startupActions.push("bypass:down-enter"); this.type("\x1b[B"); await sleep(200); this.type("\r"); }
      } else if (/trust/i.test(scr)) {
        // 实测：信任提示默认高亮 No, exit，直接回车会退出；须先下移选 Yes 再回车。按当前高亮行决定动作，避免重复下移切回 No
        void trustHandled;
        if (scr.includes("❯ Yes, I trust")) { this.startupActions.push("trust:enter-yes"); this.type("\r"); await sleep(1500); }
        else if (scr.includes("❯ No, exit")) { await sleep(1200); this.startupActions.push("trust:down"); this.type("\x1b[B"); await sleep(700); }
      } else if (scr.trim().length > 0 && prompts < 5 && /(choose|select|theme|press enter|continue)/i.test(scr)) {
        this.startupActions.push("prompt:enter"); prompts++; this.type("\r"); await sleep(800);
      }
      // 进程已退出则跳出
      await sleep(400);
    }
    if (!this.hooks.some((h) => h.event === "SessionStart")) { this.saveScreen("screen-startup.txt"); writeFileSync(join(this.outDir, "raw-startup.txt"), this.rawOut, "utf8"); }
    await sleep(800);
  }

  async stop(): Promise<void> {
    try { this.type("/exit\r"); } catch { /* ignore */ }
    const code = await Promise.race([this.proc?.exited, sleep(10000).then(() => -1)]);
    if (code === -1 && this.proc) {
      const pid = (this.proc as unknown as { pid: number }).pid;
      const k = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
      await k.exited;
    }
    try { this.pty?.close(); } catch { /* ignore */ }
    try { this.server?.stop(true); } catch { /* ignore */ }
  }

  writeResult(obj: Record<string, unknown>): void {
    writeFileSync(join(this.outDir, "result.json"), JSON.stringify({ probe: this.name, sessionId: this.sessionId, bypassWarningShown: this.bypassWarningShown, startupActions: this.startupActions, ...obj }, null, 2), "utf8");
  }
}
