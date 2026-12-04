import type { FakeClaude } from "./fake-claude";

export interface RaceOutcome { behavior: "allow" | "deny" | "answer"; answer?: string; message?: string; updatedInput?: Record<string, unknown> }

function decisionOf(out: Record<string, unknown>): RaceOutcome | null {
  const hso = (out.hookSpecificOutput ?? out) as Record<string, unknown>;
  const dec = (hso.decision ?? hso) as Record<string, unknown>;
  const behavior = (dec.behavior ?? hso.permissionDecision) as string | undefined;
  if (behavior === "allow") return { behavior: "allow", updatedInput: dec.updatedInput as Record<string, unknown> | undefined };
  if (behavior === "deny") return { behavior: "deny", message: typeof dec.message === "string" ? dec.message : undefined };
  return null;
}
function answersOf(outcome: RaceOutcome): string | undefined {
  const ui = outcome.updatedInput;
  if (!ui) return undefined;
  const ans = ui.answers as Record<string, unknown> | undefined;
  if (ans) { const vals = Object.values(ans); if (vals.length) return String(vals[0]); }
  return undefined;
}
/** hook 与按键竞速：按键先到则 AbortController 中止 hook；hook 返回 {} 时保持界面继续等按键 */
export async function raceDecision(
  fake: FakeClaude, event: string, payload: Record<string, unknown>, toolName: string,
  onKey: (tok: string) => RaceOutcome | null,
): Promise<{ by: "hook" | "pc"; outcome: RaceOutcome }> {
  const ctl = new AbortController();
  let pcOutcome: RaceOutcome | null = null;
  let wake: () => void = () => {};
  const pcPromise = new Promise<void>((r) => { wake = r; });
  fake.interactive = (tok) => { const o = onKey(tok); if (o) { pcOutcome = o; wake(); } return true; };
  const hookP = fake.callHook(event, payload, { signal: ctl.signal, toolName })
    .then((o) => ({ kind: "hook" as const, out: o })).catch(() => ({ kind: "aborted" as const, out: {} as Record<string, unknown> }));
  const raced = await Promise.race([hookP, pcPromise.then(() => ({ kind: "pc" as const, out: {} as Record<string, unknown> }))]);
  if (raced.kind === "pc") {
    ctl.abort(); fake.interactive = null;
    return { by: "pc", outcome: pcOutcome! };
  }
  const dec = decisionOf(raced.out);
  if (dec) { fake.interactive = null; return { by: "hook", outcome: dec }; }
  // hook 无决定（{} 或 aborted 以外）：保持界面等按键
  await pcPromise;
  fake.interactive = null;
  return { by: "pc", outcome: pcOutcome! };
}
function askMode(): string { return process.env.FAKE_ASK_MODE || "permreq"; }

async function bashTool(fake: FakeClaude, cmd: string, opts: { forcePerm: boolean }): Promise<void> {
  const id = fake.nextToolId();
  fake.writeAssistant("我将运行命令", { id, name: "Bash", input: { command: cmd } });
  const pre = fake.payload("PreToolUse", "pre-tool-use-bash.json", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: id });
  await fake.callHook("PreToolUse", pre, { toolName: "Bash" });
  let denied = false; let denyMsg = "";
  if (opts.forcePerm || !fake.bypass) {
    fake.screen(`Allow Bash: ${cmd}? 1. Yes  2. No`);
    const r = await raceDecision(fake, "PermissionRequest",
      fake.payload("PermissionRequest", "permission-request-bash.json", { tool_name: "Bash", tool_input: { command: cmd } }),
      "Bash", (tok) => (tok === "1" || tok === "enter" ? { behavior: "allow" } : tok === "2" ? { behavior: "deny" } : null));
    if (r.outcome.behavior === "deny") { denied = true; denyMsg = r.outcome.message ?? ""; }
  }
  if (denied) {
    await fake.callHook("PermissionDenied", fake.payload("PermissionDenied", null, { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: id, message: denyMsg }));
    fake.writeAssistant("已被拒绝");
    await fake.stop("已被拒绝");
    return;
  }
  await Bun.sleep(200);
  await fake.callHook("PostToolUse", fake.payload("PostToolUse", "post-tool-use-bash.json", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: id, tool_response: { stdout: `${cmd} output`, stderr: "", interrupted: false }, duration_ms: 200 }), { toolName: "Bash" });
  fake.screen(`${cmd} output`);
  await fake.stop(`${cmd} output`);
}

