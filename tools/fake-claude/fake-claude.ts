import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { handlePrompt } from "./script";

/** 按双引号分词（去掉引号，不处理引号内转义；生成方不对路径加内层引号） */
export function splitCommand(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const c of s) {
    if (c === '"') { quoted = !quoted; continue; }
    if (!quoted && (c === " " || c === "\t")) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
export interface HookDef { type: string; url?: string; timeout?: number; command?: string; args?: string[] }
export interface HookEntry { matcher?: string; hooks: HookDef[] }

export function fixturesDir(): string { return join(import.meta.dir, "..", "..", "packages", "agent", "test", "fixtures"); }
export function loadTemplate(name: string): Record<string, unknown> | null {
  for (const sub of ["real", "synthetic"]) {
    const f = join(fixturesDir(), sub, name);
    if (existsSync(f)) { try { return JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>; } catch { return null; } }
  }
  return null;
}
export function projectRoot(): string { return join(import.meta.dir, "..", "..", ".."); }

export class FakeClaude {
  sessionId: string;
  bypass: boolean;
  mode: string; // 当前 permission_mode（plan 场景临时变化后恢复）
  baseMode: string;
  continueFlag = false;
  model?: string;
  hooks = new Map<string, HookEntry[]>();
  transcriptPath: string;
  cwd = process.cwd();
  private toolSeq = 0;
  private msgSeq = 0;
  cols = 80;
  /** 交互处理器：返回 true 表示已消费该 token */
  interactive: ((token: string) => boolean) | null = null;
  escHandler: (() => void) | null = null;
  private lineBuf = "";
  private pasteBuf: string | null = null;
  private ctrlCCount = 0;
  private submitChain: Promise<void> = Promise.resolve();
  exited = false;

  constructor(argv: string[]) {
    let sid = "";
    const pluginDirs: string[] = [];
    let settings = "";
    this.bypass = false;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--session-id") sid = argv[++i] ?? "";
      else if (a === "--continue" || a === "-c" || a === "--resume" || a === "-r") { this.continueFlag = true; if ((a === "--resume" || a === "-r") && argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++; }
      else if (a === "--plugin-dir") pluginDirs.push(argv[++i] ?? "");
      else if (a === "--settings") settings = argv[++i] ?? "";
      else if (a === "--model") this.model = argv[++i];
      else if (a === "--dangerously-skip-permissions") this.bypass = true;
    }
    this.sessionId = sid || crypto.randomUUID();
    this.baseMode = this.bypass ? "bypassPermissions" : "default";
    this.mode = this.baseMode;
    const projects = process.env.FAKE_CLAUDE_PROJECTS || join(projectRoot(), "tmp", "fake-projects");
    mkdirSync(projects, { recursive: true });
    this.transcriptPath = join(projects, `${this.sessionId}.jsonl`);
    if (!existsSync(this.transcriptPath)) writeFileSync(this.transcriptPath, "", "utf8");
    for (const d of pluginDirs) this.loadHooksFile(join(d, "hooks", "hooks.json"));
    if (settings) {
      // --settings 可为文件路径或 JSON 字符串（降级方案）
      let obj: unknown = null;
      try { obj = JSON.parse(settings); } catch { try { obj = JSON.parse(readFileSync(settings, "utf8")); } catch { obj = null; } }
      if (obj && typeof obj === "object") this.loadHooksObj((obj as Record<string, unknown>).hooks);
    }
    try { this.cols = process.stdout.columns || 80; } catch { /* ignore */ }
  }
  private loadHooksFile(f: string): void {
    try { const obj = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>; this.loadHooksObj(obj.hooks); } catch { /* 无 hook 时静默 */ }
  }
  private loadHooksObj(hooks: unknown): void {
    if (!hooks || typeof hooks !== "object") return;
    for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue;
      const list: HookEntry[] = [];
      for (const e of entries as Array<Record<string, unknown>>) {
        if (Array.isArray(e.hooks)) list.push({ matcher: typeof e.matcher === "string" ? e.matcher : undefined, hooks: e.hooks as HookDef[] });
        else if (typeof e.type === "string") list.push({ hooks: [e as unknown as HookDef] });
      }
      this.hooks.set(event, [...(this.hooks.get(event) ?? []), ...list]);
    }
  }
  /** 最近输出的行（尺寸变化重绘时与真实 Claude 一样重画对话内容，而不是只剩标题行，P18-S7） */
  private recent: string[] = [];
  screen(text: string, remember = true): void {
    for (const line of text.split("\n")) {
      // 含样式序列的行不截断（按字符数截断会切掉结尾的样式复位，样式串到下一行）
      const t = line.length > this.cols && !line.includes("\x1b") ? line.slice(0, this.cols) : line;
      process.stdout.write(t + "\r\n");
      if (remember) { this.recent.push(line); if (this.recent.length > 200) this.recent.shift(); }
    }
  }
  promptLine(): void { process.stdout.write("> "); }
  /** 当前画面（选择器、面板、启动对话框）；为 null 时是普通提示行。尺寸变化时据此重绘（P5-S2 / P17-S3） */
  currentView: (() => void) | null = null;
  private started = false;
  redraw(): void {
    process.stdout.write("\x1b[2J\x1b[H");
    if (this.currentView) { this.currentView(); return; }
    if (this.started) {
      this.screen(`FAKE CLAUDE ${this.sessionId}`, false);
      const room = Math.max(0, (process.stdout.rows || 24) - 3);
      for (const l of this.recent.filter((x) => !x.startsWith("FAKE CLAUDE ")).slice(-room)) this.screen(l, false);
      process.stdout.write(`> ${this.lineBuf}`);
    }
  }
  private checkResize: () => void = () => {};
  private watchResize(): void {
    let last = `${process.stdout.columns}x${process.stdout.rows}`;
    const onResize = () => {
      const now = `${process.stdout.columns}x${process.stdout.rows}`;
      if (now === last) return;
      if (process.env.FAKE_KEYLOG) { try { appendFileSync(process.env.FAKE_KEYLOG, `${Date.now()} resize ${last} -> ${now}\n`); } catch { /* ignore */ } }
      last = now;
      this.cols = process.stdout.columns || this.cols;
      this.redraw();
    };
    try { process.stdout.on("resize", onResize); } catch { /* ignore */ }
    // P18-S7：Windows 上 Bun 只在处理控制台输入队列时才更新尺寸（尺寸事件与按键同在输入队列里，排在按键之前）。
    // 与真实 Claude 一致：处理每段输入前先检查尺寸，避免"先处理按键、后重绘清屏"把按键的结果冲掉
    this.checkResize = onResize;
    // 某些环境不发 resize 事件：轮询兜底
    const t = setInterval(onResize, 300);
    (t as unknown as { unref?: () => void }).unref?.();
  }
  /** 信任目录对话框（文字照搬实测 tmp/probes/p-debug-trust/screen-startup.txt，默认高亮 No, exit） */
  private async trustPrompt(): Promise<void> {
    let highlight = 0;
    const draw = () => {
      this.screen(" Accessing workspace:");
      this.screen(` ${this.cwd}`);
      this.screen(" Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source");
      this.screen(" project, or work from your team). If not, take a moment to review what's in this folder first.");
      this.screen(" Claude Code'll be able to read, edit, and execute files here.");
      this.screen(" Security guide");
      this.screen(`${highlight === 0 ? " ❯ " : "   "}No, exit`);
      this.screen(`${highlight === 1 ? " ❯ " : "   "}Yes, I trust this folder`);
      this.screen(" Enter to confirm · Esc to cancel");
    };
    this.currentView = draw;
    draw();
    const choice = await new Promise<number>((res) => {
      this.interactive = (tok) => {
        if (tok === "down" || tok === "up") { highlight = tok === "down" ? 1 : 0; this.redraw(); }
        else if (tok === "enter") { this.interactive = null; res(highlight); }
        else if (tok === "esc") { this.interactive = null; res(0); }
        return true;
      };
    });
    this.currentView = null;
    if (choice === 0) process.exit(1);
    process.stdout.write("\x1b[2J\x1b[H");
  }
  nextToolId(): string { return `toolu_fake${String(++this.toolSeq).padStart(4, "0")}`; }
  payload(event: string, template: string | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const base: Record<string, unknown> = template ? { ...(loadTemplate(template) ?? {}) } : {};
    delete base._synthetic;
    return {
      ...base,
      session_id: this.sessionId, transcript_path: this.transcriptPath, cwd: this.cwd,
      permission_mode: this.mode, hook_event_name: event, ...overrides,
    };
  }
  async callHook(event: string, payload: Record<string, unknown>, opts: { signal?: AbortSignal; toolName?: string } = {}): Promise<Record<string, unknown>> {
    const entries = this.hooks.get(event) ?? [];
    let result: Record<string, unknown> = {};
    for (const entry of entries) {
      if (entry.matcher && entry.matcher !== "*" && opts.toolName && entry.matcher !== opts.toolName) continue;
      for (const h of entry.hooks) {
        const out = await this.invokeHook(h, payload, opts.signal);
        if (out && typeof out === "object") result = out as Record<string, unknown>;
      }
    }
    return result;
  }
  private async invokeHook(h: HookDef, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const timeoutMs = (h.timeout ?? 600) * 1000;
    if (h.type === "http" && h.url) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const onAbort = () => ctl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const r = await fetch(h.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: ctl.signal });
        const t = await r.text();
        try { return JSON.parse(t); } catch { return {}; }
      } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
    }
    if (h.type === "command" && h.command) {
      const cmdStr = h.args && h.args.length ? [h.command, ...h.args].join(" ") : h.command;
      // 不经 cmd：按引号分词后直接 spawn。cmd /c 对引号开头的命令剥离首尾字符，
      // 且 Bun 的参数转义与 cmd 的引号规则叠加后无法稳定还原（实测）。
      // 真实 Claude 按自己的方式执行该字符串（P1 已验证可达），fake 只需等效送达。
      const [cmd0, ...cmdRest] = splitCommand(cmdStr);
      if (!cmd0) return {};
      const proc = Bun.spawn([cmd0, ...cmdRest], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      proc.stdin.write(JSON.stringify(payload)); proc.stdin.end();
      const t = await new Response(proc.stdout).text();
      await proc.exited;
      try { return JSON.parse(t); } catch { return {}; }
    }
    return {};
  }
  /** FAKE_JSONL_LAG_MS：记录延迟写入 JSONL（相同延迟的定时器按顺序触发，保持行序），模拟真实 Claude 的会话记录晚于 hook 落盘（T4，P17-S4） */
  writeJsonl(obj: Record<string, unknown>): void {
    const line = JSON.stringify(obj) + "\n";
    const lag = Number(process.env.FAKE_JSONL_LAG_MS ?? 0);
    if (!(lag > 0)) { try { appendFileSync(this.transcriptPath, line, "utf8"); } catch { /* ignore */ } return; }
    setTimeout(() => { try { appendFileSync(this.transcriptPath, line, "utf8"); } catch { /* ignore */ } }, lag);
  }
  writeAssistant(text: string, toolUse?: { id: string; name: string; input: Record<string, unknown> }): void {
    const content: unknown[] = [];
    if (text) content.push({ type: "text", text });
    if (toolUse) content.push({ type: "tool_use", id: toolUse.id, name: toolUse.name, input: toolUse.input });
    this.writeJsonl({
      type: "assistant", sessionId: this.sessionId, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
      message: { id: `msg_fake${++this.msgSeq}`, role: "assistant", content },
    });
  }
  /** 思考摘要（与真实 Claude 2.1.322 thinkingDisplay=updates 的 JSONL 形态一致，P18-S11） */
  writeThinking(text: string): void {
    this.writeJsonl({
      type: "assistant", sessionId: this.sessionId, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), thinkingDisplay: "updates", apiBlockIndex: 0,
      message: { id: `msg_fake${++this.msgSeq}`, role: "assistant", content: [{ type: "thinking", thinking: text, signature: "fake" }] },
    });
  }
  writeCommandJsonl(name: string, stdout: string): void {
    const tpl = loadTemplate("command-line.jsonl");
    // command-line.jsonl 为单行 JSON（synthetic）
    let base: Record<string, unknown> = {};
    if (tpl) base = tpl;
    else {
      try { base = JSON.parse(readFileSync(join(fixturesDir(), "synthetic", "command-line.jsonl"), "utf8").split("\n")[0]!); } catch { /* ignore */ }
    }
    const rec: Record<string, unknown> = { ...base, sessionId: this.sessionId, uuid: crypto.randomUUID() };
    delete rec._synthetic;
    rec.type = "user";
    rec.message = { role: "user", content: `<command-name>/${name}</command-name>\n<command-args></command-args>\n<local-command-stdout>${stdout}</local-command-stdout>` };
    this.writeJsonl(rec);
  }
  async stop(last: string): Promise<void> {
    await this.callHook("Stop", this.payload("Stop", "stop.json", { last_assistant_message: last, stop_hook_active: false }));
  }
  async userPrompt(prompt: string): Promise<void> {
    await this.callHook("UserPromptSubmit", this.payload("UserPromptSubmit", "user-prompt-submit.json", { prompt }));
  }
  async exit(code = 0): Promise<void> {
    if (this.exited) return;
    this.exited = true;
    try { await this.callHook("SessionEnd", this.payload("SessionEnd", "session-end.json", { reason: "exit" })); } catch { /* ignore */ }
    process.exit(code);
  }
  /** 处理一段输入字节 */
  async feed(data: string): Promise<void> {
    if (process.env.FAKE_KEYLOG) { try { appendFileSync(process.env.FAKE_KEYLOG, `${Date.now()} ${JSON.stringify(data)}\n`); } catch { /* ignore */ } }
    this.checkResize();
    let i = 0;
    while (i < data.length) {
      if (this.pasteBuf !== null) {
        const end = data.indexOf("\x1b[201~", i);
        if (end === -1) { this.pasteBuf += data.slice(i); return; }
        this.pasteBuf += data.slice(i, end);
        this.lineBuf += this.pasteBuf; this.pasteBuf = null;
        i = end + 6; continue;
      }
      if (data.startsWith("\x1b[200~", i)) { this.pasteBuf = ""; i += 6; continue; }
      if (data.startsWith("\x1b[A", i)) { this.dispatch("up"); i += 3; continue; }
      if (data.startsWith("\x1b[B", i)) { this.dispatch("down"); i += 3; continue; }
      if (data.startsWith("\x1b[C", i)) { this.dispatch("right"); i += 3; continue; }
      if (data.startsWith("\x1b[D", i)) { this.dispatch("left"); i += 3; continue; }
      const ch = data[i]!;
      if (ch === "\x1b") { this.dispatch("esc"); i++; continue; }
      if (ch === "\x03") {
        this.ctrlCCount++;
        if (this.ctrlCCount >= 2) { await this.exit(0); return; }
        this.lineBuf = ""; i++; continue;
      }
      this.ctrlCCount = 0;
      if (ch === "\r" || ch === "\n") {
        if (data[i] === "\r" && data[i + 1] === "\n") i++;
        i++;
        if (this.interactive) { this.dispatch("enter"); continue; }
        const line = this.lineBuf; this.lineBuf = "";
        process.stdout.write("\r\n");
        // 场景异步执行不阻塞 stdin：交互按键需在 hook 挂起期间被分发
        this.submitChain = this.submitChain.then(() => this.submit(line));
        continue;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (!this.interactive) { this.lineBuf = this.lineBuf.slice(0, -1); process.stdout.write("\b \b"); }
        i++; continue;
      }
      if (ch >= " ") {
        if (this.interactive) this.dispatch(ch);
        else { this.lineBuf += ch; process.stdout.write(ch); }
        i++; continue;
      }
      i++;
    }
  }
  private dispatch(token: string): void {
    if (token === "esc" && this.escHandler) { this.escHandler(); return; }
    if (this.interactive) this.interactive(token);
  }
  private async submit(line: string): Promise<void> {
    const text = line.trim();
    if (text === "/exit") { await this.exit(0); return; }
    if (!text) { this.promptLine(); return; }
    await handlePrompt(this, text);
    if (!this.exited) this.promptLine();
  }
  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of Bun.stdin.stream()) {
      await this.feed(decoder.decode(chunk as Uint8Array, { stream: true }));
      if (this.exited) break;
    }
  }
  async start(): Promise<void> {
    // 在伪终端中运行时启用原始模式，使单个按键（1/方向键/Esc）无需回车即可送达（真实 Claude TUI 同样如此）
    try { (process.stdin as unknown as { setRawMode?: (b: boolean) => void }).setRawMode?.(true); } catch { /* ignore */ }
    const reader = this.readLoop();
    this.watchResize();
    // 信任目录对话框（FAKE_TRUST_PROMPT=1，P17-S3）：出现在 hook 生效之前
    if (process.env.FAKE_TRUST_PROMPT === "1") await this.trustPrompt();
    // 风险确认（仅跳过权限 + FAKE_BYPASS_WARNING=1）
    if (this.bypass && process.env.FAKE_BYPASS_WARNING === "1") {
      this.screen("WARNING: Claude Code running in Bypass Permissions mode");
      this.screen("> 1. No, exit");
      this.screen("  2. Yes, I accept");
      const choice = await new Promise<string>((res) => {
        this.interactive = (tok) => { if (tok === "1" || tok === "2" || tok === "enter") { this.interactive = null; res(tok); } return true; };
      });
      if (choice === "1" || choice === "enter") { process.exit(1); }
      this.screen(""); // 清除确认框（简化为换行）
    }
    const delay = Number(process.env.FAKE_STARTUP_DELAY_MS ?? 0);
    if (delay > 0) await Bun.sleep(delay);
    await this.callHook("SessionStart", this.payload("SessionStart", "session-start.json", { source: this.continueFlag ? "resume" : "startup", model: this.model ?? "fake-model" }));
    this.screen(`FAKE CLAUDE ${this.sessionId}`);
    this.started = true;
    this.promptLine();
    await reader;
  }
}
/** P19-S3 测试用：FAKE_ARGV_LOG 设置时，记录本次启动的参数、代理变量名和 --settings 文件内容（一行 JSON） */
function logLaunch(file: string, argv: string[]): void {
  const i = argv.indexOf("--settings");
  let settingsText = "";
  if (i >= 0 && argv[i + 1] && existsSync(argv[i + 1]!)) { try { settingsText = readFileSync(argv[i + 1]!, "utf8"); } catch { /* ignore */ } }
  const proxyVars = Object.keys(process.env).filter((k) => ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].includes(k.toUpperCase()));
  try { appendFileSync(file, JSON.stringify({ argv, proxyVars, settingsText, cwd: process.cwd() }) + "\n"); } catch { /* ignore */ }
}
if (import.meta.main) {
  if (process.env.FAKE_ARGV_LOG) logLaunch(process.env.FAKE_ARGV_LOG, process.argv.slice(2));
  const fake = new FakeClaude(process.argv.slice(2));
  await fake.start();
}
