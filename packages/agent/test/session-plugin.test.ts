import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildForwardCommand, buildHooksJson, cleanupOrphanRuns, createSessionPlugin, hookBase, newHookToken, removeSessionRun } from "../src/session/plugin";
import { pluginDir, runDir } from "../src/paths";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));
function home(): string { const h = tmpDir("plugin"); dirs.push(h); return h; }

test("hooks.json 快照：SessionStart 为 command 转发，其余 http 与超时/matcher 一致", () => {
  const base = "http://127.0.0.1:4321/hook/abcd";
  const self = ["C:\\bun.exe", "C:\\src\\main.ts"];
  const obj = buildHooksJson(base, self) as { hooks: Record<string, Array<Record<string, unknown>>> };
  const expectedTimeout: Record<string, number> = {};
  for (const e of Object.keys(obj.hooks)) expectedTimeout[e] = e === "PermissionRequest" ? 600 : 10;
  expect(Object.keys(obj.hooks)).toEqual([
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
    "PermissionRequest", "PermissionDenied", "Notification", "SubagentStart", "SubagentStop",
    "PreCompact", "PostCompact", "Stop", "StopFailure", "SessionEnd",
  ]);
  const ss = obj.hooks.SessionStart![0]!;
  expect(ss.matcher).toBeUndefined();
  const ssHooks = ss.hooks as Array<Record<string, unknown>>;
  expect(ssHooks[0]!.type).toBe("command");
  expect(ssHooks[0]!.timeout).toBe(10);
  expect(String(ssHooks[0]!.command)).toContain("hook-forward");
  expect(String(ssHooks[0]!.command)).toContain(`${base}/SessionStart`);
  for (const [event, entries] of Object.entries(obj.hooks)) {
    if (event === "SessionStart") continue;
    const hooks = entries[0]!.hooks as Array<Record<string, unknown>>;
    expect(hooks[0]).toEqual({ type: "http", url: `${base}/${event}`, timeout: expectedTimeout[event] });
  }
  for (const e of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "Notification"]) {
    expect(obj.hooks[e]![0]!.matcher).toBe("*");
  }
  for (const e of ["UserPromptSubmit", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Stop", "StopFailure", "SessionEnd"]) {
    expect(obj.hooks[e]![0]!.matcher).toBeUndefined();
  }
  expect(buildForwardCommand(self, `${base}/SessionStart`)).toBe(`"C:\\bun.exe" "C:\\src\\main.ts" hook-forward --url ${base}/SessionStart`);
  expect(newHookToken()).toMatch(/^[0-9a-f]{64}$/);
  expect(hookBase(1234, "tok")).toBe("http://127.0.0.1:1234/hook/tok");
});

test("插件文件落盘、结束清理与孤儿清理", () => {
  const h = home();
  const p = createSessionPlugin({ sessionId: "sess-1", home: h, hookBase: "http://127.0.0.1:9/hook/t", selfCmd: ["exe"] });
  expect(p.dir).toBe(pluginDir("sess-1", h));
  const pj = JSON.parse(readFileSync(p.pluginJsonPath, "utf8")) as Record<string, unknown>;
  expect(pj).toEqual({ name: "claude-dock-bridge", version: "1.0.0", description: "Claude Dock session bridge (temporary, this session only)" });
  const hj = JSON.parse(readFileSync(p.hooksJsonPath, "utf8")) as { hooks: Record<string, unknown> };
  expect(Object.keys(hj.hooks)).toHaveLength(15);
  // 另一个活动会话目录不应被孤儿清理删除
  mkdirSync(runDir("sess-active", h), { recursive: true });
  const removed = cleanupOrphanRuns(h, new Set(["sess-active"]));
  expect(removed).toEqual(["sess-1"]);
  expect(existsSync(runDir("sess-1", h))).toBe(false);
  expect(existsSync(runDir("sess-active", h))).toBe(true);
  removeSessionRun("sess-active", h);
  expect(existsSync(join(h, "state", "run", "sess-active"))).toBe(false);
  expect(cleanupOrphanRuns(h, new Set())).toEqual([]);
});
