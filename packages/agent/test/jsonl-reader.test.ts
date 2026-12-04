import { test, expect, afterAll } from "bun:test";
import { writeFileSync, appendFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonlReader } from "../src/session/jsonl-reader";
import { tmpDir, cleanupDir } from "./util";
const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

test("夹具回放：assistant 文字与命令", () => {
  const d = tmpDir("jsonl"); dirs.push(d);
  const p = join(d, "t.jsonl");
  const assistantLine = readFileSync(join(FIX, "real", "assistant-line.jsonl"), "utf8").trim();
  const cmdLine = readFileSync(join(FIX, "synthetic", "command-line.jsonl"), "utf8").trim();
  writeFileSync(p, assistantLine + "\n" + cmdLine + "\n", "utf8");
  const r = new JsonlReader(p);
  const res = r.readNew();
  expect(res.assistantTexts).toEqual([{ messageId: "msg_011ChHaajHrTVE2eL5YhLRVL", text: "cd-probe-hook-ok" }]);
  expect(res.commands.length).toBe(1);
  expect(res.commands[0]!.name).toContain("/cost");
  // 再次读无新增
  expect(r.readNew().assistantTexts).toEqual([]);
});
test("半行、去重、parseErrors、截断重读、sidechain 跳过", () => {
  const d = tmpDir("jsonl2"); dirs.push(d);
  const p = join(d, "t.jsonl");
  const line = JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "hello" }] } });
  writeFileSync(p, line.slice(0, 20), "utf8");
  const r = new JsonlReader(p);
  expect(r.readNew().assistantTexts).toEqual([]); // 半行不输出
  appendFileSync(p, line.slice(20) + "\n", "utf8");
  expect(r.readNew().assistantTexts).toEqual([{ messageId: "m1", text: "hello" }]);
  appendFileSync(p, line + "\n", "utf8"); // 重复 messageId 同文本去重
  expect(r.readNew().assistantTexts).toEqual([]);
  appendFileSync(p, "not json\n", "utf8");
  r.readNew();
  expect(r.parseErrors).toBe(1);
  appendFileSync(p, JSON.stringify({ type: "assistant", isSidechain: true, message: { id: "m2", content: [{ type: "text", text: "side" }] } }) + "\n", "utf8");
  expect(r.readNew().assistantTexts).toEqual([]);
  // 截断：文件变小后从头重读
  writeFileSync(p, JSON.stringify({ type: "assistant", message: { id: "m3", content: [{ type: "text", text: "new" }] } }) + "\n", "utf8");
  expect(r.readNew().assistantTexts).toEqual([{ messageId: "m3", text: "new" }]);
  // 不存在文件
  expect(new JsonlReader(join(d, "nope.jsonl")).readNew()).toEqual({ assistantTexts: [], commands: [], thinking: [], order: [] });
});

test("P17-S4：只读新增字节；多字节字符被截在两次写入之间时正确拼接", () => {
  const d = tmpDir("jsonl-inc"); dirs.push(d);
  const p = join(d, "big.jsonl");
  const filler = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(1000) } }) + "\n";
  writeFileSync(p, filler.repeat(Math.ceil((10 * 1024 * 1024) / filler.length)));
  const r = new JsonlReader(p);
  r.readNew();
  expect(r.lastReadBytes).toBeGreaterThanOrEqual(10 * 1024 * 1024);
  const line = JSON.stringify({ type: "assistant", message: { id: "m-zh", content: [{ type: "text", text: "中文回复" }] } }) + "\n";
  const bytes = Buffer.from(line, "utf8");
  const cut = bytes.indexOf(Buffer.from("文", "utf8")) + 1; // 截在"文"的第一个字节之后
  appendFileSync(p, bytes.subarray(0, cut));
  const first = r.readNew();
  expect(first.assistantTexts).toEqual([]);
  expect(r.lastReadBytes).toBe(cut);
  appendFileSync(p, bytes.subarray(cut));
  const second = r.readNew();
  expect(r.lastReadBytes).toBe(bytes.length - cut);
  expect(second.assistantTexts).toEqual([{ messageId: "m-zh", text: "中文回复" }]);
  expect(r.parseErrors).toBe(0);
});

test("P18-S11：思考摘要（thinking 内容块）单独读出，同一行不重复", () => {
  const d = mkdtempSync(join(tmpdir(), "cd-jsonl-th-"));
  const p = join(d, "t.jsonl");
  const think = { type: "assistant", uuid: "u1", apiBlockIndex: 1, thinkingDisplay: "updates", message: { id: "m1", content: [{ type: "thinking", thinking: "先查来源，再重试。\n\n", signature: "x" }] } };
  const text = { type: "assistant", uuid: "u2", message: { id: "m1", content: [{ type: "text", text: "结论" }] } };
  const empty = { type: "assistant", uuid: "u3", message: { id: "m2", content: [{ type: "thinking", thinking: "", signature: "x" }] } };
  writeFileSync(p, [think, text, empty].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  const r = new JsonlReader(p);
  const res = r.readNew();
  expect(res.thinking).toEqual([{ key: "m1:1:0", messageId: "m1", text: "先查来源，再重试。" }]);
  expect(res.assistantTexts).toEqual([{ messageId: "m1", text: "结论" }]);
  writeFileSync(p, [think, text, empty].map((x) => JSON.stringify(x)).join("\n") + "\n" + JSON.stringify(think) + "\n", "utf8");
  expect(r.readNew().thinking).toEqual([]);
});
