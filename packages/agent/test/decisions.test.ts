import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlockEngine } from "../src/session/block-engine";
import { DecisionManager, buildDecisionOutput } from "../src/session/decisions";
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
function load(p: string) { return JSON.parse(readFileSync(join(FIX, p), "utf8").replace(/^\uFEFF/, "")); }
function make(holdSeconds = 590) {
  const opened: unknown[] = []; const closed: unknown[] = [];
  const engine = new BlockEngine({ cwd: "C:\\p" });
  const dm = new DecisionManager({ engine, cwd: "C:\\p", holdSeconds, onDecisionOpen: (d) => opened.push(d), onDecisionClosed: (id, o, by) => closed.push({ id, o, by }) });
  return { engine, dm, opened, closed };
}
test("提问单选/多选输出与 extraction", async () => {
  const { dm, opened } = make();
  const ask = load("real/permission-request-ask.json");
  const p = dm.handlePermissionRequest(ask);
  expect(opened.length).toBe(1);
  const d = opened[0] as { kind: string; questions: unknown };
  expect(d.kind).toBe("question");
  const id = (opened[0] as { decisionId: string }).decisionId;
  expect(dm.respond(id, { action: "answer", answers: { "Pick a color": ["Blue"] } }).ok).toBe(true);
  const out = await p as { hookSpecificOutput: { decision: { updatedInput: { answers: Record<string, string> } } } };
  expect(out.hookSpecificOutput.decision.updatedInput.answers).toEqual({ "Pick a color": "Blue" });
  // 多选逗号连接（直接构建输出）
  const out2 = buildDecisionOutput({ action: "answer", answers: { "Pick a color": ["Red", "Blue"] } }, ask) as { hookSpecificOutput: { decision: { updatedInput: { answers: Record<string, string> } } } };
  expect(out2.hookSpecificOutput.decision.updatedInput.answers["Pick a color"]).toBe("Red,Blue");
  // 重复回答
  expect(dm.respond(id, { action: "allow" })).toEqual({ ok: false, code: "decision_closed" });
  dm.dispose();
});
test("计划批准/拒绝、allow_session、deny 默认文案", async () => {
  const { dm, opened } = make();
  const plan = load("real/permission-request-plan.json");
  const p = dm.handlePermissionRequest(plan);
  const d = opened[0] as { kind: string; plan?: string };
  expect(d.kind).toBe("plan"); expect(d.plan).toContain("Plan");
  dm.respond((opened[0] as { decisionId: string }).decisionId, { action: "approve_plan" });
  const out = await p as { hookSpecificOutput: { decision: { behavior: string; updatedInput: unknown } } };
  expect(out.hookSpecificOutput.decision.behavior).toBe("allow");
  const bash = load("synthetic/permission-request-bash.json");
  const o2 = buildDecisionOutput({ action: "allow_session" }, bash) as { hookSpecificOutput: { decision: { updatedPermissions: Array<{ destination: string }> } } };
  expect(o2.hookSpecificOutput.decision.updatedPermissions[0]!.destination).toBe("session");
  const o3 = buildDecisionOutput({ action: "deny" }, bash) as { hookSpecificOutput: { decision: { message: string } } };
  expect(o3.hookSpecificOutput.decision.message).toBe("用户在手机上拒绝");
  dm.dispose();
});
test("电脑先答（PostToolUse 按哈希匹配）、超时、并行互不干扰、结束后信号忽略", async () => {
  const { dm, opened, closed } = make(2);
  const bash = load("synthetic/permission-request-bash.json");
  // 无 tool_use_id，按 tool_name+tool_input 哈希
  const p1 = dm.handlePermissionRequest(bash);
  dm.notifyToolEvent("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo hi" } });
  expect(await p1).toEqual({});
  expect((closed[0] as { by: string }).by).toBe("pc");
  // 已关闭后再来 Post 不应重复关闭
  const n0 = closed.length;
  dm.notifyToolEvent("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo hi" } });
  expect(closed.length).toBe(n0);
  // 并行 + 超时
  const pa = dm.handlePermissionRequest({ tool_name: "Bash", tool_input: { command: "a" } });
  const pb = dm.handlePermissionRequest({ tool_name: "Bash", tool_input: { command: "b" } });
  expect(dm.pendingCount).toBe(2);
  dm.respond((opened[opened.length - 2] as { decisionId: string }).decisionId, { action: "allow" });
  expect(await pa).toBeTruthy();
  expect(await pb).toEqual({}); // 2 秒超时
  expect(dm.pendingCount).toBe(0);
  dm.dispose();
});

test("P18-S6：电脑上作答后 PostToolUse 多了 answers 仍能匹配；普通工具不做同名兜底；SubagentStop 只关自己的", async () => {
  const { dm, opened, closed } = make();
  const ask = load("real/permission-request-ask.json");
  const p = dm.handlePermissionRequest(ask);
  expect(opened.length).toBe(1);
  // 电脑上答完：PostToolUse 的 tool_input 带 answers（与提问时的输入不同）
  dm.notifyToolEvent("PostToolUse", { tool_name: "AskUserQuestion", tool_input: { ...ask.tool_input, answers: { "Pick a color": "Blue" } } });
  expect(await p).toEqual({});
  expect(closed.at(-1)).toMatchObject({ o: "cancelled", by: "pc" });
  // 提问输入被改写（如问题文字不同）时，同一工具仅一张待处理卡片也认定
  const p2 = dm.handlePermissionRequest(ask);
  dm.notifyToolEvent("PostToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [] } });
  expect(await p2).toEqual({});
  // 普通工具：另一条同名命令结束不能关闭正在等待的卡片
  const pb = dm.handlePermissionRequest({ tool_name: "Bash", tool_input: { command: "rm x" } });
  dm.notifyToolEvent("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
  expect(dm.pendingCount).toBe(1);
  // 子代理结束只关自己的；不带 agent_id 的 SubagentStop 忽略；主会话 Stop 不关子代理的
  const ps = dm.handlePermissionRequest({ tool_name: "Bash", tool_input: { command: "sub" }, agent_id: "ag1" });
  expect(dm.pendingCount).toBe(2);
  dm.notifySessionSignal("SubagentStop", {});
  dm.notifySessionSignal("Stop", { agent_id: "ag2" });
  expect(dm.pendingCount).toBe(2);
  dm.notifySessionSignal("Stop", {});
  expect(await pb).toEqual({});
  expect(dm.pendingCount).toBe(1);
  dm.notifySessionSignal("SubagentStop", { agent_id: "ag1" });
  expect(await ps).toEqual({});
  expect(dm.pendingCount).toBe(0);
  dm.dispose();
});