async function askScenario(fake: FakeClaude, multi: boolean): Promise<void> {
  const id = fake.nextToolId();
  const questions = [{ question: "Pick a color", header: "Color", multiSelect: multi, options: [{ label: "Red", description: "Choose red" }, { label: "Blue", description: "Choose blue", preview: "color = \"#0000ff\"" }] }];
  const toolInput = { questions };
  fake.writeAssistant("", { id, name: "AskUserQuestion", input: toolInput });
  const preOut = await fake.callHook("PreToolUse", fake.payload("PreToolUse", "pre-tool-use-ask.json", { tool_name: "AskUserQuestion", tool_input: toolInput, tool_use_id: id }), { toolName: "AskUserQuestion" });
  const labels = ["Red", "Blue"];
  let highlight = 0; const toggled = new Set<number>();
  const draw = () => {
    fake.screen("Pick a color");
    labels.forEach((l, idx) => {
      if (multi) fake.screen(`${toggled.has(idx) ? "[x]" : "[ ]"} ${idx + 1}. ${l}`);
      else fake.screen(`${idx === highlight ? ">" : " "} ${idx + 1}. ${l}`);
    });
  };
  const onKey = (tok: string): RaceOutcome | null => {
    if (multi) {
      if (tok === "1" || tok === "2") { const idx = Number(tok) - 1; if (toggled.has(idx)) toggled.delete(idx); else toggled.add(idx); draw(); return null; }
      if (tok === "enter") { const sel = labels.filter((_, idx) => toggled.has(idx)); if (!sel.length) return null; return { behavior: "answer", answer: sel.join(",") }; }
      return null;
    }
    if (tok === "1" || tok === "2") return { behavior: "answer", answer: labels[Number(tok) - 1] };
    if (tok === "enter") return { behavior: "answer", answer: labels[highlight] };
    if (tok === "down") { highlight = Math.min(1, highlight + 1); draw(); }
    if (tok === "up") { highlight = Math.max(0, highlight - 1); draw(); }
    return null;
  };
  draw();
  let answer: string | undefined; let cancelled = false;
  const mode = askMode();
  if (mode === "pretool") {
    const dec = decisionOf(preOut);
    if (dec?.behavior === "allow") answer = answersOf(dec) ?? labels[0];
    else if (dec?.behavior === "deny") cancelled = true;
    else {
      // 保持界面等按键
      answer = await new Promise<string>((res) => { fake.interactive = (tok) => { const o = onKey(tok); if (o?.answer) { fake.interactive = null; res(o.answer); } return true; }; });
    }
  } else if (mode === "none") {
    answer = await new Promise<string>((res) => { fake.interactive = (tok) => { const o = onKey(tok); if (o?.answer) { fake.interactive = null; res(o.answer); } return true; }; });
  } else {
    const r = await raceDecision(fake, "PermissionRequest",
      fake.payload("PermissionRequest", "permission-request-ask.json", { tool_name: "AskUserQuestion", tool_input: toolInput }),
      "AskUserQuestion", onKey);
    if (r.outcome.behavior === "deny") cancelled = true;
    else answer = r.outcome.answer ?? answersOf(r.outcome) ?? labels[0];
  }
  if (cancelled) {
    await fake.callHook("PermissionDenied", fake.payload("PermissionDenied", null, { tool_name: "AskUserQuestion", tool_input: toolInput, tool_use_id: id }));
    fake.writeAssistant("已取消提问");
    await fake.stop("已取消提问");
    return;
  }
  fake.screen(`You selected ${answer}`);
  // 与真实 Claude 一致：作答后的 tool_input 带上 answers（P18-S6）
  await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "AskUserQuestion", tool_input: { ...toolInput, answers: { "Pick a color": answer } }, tool_use_id: id, tool_response: { answers: { "Pick a color": answer } }, duration_ms: 0 }), { toolName: "AskUserQuestion" });
  fake.writeAssistant(`你选择了 ${answer}`);
  await fake.stop(`你选择了 ${answer}`);
}

