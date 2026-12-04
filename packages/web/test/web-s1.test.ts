import { describe, expect, test } from "bun:test";
import type { Block } from "@claudedock/shared";
import { parsePairFragment } from "../src/lib/auth";
import { trimBlocks } from "../src/lib/block-cache";
import { backoffDelay, decodeAgentData, encodeBrowserData } from "../src/lib/hub-client";
import { parseRoute } from "../src/lib/router";
import { parsePrefs, FONT_PX } from "../src/lib/settings";
import { applyAgentMsg, computeLastSeq, initialState, mergeBlocks } from "../src/state/store";
import { generateE2eKey } from "@claudedock/shared";

function tool(id: string, seq: number, order: number, title = "t"): Block {
  return { id, seq, order, ts: seq, kind: "tool", toolUseId: id, name: "Bash", category: "shell", title, inputPreview: "x", status: "ok", startedAt: 0, hasFull: false };
}

describe("fragment 解析", () => {
  test("t+k / 仅 t / 无 t / 空", () => {
    expect(parsePairFragment("#t=abc&k=kk")).toEqual({ t: "abc", k: "kk" });
    expect(parsePairFragment("t=abc")).toEqual({ t: "abc" });
    expect(parsePairFragment("#k=kk")).toBeNull();
    expect(parsePairFragment("")).toBeNull();
    expect(parsePairFragment("#")).toBeNull();
  });
});

describe("路由", () => {
  test("home/session/settings/notfound", () => {
    expect(parseRoute("/")).toEqual({ name: "home" });
    expect(parseRoute("/s/abc-1")).toEqual({ name: "session", sessionId: "abc-1" });
    expect(parseRoute("/settings")).toEqual({ name: "settings" });
    expect(parseRoute("/nope").name).toBe("notfound");
  });
});

describe("store 合并块", () => {
  test("同 id 取更大 seq，按 order 排序", () => {
    const merged = mergeBlocks([tool("a", 1, 2), tool("b", 1, 1)], [tool("a", 5, 2, "new")], false);
    expect(merged.map((b) => b.id)).toEqual(["b", "a"]);
    expect((merged[1] as { title: string }).title).toBe("new");
    // 小 seq 不覆盖
    const m2 = mergeBlocks(merged, [tool("a", 2, 2, "old")], false);
    expect((m2.find((b) => b.id === "a") as { title: string }).title).toBe("new");
  });
  test("reset 完整替换", () => {
    const merged = mergeBlocks([tool("a", 9, 1), tool("b", 9, 2)], [tool("c", 1, 0)], true);
    expect(merged.map((b) => b.id)).toEqual(["c"]);
  });
  test("applyAgentMsg blocks + reset + lastSeq", () => {
    let s = applyAgentMsg(initialState, { type: "blocks", v: 1, sessionId: "s1", reset: false, blocks: [tool("a", 3, 0), tool("b", 7, 1)] });
    expect(s.lastSeq.s1).toBe(7);
    s = applyAgentMsg(s, { type: "blocks", v: 1, sessionId: "s1", reset: true, blocks: [tool("z", 1, 0)] });
    expect(s.blocks.s1?.map((b) => b.id)).toEqual(["z"]);
    expect(s.lastSeq.s1).toBe(1);
    expect(computeLastSeq([])).toBe(0);
  });
  test("decision open/closed", () => {
    let s = applyAgentMsg(initialState, { type: "decision.open", v: 1, sessionId: "s1", decision: { decisionId: "d1", kind: "question", toolName: "AskUserQuestion", title: "q", inputPreview: "", createdAt: 1, canAllowSession: false } });
    expect(s.decisions.s1?.length).toBe(1);
    s = applyAgentMsg(s, { type: "decision.closed", v: 1, sessionId: "s1", decisionId: "d1", outcome: "answered", by: "phone" });
    expect(s.decisions.s1?.length).toBe(0);
    expect(s.closedNotes.d1?.by).toBe("phone");
  });
});

describe("退避与缓存裁剪", () => {
  test("backoff 1s 翻倍封顶 15s", () => {
    expect(backoffDelay(0)).toBe(1000);
    expect(backoffDelay(1)).toBe(2000);
    expect(backoffDelay(3)).toBe(8000);
    expect(backoffDelay(10)).toBe(15000);
  });
  test("trim 只留最近 300", () => {
    const many = Array.from({ length: 350 }, (_, i) => tool(`b${i}`, i + 1, i));
    const t = trimBlocks(many);
    expect(t.length).toBe(300);
    expect(t[0]?.id).toBe("b50");
  });
});

describe("加解密 data", () => {
  test("有 k 往返，无 k 明文，错 deviceId 解密失败返回 null", async () => {
    const k = generateE2eKey();
    const auth = { t: "tok", k };
    const enc = await encodeBrowserData({ type: "hello", v: 1, known: {} }, auth, "pc-1");
    const env = JSON.parse(enc) as Record<string, unknown>;
    expect(Object.keys(env).sort()).toEqual(["ct", "e", "iv"]);
    const dec = await decodeAgentData(enc === "" ? "" : await (async () => {
      const { encrypt } = await import("@claudedock/shared");
      return encrypt(k, "pc-1", JSON.stringify({ type: "state", v: 1, sessionId: "s1", state: { phase: "idle", since: 0, activeTools: 0 } }));
    })(), auth, "pc-1");
    expect(dec?.type).toBe("state");
    expect(await decodeAgentData(enc, auth, "pc-other")).toBeNull();
    const plain = await encodeBrowserData({ type: "hello", v: 1, known: {} }, { t: "tok" }, null);
    expect(JSON.parse(plain).type).toBe("hello");
  });
});

describe("偏好", () => {
  test("字号 16/17/19 与非法回退", () => {
    expect(FONT_PX).toEqual({ small: 16, medium: 17, large: 19 });
    expect(parsePrefs('{"fontSize":"large","theme":"dark"}')).toEqual({ fontSize: "large", theme: "dark" });
    expect(parsePrefs('{"fontSize":"huge"}')).toEqual({ fontSize: "medium", theme: "system" });
    expect(parsePrefs(null)).toEqual({ fontSize: "medium", theme: "system" });
  });
});
