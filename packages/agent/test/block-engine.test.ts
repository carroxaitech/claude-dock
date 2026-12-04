import { test, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlockEngine } from "../src/session/block-engine";
import { BlockStore } from "../src/session/block-store";
import { tmpDir, cleanupDir } from "./util";
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
function load(p: string) { return JSON.parse(readFileSync(join(FIX, p), "utf8").replace(/^\uFEFF/, "")); }
function make(transcript?: string) {
  const blocks: unknown[] = []; const states: string[] = []; const pushes: string[] = [];
  const e = new BlockEngine({ cwd: "C:\\proj", doneMinSeconds: 0, onBlocks: (b) => blocks.push(...b), onState: (s) => states.push(s.phase), onPush: (k) => pushes.push(k) });
  return { e, blocks, states, pushes };
}
test("hook 序列回放：user->tool running->ok->final 去重，JSONL 不可用仍完整", () => {
  const { e, blocks } = make();
  const pre = load("real/pre-tool-use-bash.json"); const post = load("real/post-tool-use-bash.json");
  // transcript 不存在
  e.handleEvent("SessionStart", load("real/session-start.json"), 1000);
  expect(e.state.phase).toBe("idle");
  e.handleEvent("UserPromptSubmit", { ...load("real/user-prompt-submit.json"), prompt: "hi" }, 2000);
  e.handleEvent("PreToolUse", pre, 3000);
  expect(e.state.phase).toBe("tool"); expect(e.state.activeTools).toBe(1);
  e.handleEvent("PostToolUse", post, 4000);
  expect(e.state.activeTools).toBe(0);
  const tool = e.store.all().find((b) => b.kind === "tool");
  expect(tool && tool.kind === "tool" && tool.status).toBe("ok");
  expect(tool && tool.kind === "tool" && tool.durationMs).toBe(1830);
  e.handleEvent("Stop", { ...load("real/stop.json"), last_assistant_message: "final answer" }, 5000);
  expect(e.state.phase).toBe("idle");
  const finals = e.store.all().filter((b) => b.kind === "assistant" && b.final);
  expect(finals.length).toBe(1); expect((finals[0] as { markdown: string }).markdown).toBe("final answer");
  e.dispose();
});
test("JSONL 助手文字生成 assistant 块并在 Stop 标记 final（不新建）", async () => {
  const d = tmpDir("engine"); 
  const tp = join(d, "t.jsonl");
  writeFileSync(tp, JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "stage text" }] } }) + "\n", "utf8");
  const { e } = make();
  e.handleEvent("SessionStart", { session_id: "s1", transcript_path: tp, source: "startup" }, 1000);
  e.handleEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "x" }, tool_use_id: "t1", transcript_path: tp }, 2000);
  // Pre 触发 schedule 读取（同步已读一次）
  const a = e.store.all().find((b) => b.kind === "assistant");
  expect(a && a.kind === "assistant" && a.markdown).toBe("stage text");
  e.handleEvent("Stop", { last_assistant_message: "stage text", transcript_path: tp }, 3000);
  const finals = e.store.all().filter((b) => b.kind === "assistant" && b.final);
  expect(finals.length).toBe(1); expect(finals[0]!.id).toBe("a-m1");
  e.dispose(); cleanupDir(d);
});
test("并行计数、子代理归属、任务、compact、失败中断", () => {
  const { e, pushes } = make();
  e.handleEvent("UserPromptSubmit", { prompt: "multi" }, 1000);
  e.handleEvent("PreToolUse", { tool_name: "Read", tool_input: { file_path: "a" }, tool_use_id: "1" }, 1100);
  e.handleEvent("PreToolUse", { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: "2" }, 1200);
  expect(e.state.activeTools).toBe(2);
  e.handleEvent("PostToolUse", { tool_name: "Read", tool_input: { file_path: "a" }, tool_use_id: "1", tool_response: { content: "hi" }, duration_ms: 1 }, 1300);
  expect(e.state.activeTools).toBe(1);
  e.handleEvent("SubagentStart", load("synthetic/subagent-start.json"), 1400);
  e.handleEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "echo sub" }, tool_use_id: "3", agent_id: "agent-1" }, 1500);
  const subTool = e.store.all().find((b) => b.kind === "tool" && b.toolUseId === "3");
  expect(subTool && (subTool as { agentId?: string }).agentId).toBe("agent-1");
  e.handleEvent("SubagentStop", load("synthetic/subagent-stop.json"), 1600);
  e.handleEvent("PreToolUse", { tool_name: "TodoWrite", tool_input: { todos: [{ id: "1", text: "one", status: "completed" }] }, tool_use_id: "4" }, 1700);
  expect(e.store.all().some((b) => b.kind === "tasks")).toBe(true);
  e.handleEvent("PreCompact", load("synthetic/pre-compact.json"), 1800);
  expect(e.state.phase).toBe("compacting");
  e.handleEvent("PostCompact", load("synthetic/post-compact.json"), 1900);
  expect(e.state.phase).toBe("idle");
  e.handleEvent("PostToolUseFailure", { ...load("synthetic/post-tool-use-failure.json") }, 2000);
  // toolu_fake1 无对应 Pre，不应崩溃
  e.handleEvent("StopFailure", load("synthetic/stop-failure.json"), 2100);
  expect(pushes).toContain("error");
  e.handleEvent("SessionEnd", load("synthetic/session-end.json"), 2200);
  expect(e.state.phase).toBe("ended");
  e.dispose();
});
test("origin phone 判定与 Notification", () => {
  const { e } = make();
  e.notePhoneText("from phone", 5000);
  e.handleEvent("UserPromptSubmit", { prompt: "from phone" }, 6000);
  const u = e.store.all().find((b) => b.kind === "user");
  expect(u && u.kind === "user" && u.origin).toBe("phone");
  e.handleEvent("Notification", load("synthetic/notification-idle.json"), 7000);
  expect(e.state.phase).toBe("waiting_input");
  e.dispose();
});