async function planScenario(fake: FakeClaude): Promise<void> {
  const prevMode = fake.mode;
  for (let round = 0; round < 10; round++) {
    const id = fake.nextToolId();
    const planText = "# Plan\nDo the thing";
    fake.writeAssistant(planText, { id, name: "ExitPlanMode", input: { plan: planText } });
    fake.mode = "plan";
    const preOut = await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "ExitPlanMode", tool_input: { plan: planText }, tool_use_id: id, permission_mode: "plan" }), { toolName: "ExitPlanMode" });
    fake.screen("Ready to code?");
    fake.screen("> 1. Yes");
    fake.screen("  2. No, keep planning");
    const onKey = (tok: string): RaceOutcome | null => (tok === "1" || tok === "enter" ? { behavior: "allow" } : tok === "2" ? { behavior: "deny", message: "" } : null);
    let outcome: RaceOutcome;
    const mode = askMode();
    if (mode === "pretool") {
      const dec = decisionOf(preOut);
      if (dec) outcome = dec;
      else outcome = await new Promise<RaceOutcome>((res) => { fake.interactive = (tok) => { const o = onKey(tok); if (o) { fake.interactive = null; res(o); } return true; }; });
    } else if (mode === "none") {
      outcome = await new Promise<RaceOutcome>((res) => { fake.interactive = (tok) => { const o = onKey(tok); if (o) { fake.interactive = null; res(o); } return true; }; });
    } else {
      const r = await raceDecision(fake, "PermissionRequest",
        fake.payload("PermissionRequest", "permission-request-plan.json", { tool_name: "ExitPlanMode", tool_input: { plan: planText }, permission_mode: "plan" }),
        "ExitPlanMode", onKey);
      outcome = r.outcome;
    }
    fake.mode = prevMode;
    if (outcome.behavior === "deny") {
      const msg = outcome.message ?? "";
      await fake.callHook("PermissionDenied", fake.payload("PermissionDenied", null, { tool_name: "ExitPlanMode", tool_input: { plan: planText }, tool_use_id: id, message: msg }));
      fake.writeAssistant(`已按意见修改计划：${msg}`);
      continue; // 再发起一次 ExitPlanMode
    }
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "ExitPlanMode", tool_input: { plan: planText }, tool_use_id: id, tool_response: {}, duration_ms: 0 }), { toolName: "ExitPlanMode" });
    fake.writeAssistant("开始执行计划");
    await fake.stop("开始执行计划");
    return;
  }
}

