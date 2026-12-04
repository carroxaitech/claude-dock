import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTool, makeResultPreview } from "../src/session/tool-format";
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
function load(p: string) { return JSON.parse(readFileSync(join(FIX, p), "utf8")); }

test("真实夹具 Bash 与分类表每行", () => {
  const pre = load("real/pre-tool-use-bash.json");
  const f = formatTool(pre.tool_name, pre.tool_input, "C:\\x");
  expect(f.category).toBe("shell"); expect(f.title).toBe("echo cd-bypass");
  expect(formatTool("Read", { file_path: "C:\\proj\\a.txt" }, "C:\\proj").title).toBe("a.txt");
  expect(formatTool("Read", { file_path: "C:\\proj\\a.txt" }, "C:\\proj").category).toBe("file");
  expect(formatTool("Grep", { pattern: "foo", path: "src" }).title).toBe("foo src");
  expect(formatTool("Glob", { pattern: "*.ts" }).category).toBe("search");
  expect(formatTool("WebSearch", { query: "q" })).toMatchObject({ category: "web", title: "q" });
  expect(formatTool("WebFetch", { url: "https://x" }).title).toBe("https://x");
  expect(formatTool("Task", { description: "do", subagent_type: "t" })).toMatchObject({ category: "agent", title: "do" });
  expect(formatTool("Agent", { subagent_type: "t" }).title).toBe("t");
  expect(formatTool("TodoWrite", { todos: [] })).toMatchObject({ category: "task", title: "任务清单" });
  expect(formatTool("TaskCreate", { subject: "s" }).category).toBe("task");
  const m = formatTool("mcp__jira__search", { q: "hello world" });
  expect(m.category).toBe("mcp"); expect(m.mcpServer).toBe("jira"); expect(m.title).toContain("jira · search");
  expect(formatTool("UnknownTool", { a: "b" })).toMatchObject({ category: "other" });
});
test("diff 与 resultPreview", () => {
  expect(formatTool("Edit", { file_path: "f.txt", old_string: "o", new_string: "n" }).diff).toEqual([{ path: "f.txt", before: "o", after: "n" }]);
  expect(formatTool("MultiEdit", { file_path: "f", edits: [{ old_string: "1", new_string: "2" }] }).diff?.length).toBe(1);
  expect(formatTool("Write", { file_path: "f", content: "c" }).diff).toEqual([{ path: "f", before: "", after: "c" }]);
  const post = load("real/post-tool-use-bash.json");
  expect(makeResultPreview(post.tool_response)).toBe("cd-bypass");
  expect(makeResultPreview("x")).toBe("x");
  expect(makeResultPreview({ content: "c" })).toBe("c");
  expect(makeResultPreview({ foo: 1 })).toContain("foo");
});
test("异常输入不抛", () => {
  expect(() => formatTool("Bash", null)).not.toThrow();
  expect(() => formatTool(null as never, [])).not.toThrow();
  expect(() => formatTool("Bash", { command: "x".repeat(5000) })).not.toThrow();
  expect(formatTool("Bash", { command: "x".repeat(5000) }).inputPreview.length).toBeLessThan(6000);
  expect(() => makeResultPreview(null)).not.toThrow();
});

test("P18-S5：提问与计划工具的标题易懂", () => {
  expect(formatTool("AskUserQuestion", { questions: [{ question: "Pick a color" }] }).title).toBe("提问：Pick a color");
  expect(formatTool("AskUserQuestion", { questions: [{ question: "A" }, { question: "B" }] }).title).toBe("提问：A（共 2 题）");
  expect(formatTool("AskUserQuestion", {}).title).toBe("提问");
  expect(formatTool("ExitPlanMode", { plan: "x" }).title).toBe("提交计划，等待批准");
});