test("P17-S4：Stop 先到、JSONL 后写（真实时序）→ 最终回复只有一个块且 final；同文的下一轮仍有自己的块", () => {
  const d = tmpDir("engine-lag");
  try {
    const tp = join(d, "t.jsonl");
    writeFileSync(tp, "");
    const { e } = make();
    e.handleEvent("SessionStart", { session_id: "s", transcript_path: tp, source: "startup" });
    e.handleEvent("UserPromptSubmit", { prompt: "hi", transcript_path: tp }, 1000);
    e.handleEvent("Stop", { last_assistant_message: "final answer", transcript_path: tp }, 2000);
    writeFileSync(tp, JSON.stringify({ type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "final answer" }] } }) + "\n");
    e.readJsonlNow();
    let asst = e.store.all().filter((b) => b.kind === "assistant");
    expect(asst).toHaveLength(1);
    expect(asst[0]!.kind === "assistant" && asst[0]!.final).toBe(true);
    // 下一轮回复相同文字：必须新建本轮的块，不能复用上一轮的
    e.handleEvent("UserPromptSubmit", { prompt: "again", transcript_path: tp }, Date.now() + 10);
    e.handleEvent("Stop", { last_assistant_message: "final answer", transcript_path: tp }, Date.now() + 20);
    writeFileSync(tp, JSON.stringify({ type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "final answer" }] } }) + "\n" + JSON.stringify({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "final answer" }] } }) + "\n");
    e.readJsonlNow();
    asst = e.store.all().filter((b) => b.kind === "assistant");
    expect(asst).toHaveLength(2);
    expect(asst.every((b) => b.kind === "assistant" && b.final)).toBe(true);
    e.dispose();
  } finally { cleanupDir(d); }
});

test("会话主题 topic：优先取 JSONL summary，否则取首条非斜杠提问（剥离上传头）", () => {
  const d = tmpDir("engine-topic");
  try {
    const tp = join(d, "t.jsonl");
    writeFileSync(tp, "");
    const { e } = make();
    e.handleEvent("SessionStart", { session_id: "s", transcript_path: tp, source: "startup" });
    e.handleEvent("UserPromptSubmit", { prompt: "/model", transcript_path: tp }, 1000);
    expect(e.topic).toBeUndefined();
    e.handleEvent("UserPromptSubmit", {
      prompt: "[已上传文件，已保存到本机，请使用 Read 工具直接读取查看]\n- D:\\a.png\n\n分析这张手机截图里的 UI 问题",
      transcript_path: tp,
    }, 2000);
    expect(e.topic).toBe("分析这张手机截图里的 UI 问题");
    // Claude 后续写入原生 summary 时优先采用
    writeFileSync(tp, JSON.stringify({ type: "summary", summary: "优化手机端 UI 布局与上传体验" }) + "\n");
    e.readJsonlNow();
    expect(e.topic).toBe("优化手机端 UI 布局与上传体验");
    e.dispose();
  } finally { cleanupDir(d); }
});