export async function handlePrompt(fake: FakeClaude, prompt: string): Promise<void> {
  // 斜杠命令（除 /exit 外）不走 UserPromptSubmit 场景分发中的普通提示
  if (prompt === "/") { fake.screen("/model"); fake.screen("/usage"); fake.screen("/exit"); return; }
  if (prompt === "/model") {
    let highlight = 0; const labels = ["alpha", "beta"];
    const draw = () => { fake.screen("Select model"); labels.forEach((l, idx) => fake.screen(`${idx === highlight ? ">" : " "} ${idx + 1}. ${l}`)); };
    fake.currentView = draw;
    draw();
    await new Promise<void>((res) => {
      fake.interactive = (tok) => {
        if (tok === "down") { highlight = Math.min(1, highlight + 1); draw(); }
        else if (tok === "up") { highlight = Math.max(0, highlight - 1); draw(); }
        else if (tok === "enter") { const sel = labels[highlight]!; fake.currentView = null; fake.writeCommandJsonl("model", `Set model to ${sel}`); fake.screen(`Set model to ${sel}`); fake.interactive = null; res(); }
        else if (tok === "esc") { fake.currentView = null; fake.interactive = null; res(); }
        return true;
      };
    });
    return;
  }
  if (prompt === "/config") {
    // P18-S9：模仿 Claude 设置页的样式（真彩色粗体、反显、暗淡、下划线、删除线、Claude 橙、深色底条），用于检查手机终端的主题与样式
    const E = "\x1b[";
    const draw = () => {
      fake.screen(`${E}1;38;2;177;185;249mSettings${E}0m  Status  ${E}7mConfig${E}0m  Usage`);
      fake.screen(`${E}2mSearch settings...${E}0m`);
      fake.screen(`${E}38;2;177;185;249m> Auto-compact${E}0m`);
      fake.screen(`  ${E}4mtrue${E}0m  ${E}9mold${E}0m`);
      fake.screen(`${E}38;2;215;119;87m* Claude orange ORANGE ORANGE${E}0m`);
      fake.screen(`${E}48;2;55;55;55m${E}38;2;255;255;255m user message bar ${E}0m`);
      fake.screen(`${E}38;2;153;153;153mEsc to cancel${E}0m`);
    };
    fake.currentView = draw;
    draw();
    const prev = fake.interactive;
    fake.interactive = (tok) => { if (tok === "esc") { fake.currentView = null; fake.screen(""); fake.interactive = prev; return true; } return false; };
    return;
  }
  if (prompt === "/usage") {
    fake.currentView = () => fake.screen("USAGE PANEL");
    fake.screen("USAGE PANEL");
    // Esc 关闭：注册一次性处理器，非 Esc 不消费后续输入的提交（enter 仍走关闭后由 fake 重新处理较复杂，此处 Esc/enter 均关闭）
    const prev = fake.interactive;
    fake.interactive = (tok) => { if (tok === "esc") { fake.currentView = null; fake.screen(""); fake.interactive = prev; return true; } return false; };
    return;
  }
  await fake.userPrompt(prompt);
  if (prompt.startsWith("run ")) return bashTool(fake, prompt.slice(4), { forcePerm: false });
  if (prompt.startsWith("perm ")) return bashTool(fake, prompt.slice(5), { forcePerm: true });
  if (prompt === "ask") return askScenario(fake, false);
  if (prompt === "ask multi") return askScenario(fake, true);
  if (prompt === "plan") return planScenario(fake);
  if (prompt === "multi") {
    const id1 = fake.nextToolId(); const id2 = fake.nextToolId();
    fake.writeThinking("先读取 a.txt，再搜索 x，确认两者是否一致。");
    fake.writeAssistant("多步执行", { id: id1, name: "Read", input: { file_path: "a.txt" } });
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "Read", tool_input: { file_path: "a.txt" }, tool_use_id: id1 }), { toolName: "Read" });
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: id2 }), { toolName: "Grep" });
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "Read", tool_input: { file_path: "a.txt" }, tool_use_id: id1, tool_response: { content: "hi" }, duration_ms: 1 }), { toolName: "Read" });
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: id2, tool_response: { matches: 1 }, duration_ms: 1 }), { toolName: "Grep" });
    const agentId = "agent-1";
    await fake.callHook("SubagentStart", fake.payload("SubagentStart", "subagent-start.json", { agent_id: agentId, agent_type: "general-purpose" }));
    const sid = fake.nextToolId();
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "Bash", tool_input: { command: "echo sub" }, tool_use_id: sid, agent_id: agentId }), { toolName: "Bash" });
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "Bash", tool_input: { command: "echo sub" }, tool_use_id: sid, tool_response: { stdout: "sub output" }, duration_ms: 1, agent_id: agentId }), { toolName: "Bash" });
    await fake.callHook("SubagentStop", fake.payload("SubagentStop", "subagent-stop.json", { agent_id: agentId, agent_type: "general-purpose", last_assistant_message: "subagent done" }));
    const tid = fake.nextToolId();
    const todos = [{ id: "1", text: "one", status: "completed" }, { id: "2", text: "two", status: "in_progress" }, { id: "3", text: "three", status: "pending" }];
    // TodoWrite 以工具形式走 Pre/Post，块引擎据此生成 tasks 块
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "TodoWrite", tool_input: { todos }, tool_use_id: tid }), { toolName: "TodoWrite" });
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "TodoWrite", tool_input: { todos }, tool_use_id: tid, tool_response: {}, duration_ms: 0 }), { toolName: "TodoWrite" });
    await fake.stop("multi done");
    return;
  }
  if (prompt.startsWith("mcp ")) {
    const ms = Number(prompt.slice(4)) || 0;
    const id = fake.nextToolId();
    fake.writeAssistant("", { id, name: "mcp__demo__wait", input: { ms } });
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "mcp__demo__wait", mcp_server: "demo", tool_input: { ms }, tool_use_id: id }), { toolName: "mcp__demo__wait" });
    await Bun.sleep(ms);
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "mcp__demo__wait", mcp_server: "demo", tool_input: { ms }, tool_use_id: id, tool_response: { waited: ms }, duration_ms: ms }), { toolName: "mcp__demo__wait" });
    await fake.stop("mcp done");
    return;
  }
  if (prompt === "edit") {
    const id = fake.nextToolId();
    const input = { file_path: "fake.txt", old_string: "old", new_string: "new" };
    fake.writeAssistant("我将编辑文件", { id, name: "Edit", input });
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "Edit", tool_input: input, tool_use_id: id }), { toolName: "Edit" });
    if (!fake.bypass) {
      fake.screen("Allow Edit? 1. Yes  2. No");
      const r = await raceDecision(fake, "PermissionRequest", fake.payload("PermissionRequest", null, { tool_name: "Edit", tool_input: input }), "Edit", (tok) => (tok === "1" || tok === "enter" ? { behavior: "allow" } : tok === "2" ? { behavior: "deny" } : null));
      if (r.outcome.behavior === "deny") { fake.writeAssistant("已被拒绝"); await fake.stop("已被拒绝"); return; }
    }
    await Bun.sleep(10);
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "Edit", tool_input: input, tool_use_id: id, tool_response: {}, duration_ms: 10 }), { toolName: "Edit" });
    await fake.stop("edit done");
    return;
  }
  if (prompt.startsWith("slow ")) {
    const ms = Number(prompt.slice(5)) || 0;
    const id = fake.nextToolId();
    fake.writeAssistant("", { id, name: "Bash", input: { command: "slow" } });
    await fake.callHook("PreToolUse", fake.payload("PreToolUse", null, { tool_name: "Bash", tool_input: { command: "slow" }, tool_use_id: id }), { toolName: "Bash" });
    let interrupted = false;
    fake.escHandler = () => { interrupted = true; };
    const start = Date.now();
    while (Date.now() - start < ms && !interrupted) await Bun.sleep(20);
    fake.escHandler = null;
    if (interrupted) {
      await fake.callHook("PostToolUseFailure", fake.payload("PostToolUseFailure", "post-tool-use-failure.json", { tool_name: "Bash", tool_input: { command: "slow" }, tool_use_id: id, error: "interrupted", is_interrupt: true }), { toolName: "Bash" });
      await fake.stop("interrupted");
      return;
    }
    await fake.callHook("PostToolUse", fake.payload("PostToolUse", null, { tool_name: "Bash", tool_input: { command: "slow" }, tool_use_id: id, tool_response: { stdout: "slow output" }, duration_ms: ms }), { toolName: "Bash" });
    await fake.stop("slow output");
    return;
  }
  if (prompt === "idle") { await fake.callHook("Notification", fake.payload("Notification", "notification-idle.json", { notification_type: "idle_prompt", message: "Claude is waiting" })); return; }
  if (prompt === "fail") { await fake.callHook("StopFailure", fake.payload("StopFailure", "stop-failure.json", { error: "rate_limit" })); return; }
  if (prompt === "compact") {
    await fake.callHook("PreCompact", fake.payload("PreCompact", "pre-compact.json", { trigger: "auto" }));
    await fake.callHook("PostCompact", fake.payload("PostCompact", "post-compact.json", {}));
    await fake.stop("compacted");
    return;
  }
  // 其他任意文字
  fake.writeAssistant(`echo: ${prompt}`);
  fake.screen(`echo: ${prompt}`);
  await fake.stop(`echo: ${prompt}`);
}
